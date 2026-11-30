import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  argsHash, auditEntry, auditTournamentId, canonicalJson, CONFIRM_TTL_MS, consumeConfirmation, issueConfirmation, isWriteTool,
  redactArgs, resultSummary, summarizeArgs, type ConfirmRecord, type ConfirmStore,
} from "./chatbot-safety";

function memStore(): ConfirmStore & { data: Map<string, ConfirmRecord> } {
  const data = new Map<string, ConfirmRecord>();
  return {
    data,
    async get(t) { return data.get(t) ?? null; },
    async set(t, r) { data.set(t, r); },
    async remove(t) { data.delete(t); },
  };
}

const input = { tournamentId: "t", matchId: "m1", sets: [{ player1Score: 11, player2Score: 3 }], reason: "오기" };

describe("confirmation token", () => {
  it("hash ignores key order and confirmToken", () => {
    expect(canonicalJson({ b: 1, a: [{ y: 2, x: 1 }] })).toBe(canonicalJson({ a: [{ x: 1, y: 2 }], b: 1 }));
    expect(argsHash("t", { a: 1, confirmToken: "x" })).toBe(argsHash("t", { a: 1 }));
    expect(argsHash("t", { a: 1 })).not.toBe(argsHash("u", { a: 1 }));
  });

  it("accepts the same admin, tool and args exactly once", async () => {
    const store = memStore();
    const { token, expiresAt } = await issueConfirmation(store, { uid: "u1", tool: "record_match_result", input, preview: "p", now: 1000 });
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(expiresAt).toBe(1000 + CONFIRM_TTL_MS);
    const ok = await consumeConfirmation(store, token, { uid: "u1", now: 2000, tool: "record_match_result", input: { ...input, confirmToken: token } });
    expect(ok.ok).toBe(true);
    const again = await consumeConfirmation(store, token, { uid: "u1", now: 2000, tool: "record_match_result", input });
    expect(again).toEqual({ ok: false, code: "not_found" });
  });

  it("rejects wrong args, other user, wrong tool, expired and malformed tokens", async () => {
    const store = memStore();
    const { token } = await issueConfirmation(store, { uid: "u1", tool: "record_match_result", input, preview: "p", now: 0 });
    expect(await consumeConfirmation(store, token, { uid: "u1", now: 1, tool: "record_match_result", input: { ...input, sets: [{ player1Score: 3, player2Score: 11 }] } })).toEqual({ ok: false, code: "args_mismatch" });
    expect(await consumeConfirmation(store, token, { uid: "u2", now: 1, tool: "record_match_result", input })).toEqual({ ok: false, code: "wrong_user" });
    expect(await consumeConfirmation(store, token, { uid: "u1", now: 1, tool: "delete_match", input })).toEqual({ ok: false, code: "wrong_tool" });
    // 거절된 시도는 토큰을 지우지 않는다(주인이 계속 쓸 수 있다)
    expect(store.data.has(token)).toBe(true);
    expect(await consumeConfirmation(store, token, { uid: "u1", now: CONFIRM_TTL_MS + 1, tool: "record_match_result", input })).toEqual({ ok: false, code: "expired" });
    expect(store.data.has(token)).toBe(false);
    expect(await consumeConfirmation(store, "../x", { uid: "u1", now: 1 })).toEqual({ ok: false, code: "not_found" });
  });

  it("button path (no tool/input) runs the stored args", async () => {
    const store = memStore();
    const { token } = await issueConfirmation(store, { uid: "u1", tool: "delete_match", input: { tournamentId: "t", matchId: "m", confirmToken: "zz" }, preview: "p", now: 0 });
    const r = await consumeConfirmation(store, token, { uid: "u1", now: 5 });
    expect(r.ok && r.record.input).toEqual({ tournamentId: "t", matchId: "m" });
  });
});

describe("audit entries", () => {
  it("redacts secrets and truncates", () => {
    expect(redactArgs({ adminPin: "1234", nested: [{ pin: "9" }], name: "x" })).toEqual({ adminPin: "***", nested: [{ pin: "***" }], name: "x" });
    expect(summarizeArgs({ adminPin: "1234", confirmToken: "abc" })).toBe('{"adminPin":"***"}');
    expect(summarizeArgs({ long: "x".repeat(1000) }).length).toBeLessThanOrEqual(400);
  });

  it("summarizes results and picks the audit location", () => {
    expect(resultSummary(JSON.stringify({ error: "없음" }))).toEqual({ ok: false, message: "없음" });
    expect(resultSummary(JSON.stringify({ success: true, message: "완료됨" }))).toEqual({ ok: true, message: "완료됨" });
    expect(auditTournamentId({ tournamentId: "t1" }, "{}")).toBe("t1");
    expect(auditTournamentId({}, JSON.stringify({ tournamentId: "new1" }))).toBe("new1");
    expect(auditTournamentId({ tournamentId: "../bad" }, "not json")).toBe("_global");
    const e = auditEntry({ uid: "u", tool: "delete_court", input: { courtId: "c" }, result: '{"success":true,"message":"삭제"}', now: 5, confirmed: true });
    expect(e).toEqual({ at: 5, uid: "u", via: "chatbot", tool: "delete_court", argsSummary: '{"courtId":"c"}', result: { ok: true, message: "삭제" }, confirmed: true });
  });

  it("read tools are not write tools", () => {
    expect(isWriteTool("list_matches")).toBe(false);
    expect(isWriteTool("list_audit_log")).toBe(false);
    expect(isWriteTool("record_match_result")).toBe(true);
  });
});

describe("database.rules.json", () => {
  const rules = JSON.parse(readFileSync(join(__dirname, "../../database.rules.json"), "utf8")).rules;
  it("auditLog: admin read per tournament, no client writes", () => {
    expect(rules.auditLog).toBeDefined();
    expect(rules.auditLog[".read"]).toBeUndefined();
    expect(rules.auditLog[".write"]).toBeUndefined();
    // 관리자, 또는 공개 테스트 중 그 대회 주인 테스터(T1 — database-rules.test.ts가 평가로 확인)
    expect(rules.auditLog.$tournamentId[".read"]).toMatch(/^auth\.token\.role === 'admin' \|\| /);
    expect(rules.auditLog.$tournamentId[".write"]).toBe(false);
  });
  it("chatbotConfirmations: server only", () => {
    expect(rules.chatbotConfirmations).toEqual({ ".read": false, ".write": false });
  });
});
