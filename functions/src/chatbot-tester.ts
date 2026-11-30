/**
 * 공개 테스트 모드(T1): 테스터의 챗봇 도구 관문과 하루 사용 한도. 순수 로직 — Firebase 없이 테스트한다.
 *
 * 테스터는 관리자 도구를 모두 볼 수 있지만, 바꿀 수 있는 것은 자기가 만든 대회(ownerUid = 자기 uid)와
 * 자기 코트·심판(isTest + ownerUid)뿐이다. 대회 만들기는 대회 수 한도 안에서만. 전역 설정(예시 이름)·
 * 전체 선수 명부는 바꾸지 못한다. 관리자 PIN·관리자 관리 도구는 원래 챗봇에 없다(EXCLUDED_ACTIONS).
 * 관문은 chatbot-dispatch.ts가 모든 모델 도구 호출(읽기 포함)과 '적용' 버튼 실행 전에 부른다.
 */
import type { Getter } from "./chatbot-confirm";
import { countOwnedTournaments, isOwnedBy, isTestItem } from "./shared/rules/testMode";
import { isOwnershipKey } from "./lib/actor";

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** 테스터 챗봇 모델 (저가 모델 하나, 관리자 모델은 chatbot.ts에서 그대로) */
export const TESTER_MODELS = ["claude-haiku-5-5"] as const;

export interface TesterContext {
  /** 테스터 한 사람의 대회 수 한도 (config/testMode.maxTournamentsPerTester) */
  maxTournaments: number;
}

/** 대회를 새로 만드는 도구 (만든 대회에는 핸들러가 ownerUid·isTest를 붙인다, lib/actor.ts) */
export const TESTER_CREATE_TOOLS: ReadonlySet<string> = new Set([
  "create_individual_tournament", "create_team_league", "create_tournament", "setup_full_tournament", "setup_random_team_league",
]);

/** 누구 대회든 공개로 읽을 수 있는 도구 (관람자가 DB 규칙상 읽을 수 있는 것과 같다) */
export const TESTER_PUBLIC_READ_TOOLS: ReadonlySet<string> = new Set([
  "list_tournaments", "get_tournament", "list_players", "list_matches", "get_schedule", "list_teams",
  "get_tournament_rankings", "explain_schedule", "list_divisions", "get_stage_flow", "list_courts", "list_referees",
]);

/** 대회와 상관없이 테스터도 쓸 수 있는 도구 (요강 해석: 쓰지 않고 초안만 만든다. 하루 한도는 챗봇 요청으로 센다) */
export const TESTER_OPEN_TOOLS: ReadonlySet<string> = new Set(["interpret_rulebook"]);

/** 테스트 중 테스터에게 잠긴 전역 도구 */
export const TESTER_LOCKED_TOOLS: ReadonlySet<string> = new Set(["set_sample_names"]);

/** tournamentId 없이 부르면 전체 선수 명부를 바꾸는 도구 (테스터는 대회 안 명부만) */
const GLOBAL_PLAYER_TOOLS: ReadonlySet<string> = new Set(["add_players_bulk", "delete_player", "update_player"]);

/** 명부(코트·심판) 도구: 대상 ID 인자와 DB 경로 */
const REGISTRY_TOOLS: Readonly<Record<string, { idArg: string; root: "courts" | "referees" } | { create: true }>> = {
  add_court: { create: true },
  add_referee: { create: true },
  update_court: { idArg: "courtId", root: "courts" },
  delete_court: { idArg: "courtId", root: "courts" },
  update_referee: { idArg: "refereeId", root: "referees" },
  delete_referee: { idArg: "refereeId", root: "referees" },
};

export type TesterGateCode = "tester_locked" | "tester_not_owner" | "tester_quota" | "tester_scope" | "tester_ownership_field";

export type TesterGate = { ok: true } | { ok: false; code: TesterGateCode; error: string };

const deny = (code: TesterGateCode, error: string): TesterGate => ({ ok: false, code, error });

export const TESTER_MESSAGES = {
  locked: "공개 테스트 중에는 테스터가 이 설정을 바꿀 수 없습니다(관리자 PIN·관리자·전역 설정·전체 선수 명부는 잠겨 있습니다).",
  globalPlayers: "공개 테스트 중에는 전체 선수 명부를 바꿀 수 없습니다. 대회 ID(tournamentId)를 주어 그 대회의 참가자로 추가·수정하세요.",
  notOwner: "내가 만든 대회만 바꾸거나 관리 정보를 볼 수 있습니다. 이 대회는 다른 사람의 대회입니다.",
  registryNotOwner: "내가 만든 코트·심판만 바꿀 수 있습니다.",
  ownershipField: "만든 사람 표시(ownerUid)와 테스트 표시(isTest)는 바꿀 수 없습니다.",
  scope: "공개 테스트 중에는 대회 ID(tournamentId)를 주어야 바꿀 수 있습니다(내가 만든 대회만).",
  quota: (max: number) => `테스트 대회는 한 사람당 ${max}개까지 만들 수 있습니다. 내가 만든 대회를 지운 뒤 다시 만드세요.`,
} as const;

/**
 * 테스터가 이 도구를 이 인자로 불러도 되는가. tid는 디스패치가 받은 그대로(부 관문 전) 본다.
 * 읽기 도구도 지난다: 공개 읽기는 누구 대회든, 관리 정보 읽기(변경 기록·진출 충돌)는 내 대회만.
 */
export async function testerToolGate(name: string, input: Data, uid: string, get: Getter, ctx: TesterContext): Promise<TesterGate> {
  if (TESTER_LOCKED_TOOLS.has(name)) return deny("tester_locked", TESTER_MESSAGES.locked);
  // 주인·테스트 표시는 어떤 도구로도 바꾸지 못한다 (핸들러는 Admin SDK로 규칙 없이 쓴다 — 핸들러도 한 번 더 지운다)
  if (Object.keys(input).some(isOwnershipKey)) return deny("tester_ownership_field", TESTER_MESSAGES.ownershipField);
  const tid = str(input.tournamentId);

  if (TESTER_OPEN_TOOLS.has(name)) return { ok: true };
  // 요강 초안 적용: 대회 ID가 없으면 새 대회(대회 수 한도), 있으면 아래에서 내 대회인지 본다
  if (TESTER_CREATE_TOOLS.has(name) || (name === "apply_rulebook_draft" && !tid)) {
    const owned = countOwnedTournaments((await get("tournaments")) as Record<string, object> | null, uid);
    return owned >= ctx.maxTournaments ? deny("tester_quota", TESTER_MESSAGES.quota(ctx.maxTournaments)) : { ok: true };
  }

  if (TESTER_PUBLIC_READ_TOOLS.has(name)) return { ok: true };

  const reg = REGISTRY_TOOLS[name];
  if (reg) {
    if ("create" in reg) return { ok: true };
    const id = str(input[reg.idArg]);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return deny("tester_not_owner", TESTER_MESSAGES.registryNotOwner);
    const item = (await get(`${reg.root}/${id}`)) as Data | null;
    return isTestItem(item) && isOwnedBy(item, uid) ? { ok: true } : deny("tester_not_owner", TESTER_MESSAGES.registryNotOwner);
  }

  if (!tid) {
    if (GLOBAL_PLAYER_TOOLS.has(name)) return deny("tester_locked", TESTER_MESSAGES.globalPlayers);
    // 대회가 없는 그 밖의 호출(목록 읽기 제외)은 잠근다 — 새 도구가 생겨도 기본은 거절
    return deny("tester_scope", TESTER_MESSAGES.scope);
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(tid)) return deny("tester_not_owner", TESTER_MESSAGES.notOwner);
  const tour = (await get(`tournaments/${tid}`)) as Data | null;
  return isTestItem(tour) && isOwnedBy(tour, uid) ? { ok: true } : deny("tester_not_owner", TESTER_MESSAGES.notOwner);
}

// ===== 하루 사용 한도 =====

/** 조건부 카운터 저장소: limit 미만이면 1 올리고 true (Firebase는 transaction) */
export interface CounterStore {
  incrementIfBelow(path: string, limit: number): Promise<boolean>;
  decrement(path: string): Promise<void>;
}

export type QuotaResult = { ok: true } | { ok: false; code: "tester_daily_limit" | "test_global_daily_limit"; error: string; limit: number };

export function usagePaths(dateKey: string, uid: string): { user: string; global: string } {
  const safeUid = uid.replace(/[.#$[\]/]/g, "_");
  return { user: `chatbotUsage/${dateKey}/users/${safeUid}`, global: `chatbotUsage/${dateKey}/total` };
}

/**
 * 테스터 챗봇 요청 1회를 센다. 전체 한도(비용 안전장치) → 개인 한도 순. 개인 한도에 걸리면 전체 카운트를 되돌린다.
 * 한도 0 = 그날 요청 막음.
 */
export async function consumeTesterChatQuota(
  store: CounterStore,
  a: { uid: string; dateKey: string; userLimit: number; globalLimit: number },
): Promise<QuotaResult> {
  const p = usagePaths(a.dateKey, a.uid);
  if (!(await store.incrementIfBelow(p.global, a.globalLimit))) {
    return { ok: false, code: "test_global_daily_limit", limit: a.globalLimit, error: "오늘 공개 테스트 챗봇 전체 사용량이 다 찼습니다. 내일 다시 써 주세요. 화면의 버튼으로는 계속 관리할 수 있습니다." };
  }
  if (!(await store.incrementIfBelow(p.user, a.userLimit))) {
    await store.decrement(p.global);
    return { ok: false, code: "tester_daily_limit", limit: a.userLimit, error: `오늘 챗봇 요청 ${a.userLimit}회를 모두 썼습니다. 내일 다시 써 주세요. 화면의 버튼으로는 계속 관리할 수 있습니다.` };
  }
  return { ok: true };
}
