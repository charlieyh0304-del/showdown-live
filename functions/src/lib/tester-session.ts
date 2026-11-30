/**
 * 공개 테스트 시작(T1) 판정 — 순수 함수. handlers/tester.ts(HTTP)와 테스트가 쓴다.
 *
 * - 테스트 모드가 켜져 있을 때만, 익명 로그인 사용자(또는 이미 테스터)에게만 role 'tester'를 준다.
 *   관리자·심판 토큰(PIN 로그인)은 덮어쓰지 않는다.
 * - 새로 주는 경우만 IP별로 센다(같은 사람이 탭을 다시 열면 세지 않는다).
 */
import type { TestModeConfig } from "../shared/rules/testMode";

export const TESTER_GRANT_WINDOW_MS = 60 * 60 * 1000; // 1시간
export const TESTER_GRANT_MAX_PER_WINDOW = 10; // IP 하나에서 1시간에 새 테스터 10명까지

export type GrantDecision =
  | { ok: true; alreadyTester: boolean }
  | { ok: false; status: number; code: "test_mode_off" | "not_anonymous" | "unauthenticated"; error: string };

export function testerGrantDecision(a: {
  testMode: TestModeConfig;
  uid: string | null;
  /** decoded.firebase.sign_in_provider */
  provider: unknown;
  /** decoded.role (custom claim) */
  role: unknown;
}): GrantDecision {
  if (!a.uid) return { ok: false, status: 401, code: "unauthenticated", error: "로그인 정보가 없습니다. 새로 고침 후 다시 시도하세요." };
  if (!a.testMode.enabled) return { ok: false, status: 403, code: "test_mode_off", error: "지금은 공개 테스트 기간이 아닙니다." };
  if (a.role === "tester") return { ok: true, alreadyTester: true };
  if (a.role !== undefined && a.role !== null) {
    return { ok: false, status: 409, code: "not_anonymous", error: "관리자·심판으로 로그인한 상태입니다. 로그아웃한 뒤 다시 시도하세요." };
  }
  if (a.provider !== "anonymous") return { ok: false, status: 409, code: "not_anonymous", error: "익명 로그인 상태에서만 테스트를 시작할 수 있습니다." };
  return { ok: true, alreadyTester: false };
}

export interface GrantWindow {
  count: number;
  windowStart: number;
}

/** IP별 새 테스터 수 창. 허용되면 다음 상태, 아니면 남은 ms */
export function grantWindowStep(prev: GrantWindow | null, now: number, max = TESTER_GRANT_MAX_PER_WINDOW, windowMs = TESTER_GRANT_WINDOW_MS):
  { allowed: true; next: GrantWindow } | { allowed: false; retryAfterMs: number } {
  if (!prev || typeof prev.windowStart !== "number" || now - prev.windowStart >= windowMs) {
    return { allowed: true, next: { count: 1, windowStart: now } };
  }
  if ((prev.count ?? 0) >= max) return { allowed: false, retryAfterMs: prev.windowStart + windowMs - now };
  return { allowed: true, next: { count: (prev.count ?? 0) + 1, windowStart: prev.windowStart } };
}

/**
 * 심판 PIN 로그인 토큰의 claim (T1). 테스터가 만든 심판(isTest)은 'testReferee' + 주인 uid만 받아
 * 그 테스터의 대회 경기만 쓸 수 있다(DB 규칙). 테스트 모드가 꺼져 있으면 로그인 자체를 막는다.
 */
export function refereeClaims(referee: { isTest?: unknown; ownerUid?: unknown }, refereeId: string, testModeOn: boolean):
  { ok: true; claims: Record<string, string> } | { ok: false; error: string } {
  if (referee.isTest === true) {
    if (!testModeOn) return { ok: false, error: "공개 테스트가 끝나 테스트 심판으로는 로그인할 수 없습니다." };
    if (typeof referee.ownerUid !== "string" || !referee.ownerUid) return { ok: false, error: "심판 정보가 올바르지 않습니다." };
    return { ok: true, claims: { role: "testReferee", refereeId, ownerUid: referee.ownerUid } };
  }
  return { ok: true, claims: { role: "referee", refereeId } };
}
