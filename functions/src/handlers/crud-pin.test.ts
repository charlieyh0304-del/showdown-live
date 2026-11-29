import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../db-helpers", async () => {
  const { fakeDb } = await import("../testing/fake-db");
  const crypto = await import("crypto");
  return {
    db: fakeDb.db,
    // 실제 해시 함수 대신 같은 모양(salt:hash)의 대역: 핸들러가 평문 대신 해시를 저장하는지만 본다
    hashPinPBKDF2: async (pin: string, salt: string) => `${salt}:${crypto.createHash("sha256").update(pin + salt).digest("hex")}`,
    asString: (v: unknown, f = "") => (typeof v === "string" ? v : f),
  };
});

import { fakeDb } from "../testing/fake-db";
import { updateReferee } from "./crud";
import { submitLineup } from "./team-roster";

beforeEach(() => fakeDb.reset({
  referees: { r1: { name: "심판", role: "main" } },
  matches: { t: { m1: { type: "team", status: "pending", team1Id: "x", team2Id: "y" }, m2: { type: "team", status: "pending", team1Id: "x", team2Id: "y", lineupRevealedAt: 5 } } },
  lineups: { t: { m1: { team1: { order: ["a"], submittedAt: 1 } }, m2: { team1: { order: ["a"], submittedAt: 1 } } } },
}));

describe("update_referee pin (M0i)", () => {
  it("never stores a plain PIN", async () => {
    await updateReferee("r1", { name: "새 이름", pin: "4321" });
    const r = fakeDb.get("referees/r1") as Record<string, unknown>;
    expect(r.name).toBe("새 이름");
    expect(r.pin).not.toBe("4321");
    expect(String(r.pin)).toMatch(/^[0-9a-f]{32}:[0-9a-f]+$/);
    expect(JSON.parse(await updateReferee("r1", { pin: "12" })).error).toBeDefined();
  });
});

describe("submit_lineup clear (M0i)", () => {
  it("removes an unrevealed lineup and refuses a revealed one", async () => {
    expect(JSON.parse(await submitLineup({ tournamentId: "t", matchId: "m1", side: "team1", clear: true })).success).toBe(true);
    expect(fakeDb.get("lineups/t/m1")).toBeUndefined();
    expect(JSON.parse(await submitLineup({ tournamentId: "t", matchId: "m2", side: "team1", clear: true })).error).toBeDefined();
    expect(fakeDb.get("lineups/t/m2/team1")).toBeDefined();
  });
});
