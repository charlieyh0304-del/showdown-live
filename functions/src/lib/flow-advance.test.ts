import { describe, it, expect } from "vitest";
import { generateReadyFlowStages, flowCheckNeeded, type FlowStore } from "./flow-advance";
import { applySeeds, mergeStages, normalizeFlowInput, templateStages } from "./stage-flow-plan";
import { createFlowContext, flowStagesOf, legacyFlowOf, resolveFlowStage, validateFlow } from "../shared/rules/progression";
import { resolveCompetitionRules } from "../shared/rules/competitionRules";
import { planFinals, isPlanError } from "./finals-plan";

const str = (v: unknown): string => (typeof v === "string" ? v : "");

type Data = Record<string, unknown>;

const win = (g: string, a: string, b: string, winner = a): Data => ({
  tournamentId: "t", type: "individual", status: "completed", groupId: g, stageId: "q",
  player1Id: a, player2Id: b, player1Name: a.toUpperCase(), player2Name: b.toUpperCase(), winnerId: winner,
  sets: winner === a ? [{ player1Score: 11, player2Score: 4 }, { player1Score: 11, player2Score: 4 }] : [{ player1Score: 4, player2Score: 11 }, { player1Score: 4, player2Score: 11 }],
});

/** 조마다 3명 풀리그, 1 > 2 > 3 */
function groupMatches(letters: string[], pending: string[] = []): Record<string, Data> {
  const out: Record<string, Data> = {};
  for (const g of letters) {
    const [p1, p2, p3] = [1, 2, 3].map(i => `${g.toLowerCase()}${i}`);
    out[`${g}1`] = win(g, p1, p2);
    out[`${g}2`] = win(g, p1, p3);
    out[`${g}3`] = pending.includes(g) ? { ...win(g, p2, p3), status: "pending", winnerId: null, sets: [] } : win(g, p2, p3);
  }
  return out;
}

const groupsDef = (letters: string[]) => letters.map(g => ({ id: g, name: `${g}조`, playerIds: [1, 2, 3].map(i => `${g.toLowerCase()}${i}`) }));

function memoryStore(tour: Data, matches: Record<string, Data>): FlowStore & { matches: Record<string, Data>; marks: Set<string> } {
  let n = 0;
  const marks = new Set<string>();
  return {
    matches, marks,
    async getTournament() { return tour; },
    async getMatches() { return matches; },
    async getTeams() { return {}; },
    async claim(stageId, destKey) {
      const k = `${stageId}/${destKey}`;
      if (marks.has(k)) return false;
      marks.add(k);
      if (!tour.flowGenerated) tour.flowGenerated = {};
      const fg = tour.flowGenerated as Record<string, Record<string, number>>;
      fg[stageId] = { ...(fg[stageId] ?? {}), [destKey]: 1 };
      return true;
    },
    async release(stageId, destKey) { marks.delete(`${stageId}/${destKey}`); },
    async writeMatches(entries) { for (const { key, match } of entries) matches[key] = match; },
    makeKey() { return `n${++n}`; },
  };
}

const upperLower = (): Data => ({
  name: "T", status: "in_progress", type: "individual",
  stages: [
    { id: "q", name: "예선", type: "qualifying", order: 0, groups: groupsDef(["A", "B", "C", "D"]) },
    { id: "up", name: "상위", order: 1, flow: { generator: "round_robin", groups: [
      { id: "u1", name: "1조", entrants: [{ kind: "rank", stageId: "q", groupId: "A", rank: 1 }, { kind: "rank", stageId: "q", groupId: "B", rank: 2 }] },
      { id: "u2", name: "2조", entrants: [{ kind: "rank", stageId: "q", groupId: "C", rank: 1 }, { kind: "rank", stageId: "q", groupId: "D", rank: 2 }] },
    ] } },
  ],
});

describe("flow advance (server)", () => {
  it("generates ready destination groups once, even if called twice (claim)", async () => {
    const tour = upperLower();
    const store = memoryStore(tour, groupMatches(["A", "B", "C", "D"], ["C"]));
    const r1 = await generateReadyFlowStages(store, "t", 1, { respectOptOut: true });
    expect(r1.generated.map(g => g.destinationKey)).toEqual(["g:u1"]);
    expect(Object.values(store.matches).filter(m => m.groupId === "u1")).toHaveLength(1);
    const r2 = await generateReadyFlowStages(store, "t", 2, { respectOptOut: true });
    expect(r2.generated).toEqual([]);
    // C조가 끝나면 2조
    store.matches.C3 = win("C", "c2", "c3");
    const r3 = await generateReadyFlowStages(store, "t", 3, { respectOptOut: true });
    expect(r3.generated.map(g => g.destinationKey)).toEqual(["g:u2"]);
  });

  it("respects autoAdvance:false for the trigger but not for the admin/chatbot action", async () => {
    const tour = { ...upperLower(), autoAdvance: false };
    const store = memoryStore(tour, groupMatches(["A", "B", "C", "D"]));
    expect((await generateReadyFlowStages(store, "t", 1, { respectOptOut: true })).skipped).toBe("opt_out");
    expect((await generateReadyFlowStages(store, "t", 1, { respectOptOut: false })).generated).toHaveLength(2);
  });

  it("ignores legacy tournaments", async () => {
    const tour = { name: "T", status: "x", stages: [{ id: "q", type: "qualifying" }, { id: "f", type: "finals" }] };
    const store = memoryStore(tour, groupMatches(["A"]));
    expect((await generateReadyFlowStages(store, "t", 1, { respectOptOut: true })).skipped).toBe("not_flow");
  });

  it("lost claim does not write", async () => {
    const tour = upperLower();
    const store = memoryStore(tour, groupMatches(["A", "B", "C", "D"]));
    store.marks.add("up/g:u1");
    const r = await generateReadyFlowStages(store, "t", 1, { respectOptOut: true });
    expect(r.lostClaims).toEqual(["up/g:u1"]);
    expect(Object.values(store.matches).some(m => m.groupId === "u1")).toBe(false);
  });

  it("flowCheckNeeded only on completion or result change", () => {
    expect(flowCheckNeeded({ status: "pending" }, { status: "completed" })).toBe(true);
    expect(flowCheckNeeded({ status: "in_progress" }, { status: "in_progress" })).toBe(false);
    expect(flowCheckNeeded({ status: "completed", winnerId: "a" }, { status: "completed", winnerId: "a" })).toBe(false);
    expect(flowCheckNeeded({ status: "completed", winnerId: "a" }, { status: "completed", winnerId: "b" })).toBe(true);
  });
});

describe("stage flow chatbot plan", () => {
  it("normalizes refs given by stage/group names and builds an A1 vs F2 bracket", () => {
    const tour: Data = { stages: [{ id: "q", name: "예선", type: "qualifying", order: 0, groups: groupsDef(["A", "B", "C", "D", "E", "F"]) }] };
    const existing = flowStagesOf(tour);
    const r = normalizeFlowInput([{ name: "본선", generator: "knockout", slots: [
      { kind: "rank", stage: "예선", group: "A조", rank: 1 }, { kind: "rank", stage: "예선", group: "F", rank: 2 },
      { kind: "rank", stage: "q", group: "B조", rank: 1 }, "BYE",
    ] }], existing, "x");
    expect(r.errors).toEqual([]);
    const ko = r.stages.find(s => s.name === "본선")!;
    expect(ko.flow?.slots).toEqual([
      { kind: "rank", stageId: "q", groupId: "A", rank: 1 }, { kind: "rank", stageId: "q", groupId: "F", rank: 2 },
      { kind: "rank", stageId: "q", groupId: "B", rank: 1 }, { kind: "bye" },
    ]);
    expect(validateFlow(r.stages).filter(i => i.severity === "error")).toEqual([]);
  });

  it("template from the qualifying stage and merge keeps existing stage fields", () => {
    const tour: Data = { stages: [{ id: "q", name: "예선", type: "qualifying", order: 0, groups: groupsDef(["A", "B"]), rules: { scoring: {} } }, { id: "f", name: "본선", type: "finals", order: 1 }] };
    const t = templateStages(tour, "european", { idPrefix: "e" });
    if ("error" in t) throw new Error(t.error);
    const merged = mergeStages(tour.stages, t.stages, new Set(["q"]));
    if ("error" in merged) throw new Error(merged.error);
    const q = merged.stages.find(s => s.id === "q")!;
    expect(q.rules).toEqual({ scoring: {} });
    expect(q.groups).toBeDefined();
    expect(q.flow).toEqual({ generator: "round_robin" });
    expect(merged.stages.some(s => s.id === "f")).toBe(false); // 경기 없는 옛 본선 단계는 흐름으로 대체
    // 경기가 있는 단계는 지울 수 없다
    expect(mergeStages(tour.stages, t.stages, new Set(["f"]))).toMatchObject({ code: "stage_has_matches" });
  });

  it("applySeeds: knockout seeded draw and group heads", () => {
    const people = ["a", "b", "c", "d", "e"].map(id => ({ id, name: id.toUpperCase() }));
    const ko = applySeeds({ id: "k", name: "K", order: 0, type: "", groups: [], flow: { generator: "knockout" } }, people, [{ id: "c", seed: 1 }], { mode: "standard", lotSeed: "s" });
    if ("error" in ko) throw new Error(ko.error);
    expect(ko.flow.slots?.[0]).toMatchObject({ kind: "entrant", id: "c" });
    expect(ko.flow.slots).toHaveLength(8);
    const rr = applySeeds({ id: "g", name: "G", order: 0, type: "", groups: [], flow: { generator: "round_robin" } }, people, [{ id: "e", seed: 1 }, { id: "d", seed: 2 }], { mode: "standard", lotSeed: "s", groupCount: 2 });
    if ("error" in rr) throw new Error(rr.error);
    expect(rr.flow.groups?.[0].entrants[0]).toMatchObject({ id: "e" });
    expect(rr.flow.groups?.[1].entrants[0]).toMatchObject({ id: "d" });
  });
});

describe("legacy adapter vs the real legacy generator (planFinals)", () => {
  /** 3조 × 3명. 2위들의 득점이 달라 와일드카드 순서가 정해진다(b2 > c2 > a2). */
  function legacyFixture(): Record<string, Data> {
    const out: Record<string, Data> = {};
    const lose: Record<string, number> = { a: 2, b: 9, c: 6 };
    for (const g of ["A", "B", "C"]) {
      const x = g.toLowerCase();
      const set = (l: number) => [{ player1Score: 11, player2Score: l }, { player1Score: 11, player2Score: l }];
      out[`${g}1`] = { ...win(g, `${x}1`, `${x}2`), sets: set(lose[x]) };
      out[`${g}2`] = { ...win(g, `${x}1`, `${x}3`), sets: set(0) };
      out[`${g}3`] = { ...win(g, `${x}2`, `${x}3`), sets: set(0) };
    }
    return out;
  }

  it("first round equals planFinals output, including wildcards and byes", () => {
    const tour: Data = {
      name: "T", type: "individual",
      stages: [{ id: "q", name: "예선", type: "qualifying", order: 0, groups: groupsDef(["A", "B", "C"]) }, { id: "f", name: "본선", type: "finals", order: 1 }],
    };
    const all = legacyFixture();
    let n = 0;
    const plan = planFinals("t", tour, all, { advancePerGroup: 1, wildcardCount: 2, includeThirdPlace: false }, { makeKey: () => `k${++n}`, now: 1 });
    if (isPlanError(plan)) throw new Error(plan.error);
    const legacyR1 = plan.matches.map(x => x.match).filter(m => m.round === 1)
      .sort((a, b) => Number(a.bracketPosition) - Number(b.bracketPosition))
      .flatMap(m => [str(m.player1Id) || null, str(m.player2Id) || null]);
    expect(legacyR1.filter(Boolean)).toHaveLength(5); // 조 1위 3 + 와일드카드 2
    expect(legacyR1).toContain("b2");
    expect(legacyR1).toContain("c2");
    expect(legacyR1).not.toContain("a2");

    const avoidSameGroup = resolveCompetitionRules(tour, "f").qualification.avoidSameGroupFirstRound;
    const stages = legacyFlowOf(tour, { perGroup: 1, wildcards: 2, avoidSameGroup, thirdPlace: false });
    const matches = Object.entries(all).map(([id, m]) => ({ id, ...m }));
    const res = resolveFlowStage(createFlowContext(tour, matches, { stages }), "f");
    const viaFlow = res.destinations[0].slots.map(s => (s.state.state === "resolved" ? s.state.entrant.id : null));
    expect(viaFlow).toEqual(legacyR1);
  });
});

// ===== 부(M1d): 부마다 따로 진출 =====
describe("flow advance per division (M1d)", () => {
  const divided = (): Data => {
    const men = upperLower();
    return {
      name: "T", status: "in_progress", type: "individual",
      divisions: {
        men: { name: "남자부", order: 0, stages: men.stages },
        women: {
          name: "여자부", order: 1,
          stages: [
            { id: "wq", name: "여자 예선", type: "qualifying", order: 0, groups: [{ id: "W", name: "W조", playerIds: ["w1", "w2", "w3"] }] },
            { id: "wf", name: "여자 결승", order: 1, flow: { generator: "round_robin", groups: [
              { id: "wf1", name: "결승", entrants: [{ kind: "rank", stageId: "wq", groupId: "W", rank: 1 }, { kind: "rank", stageId: "wq", groupId: "W", rank: 2 }] },
            ] } },
          ],
        },
      },
    };
  };
  const womenPending = (): Record<string, Data> => ({
    W1: { ...win("W", "w1", "w2"), stageId: "wq", divisionId: "women" },
    W2: { ...win("W", "w1", "w3"), stageId: "wq", divisionId: "women", status: "pending", winnerId: null, sets: [] },
  });

  it("a women result only re-checks the women division; men groups generate only in the men division with divisionId", async () => {
    const tour = divided();
    const store = memoryStore(tour, { ...groupMatches(["A", "B", "C", "D"]), ...womenPending() });
    const onlyWomen = await generateReadyFlowStages(store, "t", 1, { respectOptOut: true, divisionId: "women" });
    expect(onlyWomen.generated).toEqual([]);
    const all = await generateReadyFlowStages(store, "t", 2, { respectOptOut: true });
    expect(all.generated.map(g => g.stageId).sort()).toEqual(["up", "up"]);
    const created = Object.values(store.matches).filter(m => m.stageId === "up");
    expect(created.length).toBeGreaterThan(0);
    expect(created.every(m => m.divisionId === "men")).toBe(true);
    // 여자부가 끝나면 여자부만
    store.matches.W2 = { ...win("W", "w1", "w3"), stageId: "wq", divisionId: "women" };
    store.matches.W3 = { ...win("W", "w2", "w3"), stageId: "wq", divisionId: "women" };
    const w = await generateReadyFlowStages(store, "t", 3, { respectOptOut: true, divisionId: "women" });
    expect(w.generated.map(g => g.stageId)).toEqual(["wf"]);
    expect(Object.values(store.matches).filter(m => m.stageId === "wf").every(m => m.divisionId === "women")).toBe(true);
  });

  it("an unknown divisionId falls back to every division instead of the first one", async () => {
    const tour = divided();
    const womenDone: Record<string, Data> = {
      W1: { ...win("W", "w1", "w2"), stageId: "wq", divisionId: "women" },
      W2: { ...win("W", "w1", "w3"), stageId: "wq", divisionId: "women" },
      W3: { ...win("W", "w2", "w3"), stageId: "wq", divisionId: "women" },
    };
    const store = memoryStore(tour, { ...groupMatches(["A", "B", "C", "D"]), ...womenDone });
    const r = await generateReadyFlowStages(store, "t", 1, { respectOptOut: true, divisionId: "gone" });
    expect(r.generated.map(g => g.stageId).sort()).toEqual(["up", "up", "wf"]);
  });
});
