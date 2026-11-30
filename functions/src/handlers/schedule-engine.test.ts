import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../db-helpers", async () => ({ db: (await import("../testing/fake-db")).fakeDb.db, asString: (v: unknown, d = "") => (typeof v === "string" ? v : d), asNumber: (v: unknown, d = 0) => (typeof v === "number" ? v : d) }));

import { fakeDb } from "../testing/fake-db";
import { generateSchedule, shiftSchedule, moveMatchesToCourt } from "./schedule";
import { explainScheduleTool, pinMatch, recomputeSchedule, setScheduleConfig, swapMatches } from "./schedule-engine";
import { configFromInput, generatePreview, loadScheduleData, planGenerate } from "../lib/schedule-ops";

type Data = Record<string, unknown>;
const J = (s: string) => JSON.parse(s) as Data;
const m = (a: string, b: string, extra: Data = {}): Data => ({ tournamentId: "t", type: "individual", status: "pending", round: 1, player1Id: a, player2Id: b, player1Name: a, player2Name: b, ...extra });
const at = (id: string) => `${fakeDb.get(`matches/t/${id}/scheduledDate`)} ${fakeDb.get(`matches/t/${id}/scheduledTime`)} ${fakeDb.get(`matches/t/${id}/courtId`)}`;

function seed(matches: Record<string, Data>, tour: Data = {}) {
  fakeDb.reset({
    tournaments: { t: { name: "T", status: "in_progress", type: "individual", ...tour } },
    courts: { c1: { name: "1번 테이블" }, c2: { name: "2번 테이블" } },
    matches: { t: matches },
  });
}

describe("generate_schedule (engine)", () => {
  beforeEach(() => seed({
    a: m("A", "B"), b: m("A", "C"), c: m("D", "E"),
    p: m("F", "G", { scheduledDate: "2026-12-01", scheduledTime: "09:00", courtId: "c1", schedulePinned: true }),
  }));

  it("keeps pins, measures rest end→start, writes match fields and slots together, explains", async () => {
    const r = J(await generateSchedule({ tournamentId: "t", days: [{ date: "2026-12-01", start: "09:00", end: "12:00" }], intervalMinutes: 30 }));
    expect(r.success).toBe(true);
    expect(at("p")).toBe("2026-12-01 09:00 c1");
    expect(at("a")).toBe("2026-12-01 09:00 c2");
    // A: 09:00~09:30 + 30분 휴식 → 10:00
    expect(fakeDb.get("matches/t/b/scheduledTime")).toBe("10:00");
    const slots = Object.values(fakeDb.get("schedule/t") as Record<string, Data>);
    expect(slots.map(s => s.matchId).sort()).toEqual(["a", "b", "c"]);
    expect(String(r.scheduleDetail)).toContain("휴식");
  });

  it("never spills beyond the configured days: unplaceable matches are reported with reasons", async () => {
    const r = J(await generateSchedule({ tournamentId: "t", days: [{ date: "2026-12-01", start: "09:00", end: "09:30" }], intervalMinutes: 30 }));
    expect((r.unscheduled as Data[]).map(u => u.matchId).sort()).toEqual(["b", "c"]);
    expect(String((r.unscheduled as Data[])[0].reason)).toContain("마지막 날짜");
    expect(fakeDb.get("matches/t/b/scheduledDate")).toBeUndefined();
  });

  it("legacy inputs build consecutive days from scheduleDate", async () => {
    const d = await loadScheduleData("t", async p => fakeDb.get(p) ?? null);
    const cfg = configFromInput(d, { scheduleDate: "2026-12-01", startTime: "10:00", endTime: "18:00", breakStart: "12:00", breakEnd: "13:00", dayCount: 2 }, "2026-11-30");
    expect(cfg.days.map(x => [x.date, x.start, x.end, x.breaks.length])).toEqual([["2026-12-01", 600, 1080, 1], ["2026-12-02", 600, 1080, 1]]);
  });

  it("a stray startTime only overrides the saved days' times (tables, windows, lunch kept) and says so", async () => {
    seed({ a: m("A", "B") }, { scheduleConfig: { days: [
      { date: "2026-12-01", start: "09:00", end: "18:00", breaks: [{ start: "12:00", end: "13:00" }], courtIds: ["c1"], courtWindows: { c1: { start: "10:00", end: "17:00" } } },
      { date: "2026-12-02", start: "09:30", end: "16:00", courtIds: ["c2"] },
    ] } });
    const d = await loadScheduleData("t", async p => fakeDb.get(p) ?? null);
    const notes: string[] = [];
    const cfg = configFromInput(d, { startTime: "08:30" }, "2026-11-30", notes);
    expect(cfg.days.map(x => [x.date, x.start, x.end, x.breaks.length, x.courtIds])).toEqual([["2026-12-01", 510, 1080, 1, ["c1"]], ["2026-12-02", 510, 960, 0, ["c2"]]]);
    expect(cfg.days[0].courtWindows.c1).toEqual({ start: 600, end: 1020 });
    expect(notes.join(" ")).toContain("저장된 일정 설정");
    // 아무 입력도 없으면 저장된 설정 그대로, 알림 없음
    const quiet: string[] = [];
    expect(configFromInput(d, {}, "2026-11-30", quiet).days.map(x => x.start)).toEqual([540, 570]);
    expect(quiet).toEqual([]);
  });

  it("without saved days, placed dates are merged into the tournament dates (same as the admin tab)", async () => {
    seed({ a: m("A", "B", { scheduledDate: "2026-12-02", scheduledTime: "10:00", courtId: "c1" }), b: m("C", "D") }, { date: "2026-12-01" });
    const d = await loadScheduleData("t", async p => fakeDb.get(p) ?? null);
    expect(configFromInput(d, {}, "2026-11-30").days.map(x => x.date)).toEqual(["2026-12-01", "2026-12-02"]);
  });

  it("a full regenerate preview says when existing placements will be cleared", async () => {
    seed({ a: m("A", "B", { scheduledDate: "2026-12-02", scheduledTime: "10:00", courtId: "c1" }) }, { date: "2026-12-01" });
    const d = await loadScheduleData("t", async p => fakeDb.get(p) ?? null);
    const g = planGenerate(d, { days: [{ date: "2026-12-01", start: "09:00", end: "09:10" }] }, "2026-11-30", Date.UTC(2026, 10, 30));
    if ("error" in g) throw new Error(g.error);
    expect(generatePreview(g)).toContain("지워집니다");
  });

  it("mid-tournament generate does not place matches in time already past", async () => {
    seed({ a: m("A", "B") }, { scheduleConfig: { days: [{ date: "2026-12-01", start: "09:00", end: "18:00" }] } });
    const d = await loadScheduleData("t", async p => fakeDb.get(p) ?? null);
    const g = planGenerate(d, { now: "2026-12-01 15:02" }, "2026-12-01");
    if ("error" in g) throw new Error(g.error);
    expect(g.plan.assignments[0]).toMatchObject({ date: "2026-12-01", start: 905 });
    expect(g.notes.join(" ")).toContain("진행 중");
  });
});

describe("bulk shift, swap, pin, recompute, explain, config", () => {
  beforeEach(() => seed({
    a: m("A", "B", { scheduledDate: "2026-12-01", scheduledTime: "13:00", courtId: "c2" }),
    b: m("C", "D", { scheduledDate: "2026-12-01", scheduledTime: "14:00", courtId: "c2" }),
    c: m("E", "F", { scheduledDate: "2026-12-01", scheduledTime: "14:30", courtId: "c2", status: "in_progress" }),
    d: m("A", "G", { scheduledDate: "2026-12-01", scheduledTime: "14:00", courtId: "c1" }),
  }));

  it("shift: table 2 after 14:00 by 20 minutes, started matches stay", async () => {
    const r = J(await shiftSchedule({ tournamentId: "t", shiftMinutes: 20, courtId: "c2", afterTime: "14:00" }));
    expect(r.count).toBe(1);
    expect(at("b")).toBe("2026-12-01 14:20 c2");
    expect(at("c")).toBe("2026-12-01 14:30 c2");
    expect(at("a")).toBe("2026-12-01 13:00 c2");
    expect(String((r.notes as string[])[0])).toContain("1개는 옮기지 않습니다");
    expect(Object.values(fakeDb.get("schedule/t") as Record<string, Data>)).toEqual([expect.objectContaining({ matchId: "b", scheduledTime: "14:20" })]);
  });

  it("shift that creates a same-time clash is refused", async () => {
    const r = J(await shiftSchedule({ tournamentId: "t", shiftMinutes: 60, matchIds: ["a"] }));
    expect(r.code).toBe("same_time");
    expect(at("a")).toBe("2026-12-01 13:00 c2");
  });

  it("swap exchanges placements; pin marks the match", async () => {
    expect(J(await swapMatches({ tournamentId: "t", matchId: "a", otherMatchId: "d" })).success).toBe(true);
    expect(at("a")).toBe("2026-12-01 14:00 c1");
    expect(at("d")).toBe("2026-12-01 13:00 c2");
    // a(14:00, A)와 d(14:00, A)를 같은 시각으로 → 막는다
    seed({ a: m("A", "B", { scheduledDate: "2026-12-01", scheduledTime: "13:00", courtId: "c2" }), x: m("C", "D", { scheduledDate: "2026-12-01", scheduledTime: "14:00", courtId: "c2" }), d: m("A", "G", { scheduledDate: "2026-12-01", scheduledTime: "14:00", courtId: "c1" }) });
    expect(J(await swapMatches({ tournamentId: "t", matchId: "a", otherMatchId: "x" })).code).toBe("same_time");
    expect(J(await pinMatch({ tournamentId: "t", matchIds: ["a", "d"] })).count).toBe(2);
    expect(fakeDb.get("matches/t/a/schedulePinned")).toBe(true);
    await pinMatch({ tournamentId: "t", matchId: "a", pinned: false });
    expect(fakeDb.get("matches/t/a/schedulePinned")).toBeUndefined();
  });

  it("recompute never moves started matches and keeps pins", async () => {
    await pinMatch({ tournamentId: "t", matchId: "d" });
    const r = J(await recomputeSchedule({ tournamentId: "t", now: "2026-12-01 14:10" }));
    expect(r.success).toBe(true);
    expect(at("c")).toBe("2026-12-01 14:30 c2");
    expect(at("d")).toBe("2026-12-01 14:00 c1");
    // b(14:00)는 아직 시작 안 함 → 지금(14:10) 이후. 2번 테이블은 c가 14:30부터 쓰므로 다른 자리로
    expect(at("b")).not.toBe("2026-12-01 14:00 c2");
  });

  it("explain one match and the whole schedule", async () => {
    const one = J(await explainScheduleTool({ tournamentId: "t", matchId: "d", now: "2026-12-01 12:00" }));
    expect(one.match).toBe("A vs G");
    expect(String(one.earliestPossible)).toContain("2026-12-01 09:00");
    expect(one.placed).toBe("2026-12-01 14:00 1번 테이블");
    const all = J(await explainScheduleTool({ tournamentId: "t", now: "2026-12-01 14:40" }));
    expect((all.tables as Data[]).find(x => x.table === "2번 테이블")).toMatchObject({ current: "E vs F" });
  });

  it("set_schedule_config validates and saves; court move is one multi-path write", async () => {
    expect(J(await setScheduleConfig({ tournamentId: "t", days: [{ date: "2026-12-01", start: "18:00", end: "09:00" }] })).code).toBe("invalid");
    const r = J(await setScheduleConfig({ tournamentId: "t", days: [{ date: "2026-12-01", start: "09:00", end: "18:00", breaks: [{ start: "12:00", end: "13:00" }] }], defaultMinutes: { individual: 25, team: 60 }, finalsSimultaneous: true }));
    expect(r.success).toBe(true);
    expect(fakeDb.get("tournaments/t/scheduleConfig")).toMatchObject({ days: [{ date: "2026-12-01", start: "09:00", end: "18:00", breaks: [{ start: "12:00", end: "13:00" }] }], defaultMinutes: { individual: 25, team: 60 }, finalsSimultaneous: true });
    expect(J(await moveMatchesToCourt({ tournamentId: "t", fromCourtId: "c2", toCourtId: "c1", toCourtName: "1번 테이블" })).count).toBe(3);
    expect(fakeDb.get("matches/t/b/courtName")).toBe("1번 테이블");
  });
});
