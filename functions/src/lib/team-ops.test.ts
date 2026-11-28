import { describe, it, expect } from "vitest";
import { DEFAULT_TEAM_COMPOSITION } from "../shared/rules/teamComposition";
import {
  issueMessages,
  knownPlayersFrom,
  planLineupSubmit,
  planRoster,
  planTeamRosterUpdate,
  rosterForLegacyMembers,
  teamCompositionRuleUpdate,
  teamMemberInputs,
} from "./team-ops";

const seq = () => { let n = 0; return () => `new${++n}`; };

describe("set_team_roster planning (M0h)", () => {
  it("keeps existing ids by name, creates new players and writes legacy fields", () => {
    const team = { memberIds: ["a"], memberNames: ["Kim"], coachName: "Old" };
    const plan = planTeamRosterUpdate(team, {
      players: [{ name: "Kim", gender: "male", visualClass: "B1" }, { name: "Lee", gender: "female", affiliation: "전남" }],
      staff: [{ role: "coach", name: "C1" }, { role: "manager", name: "M" }, { role: "bad", name: "X" }],
    }, DEFAULT_TEAM_COMPOSITION, seq());
    expect(plan.write.memberIds).toEqual(["a", "new1"]);
    expect(plan.write.memberNames).toEqual(["Kim", "Lee"]);
    expect(plan.write.coachName).toBe("C1");
    expect(plan.write.staff.map(s => s.role)).toEqual(["coach", "manager", "coach"]);
    expect(plan.newPlayers.map(p => p.name)).toEqual(["Lee"]);
    expect(plan.write.roster[1]).toEqual({ playerId: "new1", name: "Lee", gender: "female", affiliation: "전남" });
    // 2명 < 최소 3명: 저장은 하고 알려 준다
    expect(issueMessages(plan.issues)[0]).toContain("3명 이상");
  });

  it("leaves staff alone when only players are given", () => {
    const plan = planTeamRosterUpdate({ coachName: "Keep" }, { players: [{ name: "A" }] }, DEFAULT_TEAM_COMPOSITION, seq());
    expect(plan.write.coachName).toBe("Keep");
  });

  it("reuses tournament players (other team / individual) by id or name instead of duplicating them", () => {
    const known = knownPlayersFrom({
      p1: { name: "Kim", gender: "male", class: "B2", club: "서울" },
      p2: { name: "Lee", gender: "female" },
      p3: { name: "Park" }, p4: { name: "Park" },
      bad: null,
    });
    const r = planRoster([], [{ name: "Kim" }, { playerId: "p2" }, { name: "New", gender: "female" }], seq(), known);
    expect(r.roster.map(e => e.playerId)).toEqual(["p1", "p2", "new1"]);
    expect(r.roster[0]).toEqual({ playerId: "p1", name: "Kim", gender: "male", visualClass: "B2", affiliation: "서울" });
    expect(r.newPlayers.map(e => e.playerId)).toEqual(["new1"]);
    expect(r.ambiguous).toEqual([]);
    // 같은 이름이 둘이면 고르지 않는다, ID로 지정하면 된다
    const amb = planRoster([], [{ name: "Park" }, { playerId: "p4", name: "Park" }], seq(), known);
    expect(amb.ambiguous).toEqual(["Park"]);
    expect(amb.roster.map(e => e.playerId)).toEqual(["p4"]);
    expect(amb.newPlayers).toEqual([]);
    // 어디에도 없는 ID는 쓰지 않는다 (기존 노드를 덮어쓰지 않게 새 ID)
    const invented = planRoster([], [{ playerId: "zzz", name: "Ghost" }], seq(), known);
    expect(invented.roster[0].playerId).toBe("new1");
    expect(invented.newPlayers).toHaveLength(1);
  });

  it("planRoster skips empty entries", () => {
    expect(planRoster([], [{ name: "" }, {}], seq()).roster).toEqual([]);
  });

  it("setup input: players (structured) or memberNames", () => {
    expect(teamMemberInputs({ memberNames: ["A", "B"] }, seq()).map(r => r.playerId)).toEqual(["new1", "new2"]);
    const r = teamMemberInputs({ memberNames: ["ignored"], players: [{ name: "P", gender: "female", visualClass: "sighted" }] }, seq());
    expect(r).toEqual([{ playerId: "new1", name: "P", gender: "female", visualClass: "sighted", affiliation: "" }]);
  });

  it("legacy update_team keeps roster details for kept members", () => {
    const team = { roster: [{ playerId: "a", name: "Kim", gender: "male", visualClass: "B2" }] };
    expect(rosterForLegacyMembers(team, ["a", "z"], ["Kim", "Zed"])).toEqual([
      { playerId: "a", name: "Kim", gender: "male", visualClass: "B2" },
      { playerId: "z", name: "Zed", gender: "", visualClass: "unknown" },
    ]);
    expect(rosterForLegacyMembers({ memberIds: ["a"] }, ["a"], ["Kim"])).toBeNull();
  });
});

describe("submit_lineup planning (M0h)", () => {
  const roster = [
    { playerId: "a", name: "Kim", gender: "male" as const },
    { playerId: "b", name: "Lee", gender: "female" as const },
    { playerId: "c", name: "Park", gender: "male" as const },
    { playerId: "d", name: "Choi", gender: "female" as const },
  ];
  const pending = { status: "pending" };

  it("resolves names, validates and builds a secret line-up", () => {
    const plan = planLineupSubmit(pending, roster, { order: ["Park", "b", "Kim"], substitutes: ["Choi"], captain: "Lee" }, DEFAULT_TEAM_COMPOSITION, 3, 9);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.lineup).toMatchObject({ order: ["c", "b", "a"], names: ["Park", "Lee", "Kim"], captainId: "b", substituteIds: ["d"], submittedAt: 9, submittedBy: "chatbot" });
  });

  it("refuses rule violations, revealed line-ups and started matches", () => {
    const bad = planLineupSubmit(pending, roster, { order: ["Kim", "Park", "Nobody"] }, DEFAULT_TEAM_COMPOSITION, 3, 0);
    expect(bad).toMatchObject({ ok: false, error: "invalid" });
    expect(!bad.ok && issueMessages(bad.issues).join(" ")).toContain("Nobody");
    const single = planLineupSubmit(pending, [...roster, { playerId: "e", name: "Jung", gender: "male" as const }], { order: ["Kim", "Park", "Jung"] }, DEFAULT_TEAM_COMPOSITION, 3, 0);
    expect(!single.ok && single.issues.map(i => i.code)).toEqual(["mixedGenderRequired"]);
    expect(planLineupSubmit({ status: "pending", lineupRevealedAt: 1 }, roster, { order: ["a", "b", "c"] }, DEFAULT_TEAM_COMPOSITION, 3, 0)).toMatchObject({ ok: false, error: "revealed" });
    expect(planLineupSubmit({ status: "in_progress" }, roster, { order: ["a", "b", "c"] }, DEFAULT_TEAM_COMPOSITION, 3, 0)).toMatchObject({ ok: false, error: "notPending" });
  });
});

describe("update_tournament teamComposition (M0h)", () => {
  it("writes valid keys to the rules layer (or a stage)", () => {
    expect(teamCompositionRuleUpdate({}, { rosterMax: 5, substitutionReasons: "any", composition: { visuallyImpaired: 2, sighted: 1 } }, undefined)).toEqual({
      updates: { "rules/teamComposition/rosterMax": 5, "rules/teamComposition/substitutionReasons": "any", "rules/teamComposition/composition": { visuallyImpaired: 2, sighted: 1 } },
    });
    expect(teamCompositionRuleUpdate({ stages: [{ id: "q" }, { id: "f" }] }, { composition: null }, "f")).toEqual({
      updates: { "stages/1/rules/teamComposition/composition": { visuallyImpaired: 0, sighted: 0 } },
    });
  });

  it("rejects unknown keys and invalid values", () => {
    expect(teamCompositionRuleUpdate({}, { foo: 1 }, undefined)).toHaveProperty("error");
    expect(teamCompositionRuleUpdate({}, { substitutionReasons: "x" }, undefined)).toHaveProperty("error");
    expect(teamCompositionRuleUpdate({}, { rosterMin: 2.5 }, undefined)).toHaveProperty("error");
    expect(teamCompositionRuleUpdate({}, { lineupMixedGender: false }, undefined)).toEqual({ updates: { "rules/teamComposition/lineupMixedGender": false } });
    expect(teamCompositionRuleUpdate({ stages: [] }, { rosterMin: 3 }, "zz")).toHaveProperty("error");
  });
});
