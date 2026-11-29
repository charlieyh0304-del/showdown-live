import { describe, it, expect, vi, beforeEach } from "vitest";

// 메모리 RTDB: ref(path).once/set/update/remove/push만 흉내 낸다
const fake = vi.hoisted(() => {
  type Tree = Record<string, unknown>;
  const state: { root: Tree; push: number } = { root: {}, push: 0 };
  const parts = (p: string) => p.split("/").filter(Boolean);
  const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  const getAt = (p: string): unknown => {
    let cur: unknown = state.root;
    for (const k of parts(p)) { if (!cur || typeof cur !== "object") return undefined; cur = (cur as Tree)[k]; }
    return cur;
  };
  const setAt = (p: string, v: unknown) => {
    const ks = parts(p);
    let cur = state.root;
    for (const k of ks.slice(0, -1)) {
      if (!cur[k] || typeof cur[k] !== "object") cur[k] = {};
      cur = cur[k] as Tree;
    }
    const last = ks[ks.length - 1];
    if (v === null || v === undefined) delete cur[last];
    else cur[last] = clone(v);
  };
  const ref = (p = "") => ({
    once: async () => { const v = getAt(p); return { exists: () => v !== undefined && v !== null, val: () => clone(v) }; },
    set: async (v: unknown) => setAt(p, v),
    remove: async () => setAt(p, null),
    update: async (u: Record<string, unknown>) => { for (const [k, v] of Object.entries(u)) setAt(`${p}/${k}`, v); },
    push: async (v: unknown) => { const key = `push${++state.push}`; setAt(`${p}/${key}`, v); return { key }; },
  });
  return { state, getAt, db: { ref } };
});

vi.mock("../db-helpers", () => ({ db: fake.db }));
vi.mock("../flow-store", () => ({ createFlowStore: () => ({}) }));
vi.mock("../lib/flow-advance", () => ({ generateReadyFlowStages: async () => ({ generated: [], skipped: "nothing_ready" }) }));

import { defineStageFlow, drawGroupsTool, setFinalPlace } from "./stage-flow";

type Data = Record<string, unknown>;
const audits = (): Data[] => Object.values((fake.getAt("tournaments/t/flowAudit") ?? {}) as Record<string, Data>);
const set2 = (w: 1 | 2) => (w === 1 ? [{ player1Score: 11, player2Score: 3 }, { player1Score: 11, player2Score: 3 }] : [{ player1Score: 3, player2Score: 11 }, { player1Score: 3, player2Score: 11 }]);
const m = (a: string, b: string, w: 1 | 2, extra: Data): Data => ({ type: "individual", status: "completed", player1Id: a, player2Id: b, player1Name: a.toUpperCase(), player2Name: b.toUpperCase(), winnerId: w === 1 ? a : b, sets: set2(w), ...extra });

function seed(extraTour: Data = {}, matches: Record<string, Data> = {}) {
  const players = Object.fromEntries(["a1", "a2", "a3", "b1", "b2", "b3"].map(id => [id, { id, name: id.toUpperCase(), club: id.startsWith("a") ? "서울" : "부산" }]));
  fake.state.root = {
    tournaments: { t: { name: "T", type: "individual", status: "in_progress", stages: [{ id: "q", name: "예선", type: "qualifying", order: 0, groups: [{ id: "gA", name: "A조", playerIds: ["a1", "a2", "a3"] }, { id: "gB", name: "B조", playerIds: ["b1", "b2", "b3"] }] }, { id: "f", name: "본선", type: "finals", order: 1 }], ...extraTour } },
    tournamentPlayers: { t: players },
    matches: { t: matches },
  };
  fake.state.push = 0;
}

const legacyMatches = (): Record<string, Data> => ({
  q1: m("a1", "a2", 1, { groupId: "gA", stageId: "q" }), q2: m("a1", "a3", 1, { groupId: "gA", stageId: "q" }), q3: m("a2", "a3", 1, { groupId: "gA", stageId: "q" }),
  q4: m("b1", "b2", 1, { groupId: "gB", stageId: "q" }), q5: m("b1", "b3", 1, { groupId: "gB", stageId: "q" }), q6: m("b2", "b3", 1, { groupId: "gB", stageId: "q" }),
  f1: m("a1", "b1", 2, { stageId: "f", roundLabel: "결승", bracketRound: "결승" }),
});

describe("set_final_place handler (M1b)", () => {
  beforeEach(() => seed({}, legacyMatches()));
  it("validates the participant", async () => {
    expect(JSON.parse(await setFinalPlace({ tournamentId: "t", place: 1 })).code).toBe("invalid_input");
    expect(JSON.parse(await setFinalPlace({ tournamentId: "x", participantId: "a1", place: 1 })).code).toBe("not_found");
  });
  it("writes the override + audit entry, swaps places and keeps it on recompute; reset removes it", async () => {
    const r = JSON.parse(await setFinalPlace({ tournamentId: "t", participantName: "A1", place: 1, note: "판정 정정" }));
    expect(r.success).toBe(true);
    expect(fake.getAt("tournaments/t/placeOverrides/a1")).toMatchObject({ place: 1, note: "판정 정정" });
    expect(audits()).toEqual([expect.objectContaining({ kind: "place_override", participantId: "a1", place: 1, note: "판정 정정", by: "chatbot" })]);
    expect(r.finalPlacements.slice(0, 2).map((p: Data) => [p.name, p.place, p.basis])).toEqual([["A1", 1, "admin"], ["B1", 2, "final"]]);
    // 결과가 바뀌어(예선 점수 수정) 다시 계산해도 유지된다
    fake.state.root = { ...fake.state.root, matches: { t: { ...legacyMatches(), q1: m("a1", "a2", 1, { groupId: "gA", stageId: "q", sets: [{ player1Score: 11, player2Score: 9 }, { player1Score: 11, player2Score: 9 }] }) } } };
    const again = JSON.parse(await setFinalPlace({ tournamentId: "t", participantId: "b2", note: "확인만" }));
    expect(again.finalPlacements[0]).toMatchObject({ name: "A1", place: 1 });
    const reset = JSON.parse(await setFinalPlace({ tournamentId: "t", participantId: "a1", reset: true }));
    expect(fake.getAt("tournaments/t/placeOverrides/a1")).toBeUndefined();
    expect(reset.finalPlacements[0]).toMatchObject({ name: "B1", place: 1 });
    expect(audits().map(a => a.kind)).toEqual(["place_override", "place_reset"]);
  });
  it("DNP removes the player from the ranking and is audited", async () => {
    const r = JSON.parse(await setFinalPlace({ tournamentId: "t", participantId: "a3", dnp: true }));
    expect(fake.getAt("tournaments/t/dnp/a3")).toBe(true);
    expect(r.unranked).toEqual([{ name: "A3", reason: "dnp" }]);
    expect(audits()[0]).toMatchObject({ kind: "dnp_set", participantId: "a3" });
  });
  it("DNP (forfeit policy) records the player's pending group matches as forfeits; clearing reverts them", async () => {
    const pending = (a: string, b: string): Data => ({ type: "individual", status: "pending", player1Id: a, player2Id: b, player1Name: a.toUpperCase(), player2Name: b.toUpperCase(), groupId: "gA", stageId: "q", sets: [{ player1Score: 0, player2Score: 0 }] });
    seed({}, { ...legacyMatches(), q2: pending("a1", "a3"), q3: pending("a2", "a3") });
    const r = JSON.parse(await setFinalPlace({ tournamentId: "t", participantId: "a3", dnp: true }));
    expect(r.dnpMatchesUpdated).toBe(2);
    const q2 = fake.getAt("matches/t/q2") as Data;
    expect(q2).toMatchObject({ status: "completed", winnerId: "a1", walkover: true, walkoverReason: "dnp", dnpForfeit: true });
    expect(q2.doubleForfeit).toBeUndefined(); // null 쓰기 = 필드 삭제
    expect(q2.sets).toEqual([expect.objectContaining({ player1Score: 11, player2Score: 0 }), expect.objectContaining({ player1Score: 11, player2Score: 0 })]);
    expect(fake.getAt("matches/t/q3")).toMatchObject({ status: "completed", winnerId: "a2", dnpForfeit: true });
    expect(typeof (q2.updatedAt)).toBe("number");
    // 풀면 경기 전으로 되돌리고 결과 필드를 지운다
    const back = JSON.parse(await setFinalPlace({ tournamentId: "t", participantId: "a3", dnp: false }));
    expect(back.dnpMatchesUpdated).toBe(2);
    expect(fake.getAt("tournaments/t/dnp/a3")).toBeUndefined();
    const q2b = fake.getAt("matches/t/q2") as Data;
    expect(q2b.status).toBe("pending");
    for (const k of ["winnerId", "sets", "walkover", "walkoverReason", "dnpForfeit"]) expect(q2b[k]).toBeUndefined();
    expect(audits().map(a => a.kind)).toEqual(["dnp_set", "dnp_clear"]);
  });
  it("DNP (remove policy) voids all the player's group matches, remembering the original status", async () => {
    const pending: Data = { type: "individual", status: "pending", player1Id: "a2", player2Id: "a3", player1Name: "A2", player2Name: "A3", groupId: "gA", stageId: "q" };
    seed({ rules: { dnp: { groupPolicy: "remove" } } }, { ...legacyMatches(), q3: pending });
    const r = JSON.parse(await setFinalPlace({ tournamentId: "t", participantId: "a3", dnp: true }));
    expect(r.dnpMatchesUpdated).toBe(2);
    expect(fake.getAt("matches/t/q2")).toMatchObject({ voided: true, voidedReason: "dnp", voidedFromStatus: "completed", status: "completed", winnerId: "a1" });
    expect(fake.getAt("matches/t/q3")).toMatchObject({ voided: true, voidedFromStatus: "pending", status: "completed" });
    await setFinalPlace({ tournamentId: "t", participantId: "a3", dnp: false });
    const q3 = fake.getAt("matches/t/q3") as Data;
    expect(q3.status).toBe("pending");
    expect(q3.voided).toBeUndefined();
    expect(q3.voidedFromStatus).toBeUndefined();
    expect(fake.getAt("matches/t/q2")).toMatchObject({ status: "completed", winnerId: "a1" });
  });
});

describe("draw_groups handler (M1b)", () => {
  it("draws with a fixed slot and same-club separation, stores groups + seed, audits, reproducible", async () => {
    seed({}, {});
    const input = { tournamentId: "t", groupCount: 2, fixed: [{ participantId: "a1", group: "B", position: 1 }], lotSeed: "s1" };
    const r = JSON.parse(await drawGroupsTool(input));
    expect(r.success).toBe(true);
    const stages = fake.getAt("tournaments/t/stages") as Data[];
    const groups = stages[0].groups as Array<{ playerIds: string[] }>;
    expect(groups).toHaveLength(2);
    expect(groups[1].playerIds[0]).toBe("a1");
    expect(groups.flatMap(g => g.playerIds).sort()).toEqual(["a1", "a2", "a3", "b1", "b2", "b3"]);
    expect(fake.getAt("tournaments/t/drawSeed")).toBe("s1");
    expect(audits()[0]).toMatchObject({ kind: "group_draw", lotSeed: "s1", fixed: 1 });
    seed({}, {});
    await drawGroupsTool(input);
    expect((fake.getAt("tournaments/t/stages") as Data[])[0].groups).toEqual(groups);
  });
  it("refuses once qualifying matches exist", async () => {
    seed({}, legacyMatches());
    expect(JSON.parse(await drawGroupsTool({ tournamentId: "t", groupCount: 2 })).code).toBe("stage_has_matches");
    expect(audits()).toEqual([]);
  });
});

describe("define_stage_flow handler (M1b)", () => {
  const potFlow = {
    tournamentId: "t", rankingUpTo: 4, outOfRange: "joint_round",
    stages: [
      { name: "예선", generator: "round_robin" },
      { name: "본선", generator: "knockout", slots: [{ kind: "rank", stage: "예선", group: "A조", rank: 1 }, { kind: "draw", pot: "p2" }, { kind: "rank", stage: "예선", group: "B조", rank: 1 }, { kind: "draw", pot: "p2" }], pots: [{ id: "p2", name: "2위", members: [{ kind: "rank", stage: "예선", group: "A조", rank: 2 }, { kind: "rank", stage: "예선", group: "B조", rank: 2 }] }], draw: { avoidSameGroup: true } },
    ],
  };
  it("pot draw without any seed: stores a tournament drawSeed so the bracket can resolve; saves the ranking range", async () => {
    seed({}, {});
    const r = JSON.parse(await defineStageFlow(potFlow));
    expect(r.success).toBe(true);
    expect(typeof fake.getAt("tournaments/t/drawSeed")).toBe("string");
    expect(fake.getAt("tournaments/t/rules/finalRanking")).toEqual({ rankingUpTo: 4, outOfRange: "joint_round" });
  });
  it("keeps an existing drawSeed and logs edits to stages that already have matches", async () => {
    seed({ drawSeed: "old" }, legacyMatches());
    const r = JSON.parse(await defineStageFlow({ tournamentId: "t", stages: [{ name: "예선", generator: "round_robin", places: { from: 1, to: 6 } }] }));
    expect(r.success).toBe(true);
    expect(fake.getAt("tournaments/t/drawSeed")).toBe("old");
    expect(audits()).toEqual([expect.objectContaining({ kind: "flow_edit_after_results", stageIds: expect.arrayContaining(["q"]) })]);
  });
});
