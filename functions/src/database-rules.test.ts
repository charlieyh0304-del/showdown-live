import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RulesDb, type Auth } from "./testing/rules-eval";

// T1 공개 테스트 모드: database.rules.json을 메모리 평가기(testing/rules-eval.ts)로 확인한다.
// (에뮬레이터 없이 도는 테스트. 배포 전에는 에뮬레이터 규칙 테스트도 권장)
const rules = JSON.parse(readFileSync(join(__dirname, "../../database.rules.json"), "utf8")).rules;

const admin: Auth = { uid: "admin:a1", token: { role: "admin", adminId: "a1" } };
const testerA: Auth = { uid: "anonA", token: { role: "tester", firebase: { sign_in_provider: "anonymous" } } };
const testerB: Auth = { uid: "anonB", token: { role: "tester" } };
const anon: Auth = { uid: "anonC", token: { firebase: { sign_in_provider: "anonymous" } } };
const referee: Auth = { uid: "referee:r1", token: { role: "referee", refereeId: "r1" } };
const testRefA: Auth = { uid: "referee:tr", token: { role: "testReferee", refereeId: "tr", ownerUid: "anonA" } };

const tour = (extra: Record<string, unknown> = {}) => ({ name: "대회", status: "draft", createdAt: 1, ...extra });

function seed(testOn: boolean) {
  return {
    config: { adminExists: true, adminPin: "salt:hash-long-enough", ...(testOn ? { testMode: { enabled: true, chatbotDailyLimit: 5, maxTournamentsPerTester: 2 } } : {}) },
    tournaments: {
      real: tour(),
      a1: tour({ ownerUid: "anonA", isTest: true }),
      b1: tour({ ownerUid: "anonB", isTest: true }),
    },
    matches: {
      real: { m1: { tournamentId: "real", status: "pending" } },
      a1: { m1: { tournamentId: "a1", status: "pending" } },
      b1: { m1: { tournamentId: "b1", status: "pending" } },
    },
    courts: { c_real: { name: "1코트" }, c_a: { name: "A코트", ownerUid: "anonA", isTest: true } },
    referees: { r_real: { name: "심판", pin: "x" }, r_a: { name: "A심판", ownerUid: "anonA", isTest: true } },
    auditLog: { a1: { x: { at: 1 } }, b1: { x: { at: 1 } } },
  };
}

let on: RulesDb;
let off: RulesDb;
beforeEach(() => {
  on = new RulesDb(rules, seed(true));
  off = new RulesDb(rules, seed(false));
});

describe("config/testMode switch", () => {
  it("everyone can read it, no client (not even an admin) can write it", () => {
    expect(on.canRead("config/testMode", null)).toBe(true);
    expect(on.canRead("config/testMode", anon)).toBe(true);
    expect(off.set("config/testMode", { enabled: true }, admin)).toBe(false);
    expect(off.set("config/testMode/enabled", true, testerA)).toBe(false);
    expect(on.set("config/testMode/enabled", false, admin)).toBe(false);
  });
});

describe("admin bootstrap is locked during the public test", () => {
  const empty = (testOn: boolean) => new RulesDb(rules, testOn ? { config: { testMode: { enabled: true } } } : {});
  it("without test mode, the first visitor can still set the admin PIN (unchanged)", () => {
    expect(empty(false).set("config/adminPin", "salt:0123456789", anon)).toBe(true);
    expect(empty(false).set("admins/x", { name: "n", pin: "salt:0123456789" }, anon)).toBe(true);
  });
  it("with test mode on, nobody but an admin can set the PIN, adminExists or add an admin", () => {
    for (const who of [anon, testerA]) {
      expect(empty(true).set("config/adminPin", "salt:0123456789", who)).toBe(false);
      expect(empty(true).set("config/adminExists", true, who)).toBe(false);
      expect(empty(true).set("admins/x", { name: "n", pin: "salt:0123456789" }, who)).toBe(false);
    }
    expect(on.set("config/adminPin", "salt:0123456789x", testerA)).toBe(false);
    expect(on.canRead("config/adminPin", testerA)).toBe(false);
    expect(on.canRead("admins", testerA)).toBe(false);
  });
  it("a leftover tester claim cannot bootstrap even after the switch is off", () => {
    expect(empty(false).set("config/adminPin", "salt:0123456789", testerA)).toBe(false);
  });
});

describe("tournaments ownership", () => {
  it("a tester creates a tournament only with ownerUid = self and isTest", () => {
    expect(on.set("tournaments/new1", tour({ ownerUid: "anonA", isTest: true }), testerA)).toBe(true);
    expect(on.set("tournaments/new2", tour({ ownerUid: "anonB", isTest: true }), testerA)).toBe(false);
    expect(on.set("tournaments/new3", tour({ ownerUid: "anonA" }), testerA)).toBe(false);
    expect(on.set("tournaments/new4", tour(), testerA)).toBe(false);
  });
  it("a tester edits and deletes only their own, and cannot give it away or unmark it", () => {
    expect(on.set("tournaments/a1/name", "새 이름", testerA)).toBe(true);
    expect(on.set("tournaments/b1/name", "가로채기", testerA)).toBe(false);
    expect(on.set("tournaments/real/name", "가로채기", testerA)).toBe(false);
    expect(on.set("tournaments/a1/ownerUid", "anonB", testerA)).toBe(false);
    expect(on.set("tournaments/a1/isTest", false, testerA)).toBe(false);
    expect(on.set("tournaments/b1/ownerUid", "anonA", testerA)).toBe(false);
    expect(on.set("tournaments/real", null, testerA)).toBe(false);
    expect(on.set("tournaments/b1", null, testerA)).toBe(false);
  });
  it("deleting own tournament with its child nodes in one multi-path update works (client deleteTournament)", () => {
    const upd: Record<string, null> = {};
    for (const p of ["tournaments", "matches", "teams", "schedule", "tournamentPlayers", "tournamentReferees", "notifications"]) upd[`${p}/a1`] = null;
    expect(on.update(upd, testerA)).toBe(true);
    expect(on.update({ "tournaments/b1": null, "matches/b1": null }, testerA)).toBe(false);
  });
  it("creating a tournament and its matches in one update works; squatting children of a foreign id does not", () => {
    expect(on.update({ "tournaments/n1": tour({ ownerUid: "anonA", isTest: true }), "matches/n1/m1": { tournamentId: "n1", status: "pending" } }, testerA)).toBe(true);
    expect(on.set("matches/ghost/m1", { tournamentId: "ghost", status: "pending" }, testerA)).toBe(false);
  });
  it("a tester cannot reuse the id of a deleted tournament whose child data is left over", () => {
    on.data = { ...(on.data as Record<string, unknown>), auditLog: { gone: { x: { at: 1 } } }, lineups: { gone2: { m1: { team1: {} } } }, advancementConflicts: { gone3: { x: 1 } }, playerPrivate: { gone4: { p: { birthYear: 2000 } } } };
    for (const id of ["gone", "gone2", "gone3", "gone4"]) {
      expect(on.set(`tournaments/${id}`, tour({ ownerUid: "anonA", isTest: true }), testerA)).toBe(false);
    }
    expect(on.set("tournaments/fresh", tour({ ownerUid: "anonA", isTest: true }), testerA)).toBe(true);
    // 관리자는 그대로
    expect(on.set("tournaments/gone", tour(), admin)).toBe(true);
  });
  it("turning the switch off removes tester write access immediately", () => {
    expect(off.set("tournaments/a1/name", "x", testerA)).toBe(false);
    expect(off.set("tournaments/n9", tour({ ownerUid: "anonA", isTest: true }), testerA)).toBe(false);
    expect(off.set("matches/a1/m1/status", "completed", testerA)).toBe(false);
  });
  it("plain anonymous users still cannot write; admins keep full access; spectators still read everything public", () => {
    expect(on.set("tournaments/a1/name", "x", anon)).toBe(false);
    expect(on.set("tournaments/a1/name", "관리자", admin)).toBe(true);
    expect(on.set("tournaments/real", null, admin)).toBe(true);
    expect(on.canRead("tournaments", null)).toBe(true);
    expect(on.canRead("matches/a1", null)).toBe(true);
  });
});

describe("per-tournament child nodes", () => {
  const nodes: Array<[string, unknown]> = [
    ["matches/{t}/m2", { tournamentId: "x", status: "pending" }],
    ["tournamentPlayers/{t}/p1", { name: "P" }],
    ["tournamentReferees/{t}/r1", { assignedMatchIds: ["m1"] }],
    ["teams/{t}/tm1", { name: "T" }],
    ["schedule/{t}/s1", { matchId: "m1", scheduledTime: "10:00" }],
    ["notifications/{t}/n1", { message: "x" }],
    ["playerPrivate/{t}/p1/birthYear", 1990],
    ["advancementConflicts/{t}/m1", { x: 1 }],
    ["lineups/{t}/m1/team1", { order: ["a"], submittedAt: 1 }],
  ];
  it.each(nodes)("%s: owner yes, other tester no, test off no", (pattern, value) => {
    expect(on.set(pattern.replace("{t}", "a1"), value, testerA)).toBe(true);
    expect(on.set(pattern.replace("{t}", "b1"), value, testerA)).toBe(false);
    expect(on.set(pattern.replace("{t}", "real"), value, testerA)).toBe(false);
    expect(off.set(pattern.replace("{t}", "a1"), value, testerA)).toBe(false);
  });
  it("admin-only reads open to the owner only (audit log, private data, conflicts, lineups)", () => {
    for (const p of ["auditLog/a1", "playerPrivate/a1", "advancementConflicts/a1", "lineups/a1/m1"]) {
      expect(on.canRead(p, testerA)).toBe(true);
      expect(on.canRead(p.replace("a1", "b1"), testerA)).toBe(false);
      expect(off.canRead(p, testerA)).toBe(false);
    }
    expect(on.canRead("auditLog/a1", admin)).toBe(true);
    expect(on.set("auditLog/a1/y", { at: 2 }, testerA)).toBe(false);
  });
});

describe("global registries", () => {
  it("the global player registry stays admin-only", () => {
    expect(on.set("players/p1", { name: "P" }, testerA)).toBe(false);
    expect(on.set("players/p1", { name: "P" }, admin)).toBe(true);
    expect(on.canRead("players", null)).toBe(true);
  });
  it("courts/referees: testers create and manage only their own (marked isTest)", () => {
    for (const root of ["courts", "referees"]) {
      expect(on.set(`${root}/new`, { name: "x", ownerUid: "anonA", isTest: true }, testerA)).toBe(true);
      expect(on.set(`${root}/new2`, { name: "x" }, testerA)).toBe(false);
      expect(on.set(`${root}/new3`, { name: "x", ownerUid: "anonB", isTest: true }, testerA)).toBe(false);
      expect(off.set(`${root}/new4`, { name: "x", ownerUid: "anonA", isTest: true }, testerA)).toBe(false);
    }
    expect(on.set("courts/c_a/name", "A코트2", testerA)).toBe(true);
    expect(on.set("courts/c_a", null, testerA)).toBe(true);
    expect(on.set("courts/c_real/name", "가로채기", testerA)).toBe(false);
    expect(on.set("courts/c_real", null, testerA)).toBe(false);
    expect(on.set("courts/c_a/name", "x", testerB)).toBe(false);
    // 다른 사람의 심판 PIN은 바꿀 수 없다
    expect(on.set("referees/r_real/pin", "salt:hash", testerA)).toBe(false);
    expect(on.set("referees/r_a/pin", "salt:hash", testerA)).toBe(true);
    expect(on.set("referees/r_a/ownerUid", "anonB", testerA)).toBe(false);
  });
  it("sample names and other config stay closed to testers", () => {
    expect(on.set("config/sampleNames", { players: ["a"] }, testerA)).toBe(false);
  });
});

describe("referees of tester tournaments (testReferee claim)", () => {
  it("can score only the owner's test tournaments, and only while test mode is on", () => {
    expect(on.set("matches/a1/m1/status", "in_progress", testRefA)).toBe(true);
    expect(on.set("matches/b1/m1/status", "in_progress", testRefA)).toBe(false);
    expect(on.set("matches/real/m1/status", "in_progress", testRefA)).toBe(false);
    expect(off.set("matches/a1/m1/status", "in_progress", testRefA)).toBe(false);
  });
  it("cannot write a real tournament even if it carries an ownerUid of an admin", () => {
    const db = new RulesDb(rules, { ...seed(true), tournaments: { adm: tour({ ownerUid: "anonA" }) }, matches: { adm: { m1: { tournamentId: "adm", status: "pending" } } } });
    expect(db.set("matches/adm/m1/status", "in_progress", testRefA)).toBe(false);
  });
  it("normal referees are unchanged", () => {
    expect(on.set("matches/real/m1/status", "in_progress", referee)).toBe(true);
  });
});

describe("server-only nodes", () => {
  it("chatbot usage and tester grant rate limits are closed to clients", () => {
    expect(rules.chatbotUsage).toEqual({ ".read": false, ".write": false });
    expect(rules.auth.testerRateLimits).toEqual({ ".read": false, ".write": false });
    expect(on.set("chatbotUsage/2026-12-01/users/anonA", 0, testerA)).toBe(false);
    expect(on.canRead("chatbotUsage", admin)).toBe(false);
  });
  it("rule library (rulebook interpretations, M-AI1) is server-only: no admin or tester read/write", () => {
    expect(rules.ruleLibrary).toEqual({ ".read": false, ".write": false });
    for (const who of [admin, testerA, anon]) {
      expect(on.canRead("ruleLibrary/interpretations", who)).toBe(false);
      expect(on.canRead("ruleLibrary/pending/p1", who)).toBe(false);
      expect(on.set("ruleLibrary/interpretations/x", { draft: {} }, who)).toBe(false);
      expect(on.set("ruleLibrary/pending/p1", { uid: "anonA" }, who)).toBe(false);
    }
  });
  it("tournaments are indexed by ownerUid (quota trigger query)", () => {
    expect(rules.tournaments[".indexOn"]).toEqual(["ownerUid", "isTest"]);
  });
});
