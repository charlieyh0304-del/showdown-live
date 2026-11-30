// 자동 생성 사본: 원본은 src/shared/rules/. 직접 고치지 말고 node scripts/sync-shared-rules.mjs를 실행하세요.
/**
 * 공개 테스트 모드(T1, B안) 순수 함수 — 화면과 서버(functions 사본)가 함께 쓴다.
 *
 * - 단일 스위치: config/testMode {enabled, chatbotDailyLimit, maxTournamentsPerTester, bannerText?, chatbotGlobalDailyLimit?}.
 *   클라이언트는 읽기만 한다(DB 규칙상 쓰기 금지). 소유자가 firebase CLI로 켠다.
 * - 테스터는 자기가 만든 대회(ownerUid = 자기 uid, isTest = true)만 관리한다.
 * - 전역 명부 중 코트·심판은 테스터 몫(isTest + ownerUid)으로 따로 만든다. 전체 선수 명부는 바꾸지 못한다.
 */

export interface TestModeConfig {
  enabled: boolean;
  /** 테스터 한 사람의 하루 챗봇 요청 수 */
  chatbotDailyLimit: number;
  /** 모든 테스터를 합친 하루 챗봇 요청 수 (비용 안전장치) */
  chatbotGlobalDailyLimit: number;
  /** 테스터 한 사람이 동시에 가질 수 있는 대회 수 */
  maxTournamentsPerTester: number;
  bannerText?: string;
}

export const TEST_MODE_DEFAULTS = {
  chatbotDailyLimit: 30,
  chatbotGlobalDailyLimit: 1000,
  maxTournamentsPerTester: 3,
} as const;

const posInt = (v: unknown, fallback: number, max: number): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), max) : fallback;

/** DB 값 → 설정. 없거나 모양이 틀리면 꺼짐 */
export function parseTestMode(raw: unknown): TestModeConfig {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const banner = typeof o.bannerText === 'string' ? o.bannerText.trim().slice(0, 300) : '';
  return {
    enabled: o.enabled === true,
    chatbotDailyLimit: posInt(o.chatbotDailyLimit, TEST_MODE_DEFAULTS.chatbotDailyLimit, 10000),
    chatbotGlobalDailyLimit: posInt(o.chatbotGlobalDailyLimit, TEST_MODE_DEFAULTS.chatbotGlobalDailyLimit, 1000000),
    maxTournamentsPerTester: posInt(o.maxTournamentsPerTester, TEST_MODE_DEFAULTS.maxTournamentsPerTester, 100),
    ...(banner ? { bannerText: banner } : {}),
  };
}

/** 대회·코트·심판 등 DB 객체 (ownerUid·isTest만 본다) */
type Item = object | null | undefined;
const field = (x: Item, k: 'ownerUid' | 'isTest'): unknown => (x && typeof x === 'object' ? (x as Record<string, unknown>)[k] : undefined);

/** 테스터가 만든 것(대회·코트·심판)인가 */
export function isTestItem(x: Item): boolean {
  return field(x, 'isTest') === true;
}

/** 이 uid가 주인인가 (uid가 비면 아니다) */
export function isOwnedBy(x: Item, uid: string | null | undefined): boolean {
  return !!uid && field(x, 'ownerUid') === uid;
}

/** 대회가 속한 명부 범위: 테스트 대회면 주인 uid, 실제 대회면 null */
export function registryScopeOf(tour: Item): string | null {
  const owner = field(tour, 'ownerUid');
  return isTestItem(tour) && typeof owner === 'string' && owner ? owner : null;
}

/**
 * 명부 항목(코트·심판)이 범위 안인가. scope = 테스터 uid면 그 테스터 몫만, null이면 실제(테스트 아닌) 항목만.
 * 테스트 대회의 일정이 다른 사람·실제 코트를 쓰지 않고, 실제 대회가 테스터 코트를 쓰지 않게 한다.
 */
export function inRegistryScope(item: Item, scope: string | null): boolean {
  if (!item) return false;
  return scope ? isTestItem(item) && isOwnedBy(item, scope) : !isTestItem(item);
}

/** {id: 항목} 맵을 범위로 거른다 */
export function filterRegistry<T extends Item>(items: Record<string, T> | null | undefined, scope: string | null): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(items ?? {})) if (inRegistryScope(v, scope)) out[k] = v;
  return out;
}

/** 이 테스터가 주인인 테스트 대회 수 (한도 계산) */
export function countOwnedTournaments(tournaments: Record<string, Item> | null | undefined, uid: string): number {
  return Object.values(tournaments ?? {}).filter(t => isTestItem(t) && isOwnedBy(t, uid)).length;
}

export interface Actor {
  uid: string;
  tester: boolean;
}

/** 새 대회에 붙일 주인 표시: 누구든 ownerUid, 테스터는 isTest도 */
export function tournamentOwnerStamp(actor: Actor | null | undefined): { ownerUid?: string; isTest?: true } {
  if (!actor?.uid) return {};
  return actor.tester ? { ownerUid: actor.uid, isTest: true } : { ownerUid: actor.uid };
}

/** 새 코트·심판에 붙일 표시: 테스터만 (관리자 명부는 지금처럼 주인 없음) */
export function registryOwnerStamp(actor: Actor | null | undefined): { ownerUid?: string; isTest?: true } {
  return actor?.tester && actor.uid ? { ownerUid: actor.uid, isTest: true } : {};
}

/** 대회 하나를 지울 때 함께 지우는 대회별 노드 (서버 쪽: 정리 스크립트·한도 트리거·테스터 대회 삭제. auditLog는 클라이언트가 지울 수 없어 화면 삭제는 쓰지 않는다 — 기록이 남은 ID는 DB 규칙이 테스터의 새 대회로 쓰지 못하게 막는다) */
export const TOURNAMENT_CHILD_ROOTS = [
  'matches', 'teams', 'schedule', 'tournamentPlayers', 'tournamentReferees', 'notifications',
  'playerPrivate', 'lineups', 'advancementConflicts', 'auditLog',
] as const;

export function tournamentDeletePaths(tid: string): string[] {
  return [`tournaments/${tid}`, ...TOURNAMENT_CHILD_ROOTS.map(r => `${r}/${tid}`)];
}

/** 하루 단위 키 (한국 시간 기준 YYYY-MM-DD) */
export function kstDateKey(now: number): string {
  return new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * 정리 계획(정리 스크립트): 테스트 대회와 그 하위 노드, 테스터 코트·심판, 챗봇 사용량·테스터 시작 기록.
 * 실제(테스트 아닌) 데이터는 절대 넣지 않는다.
 */
export function planTestDataCleanup(db: {
  tournaments?: Record<string, Item> | null;
  courts?: Record<string, Item> | null;
  referees?: Record<string, Item> | null;
}): { tournaments: Array<{ id: string; name: string; ownerUid: string }>; courts: string[]; referees: string[]; paths: string[] } {
  const label = (x: { name?: unknown } | null) => (typeof x?.name === 'string' ? x.name : '');
  const tournaments = Object.entries(db.tournaments ?? {})
    .filter(([, t]) => isTestItem(t))
    .map(([id, t]) => ({ id, name: label(t as { name?: unknown } | null), ownerUid: typeof field(t, 'ownerUid') === 'string' ? field(t, 'ownerUid') as string : '' }));
  const courts = Object.entries(db.courts ?? {}).filter(([, c]) => isTestItem(c)).map(([id]) => id);
  const referees = Object.entries(db.referees ?? {}).filter(([, r]) => isTestItem(r)).map(([id]) => id);
  const paths = [
    ...tournaments.flatMap(t => tournamentDeletePaths(t.id)),
    ...courts.map(id => `courts/${id}`),
    ...referees.map(id => `referees/${id}`),
    'chatbotUsage',
    'auth/testerRateLimits',
  ];
  return { tournaments, courts, referees, paths };
}
