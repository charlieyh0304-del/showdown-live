// 자동 생성 사본: 원본은 src/shared/rules/. 직접 고치지 말고 node scripts/sync-shared-rules.mjs를 실행하세요.
/**
 * 최종 순위 (M0c, 감사 B4 / M1b). 총 승수가 아니라 대진 결과로 정한다.
 *
 * 순서
 * 1. 결승 승자 1위, 패자 2위.
 * 2. 3·4위: thirdPlace='match'이고 3/4위전이 있으면 그 결과. 3/4위전이 없으면 joint는 공동 3위,
 *    그 밖에는 예선 성적순(고유). (3/4위전이 있는데 아직 안 끝났으면 미정으로 둔다.)
 * 3. "X/Y위 결정전"(5/6위전 등) 결과: placementMatches가 켜져 있으면 승자 X위, 패자 Y위.
 * 4. "N~M위 순위 결정전" 리그: 그 경기들의 순위표 + 동률 규칙으로 N위부터.
 * 5. 순위결정전으로 정해지지 않은 R강 패자: 5~8위는 fifthToEighth, 9위 이하는 lowerPlaces 정책
 *    (qualifying_record = 예선 성적 → 관리자 동률 결정 → 저장된 추첨으로 고유 순위(기본, M1b), joint = 공동 R/2+1위).
 *    그 범위에 순위결정전이 있으면 정책 대신 결정전 결과를 기다린다(미정).
 * 6. 대진이 없는 대회(풀리그 등)는 전체 순위표 + 동률 규칙.
 * 7. 순위 산출 범위(rankingUpTo, 0 = 전원) 밖 참가자는 outOfRange 정책: 순위 없음(도달 라운드 표시) / 라운드별 공동 / 예선 성적순.
 *    범위가 전원이면 대진에 오르지 못한 참가자(예선 탈락)도 예선 성적순으로 순위를 받는다(결승이 끝난 뒤).
 * 8. 관리자가 옮긴 순위(placeOverrides)와 불참(DNP, 순위 없음)을 마지막에 반영한다.
 * 정해지지 않은 순위는 결과에 넣지 않는다(미정). 순위는 저장하지 않고 항상 계산한다.
 *
 * 순수 모듈. functions/src/shared/rules/finalRanking.ts는 이 파일의 사본이다.
 */
import { isObject, toList, type CompetitionRules, type FinalRankingRules, type TiebreakDecision, type TournamentLike } from './competitionRules';
import { rankMatches } from './qualification';
import { normalizeResult, resultContextFor, sideOf, type MatchLike, type ResultContext, type StandingRow } from './standings';
import { isRealParticipantId } from './walkover';
import { FAIR_RECORD_CRITERIA, orderByKeys, recordKeys, type RecordCriterion } from './recordOrder';
import { nextPowerOfTwo } from './seeding';
import {
  claimedPlaces,
  createFlowContext,
  destinationsOf,
  groupRankingOf,
  matchOutcome,
  priorGroupStanding,
  resolveFlowStage,
  slotSourceStageIds,
  sourceGroupIds,
  stageBeyondRange,
  stageMatchesOf,
  usesFlow,
  type FlowContext,
  type FlowStage,
} from './progression';

export type PlacementBasis =
  | 'final'
  | 'third_place_match'
  | 'semifinal'
  | 'placement_match'
  | 'placement_league'
  | 'round'
  | 'qualifying_record'
  | 'standings'
  /** 다단계 흐름: 그 단계의 순위표(조) 또는 대진 결과가 정한 순위 (M1a) */
  | 'stage'
  /** 관리자가 옮긴 순위 (M1b) */
  | 'admin';

/** 참가자가 도달한 곳: 단계와 진 라운드(16 = 16강, 0 = 조별 단계) */
export interface Reached {
  stageId?: string;
  stageName?: string;
  round: number;
}

export interface Placement {
  id: string;
  name: string;
  place: number;
  /** 공동 순위 (같은 place를 다른 사람과 공유) */
  joint: boolean;
  basis: PlacementBasis;
  /** 동률 규칙으로 풀리지 않아 관리자 결정이 필요한 공동 순위 */
  unresolved?: boolean;
  /** 도달한 라운드 (범위 밖 정책·표시용) */
  reached?: Reached;
}

/** 순위 없음 (순위 산출 범위 밖 또는 불참) */
export interface UnrankedEntry {
  id: string;
  name: string;
  reached: Reached;
  reason: 'out_of_range' | 'dnp';
}

export interface FinalRankingView {
  placements: Placement[];
  unranked: UnrankedEntry[];
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** 본선 라운드 참가 인원 ("결승" = 2, "8강" = 8). 본선 라운드가 아니면 0. */
export function knockoutParticipants(label: unknown): number {
  const s = str(label).trim();
  if (s === '결승' || /^final$/i.test(s)) return 2;
  const m = /^(\d+)강$/.exec(s);
  return m ? Number(m[1]) : 0;
}

/** "X/Y위 결정전" → [X, Y] */
export function pairPlacementRange(label: unknown): [number, number] | null {
  const m = /^(\d+)\s*\/\s*(\d+)\s*위/.exec(str(label).trim());
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return b === a + 1 ? [a, b] : null;
}

/** "N~M위 순위 결정전" 리그 → [N, M] */
export function leaguePlacementRange(label: unknown): [number, number] | null {
  const m = /^(\d+)\s*~\s*(\d+)\s*위\s*순위\s*결정전/.exec(str(label).trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2])];
}

function labelOf(m: MatchLike): string {
  return str(m.roundLabel) || str(m.bracketRound);
}

function isMainBracket(m: MatchLike): boolean {
  if (str(m.groupId)) return false;
  const sid = str(m.stageId);
  if (/_3rd$|_class_|5to8|9to16/.test(sid)) return false;
  return knockoutParticipants(m.bracketRound) > 0 || knockoutParticipants(m.roundLabel) > 0;
}

function roundSize(m: MatchLike): number {
  return knockoutParticipants(m.bracketRound) || knockoutParticipants(m.roundLabel);
}

function isThirdPlaceMatch(m: MatchLike): boolean {
  const range = pairPlacementRange(labelOf(m));
  return (range !== null && range[0] === 3) || /_3rd$/.test(str(m.stageId));
}

interface Person { id: string; name: string }
interface Decided { winner: Person | null; loser: Person | null }

function decided(m: MatchLike, ctx: ResultContext): Decided | null {
  if (m.status !== 'completed') return null;
  // 결과 판정은 집계 여부와 무관해야 한다(부전승을 통계에서 빼도 진출·순위는 정해진다)
  const r = normalizeResult(m, { ...ctx, walkoverFor: undefined, rules: { ...ctx.rules, walkover: { ...ctx.rules.walkover, countInStandings: true, countInPlayerStats: true, byeCountsAsWalkover: true } } });
  if (!r || !r.winner) return null;
  const s1 = sideOf(m, 1);
  const s2 = sideOf(m, 2);
  const w = r.winner === s1.id ? s1 : s2;
  const l = r.winner === s1.id ? s2 : s1;
  return { winner: w, loser: isRealParticipantId(l.id) ? l : null };
}

// ===== 경기로 갈리지 않는 사람끼리 순서 (M1b) =====

/** 조 크기가 같을 때 기록 비교 기준 */
export const STANDARD_RECORD_CRITERIA: readonly RecordCriterion[] = ['points', 'set_difference', 'point_difference', 'points_scored'];

interface TieOpts {
  joint: boolean;
  scope: string;
  lot: boolean;
  lotSeed?: string;
  decisions?: Record<string, TiebreakDecision>;
}

function tieOpts(rules: CompetitionRules, tournament: TournamentLike | null | undefined, scope: string, joint: boolean): TieOpts {
  const lotSeed = rules.tiebreak.lotSeed || str((tournament as { drawSeed?: unknown } | null | undefined)?.drawSeed) || undefined;
  return { joint, scope, lot: rules.tiebreak.unresolved === 'lot', lotSeed, decisions: rules.tiebreakDecisions };
}

interface TierPlace<T> { item: T; place: number; joint: boolean; unresolved: boolean }

/**
 * 같은 단계 순위(같은 라운드 탈락, 여러 조의 같은 조 순위)인 사람들을 from부터 놓는다.
 * joint면 모두 공동 from위. 아니면 기록(keyOf, 큰 값이 앞) → 관리자 동률 결정 → 추첨(정책이 lot이고 seed가 있을 때) → 미해결(공동).
 */
function placeTier<T extends Person>(items: readonly T[], from: number, keyOf: (t: T) => number[], o: TieOpts): TierPlace<T>[] {
  if (items.length === 0) return [];
  if (items.length === 1) return [{ item: items[0], place: from, joint: false, unresolved: false }];
  if (o.joint) return items.map(item => ({ item, place: from, joint: true, unresolved: false }));
  const r = orderByKeys(items, x => x.id, keyOf, { scope: o.scope, lot: o.lot, lotSeed: o.lotSeed, decisions: o.decisions });
  return r.ordered.map(x => ({ item: x.item, place: from + x.rank - 1, joint: x.tied, unresolved: x.tied }));
}

// ===== 기존(예선 → 본선) 대회 =====

export interface FinalRankingInput {
  matches: ReadonlyArray<MatchLike>;
  ctx: ResultContext;
  rules?: CompetitionRules;
  /** 예선 성적 순서(1위가 첫 원소). qualifying_record 정책에 쓴다. 없으면 예선 경기(groupId 있음)로 계산한다. */
  qualifyingOrder?: readonly string[];
  /** 예선 성적 비교 키 (큰 값이 앞). 있으면 순서 대신 이것으로 비교한다(같은 기록 = 동률 → 결정/추첨). */
  qualifyingKeys?: ReadonlyMap<string, number[]>;
  /** 동률 추첨 seed (drawSeed) */
  tournament?: TournamentLike | null;
}

export function computeFinalPlacements(input: FinalRankingInput): Placement[] {
  return computeFinalRanking(input).placements;
}

export function computeFinalRanking(input: FinalRankingInput): FinalRankingView {
  const { matches, ctx } = input;
  const rules = input.rules ?? ctx.rules;
  const fr = rules.finalRanking;
  const placed = new Map<string, Placement>();
  const put = (p: Placement) => { if (!placed.has(p.id)) placed.set(p.id, p); };
  const qualifyingOrder = input.qualifyingOrder ?? qualifyingOrderFrom(matches, ctx);
  const qKeys = input.qualifyingKeys ?? qualifyingKeysFrom(matches, ctx);
  const keyOf = (p: Person): number[] => {
    const k = qKeys.get(p.id);
    if (k) return k;
    const i = qualifyingOrder.indexOf(p.id);
    return [i < 0 ? Number.NEGATIVE_INFINITY : -i];
  };
  const tie = (scope: string, joint: boolean) => tieOpts(rules, input.tournament, scope, joint);
  const putTier = (people: Person[], from: number, joint: boolean, basis: PlacementBasis, round: number) => {
    for (const x of placeTier(people, from, keyOf, tie(`final_${from}`, joint))) {
      put({ id: x.item.id, name: x.item.name, place: x.place, joint: x.joint, basis: joint ? basis : people.length > 1 ? 'qualifying_record' : basis, ...(x.unresolved ? { unresolved: true } : {}), reached: { round } });
    }
  };

  const main = matches.filter(isMainBracket);
  if (main.length === 0) {
    // 대진 없는 대회: 전체 순위표
    const ranking = rankMatches(matches, ctx, 'final');
    const counts = new Map<number, number>();
    for (const r of ranking.ranked) counts.set(r.rank, (counts.get(r.rank) || 0) + 1);
    const out = ranking.ranked
      .filter(r => r.row.played > 0)
      .map(r => ({ id: r.row.id, name: r.row.name, place: r.rank, joint: (counts.get(r.rank) || 0) > 1, basis: 'standings' as const, ...(r.tied ? { unresolved: true } : {}), reached: { round: 0 } }));
    return applyRange(out, [], fr, scope => tie(scope, false));
  }

  // 1. 결승
  const finalMatch = main.find(m => roundSize(m) === 2);
  const finalDecided = finalMatch ? decided(finalMatch, ctx) : null;
  if (finalDecided?.winner) put({ id: finalDecided.winner.id, name: finalDecided.winner.name, place: 1, joint: false, basis: 'final', reached: { round: 2 } });
  if (finalDecided?.loser) put({ id: finalDecided.loser.id, name: finalDecided.loser.name, place: 2, joint: false, basis: 'final', reached: { round: 2 } });

  // 2~4. 순위결정전
  const thirdMatches = matches.filter(m => !isMainBracket(m) && isThirdPlaceMatch(m));
  const useThirdMatch = fr.thirdPlace === 'match' && thirdMatches.length > 0;
  if (useThirdMatch) {
    for (const m of thirdMatches) {
      const d = decided(m, ctx);
      if (d?.winner) put({ id: d.winner.id, name: d.winner.name, place: 3, joint: false, basis: 'third_place_match', reached: { round: 4 } });
      if (d?.loser) put({ id: d.loser.id, name: d.loser.name, place: 4, joint: false, basis: 'third_place_match', reached: { round: 4 } });
    }
  }
  /** 순위결정전이 다루는 순위 범위 (해당 범위는 정책 대신 결정전 결과를 쓴다) */
  const coveredRanges: Array<[number, number]> = [];
  const jointFor = (from: number) => (from <= 8 && from >= 5 ? fr.fifthToEighth : fr.lowerPlaces) === 'joint';
  if (fr.placementMatches) {
    for (const m of matches) {
      if (isMainBracket(m) || isThirdPlaceMatch(m)) continue;
      const range = pairPlacementRange(labelOf(m));
      if (!range) continue;
      coveredRanges.push(range);
      const d = decided(m, ctx);
      if (d?.winner) put({ id: d.winner.id, name: d.winner.name, place: range[0], joint: false, basis: 'placement_match' });
      if (d?.loser) put({ id: d.loser.id, name: d.loser.name, place: range[1], joint: false, basis: 'placement_match' });
    }
    // "5-8위 결정전"처럼 범위로 묶인 결정전 대진(교차전)도 그 범위를 덮는다.
    // 그 범위 안에 X/Y위 결정전이 없으면(간단 방식: 교차전 2경기만) 승자끼리 X위부터, 패자끼리 그 다음 (정책: 예선 성적순 또는 공동).
    const rangeMatches = new Map<string, { range: [number, number]; matches: MatchLike[] }>();
    for (const m of matches) {
      const mm = /^(\d+)\s*[-~]\s*(\d+)\s*위\s*결정전/.exec(labelOf(m));
      if (!mm) continue;
      const range: [number, number] = [Number(mm[1]), Number(mm[2])];
      coveredRanges.push(range);
      const key = `${range[0]}-${range[1]}`;
      if (!rangeMatches.has(key)) rangeMatches.set(key, { range, matches: [] });
      rangeMatches.get(key)!.matches.push(m);
    }
    for (const { range, matches: rm } of rangeMatches.values()) {
      const hasPairInside = matches.some(m => {
        const pr = pairPlacementRange(labelOf(m));
        return !!pr && pr[0] >= range[0] && pr[1] <= range[1];
      });
      if (hasPairInside) continue;
      const results = rm.map(m => decided(m, ctx));
      if (results.some(d => !d)) continue; // 교차전이 다 끝나야 정한다
      const winners = results.map(d => d!.winner).filter((x): x is Person => !!x);
      const losers = results.map(d => d!.loser).filter((x): x is Person => !!x);
      const joint = jointFor(range[0]);
      for (const x of placeTier(winners, range[0], keyOf, tie(`final_${range[0]}`, joint))) put({ id: x.item.id, name: x.item.name, place: x.place, joint: x.joint, basis: 'placement_match', ...(x.unresolved ? { unresolved: true } : {}) });
      const lf = range[0] + winners.length;
      for (const x of placeTier(losers, lf, keyOf, tie(`final_${lf}`, joint))) put({ id: x.item.id, name: x.item.name, place: x.place, joint: x.joint, basis: 'placement_match', ...(x.unresolved ? { unresolved: true } : {}) });
    }
    const leagues = new Map<string, { range: [number, number]; matches: MatchLike[] }>();
    for (const m of matches) {
      const range = leaguePlacementRange(labelOf(m));
      if (!range) continue;
      const key = `${range[0]}-${range[1]}`;
      if (!leagues.has(key)) leagues.set(key, { range, matches: [] });
      leagues.get(key)!.matches.push(m);
    }
    for (const { range, matches: lm } of leagues.values()) {
      coveredRanges.push(range);
      const ranking = rankMatches(lm, ctx, `placement_${range[0]}`);
      if (!ranking.ranked.some(r => r.row.played > 0)) continue;
      const counts = new Map<number, number>();
      for (const r of ranking.ranked) counts.set(r.rank, (counts.get(r.rank) || 0) + 1);
      for (const r of ranking.ranked) {
        put({ id: r.row.id, name: r.row.name, place: range[0] + r.rank - 1, joint: (counts.get(r.rank) || 0) > 1, basis: 'placement_league', ...(r.tied ? { unresolved: true } : {}) });
      }
    }
  }
  const isCovered = (from: number, to: number) => coveredRanges.some(([a, b]) => a <= to && b >= from);

  // 5. 본선 라운드 패자
  const sizes = [...new Set(main.map(roundSize))].filter(n => n >= 4).sort((a, b) => a - b);
  for (const size of sizes) {
    const losers: Person[] = [];
    for (const m of main.filter(x => roundSize(x) === size)) {
      const d = decided(m, ctx);
      if (d?.loser && !placed.has(d.loser.id)) losers.push(d.loser);
    }
    if (losers.length === 0) continue;
    const from = size / 2 + 1;
    const to = size;
    if (size === 4) {
      // 4강 패자: 3/4위전을 쓰면 그 결과를 기다리고, 공동 3위 정책이면 공동, 3/4위전이 없으면 예선 성적순
      if (useThirdMatch) continue;
      putTier(losers, 3, fr.thirdPlace === 'joint', 'semifinal', 4);
      continue;
    }
    if (isCovered(from, to)) continue;
    const policy = size === 8 ? fr.fifthToEighth : fr.lowerPlaces;
    putTier(losers, from, policy === 'joint', 'round', size);
  }
  // 순위결정전·3/4위전에서 정해진 사람의 도달 라운드
  for (const p of placed.values()) if (!p.reached) p.reached = { round: 0 };

  // 대진에 오르지 못한 참가자(예선 탈락): 본선·3/4위전·순위결정전이 모두 끝난 뒤 예선 성적순.
  // 본선·순위결정전에 나온 사람은 예선 탈락이 아니다(결정전 결과를 기다리는 중이면 미정으로 둔다).
  const leftovers: Leftover[] = [];
  const bracketMatches = matches.filter(m => !str(m.groupId));
  const bracketIds = realEntrantIds(bracketMatches);
  const bracketPending = bracketMatches.some(m => hasRealSideM(m) && m.status !== 'completed');
  if (finalDecided && !bracketPending) {
    const seen = new Set<string>(bracketIds);
    for (const m of matches) {
      if (!str(m.groupId)) continue;
      for (const side of [1, 2] as const) {
        const s = sideOf(m, side);
        if (!isRealParticipantId(s.id) || placed.has(s.id) || seen.has(s.id)) continue;
        seen.add(s.id);
        leftovers.push({ id: s.id, name: s.name, reached: { round: 0 }, depth: [0], keys: keyOf(s) });
      }
    }
  }
  return applyRange([...placed.values()].sort((a, b) => a.place - b.place), leftovers, fr, scope => tie(scope, false));
}

/** 예선(조별) 성적 순서: 조 순위가 같은 선수끼리는 전체 기록(승점 → 세트 득실 → 점수 득실 → 득점) */
export function qualifyingOrderFrom(matches: ReadonlyArray<MatchLike>, ctx: ResultContext): string[] {
  const keys = qualifyingKeysFrom(matches, ctx);
  return [...keys.entries()].sort((a, b) => cmpDesc(a[1], b[1])).map(([id]) => id);
}

function cmpDesc(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y ? -1 : 1;
  }
  return 0;
}

/** 예선 성적 비교 키: [-조 순위, 승점, 세트 득실, 점수 득실, 득점] (큰 값이 앞) */
export function qualifyingKeysFrom(matches: ReadonlyArray<MatchLike>, ctx: ResultContext): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const qual = matches.filter(m => !!str(m.groupId));
  if (qual.length === 0) return out;
  const byGroup = new Map<string, MatchLike[]>();
  for (const m of qual) {
    const g = str(m.groupId);
    if (!byGroup.has(g)) byGroup.set(g, []);
    byGroup.get(g)!.push(m);
  }
  for (const [g, ms] of byGroup) {
    for (const r of rankMatches(ms, ctx, g).ranked) out.set(r.row.id, [-r.rank, ...recordKeys(r.row, STANDARD_RECORD_CRITERIA)]);
  }
  return out;
}

// ===== 순위 산출 범위·범위 밖 처리 (M1b) =====

interface Leftover { id: string; name: string; reached: Reached; depth: number[]; keys: number[] }

const reachedKey = (r: Reached | undefined) => `${r?.stageId ?? ''}|${r?.round ?? 0}`;

/**
 * rankingUpTo(N, 0 = 전원) 밖 처리. 범위 안 순위는 그대로, 밖은 outOfRange 정책.
 * 대진 밖 참가자(leftovers)는 더 멀리 간 사람부터(depth) 기록순으로 이어 붙인다(범위가 전원이면 기록순).
 */
function applyRange(placed: Placement[], leftovers: Leftover[], fr: FinalRankingRules, tie: (scope: string) => TieOpts): FinalRankingView {
  const upTo = fr.rankingUpTo;
  const policy = upTo <= 0 ? (fr.outOfRange === 'joint_round' ? 'joint_round' : 'record') : fr.outOfRange;
  const unranked: UnrankedEntry[] = [];
  const inRange = placed.filter(p => upTo <= 0 || p.place <= upTo);
  const beyond = placed.filter(p => upTo > 0 && p.place > upTo);
  if (policy === 'unranked') {
    for (const p of beyond) unranked.push({ id: p.id, name: p.name, reached: p.reached ?? { round: 0 }, reason: 'out_of_range' });
    for (const l of leftovers) unranked.push({ id: l.id, name: l.name, reached: l.reached, reason: 'out_of_range' });
    return { placements: inRange, unranked };
  }
  const out = [...inRange];
  if (policy === 'joint_round') {
    const groups = new Map<string, Placement[]>();
    for (const p of beyond) {
      const k = reachedKey(p.reached);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(p);
    }
    for (const g of groups.values()) {
      const min = Math.min(...g.map(p => p.place));
      for (const p of g) out.push({ ...p, place: min, joint: g.length > 1, basis: 'round', unresolved: undefined });
    }
  } else out.push(...beyond);
  if (leftovers.length > 0) {
    const max = out.length > 0 ? Math.max(...out.map(p => p.place)) : 0;
    let next = max + out.filter(p => p.place === max).length;
    if (out.length === 0) next = 1;
    const groups = new Map<string, Leftover[]>();
    for (const l of [...leftovers].sort((a, b) => cmpDesc(a.depth, b.depth))) {
      const k = l.depth.join(',');
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(l);
    }
    for (const g of groups.values()) {
      const joint = policy === 'joint_round';
      for (const x of placeTier(g, next, l => l.keys, { ...tie(`out_${next}`), joint })) {
        out.push({ id: x.item.id, name: x.item.name, place: x.place, joint: x.joint, basis: joint ? 'round' : 'qualifying_record', ...(x.unresolved ? { unresolved: true } : {}), reached: x.item.reached });
      }
      next += g.length;
    }
  }
  for (const p of out) if (p.unresolved === undefined) delete p.unresolved;
  return { placements: out.sort((a, b) => a.place - b.place), unranked };
}

// ===== 관리자 순위 이동·불참 (M1b) =====

export interface PlaceOverride { place: number; at: number; note?: string }

export function placeOverridesOf(t: unknown): Record<string, PlaceOverride> {
  const out: Record<string, PlaceOverride> = {};
  const raw = isObject(t) ? t.placeOverrides : null;
  if (!isObject(raw)) return out;
  for (const [id, v] of Object.entries(raw)) {
    if (!isObject(v) || typeof v.place !== 'number' || v.place < 1) continue;
    out[id] = { place: Math.floor(v.place), at: typeof v.at === 'number' ? v.at : 0, ...(typeof v.note === 'string' && v.note ? { note: v.note } : {}) };
  }
  return out;
}

export function dnpIdsOf(t: unknown): Set<string> {
  const raw = isObject(t) ? t.dnp : null;
  return new Set(isObject(raw) ? Object.entries(raw).filter(([, v]) => v === true).map(([k]) => k) : []);
}

/**
 * 불참(DNP): 순위에서 빼고 아래 순위를 당긴다(순위 없음 + 사유).
 * 관리자 순위 이동: 그 자리를 가진 사람과 맞바꾼다(순위가 없던 사람이면 그 자리부터 한 칸씩 민다). 다시 계산해도 유지된다.
 */
export function applyAdminPlaces(view: FinalRankingView, tournament: unknown): FinalRankingView {
  const dnp = dnpIdsOf(tournament);
  const overrides = placeOverridesOf(tournament);
  if (dnp.size === 0 && Object.keys(overrides).length === 0) return view;
  let placements = view.placements.map(p => ({ ...p }));
  const unranked = view.unranked.filter(u => !dnp.has(u.id));
  if (dnp.size > 0) {
    const removed = placements.filter(p => dnp.has(p.id));
    for (const r of removed) unranked.push({ id: r.id, name: r.name, reached: r.reached ?? { round: 0 }, reason: 'dnp' });
    for (const u of view.unranked) if (dnp.has(u.id)) unranked.push({ ...u, reason: 'dnp' });
    placements = placements.filter(p => !dnp.has(p.id)).map(p => ({ ...p, place: p.place - removed.filter(r => r.place < p.place).length }));
  }
  const fixed = new Set<string>();
  for (const [id, o] of Object.entries(overrides).sort((a, b) => a[1].at - b[1].at)) {
    if (dnp.has(id)) continue;
    let me = placements.find(p => p.id === id);
    if (!me) {
      const u = unranked.findIndex(x => x.id === id);
      if (u < 0) continue;
      const entry = unranked.splice(u, 1)[0];
      for (const p of placements) if (p.place >= o.place && !fixed.has(p.id)) p.place++;
      me = { id, name: entry.name, place: o.place, joint: false, basis: 'admin', reached: entry.reached };
      placements.push(me);
    } else {
      const other = placements.filter(p => p.id !== id && p.place === o.place && !fixed.has(p.id));
      if (me.place === o.place) {
        // 공동 순위 중 한 사람을 그 자리로 정함(풀리지 않은 동률 결정): 나머지는 한 칸 아래로
        for (const p of other) {
          p.place = o.place + 1;
          p.joint = other.length > 1;
          if (other.length <= 1) delete p.unresolved;
        }
      } else for (const p of other) { p.place = me.place; p.joint = other.length > 1; }
      me.place = o.place;
      me.joint = false;
      me.basis = 'admin';
      delete me.unresolved;
    }
    fixed.add(id);
  }
  return { placements: placements.sort((a, b) => a.place - b.place), unranked };
}

/**
 * 대회 노드로 최종 순위를 계산한다 (관리자·관전·챗봇·시뮬레이션 공통).
 * - 최종 순위 정책·순위결정전 판정: 대회 규칙
 * - 예선 성적순(qualifying_record)·대진 없는 리그 순위: 예선 스테이지 규칙(동률 기준·승점·부전승 집계)
 */
export function finalRankingFor(matches: ReadonlyArray<MatchLike>, tournament: TournamentLike | null | undefined): FinalRankingView {
  if (usesFlow(tournament)) return applyAdminPlaces(flowRanking(matches, tournament), tournament);
  const qual = toList<unknown>(tournament?.stages).filter(isObject).find(s => s.type === 'qualifying');
  const qualCtx = resultContextFor(tournament, 'standings', typeof qual?.id === 'string' ? qual.id : undefined);
  const ctx = resultContextFor(tournament);
  const hasBracket = matches.some(isMainBracket);
  const view = computeFinalRanking({ matches, ctx: hasBracket ? ctx : qualCtx, qualifyingKeys: qualifyingKeysFrom(matches, qualCtx), tournament, ...(hasBracket ? { rules: ctx.rules } : {}) });
  return applyAdminPlaces(view, tournament);
}

export function finalPlacementsFor(matches: ReadonlyArray<MatchLike>, tournament: TournamentLike | null | undefined): Placement[] {
  return finalRankingFor(matches, tournament).placements;
}

// ===== 다단계 흐름의 최종 순위 (M1a, M1b) =====

/** 단계 안의 순위 (1부터). 같은 값 = 공동. */
interface LocalPlace { id: string; name: string; place: number; joint: boolean; unresolved?: boolean; round: number }

function hasRealSideM(m: MatchLike): boolean {
  return isRealParticipantId(m.player1Id) || isRealParticipantId(m.player2Id) || isRealParticipantId(m.team1Id) || isRealParticipantId(m.team2Id);
}

/** 기록 비교 기준: 지정값, 없으면 조 크기가 같으면 승점 기준, 다르면 경기당 비율 */
function criteriaFor(stage: FlowStage, sizes: number[]): readonly RecordCriterion[] {
  if (stage.flow?.placesCriteria) return stage.flow.placesCriteria;
  return new Set(sizes).size > 1 ? FAIR_RECORD_CRITERIA : STANDARD_RECORD_CRITERIA;
}

/** 앞 조별 단계 성적 키 (없으면 가장 뒤) */
function priorKeys(ctx: FlowContext, stage: FlowStage, people: readonly Person[]): Map<string, number[]> {
  const prior = new Map(people.map(p => [p.id, priorGroupStanding(ctx, stage.order, p.id)]));
  const crit = criteriaFor(stage, [...prior.values()].filter(Boolean).map(x => x!.size));
  const out = new Map<string, number[]>();
  for (const p of people) {
    const x = prior.get(p.id);
    out.set(p.id, x ? [-x.rank, ...recordKeys(x.row, crit)] : [Number.NEGATIVE_INFINITY]);
  }
  return out;
}

/** 토너먼트 단계의 순위 묶음 (위에서부터): 결승 승자, 결승 패자, 3/4위전(또는 4강 패자), 앞 라운드 패자 ... */
function knockoutTiers(stage: FlowStage, ms: ReadonlyArray<MatchLike>, tournament: TournamentLike | null | undefined): Array<{ people: Person[]; round: number }> | null {
  const f = stage.flow!;
  const byKey = new Map<string, MatchLike>();
  for (const m of ms) if (str(m.matchKey)) byKey.set(str(m.matchKey), m);
  if (byKey.size === 0) return null;
  const size = nextPowerOfTwo(Math.max(2, (f.slots ?? []).length));
  const total = Math.log2(size);
  const played = Math.min(total, f.rounds && f.rounds > 0 ? f.rounds : total);
  const out = (key: string) => { const m = byKey.get(key); return m ? matchOutcome(m, tournament) : null; };
  const losersOf = (r: number) => {
    const list: Person[] = [];
    for (let k = 1; k <= size / Math.pow(2, r); k++) { const o = out(`R${r}-M${k}`); if (o?.loser) list.push(o.loser); }
    return list;
  };
  const tiers: Array<{ people: Person[]; round: number }> = [];
  const push = (people: Array<Person | null | undefined>, round: number) => {
    const list = people.filter((x): x is Person => !!x);
    if (list.length > 0) tiers.push({ people: list, round });
  };
  let r = played;
  if (played === total) {
    const fin = out(`R${total}-M1`);
    push([fin?.winner], 2);
    push([fin?.loser], 2);
    r = total - 1;
    if (total >= 2) {
      const p3 = f.thirdPlace ? out('P3') : null;
      if (p3) { push([p3.winner], 4); push([p3.loser], 4); } else push(losersOf(total - 1), 4);
      r = total - 2;
    }
  } else {
    const survivors: Person[] = [];
    for (let k = 1; k <= size / Math.pow(2, played); k++) { const o = out(`R${played}-M${k}`); if (o?.winner) survivors.push(o.winner); }
    push(survivors, size / Math.pow(2, played));
  }
  for (; r >= 1; r--) push(losersOf(r), size / Math.pow(2, r - 1));
  return tiers;
}

function localPlacesOf(ctx: FlowContext, stage: FlowStage, ms: ReadonlyArray<MatchLike>, tournament: TournamentLike | null | undefined, onlyGroups?: readonly string[]): LocalPlace[] {
  const rules = resultContextFor(tournament, 'standings', stage.id).rules;
  const joint = stage.flow?.placesPolicy === 'joint';
  const out: LocalPlace[] = [];
  if (stage.flow?.generator === 'knockout') {
    const tiers = knockoutTiers(stage, ms, tournament);
    if (!tiers) return [];
    let pos = 1;
    for (const t of tiers) {
      const keys = priorKeys(ctx, stage, t.people);
      for (const x of placeTier(t.people, pos, p => keys.get(p.id) ?? [], tieOpts(rules, tournament, `place_${stage.id}_${pos}`, joint))) {
        out.push({ id: x.item.id, name: x.item.name, place: x.place, joint: x.joint, ...(x.unresolved ? { unresolved: true } : {}), round: t.round });
      }
      pos += t.people.length;
    }
    return out;
  }
  const gids = onlyGroups ? [...onlyGroups] : groupIdsOf(ctx, stage);
  if (gids.length === 0) return [];
  if (gids.length === 1) {
    const ranking = groupRankingOf(ctx, stage, gids[0]).ranking;
    const counts = new Map<number, number>();
    for (const r of ranking.ranked) counts.set(r.rank, (counts.get(r.rank) || 0) + 1);
    return ranking.ranked.map(r => ({ id: r.row.id, name: r.row.name, place: r.rank, joint: (counts.get(r.rank) || 0) > 1, ...(r.tied ? { unresolved: true } : {}), round: 0 }));
  }
  // 여러 조: 조 순위 → (record) 기록 → 결정 → 추첨 / (joint) 같은 조 순위끼리 공동
  const rows: Array<{ id: string; name: string; groupRank: number; row: StandingRow; size: number; unresolved: boolean }> = [];
  for (const g of gids) {
    const info = groupRankingOf(ctx, stage, g);
    for (const r of info.ranking.ranked) rows.push({ id: r.row.id, name: r.row.name, groupRank: r.rank, row: r.row, size: info.size, unresolved: r.tied });
  }
  const crit = criteriaFor(stage, gids.map(g => groupRankingOf(ctx, stage, g).size));
  const ranks = [...new Set(rows.map(r => r.groupRank))].sort((a, b) => a - b);
  let pos = 1;
  for (const rank of ranks) {
    const tier = rows.filter(r => r.groupRank === rank);
    for (const x of placeTier(tier, pos, p => recordKeys(p.row, crit), tieOpts(rules, tournament, `place_${stage.id}_${pos}`, joint))) {
      out.push({ id: x.item.id, name: x.item.name, place: x.place, joint: x.joint, ...(x.unresolved || x.item.unresolved ? { unresolved: true } : {}), round: 0 });
    }
    pos += tier.length;
  }
  return out;
}

/** 조별 단계의 조 (흐름 조, 없으면 기존 조 편성·경기의 조). 참가자가 한 명도 없는 흐름 조는 뺀다. */
function groupIdsOf(ctx: FlowContext, stage: FlowStage): string[] {
  if (!stage.flow?.groups) return sourceGroupIds(stage, ctx.matches);
  const res = resolveFlowStage(ctx, stage.id);
  return stage.flow.groups.map(g => g.id).filter(id => {
    const d = res.destinations.find(x => x.groupId === id);
    return !d || d.slots.some(s => s.state.state !== 'empty');
  });
}

/**
 * 토너먼트 단계가 끝났는가: 만들어진 경기(키 R{n}-M{k}, P3)가 모두 끝나야 한다. 아직 자리가 비어 있는
 * 뒤 라운드·3/4위전도 센다(진출 반영 전이거나 autoAdvance가 꺼진 때). 다만 양쪽 다 부전승으로만 이어져
 * 영영 채워지지 않을 경기(BYE 대 BYE에서만 오는 경기)는 뺀다.
 */
function knockoutStageDone(ms: ReadonlyArray<MatchLike>): boolean {
  const byKey = new Map<string, MatchLike>();
  for (const m of ms) if (str(m.matchKey)) byKey.set(str(m.matchKey), m);
  if (byKey.size === 0) return ms.every(m => m.status === 'completed' || !hasRealSideM(m));
  const memo = new Map<string, boolean>();
  const roundOf = (key: string) => Number(/^R(\d+)-M\d+$/.exec(key)?.[1] ?? 0);
  const maxRound = Math.max(0, ...[...byKey.keys()].map(roundOf));
  /** 실제 참가자가 절대 오지 않는 경기 */
  const dead = (key: string): boolean => {
    if (memo.has(key)) return memo.get(key)!;
    const m = byKey.get(key);
    let out: boolean;
    if (!m) out = true;
    else if (hasRealSideM(m)) out = false;
    else if (key === 'P3') {
      // 3/4위전은 4강 패자가 온다. 4강이 부전승(또는 빈 경기)이면 그 패자는 없다.
      const semis = [...byKey.keys()].filter(k => roundOf(k) === maxRound - 1 && maxRound > 1);
      out = semis.length > 0 && semis.every(k => { const s = byKey.get(k)!; return s.status === 'completed' && (!!s.isBye || dead(k)); });
    } else {
      const mm = /^R(\d+)-M(\d+)$/.exec(key);
      const r = Number(mm?.[1] ?? 0);
      const k = Number(mm?.[2] ?? 0);
      out = r <= 1 ? true : dead(`R${r - 1}-M${2 * k - 1}`) && dead(`R${r - 1}-M${2 * k}`);
    }
    memo.set(key, out);
    return out;
  };
  return [...byKey.entries()].every(([key, m]) => m.status === 'completed' || dead(key));
}

/** 단계 경기의 실제 참가자 ID */
function realEntrantIds(ms: ReadonlyArray<MatchLike>): Set<string> {
  const ids = new Set<string>();
  for (const m of ms) for (const v of [m.player1Id, m.player2Id, m.team1Id, m.team2Id]) if (isRealParticipantId(v)) ids.add(v as string);
  return ids;
}

/** 단계가 끝났는가 (조: 모든 조 완료, 1명 조는 경기 없이 완료 / 토너먼트: 모든 경기 완료) */
function stageDone(ctx: FlowContext, stage: FlowStage, ms: ReadonlyArray<MatchLike>): boolean {
  if (stage.flow?.generator === 'knockout') {
    const playable = ms.filter(hasRealSideM);
    return playable.length > 0 && playable.every(m => m.status === 'completed') && knockoutStageDone(ms);
  }
  const gids = groupIdsOf(ctx, stage);
  return gids.length > 0 && gids.every(g => groupRankingOf(ctx, stage, g).complete);
}

/** 토너먼트 경기 키 → 그 라운드 인원 */
function koRoundOf(stage: FlowStage, matchKey: string): number {
  const size = nextPowerOfTwo(Math.max(2, (stage.flow?.slots ?? []).length));
  if (matchKey === 'P3') return 4;
  const r = Number(/^R(\d+)-/.exec(matchKey)?.[1] ?? 0);
  return r > 0 ? size / Math.pow(2, r - 1) : 0;
}

/**
 * 다단계 흐름의 최종 순위: 순위 범위(flow.places)·순위 직접 지정(rankPlaces/matchPlaces)을 선언한 단계마다,
 * 그 단계에서 다음 단계로 가지 않는 참가자에게 순위를 준다.
 * - 직접 지정이 먼저, 나머지는 단계 안 순위 순서로 범위의 남은 순위 앞에서부터.
 * - 단계가 끝나고, 그 단계를 참조하는 뒤 단계의 자리가 모두 풀린 뒤에만 정한다(아니면 미정).
 * - 같은 단계 안 순위가 경기로 갈리지 않으면 앞 조별 단계 성적 → 동률 결정 → 추첨(고유 순위, 기본), joint면 공동.
 * - 순위 산출 범위 밖 순위 결정 단계는 경기를 만들지 않으므로 건너뛰고, 그 참가자는 범위 밖 정책으로.
 */
export function flowPlacements(matches: ReadonlyArray<MatchLike>, tournament: TournamentLike | null | undefined, ctxIn?: FlowContext): Placement[] {
  return flowRanking(matches, tournament, ctxIn).placements;
}

export function flowRanking(matches: ReadonlyArray<MatchLike>, tournament: TournamentLike | null | undefined, ctxIn?: FlowContext): FinalRankingView {
  const ctx = ctxIn ?? createFlowContext(tournament, matches);
  const rules = resultContextFor(tournament).rules;
  const fr = rules.finalRanking;
  const upTo = fr.rankingUpTo;
  const out: Placement[] = [];
  const placed = new Set<string>();
  let allDone = true;
  for (const stage of ctx.stages) {
    const f = stage.flow;
    const ms = stageMatchesOf(stage, matches);
    if (f && stageBeyondRange(f, upTo)) continue; // 범위 밖: 경기 없음
    const done = (f || ms.length > 0) ? stageDone(ctx, stage, ms) : true;
    if (!done) allDone = false;
    const claimed = claimedPlaces(f);
    if (!f || claimed.length === 0 || !done) continue;
    // 뒤 단계가 데려간 참가자 (그 자리들이 모두 풀려야 한다)
    const consumed = new Set<string>();
    let undecided = false;
    for (const later of ctx.stages) {
      if (!later.flow || later.order < stage.order || later.id === stage.id) continue;
      const refsHere = destinationsOf(later).some(d => d.refs.some(r => slotSourceStageIds(later, r).includes(stage.id)));
      if (!refsHere) continue;
      const res = resolveFlowStage(ctx, later.id);
      for (const d of res.destinations) {
        for (const s of d.slots) {
          const fromHere = slotSourceStageIds(later, s.ref).includes(stage.id);
          if (!fromHere && !s.override) continue;
          if (s.state.state === 'pending' || s.state.state === 'blocked') { if (fromHere) undecided = true; continue; }
          if (s.state.state === 'resolved') consumed.add(s.state.entrant.id);
        }
      }
    }
    if (undecided) { allDone = false; continue; }
    // 직접 지정 순위
    const explicit = new Map<string, Placement>();
    for (const rp of f.rankPlaces ?? []) {
      const gids = groupIdsOf(ctx, stage);
      const gid = rp.groupId ?? (gids.length === 1 ? gids[0] : '');
      if (!gid) continue;
      const ranking = groupRankingOf(ctx, stage, gid).ranking;
      const r = ranking.ranked[rp.rank - 1];
      if (!r || consumed.has(r.row.id) || placed.has(r.row.id)) continue;
      explicit.set(r.row.id, { id: r.row.id, name: r.row.name, place: rp.place, joint: false, basis: 'stage', ...(r.tied ? { unresolved: true } : {}), reached: { stageId: stage.id, stageName: stage.name, round: 0 } });
    }
    for (const mp of f.matchPlaces ?? []) {
      const m = ms.find(x => str(x.matchKey) === mp.matchKey);
      const o = m ? matchOutcome(m, tournament) : null;
      const round = koRoundOf(stage, mp.matchKey);
      for (const [who, place] of [[o?.winner, mp.winner], [o?.loser, mp.loser]] as const) {
        if (!who || !place || consumed.has(who.id) || placed.has(who.id)) continue;
        explicit.set(who.id, { id: who.id, name: who.name, place, joint: false, basis: 'stage', reached: { stageId: stage.id, stageName: stage.name, round } });
      }
    }
    // 순위를 나눠 주는 단위: 자기 범위를 가진 조마다 하나, 나머지(토너먼트 또는 범위 없는 조들)는 단계 범위
    const ownRange = f.generator === 'round_robin' ? (f.groups ?? []).filter(g => g.places) : [];
    const activeGroups = f.generator === 'round_robin' ? groupIdsOf(ctx, stage) : [];
    const units: Array<{ groups?: string[]; range: { from: number; to: number } | undefined }> = [
      ...ownRange.filter(g => activeGroups.includes(g.id)).map(g => ({ groups: [g.id], range: g.places })),
      { groups: f.generator === 'round_robin' ? activeGroups.filter(id => !ownRange.some(g => g.id === id)) : undefined, range: f.places },
    ];
    const unitLocals = units.map(u => ({ u, local: u.groups && u.groups.length === 0 ? [] : localPlacesOf(ctx, stage, ms, tournament, u.groups) }));
    // 안전장치: 다음 단계로 가지 않는 참가자가 모두 단계 안 순위를 받아야 정한다(일부만 정해지면 잘못된 순위가 나온다)
    const localIds = new Set(unitLocals.flatMap(x => x.local.map(p => p.id)));
    if (f.generator === 'knockout' && [...realEntrantIds(ms)].some(id => !consumed.has(id) && !placed.has(id) && !localIds.has(id) && !explicit.has(id))) continue;
    for (const p of explicit.values()) { out.push(p); placed.add(p.id); }
    const usedPlaces = new Set([...explicit.values()].map(p => p.place));
    for (const { u, local: all } of unitLocals) {
      if (!u.range) continue;
      const r = u.range;
      const free = Array.from({ length: r.to - r.from + 1 }, (_, i) => r.from + i).filter(p => !usedPlaces.has(p));
      const local = all.filter(p => !consumed.has(p.id) && !placed.has(p.id));
      const counts = new Map<number, number>();
      for (const p of local) counts.set(p.place, (counts.get(p.place) || 0) + 1);
      for (const p of local) {
        const better = local.filter(x => x.place < p.place).length;
        const place = free[better] ?? (free.length > 0 ? free[free.length - 1] + 1 + better - free.length : 0);
        if (!place) continue;
        out.push({ id: p.id, name: p.name, place, joint: (counts.get(p.place) || 0) > 1, basis: 'stage', ...(p.unresolved ? { unresolved: true } : {}), reached: { stageId: stage.id, stageName: stage.name, round: p.round } });
        placed.add(p.id);
      }
    }
  }

  // 순위 결정 단계에 들어가지 않은 참가자 (예선 탈락, 범위 밖 단계로 간 사람): 모든 단계가 끝난 뒤
  const leftovers: Leftover[] = [];
  if (allDone) {
    const last = new Map<string, { stage: FlowStage; round: number; name: string }>();
    for (const stage of ctx.stages) {
      for (const m of stageMatchesOf(stage, matches)) {
        for (const side of [1, 2] as const) {
          const s = sideOf(m, side);
          if (!isRealParticipantId(s.id) || placed.has(s.id)) continue;
          const round = stage.flow?.generator === 'knockout' ? koRoundOf(stage, str(m.matchKey)) : 0;
          const prev = last.get(s.id);
          if (!prev || prev.stage.order < stage.order || (prev.stage.id === stage.id && round > 0 && round < prev.round)) last.set(s.id, { stage, round, name: s.name });
        }
      }
    }
    for (const [id, x] of last) {
      let keys: number[] = [Number.NEGATIVE_INFINITY];
      if (x.stage.flow?.generator !== 'knockout') {
        for (const g of groupIdsOf(ctx, x.stage)) {
          const info = groupRankingOf(ctx, x.stage, g);
          const r = info.ranking.ranked.find(y => y.row.id === id);
          if (r) { keys = [-r.rank, ...recordKeys(r.row, criteriaFor(x.stage, groupIdsOf(ctx, x.stage).map(gg => groupRankingOf(ctx, x.stage, gg).size)))]; break; }
        }
      } else keys = priorKeys(ctx, x.stage, [{ id, name: x.name }]).get(id) ?? keys;
      leftovers.push({ id, name: x.name, reached: { stageId: x.stage.id, stageName: x.stage.name, round: x.round }, depth: [x.stage.order, x.round > 0 ? -x.round : -1e9], keys });
    }
  }
  return applyRange(out.sort((a, b) => a.place - b.place), leftovers, fr, scope => tieOpts(rules, tournament, scope, false));
}

// ===== 혼성 부 성별 시상 (M1b, 부 모델 전 단계) =====

export interface GenderAwardSpec {
  /** 성별마다 따로 주는 상위 순위 수 (기본 1: 남자 1위, 여자 1위) */
  separateTop: number;
  /** 그 뒤 성별 구분 없이 주는 순위 수 (예: 2 → 2·3위) */
  combined: number;
}

export interface GenderAward {
  /** 성별 시상이면 그 성별, 통합 시상이면 null */
  gender: string | null;
  /** 시상 순위 (성별 시상 1..separateTop, 통합 separateTop+1 ..) */
  place: number;
  id: string;
  name: string;
  /** final = 최종 순위로, qualifying_record = 최종 순위 안에 그 성별이 없어 예선 성적으로 */
  basis: 'final' | 'qualifying_record';
}

/**
 * 혼성 부의 보조 순위: 성별마다 최종 순위가 가장 높은 사람(들)을 따로 시상하고, 나머지는 통합 순위로 이어서 시상한다.
 * 최종 순위 안에 그 성별이 없으면(1~4위가 모두 남자 등) 예선 성적 순서(fallbackOrder)에서 고른다.
 */
export function genderAwards(
  placements: readonly Placement[],
  genderOf: (id: string) => string | undefined,
  genders: readonly string[],
  spec: GenderAwardSpec,
  fallbackOrder: readonly string[] = [],
  names: ReadonlyMap<string, string> = new Map(),
): GenderAward[] {
  const sorted = [...placements].sort((a, b) => a.place - b.place);
  const used = new Set<string>();
  const out: GenderAward[] = [];
  const top = Math.max(0, Math.floor(spec.separateTop));
  for (const g of genders) {
    for (let k = 1; k <= top; k++) {
      const p = sorted.find(x => !used.has(x.id) && genderOf(x.id) === g);
      if (p) { used.add(p.id); out.push({ gender: g, place: k, id: p.id, name: p.name, basis: 'final' }); continue; }
      const id = fallbackOrder.find(x => !used.has(x) && genderOf(x) === g);
      if (id) { used.add(id); out.push({ gender: g, place: k, id, name: names.get(id) || id, basis: 'qualifying_record' }); }
    }
  }
  let place = top + 1;
  for (const p of sorted) {
    if (place > top + Math.max(0, Math.floor(spec.combined))) break;
    if (used.has(p.id)) continue;
    used.add(p.id);
    out.push({ gender: null, place: place++, id: p.id, name: p.name, basis: 'final' });
  }
  return out;
}
