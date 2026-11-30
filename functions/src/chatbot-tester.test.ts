import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("./db-helpers", async () => ({ db: (await import("./testing/fake-db")).fakeDb.db }));
vi.mock("./flow-store", () => ({ createFlowStore: () => ({}) }));

import { consumeTesterChatQuota, testerToolGate, usagePaths, TESTER_MODELS, TESTER_PUBLIC_READ_TOOLS, type CounterStore } from "./chatbot-tester";
import { applyConfirmed, dispatchTool, type DispatchDeps } from "./chatbot-dispatch";
import { createToolRunner, effectiveChatRole, handleConfirmAction } from "./chatbot-request";
import { TOOL_DEFINITIONS } from "./chatbot-tools";
import { READ_TOOLS, type ConfirmRecord } from "./chatbot-safety";
import type { Actor } from "./shared/rules/testMode";

type Data = Record<string, unknown>;

let tree: Data;
let calls: Array<{ name: string; input: Data; actor?: Actor }>;
let confirms: Map<string, ConfirmRecord>;

function deps(): DispatchDeps {
  return {
    async execute(name, input, actor) { calls.push({ name, input, actor }); return JSON.stringify({ success: true, message: `${name} 완료`, tournamentId: input.tournamentId }); },
    confirmStore: {
      async get(t) { return confirms.get(t) ?? null; },
      async set(t, r) { confirms.set(t, r); },
      async remove(t) { confirms.delete(t); },
    },
    async audit() { /* 감사 기록은 chatbot-dispatch.test.ts가 본다 */ },
    async get(path) {
      let cur: unknown = tree;
      for (const k of path.split("/")) cur = cur && typeof cur === "object" ? (cur as Data)[k] : undefined;
      return cur ?? null;
    },
    now: () => 1000,
  };
}

const T = { maxTournaments: 2 };

beforeEach(() => {
  calls = []; confirms = new Map();
  tree = {
    tournaments: {
      mine: { name: "내 대회", status: "draft", ownerUid: "u1", isTest: true },
      other: { name: "남 대회", status: "draft", ownerUid: "u2", isTest: true },
      real: { name: "실제 대회", status: "in_progress" },
      // 관리자가 만든 대회(ownerUid만 있고 isTest 없음)는 테스터 것이 아니다
      adminMade: { name: "관리자 대회", status: "draft", ownerUid: "u1" },
    },
    matches: { mine: { m1: { status: "pending" } }, other: { m1: { status: "pending" } }, real: { m1: { status: "pending" } } },
    courts: { cMine: { name: "A", ownerUid: "u1", isTest: true }, cReal: { name: "1코트" } },
    referees: { rMine: { name: "A심판", ownerUid: "u1", isTest: true }, rReal: { name: "심판" } },
  };
});

describe("testerToolGate", () => {
  const gate = (name: string, input: Data, uid = "u1") => testerToolGate(name, input, uid, deps().get, T);

  it("allows any tool on the tester's own tournament", async () => {
    for (const name of ["update_tournament", "delete_tournament", "record_match_result", "generate_schedule", "list_audit_log", "list_advancement_conflicts", "add_players_bulk", "run_full_simulation"]) {
      expect(await gate(name, { tournamentId: "mine" })).toEqual({ ok: true });
    }
  });

  it("refuses other testers' and real tournaments (writes and admin-only reads)", async () => {
    for (const tid of ["other", "real", "adminMade", "missing"]) {
      for (const name of ["update_tournament", "delete_tournament", "record_match_result", "list_audit_log", "list_advancement_conflicts"]) {
        const r = await gate(name, { tournamentId: tid });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.code).toBe("tester_not_owner");
      }
    }
    expect((await gate("update_tournament", { tournamentId: "../tournaments/real" })).ok).toBe(false);
  });

  it("public reads work on any tournament", async () => {
    for (const name of ["get_tournament", "list_matches", "get_tournament_rankings", "get_schedule", "list_players", "list_tournaments"]) {
      expect(await gate(name, { tournamentId: "real" })).toEqual({ ok: true });
    }
    // 공개 읽기 목록은 모두 정말 읽기 도구다 (쓰기 도구를 공개로 열지 않는다)
    for (const name of TESTER_PUBLIC_READ_TOOLS) expect(READ_TOOLS.has(name)).toBe(true);
  });

  it("locks global settings and the global player registry", async () => {
    expect(await gate("set_sample_names", { players: ["a"] })).toMatchObject({ ok: false, code: "tester_locked" });
    for (const name of ["add_players_bulk", "delete_player", "update_player"]) {
      expect(await gate(name, { playerId: "p1", players: [] })).toMatchObject({ ok: false, code: "tester_locked" });
    }
  });

  it("no tool can change ownership marks, even on the tester's own items", async () => {
    const cases: Array<[string, Data]> = [
      ["update_tournament", { tournamentId: "mine", isTest: false }],
      ["update_tournament", { tournamentId: "mine", ownerUid: "u2" }],
      ["update_tournament", { tournamentId: "mine", "ownerUid/x": "u2" }],
      ["update_court", { courtId: "cMine", isTest: false }],
      ["update_referee", { refereeId: "rMine", ownerUid: "u2" }],
      ["create_tournament", { name: "x", isTest: false }],
    ];
    for (const [name, input] of cases) {
      expect(await gate(name, input)).toMatchObject({ ok: false, code: "tester_ownership_field" });
    }
  });

  it("unknown or unscoped write tools are refused by default", async () => {
    expect(await gate("bulk_assign_referees", {})).toMatchObject({ ok: false, code: "tester_scope" });
    expect(await gate("some_future_tool", {})).toMatchObject({ ok: false, code: "tester_scope" });
  });

  it("courts and referees: create freely, change only own", async () => {
    expect(await gate("add_court", { name: "B" })).toEqual({ ok: true });
    expect(await gate("add_referee", { name: "B" })).toEqual({ ok: true });
    expect(await gate("update_court", { courtId: "cMine", name: "A2" })).toEqual({ ok: true });
    expect(await gate("delete_referee", { refereeId: "rMine" })).toEqual({ ok: true });
    expect(await gate("update_court", { courtId: "cReal", name: "x" })).toMatchObject({ ok: false, code: "tester_not_owner" });
    expect(await gate("update_referee", { refereeId: "rReal", pin: "1234" })).toMatchObject({ ok: false, code: "tester_not_owner" });
    expect(await gate("delete_court", { courtId: "cMine" }, "u2")).toMatchObject({ ok: false, code: "tester_not_owner" });
  });

  it("tournament creation is capped per tester", async () => {
    expect(await gate("create_individual_tournament", { name: "x" })).toEqual({ ok: true }); // u1 has 1 test tournament (adminMade is not test)
    (tree.tournaments as Data).mine2 = { name: "둘째", status: "draft", ownerUid: "u1", isTest: true };
    for (const name of ["create_individual_tournament", "create_team_league", "create_tournament", "setup_full_tournament"]) {
      const r = await gate(name, { name: "x" });
      expect(r).toMatchObject({ ok: false, code: "tester_quota" });
    }
    expect(await gate("create_team_league", { name: "x" }, "u2")).toEqual({ ok: true });
  });
});

describe("dispatchTool with a tester", () => {
  it("refuses before executing, and does not run the division gate on foreign data", async () => {
    const r = await dispatchTool("delete_match", { tournamentId: "real", matchId: "m1" }, { uid: "u1", tester: T }, deps());
    expect(JSON.parse(r.result).code).toBe("tester_not_owner");
    expect(calls).toEqual([]);
  });

  it("runs own-tournament tools with the tester as actor (handlers stamp ownership)", async () => {
    await dispatchTool("add_court", { name: "B" }, { uid: "u1", tester: T }, deps());
    await dispatchTool("get_tournament", { tournamentId: "mine" }, { uid: "u1", tester: T }, deps());
    expect(calls.map(c => [c.name, c.actor])).toEqual([["add_court", { uid: "u1", tester: true }], ["get_tournament", { uid: "u1", tester: true }]]);
  });

  it("admins are unchanged and run as non-tester actors", async () => {
    const r = await dispatchTool("update_tournament", { tournamentId: "real", name: "x" }, { uid: "admin:a" }, deps());
    expect(JSON.parse(r.result).success).toBe(true);
    expect(calls[0].actor).toEqual({ uid: "admin:a", tester: false });
  });

  it("a confirmation token issued to a tester is re-checked on apply", async () => {
    const first = await dispatchTool("delete_match", { tournamentId: "mine", matchId: "m1" }, { uid: "u1", tester: T }, deps());
    expect(first.pending).toBeDefined();
    // 미리보기 뒤 대회 주인이 바뀌었다고 하자 (또는 저장된 인자가 다른 대회를 가리킴)
    (tree.tournaments as Record<string, Data>).mine.ownerUid = "u2";
    const r = await applyConfirmed(first.pending!.token, "u1", deps(), T);
    expect(r.ok).toBe(false);
    expect(JSON.parse(r.result).code).toBe("tester_not_owner");
    expect(calls).toEqual([]);
  });
});

describe("request layer", () => {
  it("effectiveChatRole: a tester token never becomes admin; off switch = spectator", () => {
    expect(effectiveChatRole("admin", "tester", true)).toBe("tester");
    expect(effectiveChatRole(undefined, "tester", true)).toBe("spectator"); // 요청 역할이 없으면 지금처럼 관람자
    expect(effectiveChatRole("spectator", "tester", true)).toBe("spectator");
    expect(effectiveChatRole("admin", "tester", false)).toBe("spectator");
    expect(effectiveChatRole("admin", "admin", false)).toBe("admin");
    expect(effectiveChatRole("admin", undefined, true)).toBe("spectator");
    expect(effectiveChatRole("admin", "referee", true)).toBe("referee");
    expect(effectiveChatRole("referee", "testReferee", true)).toBe("referee");
    expect(effectiveChatRole("tester", "admin", true)).toBe("spectator"); // 화면은 tester를 보내지 않는다
  });

  it("tool runner: a tester role without tester context gets no writes", async () => {
    const all = new Set(TOOL_DEFINITIONS.map(t => t.name));
    const noCtx = createToolRunner({ role: "tester", uid: "u1", deps: deps(), allowedTools: all });
    expect(JSON.parse(await noCtx.run("update_tournament", { tournamentId: "mine" })).code).toBe("test_mode_off");
    const ok = createToolRunner({ role: "tester", uid: "u1", deps: deps(), allowedTools: all, tester: T });
    expect(JSON.parse(await ok.run("update_tournament", { tournamentId: "mine", name: "x" })).success).toBe(true);
    expect(JSON.parse(await ok.run("update_tournament", { tournamentId: "real", name: "x" })).code).toBe("tester_not_owner");
  });

  it("confirm buttons: testers may apply their own previews, only with tester context", async () => {
    expect((await handleConfirmAction({ token: "a".repeat(32) }, "tester", "u1", deps())).status).toBe(403);
    expect((await handleConfirmAction({ token: "a".repeat(32) }, "tester", "u1", deps(), T)).status).toBe(200);
    expect((await handleConfirmAction({ token: "a".repeat(32) }, "spectator", "u1", deps(), T)).status).toBe(403);
  });

  it("testers use the cheap model only", () => {
    expect([...TESTER_MODELS]).toEqual(["claude-haiku-5-5"]);
  });
});

describe("consumeTesterChatQuota", () => {
  function memStore(): CounterStore & { v: Map<string, number> } {
    const v = new Map<string, number>();
    return {
      v,
      async incrementIfBelow(p, limit) { const n = v.get(p) ?? 0; if (n >= limit) return false; v.set(p, n + 1); return true; },
      async decrement(p) { v.set(p, Math.max(0, (v.get(p) ?? 0) - 1)); },
    };
  }

  it("counts per tester per day and refuses past the limit with a clear code", async () => {
    const s = memStore();
    const a = { uid: "u1", dateKey: "2026-12-01", userLimit: 2, globalLimit: 100 };
    expect(await consumeTesterChatQuota(s, a)).toEqual({ ok: true });
    expect(await consumeTesterChatQuota(s, a)).toEqual({ ok: true });
    const r = await consumeTesterChatQuota(s, a);
    expect(r).toMatchObject({ ok: false, code: "tester_daily_limit", limit: 2 });
    if (!r.ok) expect(r.error).toContain("2회");
    // 거절된 요청은 전체 카운트에서 되돌린다
    expect(s.v.get(usagePaths("2026-12-01", "u1").global)).toBe(2);
    // 다른 날·다른 테스터는 따로
    expect(await consumeTesterChatQuota(s, { ...a, dateKey: "2026-12-02" })).toEqual({ ok: true });
    expect(await consumeTesterChatQuota(s, { ...a, uid: "u2" })).toEqual({ ok: true });
  });

  it("the global daily cap protects cost across all testers", async () => {
    const s = memStore();
    const a = (uid: string) => ({ uid, dateKey: "d", userLimit: 10, globalLimit: 2 });
    await consumeTesterChatQuota(s, a("u1"));
    await consumeTesterChatQuota(s, a("u2"));
    expect(await consumeTesterChatQuota(s, a("u3"))).toMatchObject({ ok: false, code: "test_global_daily_limit" });
    expect(s.v.get(usagePaths("d", "u3").user)).toBeUndefined();
  });

  it("usage keys cannot escape their node", () => {
    expect(usagePaths("d", "a/b.c#$[x]").user).toBe("chatbotUsage/d/users/a_b_c___x_");
  });
});
