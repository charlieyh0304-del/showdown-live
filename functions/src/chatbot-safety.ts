/**
 * 챗봇 쓰기 안전장치 (M0i). 순수 함수 + 저장소 인터페이스 (Firebase 없음, 테스트는 메모리 저장소).
 *
 * - 미리보기 → 확인: 결과를 바꾸거나 지우는 도구는 첫 호출에 쉬운 문장 미리보기와 확인 토큰을 돌려준다.
 *   토큰은 서버(chatbotConfirmations/{token}, DB 규칙상 클라이언트 읽기·쓰기 금지)에 관리자 uid·도구·인자 해시와 함께
 *   10분 동안 저장되고, 한 번만 쓸 수 있다. 같은 관리자가 같은 도구·같은 인자로 토큰을 주어야 적용된다.
 * - 감사 기록: 모든 쓰기 도구 실행을 auditLog/{tid}/{pushId}에 {at, uid, via:'chatbot', tool, argsSummary, result}로 남긴다.
 */
import * as crypto from "crypto";

type Data = Record<string, unknown>;

export const CONFIRM_TTL_MS = 10 * 60 * 1000;
export const GLOBAL_AUDIT_KEY = "_global";

/** 읽기 전용 도구 (확인·감사 없음, 심판·관람자도 쓸 수 있는 것은 chatbot.ts가 따로 거른다) */
export const READ_TOOLS: ReadonlySet<string> = new Set([
  "list_tournaments", "get_tournament", "list_players", "list_matches", "list_courts", "list_referees",
  "get_schedule", "list_teams", "get_tournament_rankings", "get_stage_flow", "list_advancement_conflicts", "list_audit_log",
  "list_divisions", "explain_schedule",
]);

export function isWriteTool(name: string): boolean {
  return !READ_TOOLS.has(name);
}

/** 키 순서와 상관없는 JSON (인자 해시용) */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Data;
    return `{${Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** confirmToken을 뺀 인자 */
export function withoutToken(input: Data): Data {
  const rest: Data = { ...input };
  delete rest.confirmToken;
  return rest;
}

export function argsHash(tool: string, input: Data): string {
  return crypto.createHash("sha256").update(`${tool}\n${canonicalJson(withoutToken(input))}`).digest("hex");
}

export interface ConfirmRecord {
  uid: string;
  tool: string;
  argsHash: string;
  /** 버튼으로 적용할 때 그대로 실행하는 인자 */
  input: Data;
  preview: string;
  createdAt: number;
  expiresAt: number;
}

export interface ConfirmStore {
  get(token: string): Promise<ConfirmRecord | null>;
  set(token: string, rec: ConfirmRecord): Promise<void>;
  remove(token: string): Promise<void>;
}

export async function issueConfirmation(
  store: ConfirmStore,
  a: { uid: string; tool: string; input: Data; preview: string; now: number },
): Promise<{ token: string; expiresAt: number }> {
  const token = crypto.randomBytes(16).toString("hex");
  const input = withoutToken(a.input);
  const expiresAt = a.now + CONFIRM_TTL_MS;
  await store.set(token, { uid: a.uid, tool: a.tool, argsHash: argsHash(a.tool, input), input: JSON.parse(JSON.stringify(input)), preview: a.preview, createdAt: a.now, expiresAt });
  return { token, expiresAt };
}

export type ConsumeError = "not_found" | "expired" | "wrong_user" | "wrong_tool" | "args_mismatch";

export const CONSUME_MESSAGES: Record<ConsumeError, string> = {
  not_found: "확인 토큰이 없거나 이미 썼습니다. 인자를 그대로 두고 confirmToken 없이 다시 호출해 새 미리보기를 받으세요.",
  expired: "확인 시간이 지났습니다(10분). confirmToken 없이 다시 호출해 새 미리보기를 받으세요.",
  wrong_user: "다른 관리자가 받은 확인 토큰입니다.",
  wrong_tool: "다른 도구의 확인 토큰입니다.",
  args_mismatch: "미리보기와 인자가 다릅니다. 바뀐 내용으로 confirmToken 없이 다시 호출해 새 미리보기를 보여 주세요.",
};

/**
 * 토큰을 확인하고 쓴다(한 번만). tool·input을 주지 않으면(버튼 적용) 저장된 도구·인자를 그대로 쓴다.
 * 다른 관리자·다른 도구의 토큰은 지우지 않는다(주인이 계속 쓸 수 있게).
 */
export async function consumeConfirmation(
  store: ConfirmStore,
  token: string,
  a: { uid: string; now: number; tool?: string; input?: Data },
): Promise<{ ok: true; record: ConfirmRecord } | { ok: false; code: ConsumeError }> {
  if (!/^[0-9a-f]{32}$/.test(token)) return { ok: false, code: "not_found" };
  const rec = await store.get(token);
  if (!rec) return { ok: false, code: "not_found" };
  if (rec.uid !== a.uid) return { ok: false, code: "wrong_user" };
  if (a.now > rec.expiresAt) {
    await store.remove(token);
    return { ok: false, code: "expired" };
  }
  if (a.tool !== undefined && a.tool !== rec.tool) return { ok: false, code: "wrong_tool" };
  if (a.input !== undefined && argsHash(rec.tool, a.input) !== rec.argsHash) return { ok: false, code: "args_mismatch" };
  await store.remove(token);
  return { ok: true, record: rec };
}

const SECRET_KEYS = new Set(["pin", "adminPin", "confirmToken", "password"]);

/** 비밀 값을 가린 인자 (감사 기록·로그용) */
export function redactArgs(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redactArgs);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v as Data).map(([k, x]) => [k, SECRET_KEYS.has(k) ? "***" : redactArgs(x)]));
  }
  return v;
}

export function summarizeArgs(input: Data, max = 400): string {
  const s = JSON.stringify(redactArgs(withoutToken(input)));
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** 도구 결과 JSON → {ok, message} */
export function resultSummary(result: string): { ok: boolean; message: string } {
  try {
    const r = JSON.parse(result) as Data;
    if (typeof r.error === "string") return { ok: false, message: r.error.slice(0, 300) };
    const msg = typeof r.message === "string" ? r.message : typeof r.summary === "string" ? r.summary : "완료";
    return { ok: r.success !== false, message: msg.slice(0, 300) };
  } catch {
    return { ok: true, message: result.slice(0, 300) };
  }
}

/** 감사 기록 위치: 대회 ID(인자 또는 생성 결과) 없으면 _global */
export function auditTournamentId(input: Data, result: string): string {
  const safe = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : "");
  const direct = safe(input.tournamentId);
  if (direct) return direct;
  try {
    const fromResult = safe((JSON.parse(result) as Data).tournamentId);
    if (fromResult) return fromResult;
  } catch { /* 결과가 JSON이 아님 */ }
  return GLOBAL_AUDIT_KEY;
}

export interface AuditEntry {
  at: number;
  uid: string;
  via: "chatbot";
  tool: string;
  argsSummary: string;
  result: { ok: boolean; message: string };
  /** 미리보기·확인을 거친 실행이면 true */
  confirmed?: boolean;
}

export function auditEntry(a: { uid: string; tool: string; input: Data; result: string; now: number; confirmed?: boolean }): AuditEntry {
  return {
    at: a.now, uid: a.uid, via: "chatbot", tool: a.tool, argsSummary: summarizeArgs(a.input), result: resultSummary(a.result),
    ...(a.confirmed ? { confirmed: true } : {}),
  };
}
