import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rulesLayerUpdate, rulesPatchUpdate } from "./rules-update";
import {
  DNP_GROUP_POLICIES,
  RETIREMENT_MODES,
  TIEBREAK_CRITERIA,
  TIEBREAK_PRESETS,
  TIME_EXPIRY_MODES,
  resolveCompetitionRules,
  resolveMatchScoring,
} from "../shared/rules/competitionRules";

/** 다중 경로 쓰기를 대회 노드에 적용한다 (null = 삭제) */
function applyUpdates(cur: Record<string, unknown>, updates: Record<string, unknown>): Record<string, unknown> {
  const out = JSON.parse(JSON.stringify(cur)) as Record<string, unknown>;
  for (const [path, v] of Object.entries(updates)) {
    const parts = path.split("/");
    let node = out as Record<string, unknown>;
    for (const p of parts.slice(0, -1)) {
      if (!node[p] || typeof node[p] !== "object") node[p] = {};
      node = node[p] as Record<string, unknown>;
    }
    const last = parts[parts.length - 1];
    if (v === null) delete node[last];
    else node[last] = v;
  }
  return out;
}

const tour = { type: "individual", stages: [{ id: "q", type: "qualifying" }, { id: "f", type: "finals" }] };

describe("update_rules (chatbot rule tool, M1c)", () => {
  it("points preset + overrides are written to rules/standingsPoints and resolve", () => {
    const r = rulesLayerUpdate(tour, { pointsPreset: "ec2008", standingsPoints: { forfeitLoss: -1 } });
    if ("error" in r) throw new Error(r.error);
    const next = applyUpdates(tour, r.updates);
    expect(resolveCompetitionRules(next).standingsPoints).toMatchObject({ system: "by_sets", win: 4, winDecider: 3, lossDecider: 1, loss: 0, forfeitLoss: -1 });
  });

  it("tiebreak preset per stage, free order with head-to-head last, restart flag", () => {
    const r = rulesLayerUpdate(tour, { stageId: "q", tiebreakCriteria: ["points", "set_difference", "point_difference", "h2h_wins"], restartForRemaining: false });
    if ("error" in r) throw new Error(r.error);
    expect(Object.keys(r.updates)).toEqual(["stages/0/rules/tiebreak/criteria", "stages/0/rules/tiebreak/headToHeadMode"]);
    const next = applyUpdates(tour, r.updates);
    expect(resolveCompetitionRules(next, "q").tiebreak).toMatchObject({ criteria: ["points", "set_difference", "point_difference", "h2h_wins"], headToHeadMode: "single_pass" });
    expect(resolveCompetitionRules(next).tiebreak.criteria).not.toContain("h2h_wins");
    const p = rulesLayerUpdate(tour, { tiebreakPreset: "ibsa_round_robin" });
    if ("error" in p) throw new Error(p.error);
    expect(resolveCompetitionRules(applyUpdates(tour, p.updates)).tiebreak).toMatchObject({ criteria: TIEBREAK_PRESETS.ibsa_round_robin.criteria, headToHeadMode: "recursive", unresolved: "lot" });
  });

  it("retirement, DNP policy and time expiry mode", () => {
    const r = rulesLayerUpdate(tour, { retirementMode: "keep_sets", dnpGroupPolicy: "remove", timeExpiryMode: "finish_set", stageId: "f" });
    if ("error" in r) throw new Error(r.error);
    const next = applyUpdates(tour, r.updates);
    const eff = resolveCompetitionRules(next, "f");
    expect(eff.retirement.mode).toBe("keep_sets");
    expect(eff.dnp.groupPolicy).toBe("remove");
    expect(eff.scoring.individual.timeExpiryMode).toBe("finish_set");
    expect(resolveCompetitionRules(next).retirement.mode).toBe("keep_played");
  });

  it("per-match scoring: final only best of 5, then clear it at the stage (0 marker because it is inherited)", () => {
    const r = rulesLayerUpdate(tour, { matchScoring: [{ target: "final", setsToWin: 3 }, { target: "third_place", setsToWin: 2 }] });
    if ("error" in r) throw new Error(r.error);
    const next = applyUpdates(tour, r.updates);
    expect(resolveMatchScoring({ type: "individual", stageId: "f", roundLabel: "결승" }, next)).toMatchObject({ setsToWin: 3, maxSets: 5 });
    expect(resolveMatchScoring({ type: "individual", stageId: "f", roundLabel: "4강" }, next).setsToWin).toBe(2);
    const c = rulesLayerUpdate(next, { stageId: "f", clearMatchScoring: ["final"] });
    if ("error" in c) throw new Error(c.error);
    expect(c.updates).toEqual({ "stages/1/rules/matchScoring/final": 0 });
    expect(resolveMatchScoring({ type: "individual", stageId: "f", roundLabel: "결승" }, applyUpdates(next, c.updates)).setsToWin).toBe(2);
    // 대회 전체에서 지우면 삭제
    const c2 = rulesLayerUpdate(next, { clearMatchScoring: ["final"] });
    if ("error" in c2) throw new Error(c2.error);
    expect(c2.updates).toEqual({ "rules/matchScoring/final": null });
  });

  it("team tournaments write the team scoring kind", () => {
    const r = rulesLayerUpdate({ type: "team" }, { matchScoring: [{ target: "key:R2-M1", winScore: 21 }], timeExpiryMode: "set_then_golden" });
    if ("error" in r) throw new Error(r.error);
    expect(r.updates).toEqual({ "rules/scoring/team/timeExpiryMode": "set_then_golden", "rules/matchScoring/key:R2-M1": { team: { winScore: 21 } } });
  });

  it("rejects bad values instead of silently keeping defaults", () => {
    expect(rulesLayerUpdate(tour, { tiebreakCriteria: ["points", "nope"] })).toHaveProperty("error");
    expect(rulesLayerUpdate(tour, { tiebreakCriteria: [] })).toHaveProperty("error");
    expect(rulesLayerUpdate(tour, { pointsPreset: "x" })).toHaveProperty("error");
    expect(rulesLayerUpdate(tour, { standingsPoints: { system: "goals" } })).toHaveProperty("error");
    expect(rulesLayerUpdate(tour, { standingsPoints: { bonus: 1 } })).toHaveProperty("error");
    expect(rulesLayerUpdate(tour, { standingsPoints: { bySetScore: { "two-one": 3 } } })).toHaveProperty("error");
    expect(rulesLayerUpdate(tour, { retirementMode: "quit" })).toHaveProperty("error");
    expect(rulesLayerUpdate(tour, { matchScoring: [{ target: "semi", setsToWin: 3 }] })).toHaveProperty("error");
    expect(rulesLayerUpdate(tour, { matchScoring: [{ target: "final", setsToWin: 12 }] })).toHaveProperty("error");
    expect(rulesLayerUpdate(tour, { stageId: "zz", retirementMode: "keep_sets" })).toHaveProperty("error");
    expect(rulesLayerUpdate(tour, {})).toHaveProperty("error");
  });

  it("the tool schema lists every criterion and mode the rules accept (no drift)", () => {
    const src = readFileSync(join(__dirname, "../chatbot-tools.ts"), "utf8");
    const block = src.slice(src.indexOf('name: "update_rules"'), src.indexOf('name: "delete_tournament"'));
    expect(block.length).toBeGreaterThan(100);
    for (const v of [...TIEBREAK_CRITERIA, ...RETIREMENT_MODES, ...DNP_GROUP_POLICIES, ...TIME_EXPIRY_MODES, ...Object.keys(TIEBREAK_PRESETS)]) {
      expect(block).toContain(`"${v}"`);
    }
    expect(src).toContain('case "update_rules"');
  });
});

describe("update_rules rules patch (M0i: 편집기의 나머지 항목)", () => {
  const tour = { type: "individual", stages: [{ id: "f", name: "본선", type: "finals" }] };
  it("writes accepted leaves at tournament or stage level", () => {
    const r = rulesLayerUpdate(tour, { rules: { scoring: { individual: { winScore: 21, setsToWin: 3 } }, schedule: { minRestMinutes: 20 }, walkover: { byeCountsAsWalkover: false } } });
    expect("updates" in r && r.updates).toEqual({
      "rules/scoring/individual/winScore": 21, "rules/scoring/individual/setsToWin": 3,
      "rules/schedule/minRestMinutes": 20, "rules/walkover/byeCountsAsWalkover": false,
    });
    const s = rulesLayerUpdate(tour, { stageId: "f", rules: { scoring: { individual: { setsToWin: 3 } } } });
    expect("updates" in s && s.updates).toEqual({ "stages/0/rules/scoring/individual/setsToWin": 3 });
  });
  it("rejects unknown sections, values the resolver ignores, and bad keys", () => {
    expect(rulesPatchUpdate("rules", { tiebreakDecisions: { x: 1 } })).toMatchObject({ error: expect.stringContaining("tiebreakDecisions") });
    expect(rulesPatchUpdate("rules", { schedule: { minRestMinutes: "lots" } })).toMatchObject({ error: expect.stringContaining("schedule.minRestMinutes") });
    expect(rulesPatchUpdate("rules", { scoring: { individual: { "a/b": 1 } } })).toMatchObject({ error: expect.any(String) });
    expect(rulesPatchUpdate("rules", {})).toMatchObject({ error: expect.any(String) });
  });
  it("accepts 0/null as clear markers", () => {
    expect(rulesPatchUpdate("rules", { scoring: { individual: { timeLimitMinutes: 0 } } })).toEqual({ updates: { "rules/scoring/individual/timeLimitMinutes": 0 }, summary: ["scoring.individual.timeLimitMinutes"] });
  });
});
