import { describe, it, expect } from "vitest";
import { normalizeFlowInput, quickStages } from "./stage-flow-plan";
import { flowStagesOf, customPairingOrder, validateFlow } from "../shared/rules/progression";

const groups = ["A", "B", "C", "D"].map(g => ({ id: `group_${g}`, name: `${g}조`, playerIds: [1, 2, 3, 4].map(i => `${g}${i}`), teamIds: [] }));
const tour = { name: "T", status: "in_progress", type: "individual", stages: [{ id: "q", name: "예선", type: "qualifying", order: 0, groups }] };

describe("chatbot stage flow plan (M1b)", () => {
  it("quick builder: 조 2위까지 모든 순위 토너먼트 + 나머지 8명 리그 → 유효한 흐름", () => {
    const r = quickStages(tour, { advancePerGroup: 2, mainFormat: "all_places", rest: [{ size: 8, format: "league" }] }, "qb");
    expect("stages" in r).toBe(true);
    if (!("stages" in r)) return;
    expect(validateFlow(r.stages).filter(i => i.severity === "error")).toEqual([]);
    expect(r.stages[0].groups.map(g => g.memberIds.length)).toEqual([4, 4, 4, 4]);
    expect(r.stages.at(-1)?.flow?.places).toEqual({ from: 9, to: 16 });
  });

  it("stages input keeps the M1b fields (legs, carry-over, rank places, pots, BYE switch, wildcard options)", () => {
    const existing = flowStagesOf(tour);
    const r = normalizeFlowInput([
      { name: "2R", generator: "round_robin", carryOver: "matches", legs: 2, rankPlaces: [{ group: "E조", rank: 5, place: 5 }], groups: [{ name: "E조", entrants: [{ kind: "rank", stage: "예선", group: "A조", rank: 1 }, { kind: "bestOfRank", stage: "예선", rank: 3, index: 1, minGroupSize: 4, vsTopN: 2, criteria: ["win_rate"] }] }] },
      { name: "본선", generator: "knockout", byeCountsAsWalkover: false, slots: [{ kind: "rank", stage: "예선", group: "B조", rank: 1 }, { kind: "draw", pot: "p2" }], pots: [{ id: "p2", name: "2위", members: [{ kind: "rank", stage: "예선", group: "C조", rank: 2 }] }], draw: { avoidSameGroup: true } },
    ], existing, "x");
    expect(r.errors).toEqual([]);
    const [, rr, ko] = r.stages;
    expect(rr.flow).toMatchObject({ carryOver: "matches", legs: 2, rankPlaces: [{ rank: 5, place: 5 }] });
    expect(rr.flow?.groups?.[0].entrants[1]).toMatchObject({ kind: "bestOfRank", minGroupSize: 4, vsTopN: 2, criteria: ["win_rate"] });
    expect(ko.byeCountsAsWalkover).toBe(false);
    expect(ko.flow?.pots?.[0].members).toHaveLength(1);
    expect(ko.flow?.draw).toEqual({ avoidSameGroup: true });
  });

  it("legacy generate_finals honours the wizard's custom pairings (A1 vs C2 ...)", () => {
    const t = { finalsConfig: { bracketArrangement: "custom", customBracketPairings: [{ position: 0, slot1: "A1", slot2: "C2" }, { position: 1, slot1: "B1", slot2: "A2" }, { position: 2, slot1: "C1", slot2: "B2" }] } };
    const q = (g: string, r: number) => ({ id: `${g}${r}`, groupId: `group_${g}`, groupRank: r });
    const qualifiers = [q("A", 1), q("B", 1), q("C", 1), q("A", 2), q("B", 2), q("C", 2)];
    const order = customPairingOrder(t, "q", qualifiers, ["group_A", "group_B", "group_C"]);
    expect(order?.map(x => x?.id ?? null)).toEqual(["A1", "C2", "B1", "A2", "C1", "B2", null, null]);
    // 진출자와 맞지 않으면(없는 자리) 교차 배치로 돌아간다
    expect(customPairingOrder(t, "q", qualifiers.slice(0, 5), ["group_A", "group_B", "group_C"])).toBeNull();
  });
});
