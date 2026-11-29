import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../db-helpers", async () => ({ db: (await import("../testing/fake-db")).fakeDb.db }));

import { fakeDb } from "../testing/fake-db";
import {
  decideTie, drawRandomTeams, importGlobalPlayers, listAdvancementConflicts, listAuditLog, moveGroupMemberTool, recordMatchOutcome,
  recordMatchResult, rescheduleMatch, resolveAdvancementConflict, setBracketSlot, setPlayerBirthYear, setSampleNames, setTopSeeds,
} from "./admin-ops";
import { processMatchWrite, type AdvancementStore, type ConflictRecord, type MatchData } from "../lib/advancement";
import { dryRunAdvancement } from "../lib/admin-preview";

type Data = Record<string, unknown>;
const J = (s: string) => JSON.parse(s) as Data;
const win = (w: 1 | 2) => (w === 1 ? [{ player1Score: 11, player2Score: 5 }, { player1Score: 11, player2Score: 7 }] : [{ player1Score: 5, player2Score: 11 }, { player1Score: 7, player2Score: 11 }]);

/** 4강 두 경기 → 결승(s1 승자 vs s2 승자). 결승은 이미 트리거가 채운 상태. */
function seed(finalStatus: "pending" | "in_progress" = "pending", extra: Data = {}) {
  fakeDb.reset({
    tournaments: { t: { name: "T", type: "individual", status: "in_progress", stages: [{ id: "q", name: "예선", type: "qualifying", groups: [{ id: "gA", name: "A조", playerIds: ["a", "b"] }, { id: "gB", name: "B조", playerIds: ["c", "d"] }] }] } },
    tournamentPlayers: { t: { a: { name: "A" }, b: { name: "B" }, c: { name: "C" }, d: { name: "D" }, e: { name: "E" } } },
    players: { g1: { name: "전역1", club: "서울" }, g2: { name: "전역2" } },
    courts: { c1: { name: "1코트" }, c2: { name: "2코트" } },
    matches: {
      t: {
        s1: { type: "individual", status: "completed", player1Id: "a", player2Id: "b", player1Name: "A", player2Name: "B", winnerId: "a", sets: win(1), roundLabel: "4강", scheduledDate: "2026-12-01", scheduledTime: "10:00", courtId: "c1", courtName: "1코트" },
        s2: { type: "individual", status: "completed", player1Id: "c", player2Id: "d", player1Name: "C", player2Name: "D", winnerId: "c", sets: win(1), roundLabel: "4강", scheduledDate: "2026-12-01", scheduledTime: "10:00", courtId: "c2", courtName: "2코트" },
        f1: {
          type: "individual", status: finalStatus, roundLabel: "결승", sourceMatch1: "s1", sourceMatch2: "s2", sourceType: "winner",
          player1Id: "a", player1Name: "A", player2Id: "c", player2Name: "C",
          player1Source: { matchId: "s1", outcome: "winner", id: "a", name: "A", prevName: "" },
          player2Source: { matchId: "s2", outcome: "winner", id: "c", name: "C", prevName: "" },
          sets: [{ player1Score: 0, player2Score: 0 }], scheduledDate: "2026-12-01", scheduledTime: "11:00", courtId: "c1", courtName: "1코트",
        },
        p1: { type: "individual", status: "pending", player1Id: "a", player2Id: "e", player1Name: "A", player2Name: "E", sets: [] },
      },
    },
    ...extra,
  });
}

/** 메모리 진출 저장소 (트리거와 같은 processMatchWrite) */
function memStore(): { store: AdvancementStore; conflicts: Record<string, ConflictRecord> } {
  const conflicts: Record<string, ConflictRecord> = {};
  return {
    conflicts,
    store: {
      async getTournament() { return fakeDb.get("tournaments/t") as MatchData; },
      async getMatches() { return JSON.parse(JSON.stringify(fakeDb.get("matches/t"))) as Record<string, MatchData>; },
      async transactMatch(id, update) {
        const cur = JSON.parse(JSON.stringify(fakeDb.get(`matches/t/${id}`) ?? null));
        const next = update(cur);
        if (next !== undefined) await fakeDb.db.ref(`matches/t/${id}`).set(next);
      },
      async getConflict(d, s) { return conflicts[`${d}/${s}`] ?? null; },
      async setConflict(d, s, r) { if (r) conflicts[`${d}/${s}`] = r; else delete conflicts[`${d}/${s}`]; },
    },
  };
}

beforeEach(() => seed());

describe("record_match_result", () => {
  it("rejects bad input (sets, reason, undecided score, in_progress, missing match)", async () => {
    expect(J(await recordMatchResult({ tournamentId: "t", matchId: "s1", sets: [], reason: "x" })).code).toBe("invalid_sets");
    expect(J(await recordMatchResult({ tournamentId: "t", matchId: "s1", sets: [{ player1Score: -1, player2Score: 3 }], reason: "x" })).code).toBe("invalid_sets");
    expect(J(await recordMatchResult({ tournamentId: "t", matchId: "s1", sets: win(2), reason: " " })).code).toBe("reason_required");
    expect(J(await recordMatchResult({ tournamentId: "t", matchId: "s1", sets: [{ player1Score: 11, player2Score: 5 }], reason: "x" })).code).toBe("no_winner");
    expect(J(await recordMatchResult({ tournamentId: "t", matchId: "zz", sets: win(1), reason: "x" })).code).toBe("not_found");
    seed("in_progress");
    expect(J(await recordMatchResult({ tournamentId: "t", matchId: "f1", sets: win(1), reason: "x" })).code).toBe("in_progress");
  });

  it("enters a result on a pending match: winner by rules, completed, history entry", async () => {
    const r = J(await recordMatchResult({ tournamentId: "t", matchId: "p1", sets: win(2), reason: "용지 기록" }));
    expect(r.success).toBe(true);
    const m = fakeDb.get("matches/t/p1") as Data;
    expect(m.status).toBe("completed");
    expect(m.winnerId).toBe("e");
    expect((m.scoreHistory as Data[]).at(-1)?.actionType).toBe("correction");
  });

  it("correction re-advances through processMatchWrite: pending final is updated", async () => {
    const before = fakeDb.get("matches/t/s1") as MatchData;
    await recordMatchResult({ tournamentId: "t", matchId: "s1", sets: win(2), reason: "점수 오기" });
    const after = fakeDb.get("matches/t/s1") as MatchData;
    expect(after.winnerId).toBe("b");
    const { store, conflicts } = memStore();
    const report = await processMatchWrite(store, "s1", before, after, 1);
    expect(report.updated).toEqual(["f1"]);
    expect((fakeDb.get("matches/t/f1") as Data).player1Id).toBe("b");
    expect(Object.keys(conflicts)).toEqual([]);
  });

  it("correction with a started final records a conflict (and preview predicts it)", async () => {
    seed("in_progress");
    const before = fakeDb.get("matches/t/s1") as MatchData;
    const all = fakeDb.get("matches/t") as Record<string, MatchData>;
    const predicted = await dryRunAdvancement(all, "s1", { ...before, winnerId: "b", sets: win(2) }, fakeDb.get("tournaments/t") as MatchData, 1);
    expect(predicted.updated).toEqual([]);
    expect(predicted.conflicts).toEqual([expect.objectContaining({ matchId: "f1", side: 1, reason: "downstream_started", currentName: "A", expectedName: "B" })]);

    await recordMatchResult({ tournamentId: "t", matchId: "s1", sets: win(2), reason: "점수 오기" });
    const { store, conflicts } = memStore();
    const report = await processMatchWrite(store, "s1", before, fakeDb.get("matches/t/s1") as MatchData, 1);
    expect(report.conflicts).toEqual([{ downstreamId: "f1", side: 1, reason: "downstream_started" }]);
    expect(conflicts["f1/1"]).toMatchObject({ currentId: "a", expectedId: "b", sourceMatchId: "s1" });
    expect((fakeDb.get("matches/t/f1") as Data).player1Id).toBe("a");
  });
});

describe("record_match_outcome", () => {
  it("validates kind, reason and winner", async () => {
    expect(J(await recordMatchOutcome({ tournamentId: "t", matchId: "p1", kind: "nope", reason: "x", winnerId: "a" })).code).toBe("invalid_kind");
    expect(J(await recordMatchOutcome({ tournamentId: "t", matchId: "p1", kind: "forfeit", reason: "", winnerId: "a" })).code).toBe("reason_required");
    expect(J(await recordMatchOutcome({ tournamentId: "t", matchId: "p1", kind: "forfeit", reason: "불참", winnerId: "zz" })).code).toBe("invalid_winner");
  });

  it("records forfeit by winner name with rule walkover sets", async () => {
    expect(J(await recordMatchOutcome({ tournamentId: "t", matchId: "p1", kind: "forfeit", reason: "불참", winnerName: "E" })).success).toBe(true);
    const m = fakeDb.get("matches/t/p1") as Data;
    expect(m).toMatchObject({ status: "completed", winnerId: "e", walkover: true, walkoverReason: "불참" });
    expect(m.sets).toEqual([expect.objectContaining({ player1Score: 0, player2Score: 11 }), expect.objectContaining({ player1Score: 0, player2Score: 11 })]);
  });

  it("records double forfeit without a winner", async () => {
    await recordMatchOutcome({ tournamentId: "t", matchId: "p1", kind: "double_forfeit", reason: "둘 다 불참" });
    expect(fakeDb.get("matches/t/p1")).toMatchObject({ status: "completed", doubleForfeit: true });
    expect((fakeDb.get("matches/t/p1") as Data).winnerId).toBeUndefined();
  });

  it("disqualification sets target:0 regardless of scores", async () => {
    await recordMatchOutcome({ tournamentId: "t", matchId: "p1", kind: "disqualified", reason: "규정 위반", winnerId: "a" });
    expect(fakeDb.get("matches/t/p1")).toMatchObject({ disqualified: true, winnerId: "a" });
  });
});

describe("advancement conflicts", () => {
  beforeEach(() => {
    seed("pending");
    fakeDb.db.ref("advancementConflicts/t/f1/player1").set({ downstreamMatchId: "f1", side: 1, sourceMatchId: "s1", outcome: "winner", reason: "manual_override", currentId: "a", currentName: "A", expectedId: "b", expectedName: "B" });
  });

  it("lists conflicts in plain words", async () => {
    const r = J(await listAdvancementConflicts({ tournamentId: "t" }));
    expect(r.count).toBe(1);
    expect((r.conflicts as Data[])[0]).toMatchObject({ currentName: "A", expectedName: "B", reason: "관리자가 직접 바꾼 자리" });
  });

  it("apply writes the expected participant and clears the record; keep only clears", async () => {
    expect(J(await resolveAdvancementConflict({ tournamentId: "t", downstreamMatchId: "f1", side: 1, action: "apply" })).success).toBe(true);
    expect(fakeDb.get("matches/t/f1")).toMatchObject({ player1Id: "b", player1Name: "B" });
    expect(fakeDb.get("advancementConflicts/t/f1/player1")).toBeUndefined();
    expect(J(await resolveAdvancementConflict({ tournamentId: "t", downstreamMatchId: "f1", side: 1, action: "keep" })).code).toBe("not_found");
  });

  it("apply is refused when the downstream match already started", async () => {
    await fakeDb.db.ref("matches/t/f1/status").set("in_progress");
    expect(J(await resolveAdvancementConflict({ tournamentId: "t", downstreamMatchId: "f1", side: 1, action: "apply" })).code).toBe("downstream_started");
    expect(fakeDb.get("advancementConflicts/t/f1/player1")).toBeDefined();
  });

  it("validates input", async () => {
    expect(J(await resolveAdvancementConflict({ tournamentId: "t", downstreamMatchId: "f1", side: 3, action: "apply" })).code).toBe("invalid_input");
    expect(J(await resolveAdvancementConflict({ tournamentId: "t", downstreamMatchId: "f1", side: 1, action: "x" })).code).toBe("invalid_input");
  });
});

describe("decide_tie", () => {
  it("records an order by names, rejects a non-permutation, clears", async () => {
    expect(J(await decideTie({ tournamentId: "t", scope: "group_gA", ids: ["a", "b"], order: ["a"] })).code).toBe("order_mismatch");
    expect(J(await decideTie({ tournamentId: "t", scope: "group_gA", ids: ["a"] })).code).toBe("invalid_input");
    expect(J(await decideTie({ tournamentId: "t", scope: "group_gA", ids: ["a", "b"], order: ["B", "A"] })).success).toBe(true);
    const decisions = fakeDb.get("tournaments/t/rules/tiebreakDecisions") as Record<string, Data>;
    const [rec] = Object.values(decisions);
    expect(rec).toMatchObject({ ids: ["b", "a"], scope: "group_gA", decidedBy: "chatbot" });
    await decideTie({ tournamentId: "t", scope: "group_gA", ids: ["a", "b"], clear: true });
    expect(fakeDb.get("tournaments/t/rules/tiebreakDecisions")).toBeUndefined();
  });
});

describe("set_bracket_slot", () => {
  it("changes a slot by name and refuses an in-progress match", async () => {
    expect(J(await setBracketSlot({ tournamentId: "t", matchId: "f1", slot: "player2", participantName: "D" })).success).toBe(true);
    expect(fakeDb.get("matches/t/f1")).toMatchObject({ player2Id: "d", player2Name: "D" });
    expect(J(await setBracketSlot({ tournamentId: "t", matchId: "f1", slot: "x" })).code).toBe("invalid_input");
    expect(J(await setBracketSlot({ tournamentId: "t", matchId: "f1", slot: "player1", participantName: "없음" })).code).toBe("participant_not_found");
    seed("in_progress");
    expect(J(await setBracketSlot({ tournamentId: "t", matchId: "f1", slot: "player1", participantId: "d" })).code).toBe("in_progress");
  });

  it("filling a BYE match completes it as a walkover", async () => {
    await fakeDb.db.ref("matches/t/bye1").set({ type: "individual", status: "pending", isBye: true, player1Id: "", player2Id: "BYE", player2Name: "BYE", sets: [] });
    await setBracketSlot({ tournamentId: "t", matchId: "bye1", slot: "player1", participantId: "e" });
    expect(fakeDb.get("matches/t/bye1")).toMatchObject({ status: "completed", winnerId: "e", walkover: true, player1Id: "e" });
  });
});

describe("move_group_member", () => {
  it("moves between groups and reports unknown groups", async () => {
    expect(J(await moveGroupMemberTool({ tournamentId: "t", participantName: "B", toGroupName: "B조" })).success).toBe(true);
    const groups = fakeDb.get("tournaments/t/stages/0/groups") as Data[];
    expect(groups[0].playerIds).toEqual(["a"]);
    expect(groups[1].playerIds).toEqual(["c", "d", "b"]);
    expect(J(await moveGroupMemberTool({ tournamentId: "t", participantName: "B", toGroupName: "Z조" })).code).toBe("group_not_found");
  });

  it("puts an unplaced participant into the target group", async () => {
    await moveGroupMemberTool({ tournamentId: "t", participantId: "e", toGroupId: "gA" });
    expect((fakeDb.get("tournaments/t/stages/0/groups") as Data[])[0].playerIds).toEqual(["a", "b", "e"]);
  });
});

describe("reschedule_match", () => {
  it("blocks the same participant at the same time (like the admin screen)", async () => {
    const r = J(await rescheduleMatch({ tournamentId: "t", matchId: "p1", date: "2026-12-01", time: "11:00" }));
    expect(r.code).toBe("same_time");
    expect((fakeDb.get("matches/t/p1") as Data).scheduledTime).toBeUndefined();
  });

  it("moves with warnings (rest) and writes the schedule slot", async () => {
    const r = J(await rescheduleMatch({ tournamentId: "t", matchId: "p1", date: "2026-12-01", time: "10:40", courtName: "2코트" }));
    expect(r.success).toBe(true);
    expect((r.warnings as string[]).some(w => w.startsWith("휴식 부족"))).toBe(true);
    expect(fakeDb.get("matches/t/p1")).toMatchObject({ scheduledDate: "2026-12-01", scheduledTime: "10:40", courtId: "c2", courtName: "2코트" });
    expect(fakeDb.get("schedule/t/p1")).toMatchObject({ matchId: "p1", scheduledTime: "10:40", courtId: "c2" });
  });

  it("validates date, time and court", async () => {
    expect(J(await rescheduleMatch({ tournamentId: "t", matchId: "p1", date: "12/01" })).code).toBe("invalid_date");
    expect(J(await rescheduleMatch({ tournamentId: "t", matchId: "p1", time: "9시" })).code).toBe("invalid_time");
    expect(J(await rescheduleMatch({ tournamentId: "t", matchId: "p1", courtName: "없는 코트" })).code).toBe("court_not_found");
  });
});

describe("players and settings tools", () => {
  it("set_top_seeds: by name, rejects duplicates, clears", async () => {
    expect(J(await setTopSeeds({ tournamentId: "t", seeds: ["C", { participantId: "a" }] })).success).toBe(true);
    expect(fakeDb.get("tournaments/t/seeds")).toEqual([{ position: 1, name: "C", playerId: "c" }, { position: 2, name: "A", playerId: "a" }]);
    expect(J(await setTopSeeds({ tournamentId: "t", seeds: ["C", "C"] })).code).toBe("duplicate");
    await setTopSeeds({ tournamentId: "t", clear: true });
    expect(fakeDb.get("tournaments/t/seeds")).toBeUndefined();
  });

  it("set_player_birth_year: private node, range check, 0 clears", async () => {
    expect(J(await setPlayerBirthYear({ tournamentId: "t", playerName: "A", birthYear: 1800 })).code).toBe("invalid_input");
    await setPlayerBirthYear({ tournamentId: "t", playerName: "A", birthYear: 1990 });
    expect(fakeDb.get("playerPrivate/t/a/birthYear")).toBe(1990);
    const r = await setPlayerBirthYear({ tournamentId: "t", playerId: "a", birthYear: 0 });
    expect(r).not.toContain("1990");
    expect(fakeDb.get("playerPrivate/t/a")).toBeUndefined();
  });

  it("import_global_players copies by id or name", async () => {
    expect(J(await importGlobalPlayers({ tournamentId: "t", names: ["전역1"], playerIds: ["g2"] })).count).toBe(2);
    const names = Object.values(fakeDb.get("tournamentPlayers/t") as Record<string, Data>).map(p => p.name);
    expect(names).toEqual(expect.arrayContaining(["전역1", "전역2"]));
    expect(J(await importGlobalPlayers({ tournamentId: "t", names: ["없음"] })).code).toBe("not_found");
  });

  it("draw_random_teams is reproducible with the same seed", async () => {
    await drawRandomTeams({ tournamentId: "t", teamSize: 2, seed: "s" });
    const first = fakeDb.get("teams/t");
    await drawRandomTeams({ tournamentId: "t", teamSize: 2, seed: "s" });
    expect(fakeDb.get("teams/t")).toEqual(first);
    expect(Object.keys(first as Data)).toHaveLength(2);
  });

  it("draw_random_teams refuses a gender ratio the players cannot fill, like the admin screen (no write)", async () => {
    await fakeDb.db.ref("tournaments/t/teamRules").set({ teamSize: 2, genderRatio: { male: 1, female: 1 } });
    await fakeDb.db.ref("tournamentPlayers/t").set({ a: { name: "A", gender: "male" }, b: { name: "B", gender: "male" }, c: { name: "C", gender: "male" }, d: { name: "D", gender: "female" } });
    const before = fakeDb.get("teams/t");
    const r = J(await drawRandomTeams({ tournamentId: "t", seed: "s" }));
    expect(r.code).toBe("gender_shortage");
    expect(r.error).toContain("여자 2명");
    expect(fakeDb.get("teams/t")).toEqual(before);
  });

  it("set_sample_names keeps the list that was not given", async () => {
    await setSampleNames({ players: ["가", " ", "나"] });
    await setSampleNames({ referees: ["심1"] });
    expect(fakeDb.get("config/sampleNames")).toEqual({ players: ["가", "나"], referees: ["심1"] });
  });

  it("list_audit_log returns newest first", async () => {
    await fakeDb.db.ref("auditLog/t/k1").set({ at: 1, tool: "a", argsSummary: "{}", result: { ok: true, message: "x" } });
    await fakeDb.db.ref("auditLog/t/k2").set({ at: 2, tool: "b", argsSummary: "{}", result: { ok: true, message: "y" } });
    const r = J(await listAuditLog({ tournamentId: "t", limit: 5 }));
    expect((r.entries as Data[]).map(e => e.tool)).toEqual(["b", "a"]);
  });
});
