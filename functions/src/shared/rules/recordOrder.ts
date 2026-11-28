// 자동 생성 사본: 원본은 src/shared/rules/. 직접 고치지 말고 node scripts/sync-shared-rules.mjs를 실행하세요.
/**
 * 기록으로 순서 정하기 (M1b): 조 간 비교(와일드카드·전체 재순위 시드)와 경기로 갈리지 않는 순위(같은 라운드 탈락자,
 * 여러 조의 같은 조 순위)를 정할 때 쓴다.
 *
 * - 기준(RecordCriterion)은 순위표 행(StandingRow)의 값이다. 조 크기가 다르면 경기 수가 달라지므로
 *   승률·경기당 득실 같은 비율 기준을 쓸 수 있다(FAIR_RECORD_CRITERIA).
 * - 기준을 모두 써도 같으면: 관리자 결정(tiebreakDecisions, 범위 scope) → 저장된 추첨 seed('lot') → 미해결.
 *   이름순 같은 임의 순서로 조용히 정하지 않는다.
 * - 경기 결과로 갈리는 조 안 순위(상대 전적 등)는 tiebreak.ts가 맡는다. 여기서는 서로 경기하지 않은 사람끼리만 비교한다.
 *
 * 순수 모듈. functions/src/shared/rules/recordOrder.ts는 이 파일의 사본이다.
 */
import type { TiebreakDecision } from './competitionRules';
import { hashString } from './rng';
import type { StandingRow } from './standings';
import type { UnresolvedTie } from './tiebreak';

export type RecordCriterion =
  | 'points'
  | 'wins'
  | 'win_rate'
  | 'set_difference'
  | 'point_difference'
  | 'set_ratio'
  | 'point_ratio'
  | 'points_scored'
  | 'set_difference_per_match'
  | 'point_difference_per_match'
  | 'points_scored_per_match'
  | 'lot';

export const RECORD_CRITERIA: readonly RecordCriterion[] = [
  'points', 'wins', 'win_rate', 'set_difference', 'point_difference', 'set_ratio', 'point_ratio', 'points_scored',
  'set_difference_per_match', 'point_difference_per_match', 'points_scored_per_match', 'lot',
];

/** 조 크기가 달라도 공정한 기준 (경기 수로 나눈 값) */
export const FAIR_RECORD_CRITERIA: readonly RecordCriterion[] = ['win_rate', 'set_difference_per_match', 'point_difference_per_match', 'points_scored_per_match'];

export function parseCriteria(v: unknown): RecordCriterion[] | undefined {
  const list = Array.isArray(v) ? v : v && typeof v === 'object' ? Object.values(v as Record<string, unknown>) : [];
  const out = list.filter((c): c is RecordCriterion => typeof c === 'string' && (RECORD_CRITERIA as readonly string[]).includes(c));
  return out.length > 0 ? [...new Set(out)] : undefined;
}

function ratio(a: number, b: number): number {
  if (b === 0) return a === 0 ? 0 : Number.POSITIVE_INFINITY;
  return a / b;
}

const perMatch = (v: number, played: number) => (played > 0 ? v / played : 0);

export function recordValue(row: StandingRow | undefined, c: RecordCriterion): number {
  if (!row) return Number.NEGATIVE_INFINITY;
  switch (c) {
    case 'points': return row.points;
    case 'wins': return row.wins;
    case 'win_rate': return perMatch(row.wins, row.played);
    case 'set_difference': return row.setsWon - row.setsLost;
    case 'point_difference': return row.pointsFor - row.pointsAgainst;
    case 'set_ratio': return ratio(row.setsWon, row.setsLost);
    case 'point_ratio': return ratio(row.pointsFor, row.pointsAgainst);
    case 'points_scored': return row.pointsFor;
    case 'set_difference_per_match': return perMatch(row.setsWon - row.setsLost, row.played);
    case 'point_difference_per_match': return perMatch(row.pointsFor - row.pointsAgainst, row.played);
    case 'points_scored_per_match': return perMatch(row.pointsFor, row.played);
    case 'lot': return 0;
  }
}

/** 기준 목록 → 비교 키 ('lot' 앞까지만. lot은 추첨 여부로 따로 쓴다) */
export function recordKeys(row: StandingRow | undefined, criteria: readonly RecordCriterion[]): number[] {
  const out: number[] = [];
  for (const c of criteria) {
    if (c === 'lot') break;
    out.push(recordValue(row, c));
  }
  return out;
}

export interface OrderedItem<T> {
  item: T;
  /** 1부터. 미해결 동률은 같은 순위를 공유한다. */
  rank: number;
  tied: boolean;
  decidedBy: 'key' | 'admin_decision' | 'lot' | 'unresolved' | null;
}

export interface OrderResult<T> {
  ordered: OrderedItem<T>[];
  unresolved: UnresolvedTie[];
}

export interface OrderOptions {
  /** 동률 결정·추첨에 쓰는 범위 이름 */
  scope: string;
  /** 키가 같으면 저장된 seed로 추첨한다 */
  lot?: boolean;
  lotSeed?: string;
  decisions?: Record<string, TiebreakDecision>;
}

function cmpKeys(a: readonly number[], b: readonly number[]): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = Number.isNaN(a[i]) ? 0 : (a[i] ?? 0);
    const y = Number.isNaN(b[i]) ? 0 : (b[i] ?? 0);
    if (x !== y) return x > y ? -1 : 1;
  }
  return 0;
}

export function findDecision(ids: readonly string[], decisions: Record<string, TiebreakDecision> | undefined, scope: string): TiebreakDecision | null {
  for (const d of Object.values(decisions ?? {})) {
    if (d.scope && scope && d.scope !== scope) continue;
    if (ids.every(id => d.ids.includes(id))) return d;
  }
  return null;
}

/** 저장된 seed로 재현 가능한 추첨 순서 (tiebreak.ts의 lot과 같은 방식) */
export function lotOrder(ids: readonly string[], lotSeed: string, scope: string): string[] {
  return [...ids].sort((a, b) => hashString(`${lotSeed}|${scope}|${a}`) - hashString(`${lotSeed}|${scope}|${b}`) || (a < b ? -1 : 1));
}

/**
 * 키(큰 값이 앞) 순으로 정렬한다. 키가 같은 묶음은 관리자 결정 → 추첨(lot && lotSeed) → 미해결(같은 순위).
 * 입력 순서가 같은 키 안의 순서를 정하지 않는다(미해결이면 같은 순위로 둔다).
 */
export function orderByKeys<T>(items: readonly T[], idOf: (t: T) => string, keyOf: (t: T) => number[], opts: OrderOptions): OrderResult<T> {
  const withKey = items.map((item, i) => ({ item, id: idOf(item), key: keyOf(item), i }));
  withKey.sort((a, b) => cmpKeys(a.key, b.key) || a.i - b.i);
  const ordered: OrderedItem<T>[] = [];
  const unresolved: UnresolvedTie[] = [];
  let pos = 1;
  for (let s = 0; s < withKey.length;) {
    let e = s + 1;
    while (e < withKey.length && cmpKeys(withKey[s].key, withKey[e].key) === 0) e++;
    const bucket = withKey.slice(s, e);
    if (bucket.length === 1) {
      ordered.push({ item: bucket[0].item, rank: pos, tied: false, decidedBy: s > 0 || e < withKey.length ? 'key' : null });
    } else {
      const ids = bucket.map(b => b.id);
      const decision = findDecision(ids, opts.decisions, opts.scope);
      let order: string[] | null = null;
      let by: OrderedItem<T>['decidedBy'] = 'unresolved';
      if (decision) { order = [...ids].sort((a, b) => decision.ids.indexOf(a) - decision.ids.indexOf(b)); by = 'admin_decision'; }
      else if (opts.lot && opts.lotSeed) { order = lotOrder(ids, opts.lotSeed, opts.scope); by = 'lot'; }
      if (order) {
        order.forEach((id, k) => ordered.push({ item: bucket.find(b => b.id === id)!.item, rank: pos + k, tied: false, decidedBy: by }));
      } else {
        for (const b of bucket) ordered.push({ item: b.item, rank: pos, tied: true, decidedBy: 'unresolved' });
        unresolved.push({ ids, fromRank: pos, toRank: pos + ids.length - 1, scope: opts.scope });
      }
    }
    pos += bucket.length;
    s = e;
  }
  return { ordered, unresolved };
}

/** 기록 기준으로 정렬 (criteria에 'lot'이 있거나 lot 옵션이면 마지막에 추첨) */
export function orderByRecord<T>(
  items: readonly T[],
  idOf: (t: T) => string,
  rowOf: (t: T) => StandingRow | undefined,
  criteria: readonly RecordCriterion[],
  opts: OrderOptions,
): OrderResult<T> {
  return orderByKeys(items, idOf, t => recordKeys(rowOf(t), criteria), { ...opts, lot: opts.lot || criteria.includes('lot') });
}
