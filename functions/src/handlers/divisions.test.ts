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
  const ref = (p = ""): Record<string, unknown> => ({
    key: parts(p).slice(-1)[0] ?? null,
    once: async () => {
      const v = getAt(p);
      return {
        exists: () => v !== undefined && v !== null, val: () => clone(v),
        forEach: (cb: (c: { key: string; val: () => unknown }) => void) => {
          for (const [key, x] of Object.entries((v && typeof v === "object" ? v : {}) as Tree)) cb({ key, val: () => clone(x) });
          return false;
        },
      };
    },
    set: async (v: unknown) => setAt(p, v),
    remove: async () => setAt(p, null),
    update: async (u: Record<string, unknown>) => { for (const [k, v] of Object.entries(u)) setAt(`${p}/${k}`, v); },
    push: (v?: unknown) => { const key = `push${++state.push}`; if (v !== undefined) setAt(`${p}/${key}`, v); return ref(`${p}/${key}`); },
  });
  return { state, getAt, db: { ref } };
});

vi.mock("../db-helpers", () => ({
  db: fake.db,
  asString: (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback),
  asNumber: (v: unknown, fallback = 0) => (typeof v === "number" && !isNaN(v) ? v : fallback),
  asBoolean: (v: unknown, fallback = false) => (typeof v === "boolean" ? v : fallback),
  hashPinPBKDF2: async () => "h",
}));

import { addDivisionTool, removeDivisionTool, setDivisionEntriesTool, updateDivisionTool, listDivisionsTool } from "./divisions";
import { addPlayersBulk } from "./players";
import { generateRoundRobin, generateSchedule } from "./schedule";
import { decideTie, drawRandomTeams, rescheduleMatch } from "./admin-ops";
import { getTournamentRankings } from "./rankings";
import { resolveToolDivision } from "../chatbot-divisions";
import { divisionView, listDivisions } from "../shared/rules/divisions";
import { resolveCompetitionRules } from "../shared/rules/competitionRules";

type Data = Record<string, unknown>;
const tour = () => fake.getAt("tournaments/t") as Data;
const get = async (p: string) => fake.getAt(p) ?? null;

function seedLegacy() {
  fake.state.push = 0;
  fake.state.root = {
    tournaments: { t: { name: "제45회 전국체전", type: "individual", date: "2025-10-18", status: "draft", stages: [{ id: "q", name: "예선", type: "qualifying" }], seeds: [{ position: 1, playerId: "m1" }], rules: { scoring: { individual: { winScore: 11 } } } } },
    tournamentPlayers: { t: { m1: { name: "김남", gender: "male" }, m2: { name: "이남", gender: "male" }, w1: { name: "박여", gender: "female" }, w2: { name: "최여", gender: "female" } } },
    matches: {},
  };
}

describe("division tools (chatbot ↔ admin '부 관리')", () => {
  beforeEach(seedLegacy);

  it("add_division on a legacy tournament converts lazily: settings + all entrants move to the default division", async () => {
    const r = JSON.parse(await addDivisionTool({ tournamentId: "t", name: "여자 개인전", eligibility: { gender: "female" }, defaultDivisionName: "남자 개인전" }));
    expect(r).toMatchObject({ success: true, converted: true });
    const t = tour();
    expect(t.stages).toBeUndefined();
    expect(t.seeds).toBeUndefined();
    expect(t.rules).toEqual({ scoring: { individual: { winScore: 11 } } });
    const ds = listDivisions(t);
    expect(ds.map(d => d.name)).toEqual(["남자 개인전", "여자 개인전"]);
    expect(ds[0].stageIds).toEqual(["q"]);
    expect(ds[0].entries?.sort()).toEqual(["m1", "m2", "w1", "w2"]);
    expect(JSON.parse(await listDivisionsTool({ tournamentId: "t" })).divisions).toHaveLength(2);
  });

  it("set_division_entries warns on eligibility (male into 여자부) and only writes with allowIneligible", async () => {
    const { divisionId } = JSON.parse(await addDivisionTool({ tournamentId: "t", name: "여자 개인전", eligibility: { gender: "female" } }));
    const warn = JSON.parse(await setDivisionEntriesTool({ tournamentId: "t", divisionId, add: ["박여", "김남"] }));
    expect(warn).toMatchObject({ needsDecision: true, code: "eligibility" });
    expect(warn.warnings[0]).toContain("김남");
    expect(listDivisions(tour()).find(d => d.id === divisionId)!.entries).toEqual([]);
    const ok = JSON.parse(await setDivisionEntriesTool({ tournamentId: "t", divisionId, add: ["박여", "김남"], allowIneligible: true }));
    expect(ok.success).toBe(true);
    // 김남은 기본 부와 여자부 둘 다
    expect(ok.multiDivision.join(" ")).toContain("김남");
    expect(listDivisions(tour()).find(d => d.id === divisionId)!.entries?.sort()).toEqual(["m1", "w1"]);
    expect(JSON.parse(await setDivisionEntriesTool({ tournamentId: "t", divisionId, add: ["없는사람"] })).code).toBe("participant_not_found");
  });

  it("remove_division refuses when the division has matches; update_division moves order", async () => {
    const { divisionId } = JSON.parse(await addDivisionTool({ tournamentId: "t", name: "여자 개인전" }));
    fake.state.root.matches = { t: { x: { divisionId, type: "individual", status: "pending" } } };
    expect(JSON.parse(await removeDivisionTool({ tournamentId: "t", divisionId })).code).toBe("division_has_matches");
    const moved = JSON.parse(await updateDivisionTool({ tournamentId: "t", divisionId, move: "up" }));
    expect(moved.order).toEqual(["여자 개인전", "기본 부"]);
    fake.state.root.matches = { t: {} };
    expect(JSON.parse(await removeDivisionTool({ tournamentId: "t", divisionId })).success).toBe(true);
    expect(listDivisions(tour()).map(d => d.name)).toEqual(["기본 부"]);
  });

  it("add_players_bulk / generate_round_robin / decide_tie are scoped to the division", async () => {
    const { divisionId } = JSON.parse(await addDivisionTool({ tournamentId: "t", name: "여자 개인전" }));
    const added = JSON.parse(await addPlayersBulk([{ name: "정여", gender: "female" }], "t", divisionId));
    expect(added.divisionName).toBe("여자 개인전");
    await setDivisionEntriesTool({ tournamentId: "t", divisionId, add: ["w1", "w2"] });
    const rr = JSON.parse(await generateRoundRobin({ tournamentId: "t", divisionId }));
    expect(rr.error).toBeUndefined();
    const ms = Object.values((fake.getAt("matches/t") ?? {}) as Record<string, Data>);
    expect(ms).toHaveLength(3); // 여자부 3명 풀리그
    expect(ms.every(m => m.divisionId === divisionId)).toBe(true);
    const ids = new Set(ms.flatMap(m => [m.player1Id, m.player2Id]));
    expect([...ids].sort()).toEqual([added.ids[0], "w1", "w2"].sort());
    // 다른 부의 경기가 있어도 이 부는 따로 만든다 (중복 생성 방지는 부 안에서만)
    expect(JSON.parse(await generateRoundRobin({ tournamentId: "t", divisionId: "default" })).error).toBeUndefined();
    // 동률 결정은 그 부의 규칙 층에
    await decideTie({ tournamentId: "t", divisionId, scope: "final_1", ids: ["w1", "w2"], order: ["w2", "w1"] });
    expect(Object.keys((fake.getAt(`tournaments/t/divisions/${divisionId}/rules/tiebreakDecisions`) ?? {}) as Data)).toHaveLength(1);
    expect(fake.getAt("tournaments/t/rules/tiebreakDecisions")).toBeUndefined();
  });
});

describe("chatbot division gate (resolveToolDivision)", () => {
  beforeEach(seedLegacy);

  it("legacy tournaments need no divisionId (and a stray one is dropped)", async () => {
    expect(await resolveToolDivision("define_stage_flow", { tournamentId: "t" }, get)).toEqual({ ok: true, input: { tournamentId: "t" } });
    expect(await resolveToolDivision("define_stage_flow", { tournamentId: "t", divisionId: "x" }, get)).toEqual({ ok: true, input: { tournamentId: "t" } });
    expect(await resolveToolDivision("list_courts", { divisionId: "x" }, get)).toEqual({ ok: true, input: { divisionId: "x" } });
  });

  it("several divisions: asks when ambiguous, accepts a name, infers from stageId and from a single team division", async () => {
    await addDivisionTool({ tournamentId: "t", name: "여자 개인전" });
    await addDivisionTool({ tournamentId: "t", name: "혼성 단체전", kind: "team" });
    const ask = await resolveToolDivision("define_stage_flow", { tournamentId: "t" }, get);
    expect(ask.ok).toBe(false);
    if (!ask.ok) {
      const r = JSON.parse(ask.result);
      expect(r.code).toBe("division_required");
      expect(r.divisions.map((d: Data) => d.name)).toEqual(["기본 부", "여자 개인전", "혼성 단체전"]);
    }
    const byName = await resolveToolDivision("draw_groups", { tournamentId: "t", divisionId: "여자 개인전" }, get);
    expect(byName.ok && byName.input.divisionId).toMatch(/^d/);
    expect(await resolveToolDivision("set_stage_seeds", { tournamentId: "t", stageId: "q" }, get)).toMatchObject({ ok: true, input: { divisionId: "default" } });
    const team = await resolveToolDivision("add_team", { tournamentId: "t", name: "1팀" }, get);
    expect(team.ok && listDivisions(tour()).find(d => d.id === team.input.divisionId)?.name).toBe("혼성 단체전");
    expect(JSON.parse((await resolveToolDivision("get_stage_flow", { tournamentId: "t", divisionId: "청소년부" }, get) as { result: string }).result).code).toBe("division_not_found");
    // 선택 도구는 없으면 대회 전체
    expect(await resolveToolDivision("get_tournament_rankings", { tournamentId: "t" }, get)).toEqual({ ok: true, input: { tournamentId: "t" } });
  });
});

const done = (p1: string, p2: string, winner: string, extra: Data = {}): Data => ({
  type: "individual", status: "completed", player1Id: p1, player2Id: p2, player1Name: p1, player2Name: p2, winnerId: winner,
  sets: [0, 1].map(() => ({ player1Score: winner === p1 ? 11 : 3, player2Score: winner === p1 ? 3 : 11, player1Faults: 0, player2Faults: 0, player1Violations: 0, player2Violations: 0 })),
  ...extra,
});

describe("division review fixes (M1d)", () => {
  beforeEach(seedLegacy);

  it("decide_tie: a decision made before conversion moves to the default division and clear:true removes it", async () => {
    const legacyTour = fake.state.root.tournaments as Record<string, Data>;
    (legacyTour.t.rules as Data).tiebreakDecisions = { "gA__m1_m2": { ids: ["m2", "m1"], scope: "gA" } };
    await addDivisionTool({ tournamentId: "t", name: "여자 개인전" });
    expect(fake.getAt("tournaments/t/rules/tiebreakDecisions")).toBeUndefined();
    expect(resolveCompetitionRules(tour(), { divisionId: "default" }).tiebreakDecisions["gA__m1_m2"]).toBeDefined();
    const r = JSON.parse(await decideTie({ tournamentId: "t", divisionId: "default", scope: "gA", ids: ["m1", "m2"], clear: true }));
    expect(r.success).toBe(true);
    expect(resolveCompetitionRules(tour(), { divisionId: "default" }).tiebreakDecisions["gA__m1_m2"]).toBeUndefined();
  });

  it("decide_tie clear also removes a stale tournament-layer copy of the same decision", async () => {
    await addDivisionTool({ tournamentId: "t", name: "여자 개인전" });
    (tour().rules as Data).tiebreakDecisions = { "gA__m1_m2": { ids: ["m2", "m1"], scope: "gA" } };
    expect(resolveCompetitionRules(tour(), { divisionId: "default" }).tiebreakDecisions["gA__m1_m2"]).toBeDefined();
    await decideTie({ tournamentId: "t", divisionId: "default", scope: "gA", ids: ["m1", "m2"], clear: true });
    expect(resolveCompetitionRules(tour(), { divisionId: "default" }).tiebreakDecisions["gA__m1_m2"]).toBeUndefined();
  });

  it("converting a random team league before the draw keeps its players in the default division (its draw pool)", async () => {
    (fake.state.root.tournaments as Record<string, Data>).t.type = "randomTeamLeague";
    const r = JSON.parse(await addDivisionTool({ tournamentId: "t", name: "혼성 단체 2부", kind: "team" }));
    expect(r.success).toBe(true);
    expect(listDivisions(tour())[0].entries?.sort()).toEqual(["m1", "m2", "w1", "w2"]);
  });

  it("draw_random_teams in a division draws only that division's players and keeps the draw record per division", async () => {
    const { divisionId } = JSON.parse(await addDivisionTool({ tournamentId: "t", name: "혼성 단체", kind: "team" }));
    // 단체 부의 선수 탭에 넣은 선수 = 그 부의 추첨 대상 (부 참가자로 적힌 선수)
    const added = JSON.parse(await addPlayersBulk([{ name: "갑" }, { name: "을" }, { name: "병" }, { name: "정" }], "t", divisionId));
    const r = JSON.parse(await drawRandomTeams({ tournamentId: "t", divisionId, teamSize: 2, seed: "s1" }));
    expect(r.success).toBe(true);
    const teams = Object.values((fake.getAt("teams/t") ?? {}) as Record<string, Data>);
    // 기본 부(개인전)의 m1·m2·w1·w2는 뽑지 않는다
    expect(teams.flatMap(tm => tm.memberIds as string[]).sort()).toEqual([...added.ids].sort());
    expect(fake.getAt("tournaments/t/randomTeamDraw")).toBeUndefined();
    expect((fake.getAt(`tournaments/t/divisions/${divisionId}/randomTeamDraw`) as Data).seed).toBe("s1");
    expect((divisionView(tour(), divisionId) as Data).randomTeamDraw).toBeDefined();
    expect((divisionView(tour(), "default") as Data).randomTeamDraw).toBeUndefined();
  });

  it("generate_schedule with divisionId keeps other divisions' slots, avoids their court time and the player rest", async () => {
    const { divisionId } = JSON.parse(await addDivisionTool({ tournamentId: "t", name: "혼성 단체", kind: "team" }));
    fake.state.root.courts = { c1: { name: "1코트" } };
    fake.state.root.teams = { t: { T1: { id: "T1", name: "1팀", memberIds: ["m1", "w1"] }, T2: { id: "T2", name: "2팀", memberIds: ["m2", "w2"] } } };
    fake.state.root.matches = {
      t: {
        i1: { divisionId: "default", type: "individual", status: "pending", player1Id: "m1", player2Id: "m2", player1Name: "김남", player2Name: "이남", scheduledDate: "2026-12-01", scheduledTime: "10:00", courtId: "c1", courtName: "1코트" },
        tm: { divisionId, type: "team", status: "pending", team1Id: "T1", team2Id: "T2", team1Name: "1팀", team2Name: "2팀" },
      },
    };
    fake.state.root.schedule = { t: { s0: { matchId: "i1", courtId: "c1", scheduledDate: "2026-12-01", scheduledTime: "10:00" } } };
    const r = JSON.parse(await generateSchedule({ tournamentId: "t", divisionId, scheduleDate: "2026-12-01", startTime: "10:00", endTime: "18:00", intervalMinutes: 30 }));
    expect(r.error).toBeUndefined();
    // 개인 경기는 그대로, 단체 경기는 10:30 종료 + 휴식 30분 = 11:00 (팀 명단으로 m1을 같은 사람으로 본다)
    expect(fake.getAt("matches/t/i1/scheduledTime")).toBe("10:00");
    expect(fake.getAt("matches/t/tm/scheduledTime")).toBe("11:00");
    const slots = Object.values((fake.getAt("schedule/t") ?? {}) as Record<string, Data>);
    expect(slots.map(x => x.matchId).sort()).toEqual(["i1", "tm"]);
  });

  it("reschedule_match into a teammate's individual match time is blocked across divisions", async () => {
    const { divisionId } = JSON.parse(await addDivisionTool({ tournamentId: "t", name: "혼성 단체", kind: "team" }));
    fake.state.root.courts = { c1: { name: "1코트" }, c2: { name: "2코트" } };
    fake.state.root.teams = { t: { T1: { id: "T1", name: "1팀", memberIds: ["m1", "w1"] }, T2: { id: "T2", name: "2팀", memberIds: ["m2", "w2"] } } };
    fake.state.root.matches = {
      t: {
        i1: { divisionId: "default", type: "individual", status: "pending", player1Id: "m1", player2Id: "x9", scheduledDate: "2026-12-01", scheduledTime: "10:00", courtId: "c1" },
        tm: { divisionId, type: "team", status: "pending", team1Id: "T1", team2Id: "T2", team1Name: "1팀", team2Name: "2팀" },
      },
    };
    const r = JSON.parse(await rescheduleMatch({ tournamentId: "t", matchId: "tm", date: "2026-12-01", time: "10:00", courtId: "c2" }));
    expect(r.code).toBe("same_time");
    expect(fake.getAt("matches/t/tm/scheduledTime")).toBeUndefined();
  });

  it("get_tournament_rankings is per division: by id or name, all divisions without one, error for an unknown one", async () => {
    const { divisionId } = JSON.parse(await addDivisionTool({ tournamentId: "t", name: "여자 개인전" }));
    fake.state.root.matches = {
      t: {
        a: done("m1", "m2", "m1", { divisionId: "default" }),
        b: done("w1", "w2", "w2", { divisionId }),
      },
    };
    const women = await getTournamentRankings("t", undefined, "여자 개인전");
    expect(women.divisionName).toBe("여자 개인전");
    expect(women.rankings?.map(x => x.name)).toEqual(["w2", "w1"]);
    const byId = await getTournamentRankings("t", undefined, divisionId);
    expect(byId.rankings?.map(x => x.name)).toEqual(["w2", "w1"]);
    const all = await getTournamentRankings("t");
    expect(all.divisions?.map(d => d.divisionName)).toEqual(["기본 부", "여자 개인전"]);
    expect(all.divisions?.[0].rankings?.map(x => x.name)).toEqual(["m1", "m2"]);
    expect((await getTournamentRankings("t", undefined, "시니어부")).error).toBeTruthy();
  });
});
