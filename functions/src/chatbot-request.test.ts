import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DispatchDeps } from "./chatbot-dispatch";
import type { AuditEntry, ConfirmRecord } from "./chatbot-safety";
import {
  APPLY_TOOL, appendPendingPreviews, carriedConfirmationPrompt, createToolRunner, handleConfirmAction, hasExecutedWorkflow,
  loadCarriedConfirmations, workflowReply,
} from "./chatbot-request";

type Data = Record<string, unknown>;
const win = (w: 1 | 2) => (w === 1 ? [{ player1Score: 11, player2Score: 5 }, { player1Score: 11, player2Score: 7 }] : [{ player1Score: 5, player2Score: 11 }, { player1Score: 7, player2Score: 11 }]);

let tree: Data;
let calls: Array<{ name: string; input: Data }>;
let audits: AuditEntry[];
let confirms: Map<string, ConfirmRecord>;

function deps(): DispatchDeps {
  return {
    async execute(name, input) { calls.push({ name, input }); return JSON.stringify({ success: true, message: `${name} 완료` }); },
    confirmStore: {
      async get(t) { return confirms.get(t) ?? null; },
      async set(t, r) { confirms.set(t, r); },
      async remove(t) { confirms.delete(t); },
    },
    async audit(_tid, entry) { audits.push(entry); },
    async get(path) {
      let cur: unknown = tree;
      for (const k of path.split("/")) cur = cur && typeof cur === "object" ? (cur as Data)[k] : undefined;
      return cur ?? null;
    },
    now: () => 1000,
  };
}

const ALL = new Set(["list_matches", "record_match_result", "delete_match", "add_court", "run_full_simulation", APPLY_TOOL]);
const correction = { tournamentId: "t", matchId: "s1", sets: win(2), reason: "점수 오기" };

beforeEach(() => {
  calls = []; audits = []; confirms = new Map();
  tree = {
    tournaments: { t: { name: "봄 대회", type: "individual", status: "in_progress" } },
    matches: { t: { s1: { type: "individual", status: "completed", player1Id: "a", player2Id: "b", player1Name: "A", player2Name: "B", winnerId: "a", sets: win(1), roundLabel: "4강" } } },
  };
});

describe("handleConfirmAction (screen buttons)", () => {
  it("non-admins get 403 and nothing runs", async () => {
    const runner = createToolRunner({ role: "admin", uid: "admin1", deps: deps(), allowedTools: ALL });
    await runner.run("delete_match", { tournamentId: "t", matchId: "s1" });
    const token = runner.pending[0].token;
    for (const role of ["referee", "spectator"] as const) {
      const out = await handleConfirmAction({ token, decision: "apply" }, role, "admin1", deps());
      expect(out.status).toBe(403);
    }
    expect(calls).toEqual([]);
    expect(confirms.has(token)).toBe(true);
  });

  it("apply returns an explicit applied flag; cancel and a stale token report applied:false", async () => {
    const runner = createToolRunner({ role: "admin", uid: "admin1", deps: deps(), allowedTools: ALL });
    await runner.run("delete_match", { tournamentId: "t", matchId: "s1" });
    const token = runner.pending[0].token;
    const ok = await handleConfirmAction({ token, decision: "apply" }, "admin", "admin1", deps());
    expect(ok).toMatchObject({ status: 200, body: { applied: true } });
    expect(calls).toEqual([{ name: "delete_match", input: { tournamentId: "t", matchId: "s1" } }]);
    const again = await handleConfirmAction({ token, decision: "apply" }, "admin", "admin1", deps());
    expect(again.body.applied).toBe(false);
    const cancel = await handleConfirmAction({ token, decision: "cancel" }, "admin", "admin1", deps());
    expect(cancel.body).toMatchObject({ applied: false, cancelled: false });
  });
});

describe("createToolRunner (every model tool call)", () => {
  it("refuses tools the model was not shown (internal workflow tools such as simulate_matches)", async () => {
    const runner = createToolRunner({ role: "admin", uid: "admin1", deps: deps(), allowedTools: ALL });
    expect(JSON.parse(await runner.run("simulate_matches", { tournamentId: "t" })).code).toBe("tool_not_available");
    expect(calls).toEqual([]);
  });

  it("non-admins can only read", async () => {
    const runner = createToolRunner({ role: "spectator", uid: "u", deps: deps(), allowedTools: ALL });
    expect(JSON.parse(await runner.run("add_court", { name: "x" })).code).toBe("read_only");
    await runner.run("list_matches", { tournamentId: "t" });
    expect(calls.map(c => c.name)).toEqual(["list_matches"]);
  });

  it("a token issued in this request cannot be used in the same request (tool or apply tool)", async () => {
    const runner = createToolRunner({ role: "admin", uid: "admin1", deps: deps(), allowedTools: ALL });
    const first = JSON.parse(await runner.run("record_match_result", correction));
    expect(first.needsConfirmation).toBe(true);
    const again = JSON.parse(await runner.run("record_match_result", { ...correction, confirmToken: first.confirmToken }));
    expect(again.code).toBe("confirm_same_turn");
    const viaApply = JSON.parse(await runner.run(APPLY_TOOL, { confirmToken: first.confirmToken }));
    expect(viaApply.code).toBe("confirm_same_turn");
    expect(calls).toEqual([]);
    expect(confirms.has(first.confirmToken)).toBe(true);
    expect(runner.pending.map(p => p.token)).toEqual([first.confirmToken]);
  });

  it("typed confirmation: the next request sees the pending preview and applies the stored args", async () => {
    // 요청 1: 미리보기
    const r1 = createToolRunner({ role: "admin", uid: "admin1", deps: deps(), allowedTools: ALL });
    await r1.run("record_match_result", correction);
    const token = r1.pending[0].token;
    // 요청 2: 클라이언트가 처리하지 않은 토큰을 보낸다 (다른 관리자 토큰·잘못된 값은 버린다)
    const carried = await loadCarriedConfirmations([token, "zz", 5], "admin1", deps());
    expect(carried).toEqual([expect.objectContaining({ token, tool: "record_match_result" })]);
    expect(await loadCarriedConfirmations([token], "admin2", deps())).toEqual([]);
    const prompt = carriedConfirmationPrompt(carried);
    expect(prompt).toContain(`token=${token}`);
    expect(prompt).toContain(APPLY_TOOL);
    expect(prompt).toContain("승자 B");
    const r2 = createToolRunner({ role: "admin", uid: "admin1", deps: deps(), allowedTools: ALL });
    expect(JSON.parse(await r2.run(APPLY_TOOL, { confirmToken: token, decision: "apply" })).success).toBe(true);
    expect(calls).toEqual([{ name: "record_match_result", input: correction }]);
    expect(audits[0]).toMatchObject({ tool: "record_match_result", confirmed: true });
    expect(r2.resolved).toEqual([{ token, outcome: "applied" }]);
  });

  it("typed cancel removes the token; re-calling the tool with a carried token also counts as resolved", async () => {
    const r1 = createToolRunner({ role: "admin", uid: "admin1", deps: deps(), allowedTools: ALL });
    await r1.run("delete_match", { tournamentId: "t", matchId: "s1" });
    await r1.run("record_match_result", correction);
    const [del, rec] = r1.pending.map(p => p.token);
    const r2 = createToolRunner({ role: "admin", uid: "admin1", deps: deps(), allowedTools: ALL });
    await r2.run(APPLY_TOOL, { confirmToken: del, decision: "cancel" });
    expect(confirms.has(del)).toBe(false);
    await r2.run("record_match_result", { ...correction, confirmToken: rec });
    expect(r2.resolved).toEqual([{ token: del, outcome: "cancelled" }, { token: rec, outcome: "applied" }]);
    expect(calls.map(c => c.name)).toEqual(["record_match_result"]);
  });
});

describe("reply finishing", () => {
  it("appends a preview the model left out, once", () => {
    const p = [{ token: "x", tool: "delete_match", preview: "경기를 지웁니다.", expiresAt: 1 }];
    expect(appendPendingPreviews("알겠습니다.", p)).toBe("알겠습니다.\n\n확인이 필요합니다: 경기를 지웁니다.");
    expect(appendPendingPreviews("경기를 지웁니다. 적용할까요?", p)).toBe("경기를 지웁니다. 적용할까요?");
  });

  it("a simulation preview is not reported as a simulation error and never leaks the token", () => {
    const preview = JSON.stringify({ needsConfirmation: true, preview: "이미 결과가 3개", confirmToken: "abc123" });
    const actions = [{ tool: "run_full_simulation", result: preview }];
    expect(hasExecutedWorkflow(actions)).toBe(false);
    expect(workflowReply(actions)).toBeNull();
    const failed = [{ tool: "run_full_simulation", result: JSON.stringify({ error: "경기가 없습니다." }) }];
    expect(hasExecutedWorkflow(failed)).toBe(true);
    expect(workflowReply(failed)).toContain("❌ 시뮬레이션 오류: 경기가 없습니다.");
  });
});

describe("chatbot.ts wiring guard", () => {
  const src = readFileSync(join(__dirname, "chatbot.ts"), "utf8");
  it("never calls executeTool directly (every model call goes through the runner → dispatchTool)", () => {
    expect(src).not.toMatch(/executeTool\s*\(/);
    expect(src).not.toMatch(/dispatchTool\s*\(/);
    expect(src).toContain("createToolRunner(");
    expect(src).toContain("handleConfirmAction(");
    expect(src).toContain("appendPendingPreviews(");
  });
});
