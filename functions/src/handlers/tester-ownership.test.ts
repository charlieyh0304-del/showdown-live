import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../db-helpers", async () => {
  const { fakeDb } = await import("../testing/fake-db");
  const crypto = await import("crypto");
  return {
    db: fakeDb.db,
    hashPinSHA256: async (pin: string) => crypto.createHash("sha256").update(pin).digest("hex"),
    hashPinPBKDF2: async (pin: string, salt: string) => `${salt}:${crypto.createHash("sha256").update(pin + salt).digest("hex")}`,
    asString: (v: unknown, f = "") => (typeof v === "string" ? v : f),
    asNumber: (v: unknown, f = 0) => (typeof v === "number" && !isNaN(v) ? v : f),
    asBoolean: (v: unknown, f = false) => (typeof v === "boolean" ? v : f),
  };
});

import { fakeDb } from "../testing/fake-db";
import { runAsActor } from "../lib/actor";
import { addCourt, addReferee, bulkAssignReferees, updateCourt, updateReferee } from "./crud";
import { createTournament, deleteTournament, updateTournament } from "./tournaments";
import { setupFullTournament } from "./setup-full";
import { setupRandomTeamLeague } from "./setup-random";
import { removeTournamentIfOverQuota } from "./tester";
import * as crypto from "crypto";
import { listCourts, listReferees } from "./reads";
import { loadScheduleData } from "../lib/schedule-ops";
import { refereeClaims, grantWindowStep, testerGrantDecision } from "../lib/tester-session";
import { parseTestMode } from "../shared/rules/testMode";

type Data = Record<string, unknown>;
const tester = { uid: "u1", tester: true };
const adminActor = { uid: "admin:a", tester: false };

beforeEach(() => fakeDb.reset({
  tournaments: {
    real: { name: "실제", status: "draft" },
    mine: { name: "내 대회", status: "draft", ownerUid: "u1", isTest: true },
  },
  matches: { mine: { m1: { status: "pending" } }, real: { m1: { status: "pending" } } },
  courts: { cReal: { name: "1코트" }, cOther: { name: "1코트", ownerUid: "u2", isTest: true } },
  referees: { rReal: { name: "김심판", pin: "salt:secret" }, rMine: { name: "A심판", ownerUid: "u1", isTest: true } },
}));

describe("handlers stamp ownership from the actor (T1)", () => {
  it("a tester's new tournament gets ownerUid + isTest; an admin's gets ownerUid only; no actor = unchanged", async () => {
    const t1 = JSON.parse(await runAsActor(tester, () => createTournament({ name: "테스트 A" })));
    expect(fakeDb.get(`tournaments/${t1.tournamentId}`)).toMatchObject({ ownerUid: "u1", isTest: true });
    const t2 = JSON.parse(await runAsActor(adminActor, () => createTournament({ name: "관리자 대회" })));
    const a = fakeDb.get(`tournaments/${t2.tournamentId}`) as Data;
    expect(a.ownerUid).toBe("admin:a");
    expect(a.isTest).toBeUndefined();
    const t3 = JSON.parse(await createTournament({ name: "트리거" }));
    expect((fakeDb.get(`tournaments/${t3.tournamentId}`) as Data).ownerUid).toBeUndefined();
  });

  it("same-name check stays within the scope (a tester can reuse a real tournament's name and never learns its id)", async () => {
    const r = JSON.parse(await runAsActor(tester, () => createTournament({ name: "실제" })));
    expect(r.success).toBe(true);
    const dup = JSON.parse(await runAsActor(tester, () => createTournament({ name: "내 대회" })));
    expect(dup.error).toContain("이미 존재");
  });

  it("courts/referees: a tester never reuses someone else's entry with the same name", async () => {
    const r = JSON.parse(await runAsActor(tester, () => addCourt("1코트")));
    expect(r.existing).toBeUndefined();
    expect(fakeDb.get(`courts/${r.courtId}`)).toMatchObject({ name: "1코트", ownerUid: "u1", isTest: true });
    const again = JSON.parse(await runAsActor(tester, () => addCourt("1코트")));
    expect(again).toMatchObject({ existing: true, courtId: r.courtId });
    const ref = JSON.parse(await runAsActor(tester, () => addReferee("김심판")));
    expect(ref.existing).toBeUndefined();
    expect(fakeDb.get(`referees/${ref.refereeId}`)).toMatchObject({ ownerUid: "u1", isTest: true });
    // 관리자는 지금처럼 실제 명부의 같은 이름을 재사용
    expect(JSON.parse(await runAsActor(adminActor, () => addCourt("1코트")))).toMatchObject({ existing: true, courtId: "cReal" });
  });

  it("chatbot lists show a tester only their own courts/referees and never PIN hashes", async () => {
    const courts = JSON.parse(await runAsActor(tester, () => listCourts())) as Data[];
    expect(courts).toEqual([]);
    const refs = JSON.parse(await runAsActor(tester, () => listReferees())) as Data[];
    expect(refs.map(r => r.id)).toEqual(["rMine"]);
    const all = JSON.parse(await listReferees()) as Data[];
    expect(all.map(r => r.id).sort()).toEqual(["rMine", "rReal"]);
    expect(JSON.stringify(all)).not.toContain("secret");
    expect(all.find(r => r.id === "rReal")?.hasPin).toBe(true);
  });

  it("scheduling and referee assignment use only the tournament's own registry scope", async () => {
    const get = async (p: string) => fakeDb.get(p) ?? null;
    expect(Object.keys((await loadScheduleData("mine", get)).courts)).toEqual([]);
    expect(Object.keys((await loadScheduleData("real", get)).courts)).toEqual(["cReal"]);
    await bulkAssignReferees("mine");
    expect((fakeDb.get("matches/mine/m1") as Data).refereeId).toBe("rMine");
    await bulkAssignReferees("real");
    expect((fakeDb.get("matches/real/m1") as Data).refereeId).toBe("rReal");
  });
});

describe("tester writes through the chatbot (Admin SDK skips DB rules)", () => {
  const sha = (pin: string) => crypto.createHash("sha256").update(pin).digest("hex");
  const withExtra = (extra: Data) => fakeDb.reset({ ...(fakeDb.get("") as Data), ...extra });

  it("a tester deletes their own tournament without a PIN, and the admin PIN is never read or compared", async () => {
    withExtra({
      config: { adminPin: sha("9999") },
      admins: { a: { pinHash: "salt:x" } },
      lineups: { mine: { m1: { team1: {} } } }, auditLog: { mine: { x: 1 } }, advancementConflicts: { mine: { x: 1 } },
    });
    const paths: string[] = [];
    const orig = fakeDb.db.ref;
    const spy = vi.spyOn(fakeDb.db, "ref").mockImplementation((p?: string) => { paths.push(p ?? ""); return orig(p); });
    try {
      const r = JSON.parse(await runAsActor(tester, () => deleteTournament("mine", "1234")));
      expect(r.success).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(paths.filter(p => p.startsWith("admins") || p.startsWith("config") || p.startsWith("auth/rateLimits"))).toEqual([]);
    for (const root of ["tournaments", "matches", "lineups", "auditLog", "advancementConflicts"]) expect(fakeDb.get(`${root}/mine`)).toBeUndefined();
  });

  it("a tester cannot delete someone else's or a real tournament, even with the right PIN", async () => {
    withExtra({ config: { adminPin: sha("9999") } });
    expect(JSON.parse(await runAsActor(tester, () => deleteTournament("real", "9999"))).code).toBe("tester_not_owner");
    expect(fakeDb.get("tournaments/real")).toBeDefined();
  });

  it("admins still need the PIN; an admin delete removes every child node but keeps the audit log", async () => {
    withExtra({
      config: { adminPin: sha("9999") },
      lineups: { real: { m1: { team1: {} } } }, tournamentReferees: { real: { r: true } }, notifications: { real: { n: 1 } }, auditLog: { real: { x: 1 } },
    });
    expect(JSON.parse(await runAsActor(adminActor, () => deleteTournament("real", "0000"))).error).toContain("PIN");
    expect(JSON.parse(await runAsActor(adminActor, () => deleteTournament("real", "9999"))).success).toBe(true);
    for (const root of ["tournaments", "matches", "lineups", "tournamentReferees", "notifications"]) expect(fakeDb.get(`${root}/real`)).toBeUndefined();
    expect(fakeDb.get("auditLog/real")).toEqual({ x: 1 });
  });

  it("update handlers never let a tester change ownerUid/isTest; admins are unchanged", async () => {
    withExtra({ courts: { cMine: { name: "A", ownerUid: "u1", isTest: true } } });
    await runAsActor(tester, () => updateTournament({ tournamentId: "mine", name: "새 이름", isTest: false, ownerUid: "u2", "isTest/x": 1 }));
    expect(fakeDb.get("tournaments/mine")).toMatchObject({ name: "새 이름", ownerUid: "u1", isTest: true });
    await runAsActor(tester, () => updateCourt("cMine", { name: "B", isTest: false, ownerUid: "u2" }));
    expect(fakeDb.get("courts/cMine")).toMatchObject({ name: "B", ownerUid: "u1", isTest: true });
    await runAsActor(tester, () => updateReferee("rMine", { name: "B심판", isTest: false, ownerUid: "u2" }));
    expect(fakeDb.get("referees/rMine")).toMatchObject({ name: "B심판", ownerUid: "u1", isTest: true });
    await runAsActor(adminActor, () => updateCourt("cMine", { isTest: false }));
    expect((fakeDb.get("courts/cMine") as Data).isTest).toBe(false);
  });

  it("setup_full_tournament and setup_random_team_league stamp the owner and check names only in the caller's scope", async () => {
    const players = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `선수${i + 1}` }));
    const runs: Array<(name: string) => Promise<string>> = [
      (name) => setupFullTournament({ name, type: "individual", players: players(4), groupCount: 1 }),
      (name) => setupRandomTeamLeague({ name, players: players(6), teamSize: 3 }),
    ];
    for (const run of runs) {
      fakeDb.reset({ tournaments: { real: { name: "실제", status: "draft" }, mine: { name: "내 대회", status: "draft", ownerUid: "u1", isTest: true } } });
      // 실제 대회와 같은 이름이어도 테스터 대회는 새로 만든다(실제 대회 ID를 알려 주지 않는다)
      const t = JSON.parse(await runAsActor(tester, () => run("실제")));
      expect(t.error).toBeUndefined();
      const tid = t.tournamentId as string;
      expect(fakeDb.get(`tournaments/${tid}`)).toMatchObject({ name: "실제", ownerUid: "u1", isTest: true });
      // 같은 범위(자기 대회) 안의 같은 이름은 거절
      expect(JSON.parse(await runAsActor(tester, () => run("내 대회"))).error).toContain("이미 존재");
      const a = JSON.parse(await runAsActor(adminActor, () => run(`관리자-${tid}`)));
      const at = fakeDb.get(`tournaments/${a.tournamentId}`) as Data;
      expect(at.ownerUid).toBe("admin:a");
      expect(at.isTest).toBeUndefined();
      expect(JSON.parse(await runAsActor(adminActor, () => run("실제"))).error).toContain("이미 존재");
      // 관리자 범위(실제 대회)에서는 테스터 대회 이름과 겹쳐도 된다
      expect(JSON.parse(await runAsActor(adminActor, () => run("내 대회"))).error).toBeUndefined();
    }
  });
});

describe("enforceTesterQuota (trigger body)", () => {
  const seedQuota = (extra: Data) => fakeDb.reset({
    config: { testMode: { enabled: true, maxTournamentsPerTester: 2 } },
    tournaments: {
      real: { name: "실제", status: "draft" },
      t1: { name: "1", status: "draft", ownerUid: "u1", isTest: true, createdAt: 10 },
      t2: { name: "2", status: "draft", ownerUid: "u1", isTest: true, createdAt: 20 },
      o1: { name: "남", status: "draft", ownerUid: "u2", isTest: true, createdAt: 5 },
      ...extra,
    },
    matches: { t3: { m1: { status: "pending" } } },
  });

  it("removes the new tournament (and its children) when the owner is over the limit, whatever its createdAt", async () => {
    for (const createdAt of [30, 0, -1]) {
      const t3 = { name: "3", status: "draft", ownerUid: "u1", isTest: true, createdAt };
      seedQuota({ t3 });
      expect(await removeTournamentIfOverQuota("t3", t3)).toBe(true);
      expect(fakeDb.get("tournaments/t3")).toBeUndefined();
      expect(fakeDb.get("matches/t3")).toBeUndefined();
      expect(Object.keys(fakeDb.get("tournaments") as Data).sort()).toEqual(["o1", "real", "t1", "t2"]);
    }
  });

  it("keeps it within the limit, ignores real tournaments, and treats test mode off as limit 0", async () => {
    seedQuota({});
    expect(await removeTournamentIfOverQuota("t2", fakeDb.get("tournaments/t2") as Data)).toBe(false);
    expect(await removeTournamentIfOverQuota("real", fakeDb.get("tournaments/real") as Data)).toBe(false);
    fakeDb.reset({ tournaments: { t1: { name: "1", status: "draft", ownerUid: "u1", isTest: true } } });
    expect(await removeTournamentIfOverQuota("t1", fakeDb.get("tournaments/t1") as Data)).toBe(true);
  });
});

describe("tester session (pure)", () => {
  const on = parseTestMode({ enabled: true });
  const off = parseTestMode(null);

  it("grants only while test mode is on, only to anonymous users, and is idempotent", () => {
    expect(testerGrantDecision({ testMode: on, uid: "u", provider: "anonymous", role: undefined })).toEqual({ ok: true, alreadyTester: false });
    expect(testerGrantDecision({ testMode: on, uid: "u", provider: "anonymous", role: "tester" })).toEqual({ ok: true, alreadyTester: true });
    expect(testerGrantDecision({ testMode: off, uid: "u", provider: "anonymous", role: undefined })).toMatchObject({ ok: false, code: "test_mode_off", status: 403 });
    expect(testerGrantDecision({ testMode: off, uid: "u", provider: "anonymous", role: "tester" })).toMatchObject({ ok: false, code: "test_mode_off" });
    expect(testerGrantDecision({ testMode: on, uid: "admin:a", provider: "custom", role: "admin" })).toMatchObject({ ok: false, code: "not_anonymous" });
    expect(testerGrantDecision({ testMode: on, uid: "referee:r", provider: "custom", role: "referee" })).toMatchObject({ ok: false, code: "not_anonymous" });
    expect(testerGrantDecision({ testMode: on, uid: "x", provider: "password", role: undefined })).toMatchObject({ ok: false, code: "not_anonymous" });
    expect(testerGrantDecision({ testMode: on, uid: null, provider: undefined, role: undefined })).toMatchObject({ ok: false, code: "unauthenticated" });
  });

  it("rate-limits new tester grants per IP window", () => {
    let st = null as null | { count: number; windowStart: number };
    for (let i = 0; i < 3; i++) {
      const s = grantWindowStep(st, 1000 + i, 3, 60_000);
      expect(s.allowed).toBe(true);
      if (s.allowed) st = s.next;
    }
    expect(grantWindowStep(st, 2000, 3, 60_000)).toMatchObject({ allowed: false });
    expect(grantWindowStep(st, 1000 + 60_000, 3, 60_000)).toEqual({ allowed: true, next: { count: 1, windowStart: 61_000 } });
  });

  it("referees created by testers get a scoped testReferee claim, and cannot log in after the test", () => {
    expect(refereeClaims({}, "r1", true)).toEqual({ ok: true, claims: { role: "referee", refereeId: "r1" } });
    expect(refereeClaims({ isTest: true, ownerUid: "u1" }, "r2", true)).toEqual({ ok: true, claims: { role: "testReferee", refereeId: "r2", ownerUid: "u1" } });
    expect(refereeClaims({ isTest: true, ownerUid: "u1" }, "r2", false).ok).toBe(false);
    expect(refereeClaims({ isTest: true }, "r2", true).ok).toBe(false);
  });
});
