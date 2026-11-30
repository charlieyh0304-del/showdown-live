import { describe, it, expect, beforeEach } from "vitest";
import { applyConfirmed, cancelConfirmed, dispatchTool, type DispatchDeps } from "./chatbot-dispatch";
import { CONFIRMABLE_TOOLS, confirmationFor } from "./chatbot-confirm";
import { CONFIRM_TTL_MS, type AuditEntry, type ConfirmRecord } from "./chatbot-safety";
import { EOULLIM_2023_DRAFT } from "./testing/rulebook-fixtures";

type Data = Record<string, unknown>;
const win = (w: 1 | 2) => (w === 1 ? [{ player1Score: 11, player2Score: 5 }, { player1Score: 11, player2Score: 7 }] : [{ player1Score: 5, player2Score: 11 }, { player1Score: 7, player2Score: 11 }]);

let tree: Data;
let calls: Array<{ name: string; input: Data }>;
let audits: Array<{ tid: string; entry: AuditEntry }>;
let confirms: Map<string, ConfirmRecord>;
let clock: number;

function deps(): DispatchDeps {
  return {
    async execute(name, input) { calls.push({ name, input }); return JSON.stringify({ success: true, message: `${name} 완료` }); },
    confirmStore: {
      async get(t) { return confirms.get(t) ?? null; },
      async set(t, r) { confirms.set(t, r); },
      async remove(t) { confirms.delete(t); },
    },
    async audit(tid, entry) { audits.push({ tid, entry }); },
    async get(path) {
      let cur: unknown = tree;
      for (const k of path.split("/")) cur = cur && typeof cur === "object" ? (cur as Data)[k] : undefined;
      return cur ?? null;
    },
    now: () => clock,
  };
}

beforeEach(() => {
  calls = []; audits = []; confirms = new Map(); clock = 1000;
  tree = {
    tournaments: { t: { name: "봄 대회", type: "individual", status: "in_progress" } },
    tournamentPlayers: { t: { a: { name: "A" }, b: { name: "B" } } },
    teams: {},
    matches: {
      t: {
        s1: { type: "individual", status: "completed", player1Id: "a", player2Id: "b", player1Name: "A", player2Name: "B", winnerId: "a", sets: win(1), roundLabel: "4강" },
        f1: { type: "individual", status: "in_progress", roundLabel: "결승", sourceMatch1: "s1", sourceType: "winner", player1Id: "a", player1Name: "A", player1Source: { matchId: "s1", outcome: "winner", id: "a", name: "A", prevName: "" }, player2Id: "c", player2Name: "C" },
      },
    },
    courts: { c1: { name: "1코트" } },
  };
});

const correction = { tournamentId: "t", matchId: "s1", sets: win(2), reason: "점수 오기" };

describe("dispatchTool", () => {
  it("runs read tools directly without audit", async () => {
    const r = await dispatchTool("list_matches", { tournamentId: "t" }, { uid: null }, deps());
    expect(calls.map(c => c.name)).toEqual(["list_matches"]);
    expect(r.pending).toBeUndefined();
    expect(audits).toEqual([]);
  });

  it("refuses writes without a logged-in admin", async () => {
    const r = await dispatchTool("add_court", { name: "x" }, { uid: null }, deps());
    expect(JSON.parse(r.result).code).toBe("unauthenticated");
    expect(calls).toEqual([]);
  });

  it("runs a non-destructive write and audits it (global node without tournament)", async () => {
    await dispatchTool("add_court", { name: "3코트" }, { uid: "admin1" }, deps());
    expect(calls).toHaveLength(1);
    expect(audits).toEqual([{ tid: "_global", entry: expect.objectContaining({ uid: "admin1", via: "chatbot", tool: "add_court", argsSummary: '{"name":"3코트"}', result: { ok: true, message: "add_court 완료" } }) }]);
  });

  it("result correction: preview first (with downstream conflict), applies only with the token, once", async () => {
    const first = await dispatchTool("record_match_result", correction, { uid: "admin1" }, deps());
    expect(calls).toEqual([]);
    const body = JSON.parse(first.result);
    expect(body.needsConfirmation).toBe(true);
    expect(body.preview).toContain("승자 B");
    expect(body.preview).toContain("진출 충돌");
    expect(first.pending?.token).toBe(body.confirmToken);

    const second = await dispatchTool("record_match_result", { ...correction, confirmToken: body.confirmToken }, { uid: "admin1" }, deps());
    expect(JSON.parse(second.result).success).toBe(true);
    expect(calls).toEqual([{ name: "record_match_result", input: correction }]);
    expect(audits[0]).toMatchObject({ tid: "t", entry: { tool: "record_match_result", confirmed: true } });

    const replay = await dispatchTool("record_match_result", { ...correction, confirmToken: body.confirmToken }, { uid: "admin1" }, deps());
    expect(JSON.parse(replay.result).code).toBe("confirm_not_found");
    expect(calls).toHaveLength(1);
  });

  it("rejects a token with different args, from another admin, or expired", async () => {
    const { result } = await dispatchTool("record_match_result", correction, { uid: "admin1" }, deps());
    const token = JSON.parse(result).confirmToken as string;
    const changed = await dispatchTool("record_match_result", { ...correction, sets: win(1), confirmToken: token }, { uid: "admin1" }, deps());
    expect(JSON.parse(changed.result).code).toBe("confirm_args_mismatch");
    const other = await dispatchTool("record_match_result", { ...correction, confirmToken: token }, { uid: "admin2" }, deps());
    expect(JSON.parse(other.result).code).toBe("confirm_wrong_user");
    clock += CONFIRM_TTL_MS + 1;
    const late = await dispatchTool("record_match_result", { ...correction, confirmToken: token }, { uid: "admin1" }, deps());
    expect(JSON.parse(late.result).code).toBe("confirm_expired");
    expect(calls).toEqual([]);
    expect(audits).toEqual([]);
  });

  it("apply / cancel buttons use the stored args and only for the owner", async () => {
    const { pending } = await dispatchTool("delete_match", { tournamentId: "t", matchId: "s1" }, { uid: "admin1" }, deps());
    expect(pending?.preview).toContain("4강 A 대 B");
    expect(await cancelConfirmed(pending!.token, "admin2", deps())).toBe(false);
    const applied = await applyConfirmed(pending!.token, "admin1", deps());
    expect(applied.ok).toBe(true);
    expect(calls).toEqual([{ name: "delete_match", input: { tournamentId: "t", matchId: "s1" } }]);
    expect(audits[0].entry).toMatchObject({ tool: "delete_match", confirmed: true });

    const p2 = (await dispatchTool("reset_schedule", { tournamentId: "t" }, { uid: "admin1" }, deps())).pending!;
    expect(await cancelConfirmed(p2.token, "admin1", deps())).toBe(true);
    expect((await applyConfirmed(p2.token, "admin1", deps())).ok).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe("dispatchTool division gate (M1d)", () => {
  const tie = { tournamentId: "t", scope: "gA", ids: ["a", "b"], order: ["b", "a"] };
  beforeEach(() => {
    ((tree.tournaments as Data).t as Data).divisions = {
      default: { name: "남자부", order: 0, entries: { a: true, b: true } },
      dw: { name: "여자부", order: 1, entries: { c: true } },
    };
  });

  it("a division-required write with no divisionId asks which division: nothing runs, no token", async () => {
    const r = await dispatchTool("decide_tie", tie, { uid: "admin1" }, deps());
    const body = JSON.parse(r.result);
    expect(body.code).toBe("division_required");
    expect(r.pending).toBeUndefined();
    expect(calls).toEqual([]);
    expect(confirms.size).toBe(0);
    expect(audits).toEqual([]);
  });

  it("a division name resolves to its id for the preview, the token and the execution", async () => {
    const first = await dispatchTool("decide_tie", { ...tie, divisionId: "여자부" }, { uid: "admin1" }, deps());
    const body = JSON.parse(first.result);
    expect(body.needsConfirmation).toBe(true);
    expect(calls).toEqual([]);
    expect([...confirms.values()][0].input).toMatchObject({ divisionId: "dw" });
    // 같은 이름으로 다시 보내도 정한 인자(ID)로 해시가 맞는다
    const second = await dispatchTool("decide_tie", { ...tie, divisionId: "여자부", confirmToken: body.confirmToken }, { uid: "admin1" }, deps());
    expect(JSON.parse(second.result).success).toBe(true);
    expect(calls).toEqual([{ name: "decide_tie", input: { ...tie, divisionId: "dw" } }]);
    // ID로 보내도 같은 호출이다
    const third = await dispatchTool("decide_tie", { ...tie, divisionId: "dw" }, { uid: "admin1" }, deps());
    const again = await dispatchTool("decide_tie", { ...tie, divisionId: "여자부", confirmToken: JSON.parse(third.result).confirmToken }, { uid: "admin1" }, deps());
    expect(JSON.parse(again.result).success).toBe(true);
  });

  it("an unknown division is refused before anything runs", async () => {
    const r = await dispatchTool("decide_tie", { ...tie, divisionId: "시니어부" }, { uid: "admin1" }, deps());
    expect(JSON.parse(r.result).code).toBe("division_not_found");
    expect(calls).toEqual([]);
  });
});

describe("confirmationFor policy", () => {
  const get = (p: string) => deps().get(p);

  it("tournament status: completing needs confirmation, renaming does not", async () => {
    expect(await confirmationFor("update_tournament", { tournamentId: "t", status: "completed" }, get)).toMatchObject({ preview: expect.stringContaining("끝나지 않은 경기가 1개") });
    expect(await confirmationFor("update_tournament", { tournamentId: "t", name: "새 이름" }, get)).toBeNull();
    expect(await confirmationFor("update_tournament", { tournamentId: "t", status: "paused" }, get)).toBeNull();
  });

  it("rules changes need confirmation only once the event has started", async () => {
    expect(await confirmationFor("update_rules", { tournamentId: "t", retirementMode: "keep_sets" }, get)).toMatchObject({ preview: expect.stringContaining("기권 처리 keep_sets") });
    (tree.tournaments as Data).t = { name: "새 대회", type: "individual", status: "draft" };
    tree.matches = { t: {} };
    expect(await confirmationFor("update_rules", { tournamentId: "t", retirementMode: "keep_sets" }, get)).toBeNull();
    expect(await confirmationFor("run_full_simulation", { tournamentId: "t" }, get)).toBeNull();
  });

  it("schedule regeneration only when it overwrites; same-time reschedule is left to the tool", async () => {
    expect(await confirmationFor("generate_schedule", { tournamentId: "t", onlyUnassigned: true }, get)).toBeNull();
    expect(await confirmationFor("delete_tournament", { tournamentId: "t", adminPin: "x" }, get)).toMatchObject({ preview: expect.stringContaining("경기 2개, 선수 2명") });
    expect(await confirmationFor("update_match", { tournamentId: "t", matchId: "s1", refereeId: "r1" }, get)).toBeNull();
    expect(await confirmationFor("update_match", { tournamentId: "t", matchId: "s1", winnerId: "b" }, get)).toBeNull(); // 세트와 맞지 않아 도구가 거절한다
    expect(await confirmationFor("update_match", { tournamentId: "t", matchId: "s1", status: "pending" }, get)).not.toBeNull();
    expect(await confirmationFor("list_matches", { tournamentId: "t" }, get)).toBeNull();
  });

  it("invalid result input is not previewed (the tool reports the error)", async () => {
    expect(await confirmationFor("record_match_result", { ...correction, reason: "" }, get)).toBeNull();
    expect(await confirmationFor("record_match_outcome", { tournamentId: "t", matchId: "s1", kind: "forfeit", reason: "불참", winnerName: "B" }, get)).toMatchObject({ preview: expect.stringContaining("부전승") });
  });
});

describe("confirmationFor policy: every confirmable tool (table)", () => {
  // 진행 중인 대회: 끝난 4강 s1, 결승 대기 f1(진출 충돌 있음), 조 경기 g1, 일정·코트·팀·선수가 있다
  const full = (): Data => ({
    tournaments: { t: { name: "봄 대회", type: "individual", status: "in_progress" } },
    tournamentPlayers: { t: { a: { name: "A" }, b: { name: "B" }, c: { name: "C" } } },
    teams: { t: { team_1: { name: "1팀" } } },
    courts: { c1: { name: "1코트" }, c2: { name: "2코트" } },
    referees: { r1: { name: "심판1" } },
    advancementConflicts: { t: { f1: { player1: { sourceMatchId: "s1", outcome: "winner", expectedId: "b", expectedName: "B", currentName: "A" } } } },
    matches: {
      t: {
        s1: { type: "individual", status: "completed", player1Id: "a", player2Id: "b", player1Name: "A", player2Name: "B", winnerId: "a", sets: win(1), roundLabel: "4강", scheduledDate: "2026-12-01", scheduledTime: "10:00", courtId: "c1" },
        f1: { type: "individual", status: "pending", roundLabel: "결승", player1Id: "a", player1Name: "A", player2Id: "c", player2Name: "C", scheduledDate: "2026-12-01", scheduledTime: "11:00", courtId: "c1" },
        g1: { type: "individual", status: "pending", groupId: "gA", player1Id: "c", player2Id: "d", player1Name: "C", player2Name: "D", scheduledDate: "2026-12-01", scheduledTime: "10:00", courtId: "c2" },
      },
    },
  });
  // 아직 시작하지 않은 빈 대회
  const fresh = (): Data => ({
    tournaments: { t: { name: "새 대회", type: "individual", status: "draft" } },
    tournamentPlayers: { t: {} }, teams: { t: {} }, courts: {}, referees: {},
    matches: { t: { p1: { type: "individual", status: "pending", player1Id: "a", player2Id: "b", player1Name: "A", player2Name: "B", roundLabel: "1R" } } },
  });
  const getter = (data: Data) => async (path: string) => {
    let cur: unknown = data;
    for (const k of path.split("/")) cur = cur && typeof cur === "object" ? (cur as Data)[k] : undefined;
    return cur ?? null;
  };
  type Row = { tool: string; needs: Data; contains?: string; none?: Data; noneTree?: () => Data; tree?: () => Data };
  // 부(M1d)가 둘인 대회
  const divided = (): Data => {
    const d = full();
    ((d.tournaments as Data).t as Data).divisions = { default: { name: "남자부", order: 0, entries: { a: true, b: true } }, dw: { name: "여자부", order: 1, entries: { c: true } } };
    return d;
  };
  // 일정 맞바꾸기용: A vs E 11:40 2코트 (g1과 바꾸면 C의 휴식이 10분)
  const withH1 = (): Data => {
    const d = full();
    ((d.matches as Data).t as Data).h1 = { type: "individual", status: "pending", player1Id: "a", player2Id: "e", player1Name: "A", player2Name: "E", scheduledDate: "2026-12-01", scheduledTime: "11:40", courtId: "c2" };
    return d;
  };
  // 요강 해석 대기 기록 (M-AI1)
  const withRulebook = (): Data => ({ ...full(), ruleLibrary: { pending: { rb1: { uid: "u1", textHash: "h", keyPhrases: [], draft: EOULLIM_2023_DRAFT, model: "m", createdAt: 1 } } } });
  const rows: Row[] = [
    { tool: "apply_rulebook_draft", needs: { interpretationId: "rb1" }, tree: withRulebook, contains: "새 대회 \"2023년 전국 어울림 쇼다운대회\"", none: { interpretationId: "nope" }, noneTree: withRulebook },
    { tool: "record_match_result", needs: correction, contains: "결과 정정", none: { ...correction, reason: "" } },
    { tool: "record_match_outcome", needs: { tournamentId: "t", matchId: "f1", kind: "forfeit", reason: "불참", winnerName: "A" }, contains: "부전승", none: { tournamentId: "t", matchId: "nope", kind: "forfeit", reason: "x" } },
    { tool: "update_match", needs: { tournamentId: "t", matchId: "s1", status: "pending" }, none: { tournamentId: "t", matchId: "s1", refereeId: "r1" } },
    { tool: "resolve_advancement_conflict", needs: { tournamentId: "t", downstreamMatchId: "f1", side: 1, action: "apply" }, contains: "진출 충돌 반영", none: { tournamentId: "t", downstreamMatchId: "f1", side: 1, action: "keep" } },
    { tool: "decide_tie", needs: { tournamentId: "t", scope: "gA", ids: ["a", "b"], order: ["b", "a"] }, contains: "동률" },
    { tool: "set_final_place", needs: { tournamentId: "t", participantId: "a", dnp: true }, contains: "불참" },
    { tool: "update_tournament", needs: { tournamentId: "t", status: "completed" }, contains: "완료", none: { tournamentId: "t", name: "새 이름" } },
    { tool: "update_rules", needs: { tournamentId: "t", retirementMode: "keep_sets" }, contains: "진행 중", noneTree: fresh, none: { tournamentId: "t", retirementMode: "keep_sets" } },
    { tool: "define_stage_flow", needs: { tournamentId: "t", template: "quick" }, contains: "단계 흐름", noneTree: fresh, none: { tournamentId: "t", template: "quick" } },
    { tool: "set_bracket_slot", needs: { tournamentId: "t", matchId: "s1", slot: "player2", participantId: "c" }, contains: "이미 끝난 경기", none: { tournamentId: "t", matchId: "f1", slot: "player2", participantId: "b" } },
    { tool: "reschedule_match", needs: { tournamentId: "t", matchId: "f1", time: "10:40", courtId: "c2" }, contains: "휴식", none: { tournamentId: "t", matchId: "f1", time: "13:00" } },
    { tool: "move_group_member", needs: { tournamentId: "t", participantId: "c", toGroupId: "gB" }, contains: "조 경기", noneTree: fresh, none: { tournamentId: "t", participantId: "a", toGroupId: "gB" } },
    { tool: "draw_random_teams", needs: { tournamentId: "t" }, contains: "기존 팀 1개", noneTree: fresh, none: { tournamentId: "t" } },
    { tool: "submit_lineup", needs: { tournamentId: "t", matchId: "f1", teamId: "team_1", clear: true }, contains: "출전 명단", none: { tournamentId: "t", matchId: "f1", teamId: "team_1", playerIds: ["a"] } },
    { tool: "delete_tournament", needs: { tournamentId: "t", adminPin: "x" }, contains: "되돌릴 수 없습니다", none: { tournamentId: "missing", adminPin: "x" } },
    { tool: "delete_match", needs: { tournamentId: "t", matchId: "s1" }, contains: "4강", none: { tournamentId: "t", matchId: "nope" } },
    { tool: "delete_player", needs: { tournamentId: "t", playerId: "a" }, contains: "선수 A", none: { tournamentId: "t", playerId: "nope" } },
    { tool: "delete_team", needs: { tournamentId: "t", teamId: "team_1" }, contains: "1팀", none: { tournamentId: "t", teamId: "nope" } },
    { tool: "delete_court", needs: { courtId: "c1" }, contains: "1코트", none: { courtId: "nope" } },
    { tool: "delete_referee", needs: { refereeId: "r1" }, contains: "심판1", none: { refereeId: "nope" } },
    { tool: "reset_schedule", needs: { tournamentId: "t" }, contains: "경기 3개" },
    { tool: "generate_schedule", needs: { tournamentId: "t" }, contains: "덮어쓰기", none: { tournamentId: "t", onlyUnassigned: true } },
    { tool: "shift_schedule", needs: { tournamentId: "t", shiftMinutes: 30 }, contains: "30분 뒤로" },
    { tool: "move_matches_to_court", needs: { tournamentId: "t", fromCourtId: "c1", toCourtId: "c2", toCourtName: "2코트" }, contains: "경기 2개" },
    { tool: "run_full_simulation", needs: { tournamentId: "t" }, contains: "이미 결과가 1개", noneTree: fresh, none: { tournamentId: "t" } },
    { tool: "swap_matches", needs: { tournamentId: "t", matchId: "g1", otherMatchId: "h1" }, tree: withH1, contains: "휴식 부족", none: { tournamentId: "t", matchId: "g1", otherMatchId: "nope" }, noneTree: withH1 },
    { tool: "recompute_schedule", needs: { tournamentId: "t", now: "2026-12-01 10:20" }, contains: "남은 경기 2개", none: { tournamentId: "t", now: "2026-11-30 08:00" } },
    { tool: "remove_division", needs: { tournamentId: "t", divisionId: "dw" }, tree: divided, contains: "여자부", noneTree: full, none: { tournamentId: "t", divisionId: "default" } },
  ];

  it("covers every CONFIRMABLE_TOOLS entry", () => {
    expect(rows.map(r => r.tool).sort()).toEqual([...CONFIRMABLE_TOOLS].sort());
  });

  it.each(rows.map(r => [r.tool, r] as const))("%s: previews when it changes outcomes, null otherwise", async (_t, r) => {
    const c = await confirmationFor(r.tool, r.needs, getter((r.tree ?? full)()));
    expect(c, `${r.tool} must need confirmation`).not.toBeNull();
    if (r.contains) expect(c!.preview).toContain(r.contains);
    if (r.none) expect(await confirmationFor(r.tool, r.none, getter((r.noneTree ?? full)()))).toBeNull();
  });

  it("set_final_place: dnp release, reset and place moves all preview", async () => {
    const g = getter(full());
    expect((await confirmationFor("set_final_place", { tournamentId: "t", participantId: "a", dnp: false }, g))?.preview).toContain("불참 표시를 풉니다");
    expect((await confirmationFor("set_final_place", { tournamentId: "t", participantName: "A", reset: true }, g))?.preview).toContain("되돌립니다");
    expect((await confirmationFor("set_final_place", { tournamentId: "t", participantName: "A", place: 2 }, g))?.preview).toContain("2위");
  });

  it("set_bracket_slot on a BYE match previews; a same-time reschedule is left to the hard block in the tool", async () => {
    const data = full();
    ((data.matches as Data).t as Data).b1 = { type: "individual", status: "pending", isBye: true, player1Id: "BYE", player2Id: "a", player1Name: "BYE", player2Name: "A", roundLabel: "1R" };
    expect((await confirmationFor("set_bracket_slot", { tournamentId: "t", matchId: "b1", slot: "player1", participantId: "c" }, getter(data)))?.preview).toContain("BYE 경기");
    // f1의 C가 10:00 g1(C)과 같은 시각 → same_time → 도구가 막는다(미리보기 없음)
    expect(await confirmationFor("reschedule_match", { tournamentId: "t", matchId: "f1", time: "10:00", courtId: "c2" }, getter(full()))).toBeNull();
  });
});
