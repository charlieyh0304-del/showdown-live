// 자동 생성 사본: 원본은 src/shared/rules/. 직접 고치지 말고 node scripts/sync-shared-rules.mjs를 실행하세요.
/**
 * 다단계 대회 흐름과 진출 매핑 (M1a).
 *
 * 대회 = 단계(stage)의 목록. 각 단계의 참가자는 앞 단계를 가리키는 "출처 참조(SourceRef)" 목록으로 정한다.
 * - rank:       {stageId, groupId, rank}              예선 A조 1위
 * - bestOfRank: {stageId, rank, index, groupIds?}     2위 중 성적 index번째 (조 간 비교, 와일드카드)
 * - match:      {stageId, matchKey, outcome}          2위 결정전 R1-M1 승자 / 패자
 * - entrant:    {id}                                  등록 참가자 직접 지정 (첫 단계, 시드 추첨 결과)
 * - bye:        부전승 자리 (토너먼트에서만)
 * - seed:       {stageId, ranks, index, ...}             여러 조의 진출자를 기록으로 다시 매긴 시드 index번 (M1b, 1:16, 8:9 ...)
 * - draw:       {pot}                                    조건부 추첨: 그 포트(예: 조 2·3위 풀)에서 뽑는 자리 (M1b)
 * 참조 하나는 최대 한 명으로 풀린다. 범위("1~2위", 모든 조)는 expandRanks 같은 도우미가 여러 참조로 펼친다.
 *
 * 단계 종류 (StageFlow.generator)
 * - round_robin: 목적지 조(FlowGroup)마다 참조 목록. 조별 풀리그를 만든다. groups가 없으면 기존 조 편성(stage.groups)을 쓴다.
 * - knockout: 1라운드 자리(slots)마다 참조 하나. 어떤 대진(A1-F2, A1-B1 ...)이든 가능. rounds로 앞 몇 라운드만 치를 수 있다(2위 결정전).
 * 프리셋(cross·snake·same_rank·seeded)은 참조 목록을 만들어 주는 시작점일 뿐이고, 관리자가 모든 자리를 고칠 수 있다.
 *
 * 풀이(resolveFlowStage): 출처 조/경기가 끝나면 순위 규칙(rankMatches, 동률 규칙, 관리자 동률 결정)으로 참조를 실제 참가자로 바꾼다.
 * - 조 단위로 따로 풀린다(그 조의 출처가 모두 끝났으면 다른 조를 기다리지 않는다).
 * - 미해결 동률이 서로 다른 목적지로 가는 순위에 걸치면 막는다(blocked). 같은 목적지로 가면 순서가 상관없으므로 막지 않는다.
 * - 관리자가 고친 자리(overrides)는 다시 풀어도 유지된다(관리자가 되돌릴 때까지).
 *
 * 순수 모듈. functions/src/shared/rules/progression.ts는 이 파일의 사본이다(scripts/sync-shared-rules.mjs).
 */
import { isObject, toList, type TournamentLike } from './competitionRules';
import { rankMatches } from './qualification';
import { aggregateStandings, emptyRow, normalizeResult, normalizeResults, resultContextFor, sideOf, type MatchLike, type StandingRow } from './standings';
import { rankStandings, type RankingResult, type UnresolvedTie } from './tiebreak';
import { FAIR_RECORD_CRITERIA, orderByRecord, parseCriteria, type RecordCriterion } from './recordOrder';
import { drawPots, type DrawEntrant, type DrawRelaxation } from './flowDraw';
import { crossGroupSeedOrder, nextPowerOfTwo, placeSeeds, standardSeedPositions } from './seeding';
import { seededShuffle } from './rng';
import { isRealParticipantId } from './walkover';

// ===== 타입 =====

export type FlowOutcome = 'winner' | 'loser';

export interface RankRef { kind: 'rank'; stageId: string; groupId: string; rank: number }
/**
 * 조 간 비교(와일드카드): 그 순위 선수들 중 성적 index번째.
 * - groupIds: 후보 조 직접 지정 / minGroupSize: 이 인원 이상인 조만 후보 (예: 4명 조의 3위만)
 * - criteria: 비교 기준 (없으면 단계 동률 규칙). 조 크기가 다르면 승률 등 비율 기준
 * - vsTopN: 자기 조 상위 N명과 치른 경기만으로 비교 (조 크기가 달라도 공정: "1·2위와의 경기로만")
 */
export interface BestOfRankRef {
  kind: 'bestOfRank'; stageId: string; rank: number; index: number; groupIds?: string[];
  minGroupSize?: number; criteria?: RecordCriterion[]; vsTopN?: number;
}
export interface MatchRef { kind: 'match'; stageId: string; matchKey: string; outcome: FlowOutcome }
export interface EntrantRef { kind: 'entrant'; id: string; name?: string }
export interface ByeRef { kind: 'bye' }
/**
 * 전체 재순위 시드 (M1b): 여러 조의 ranks위 선수(+ extra: 다른 순위 중 상위 몇 명)를 기록으로 1..N 다시 매긴 뒤 index번.
 * tierFirst(기본 true)면 조 순위가 먼저(1위들 → 2위들 ...), 같은 조 순위끼리 기록 순. false면 기록만.
 */
export interface SeedRef {
  kind: 'seed'; stageId: string; index: number; ranks: number[]; groupIds?: string[];
  tierFirst?: boolean; criteria?: RecordCriterion[]; vsTopN?: number;
  extra?: { rank: number; count: number; minGroupSize?: number };
}
/** 조건부 추첨 자리 (M1b): 같은 단계 flow.pots의 그 포트에서 seed로 뽑는다 */
export interface DrawRef { kind: 'draw'; pot: string }
export type SourceRef = RankRef | BestOfRankRef | MatchRef | EntrantRef | ByeRef | SeedRef | DrawRef;
export type SourceRefKind = SourceRef['kind'];
export const SOURCE_REF_KINDS: readonly SourceRefKind[] = ['rank', 'bestOfRank', 'seed', 'match', 'entrant', 'draw', 'bye'];

export type FlowGenerator = 'round_robin' | 'knockout';
export const FLOW_GENERATORS: readonly FlowGenerator[] = ['round_robin', 'knockout'];
/** main: 순위를 가리는 본 단계, playoff: 다음 단계 진출자를 가리는 결정전, classification: 순위 결정 그룹 */
export type FlowRole = 'main' | 'playoff' | 'classification';
export const FLOW_ROLES: readonly FlowRole[] = ['main', 'playoff', 'classification'];
export type FlowPreset = 'cross' | 'snake' | 'same_rank' | 'seeded' | 'custom' | 'adjacent' | 'skip' | 'fold' | 'same_rank_pairs' | 'record_seed' | 'pots' | 'all_places' | 'quick';
export const FLOW_PRESETS: readonly FlowPreset[] = ['cross', 'snake', 'same_rank', 'seeded', 'custom', 'adjacent', 'skip', 'fold', 'same_rank_pairs', 'record_seed', 'pots', 'all_places', 'quick'];
/** 경기로 갈리지 않는 사람끼리의 순위: record = 기록 → 추첨(저장된 seed)으로 고유 순위(기본), joint = 공동 순위 */
export type PlacesPolicy = 'record' | 'joint';
/** 앞 단계 결과 이월: points = 앞 단계에서 이미 만난 경기 결과를 순위표에 넣고 다시 경기, matches = 넣고 다시 경기하지 않음 */
export type CarryOver = 'none' | 'points' | 'matches';

export interface FlowGroup {
  id: string; name: string; entrants: SourceRef[];
  /** 같은 상대와 경기 수 (기본: 단계의 legs, 없으면 1). 2 = 더블 라운드로빈 */
  legs?: number;
  /** 이 조가 정하는 최종 순위 범위 (조마다 다른 범위: F조 13~20위, G조 21~25위). 없으면 단계 범위(places)를 조끼리 나눠 쓴다. */
  places?: PlaceRange;
}

export interface PlaceRange { from: number; to: number }

/** 조건부 추첨 포트: 참조 목록 (예: 조 2위 전원 + 3위 중 상위 4명) */
export interface FlowPot { id: string; name: string; members: SourceRef[] }

export interface FlowDrawSettings {
  /** 추첨 seed (없으면 tournament.drawSeed) */
  seed?: string;
  /** 같은 출처 조끼리 1라운드에서 만나지 않게 */
  avoidSameGroup?: boolean;
  /** 같은 소속(시·도/국가/클럽)끼리 1라운드에서 만나지 않게 */
  avoidSameAffiliation?: boolean;
  /** 참가자 ID → 소속 (정의할 때 저장해 서버·화면이 같은 추첨 결과를 낸다) */
  affiliations?: Record<string, string>;
}

/** 조 순위 → 최종 순위 바로 지정 (그 조 k위 = p위). groupId가 없으면 모든 조의 k위(조가 하나일 때) */
export interface RankPlace { groupId?: string; rank: number; place: number }
/** 토너먼트 경기 결과 → 최종 순위 (예: R1-M1 승자 17위, 패자 18위) */
export interface MatchPlace { matchKey: string; winner?: number; loser?: number }

export interface StageFlow {
  generator: FlowGenerator;
  role?: FlowRole;
  /** round_robin 목적지 조. 없으면 기존 조 편성(stage.groups)을 쓴다(첫 예선 단계). */
  groups?: FlowGroup[];
  /** knockout 1라운드 자리 (길이 = 대진 크기, 2의 거듭제곱). [2k], [2k+1]이 1라운드 k번째 경기 */
  slots?: SourceRef[];
  /** knockout: 앞에서부터 이 라운드 수만 치른다 (2위 결정전 = 1). 없으면 결승까지. */
  rounds?: number;
  /** knockout: 3/4위 결정전 */
  thirdPlace?: boolean;
  /** 이 단계가 정하는 최종 순위 범위 (다음 단계로 가지 않는 참가자에게 준다) */
  places?: PlaceRange;
  /** 경기로 갈리지 않는 사람끼리(여러 조의 같은 순위, 같은 라운드 탈락자): record = 기록 → 추첨으로 고유 순위(기본), joint = 공동 */
  placesPolicy?: PlacesPolicy;
  /** 조 순위 → 최종 순위 직접 지정 (일부 순위는 다음 단계, 나머지는 바로 최종 순위) */
  rankPlaces?: RankPlace[];
  /** 토너먼트 경기 결과 → 최종 순위 직접 지정 (같은 순위끼리 단판 순위전 등) */
  matchPlaces?: MatchPlace[];
  /** round_robin: 같은 상대와 경기 수 (2 = 더블 라운드로빈) */
  legs?: number;
  /** round_robin: 앞 단계 결과 이월 */
  carryOver?: CarryOver;
  /** knockout: 조건부 추첨 포트 (자리 참조 {kind:'draw', pot}) */
  pots?: FlowPot[];
  /** knockout: 추첨 설정 (seed, 제약) */
  draw?: FlowDrawSettings;
  /** 경기로 갈리지 않는 사람끼리 기록 비교 기준 (없으면: 조 크기가 같으면 승점 → 세트 득실 → 점수 득실 → 득점, 다르면 경기당 비율) */
  placesCriteria?: RecordCriterion[];
  /** 마지막으로 쓴 프리셋 (표시용) */
  preset?: FlowPreset;
  /** 부(division) 대비: 그대로 경기에 넘긴다 */
  divisionId?: string;
}

/** 관리자가 고친 자리 (tournament.flowOverrides[stageId][slotKey]). id ''는 "비움(부전승)". */
export interface FlowOverride { id: string; name: string; at: number }

export interface FlowSourceGroup { id: string; name: string; memberIds: string[] }

export interface FlowStage {
  id: string;
  name: string;
  order: number;
  type: string;
  /** 이 단계의 조 (참조 대상): 흐름 조 또는 기존 조 편성 */
  groups: FlowSourceGroup[];
  flow: StageFlow | null;
  /** 이 단계에서 BYE를 부전승(11:0)으로 기록에 넣는가 (stage.rules.walkover.byeCountsAsWalkover, 없으면 대회 규칙) */
  byeCountsAsWalkover?: boolean;
}

export interface FlowTournamentLike extends TournamentLike {
  flowOverrides?: unknown;
  flowGenerated?: unknown;
  /** 추첨 seed (조건부 추첨·동률 추첨의 마지막 수단) */
  drawSeed?: unknown;
  /** 관리자가 옮긴 최종 순위 (finalRanking.ts placeOverridesOf) */
  placeOverrides?: unknown;
  /** 불참(DNP) 참가자 ID → true: 최종 순위에서만 뺀다(finalRanking.applyAdminPlaces). 남은 경기는 자동 부전패가 아니라 경기마다 부전승으로 기록해야 한다. */
  dnp?: unknown;
}

// ===== 읽기 (Firebase 배열/객체 모두 받는다) =====

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
function intAtLeast(v: unknown, min: number): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const n = Math.floor(v);
  return n >= min ? n : null;
}

export function parseRef(v: unknown): SourceRef | null {
  if (!isObject(v)) return null;
  switch (v.kind) {
    case 'rank': {
      const stageId = str(v.stageId);
      const rank = intAtLeast(v.rank, 1);
      if (!stageId || rank === null) return null;
      return { kind: 'rank', stageId, groupId: str(v.groupId), rank };
    }
    case 'bestOfRank': {
      const stageId = str(v.stageId);
      const rank = intAtLeast(v.rank, 1);
      const index = intAtLeast(v.index, 1);
      if (!stageId || rank === null || index === null) return null;
      const groupIds = toList<unknown>(v.groupIds).filter((g): g is string => typeof g === 'string');
      return { kind: 'bestOfRank', stageId, rank, index, ...(groupIds.length > 0 ? { groupIds } : {}), ...poolOptions(v) };
    }
    case 'seed': {
      const stageId = str(v.stageId);
      const index = intAtLeast(v.index, 1);
      const ranks = [...new Set(toList<unknown>(v.ranks).map(r => intAtLeast(r, 1)).filter((r): r is number => r !== null))].sort((a, b) => a - b);
      if (!stageId || index === null || ranks.length === 0) return null;
      const groupIds = toList<unknown>(v.groupIds).filter((g): g is string => typeof g === 'string');
      const out: SeedRef = { kind: 'seed', stageId, index, ranks, ...(groupIds.length > 0 ? { groupIds } : {}) };
      if (v.tierFirst === false) out.tierFirst = false;
      const po = poolOptions(v);
      if (po.criteria) out.criteria = po.criteria;
      if (po.vsTopN) out.vsTopN = po.vsTopN;
      if (isObject(v.extra)) {
        const rank = intAtLeast(v.extra.rank, 1);
        const count = intAtLeast(v.extra.count, 1);
        const mg = intAtLeast(v.extra.minGroupSize, 1);
        if (rank !== null && count !== null && !ranks.includes(rank)) out.extra = { rank, count, ...(mg !== null ? { minGroupSize: mg } : {}) };
      }
      return out;
    }
    case 'draw': {
      const pot = str(v.pot);
      return pot ? { kind: 'draw', pot } : null;
    }
    case 'match': {
      const stageId = str(v.stageId);
      const matchKey = str(v.matchKey);
      if (!stageId || !matchKey) return null;
      return { kind: 'match', stageId, matchKey, outcome: v.outcome === 'loser' ? 'loser' : 'winner' };
    }
    case 'entrant': {
      const id = str(v.id);
      if (!id) return null;
      return { kind: 'entrant', id, ...(str(v.name) ? { name: str(v.name) } : {}) };
    }
    case 'bye':
      return { kind: 'bye' };
    default:
      return null;
  }
}

/** 와일드카드·시드 공통 옵션 (minGroupSize, criteria, vsTopN) */
function poolOptions(v: Record<string, unknown>): { minGroupSize?: number; criteria?: RecordCriterion[]; vsTopN?: number } {
  const out: { minGroupSize?: number; criteria?: RecordCriterion[]; vsTopN?: number } = {};
  const mg = intAtLeast(v.minGroupSize, 1);
  if (mg !== null) out.minGroupSize = mg;
  const criteria = parseCriteria(v.criteria);
  if (criteria) out.criteria = criteria;
  const vs = intAtLeast(v.vsTopN, 1);
  if (vs !== null) out.vsTopN = vs;
  return out;
}

const BYE: ByeRef = { kind: 'bye' };
const refList = (v: unknown): SourceRef[] => toList<unknown>(v).map(r => parseRef(r) ?? BYE);

function placeMapsOf(v: Record<string, unknown>): { rankPlaces?: RankPlace[]; matchPlaces?: MatchPlace[] } {
  const out: { rankPlaces?: RankPlace[]; matchPlaces?: MatchPlace[] } = {};
  const rp = toList<unknown>(v.rankPlaces).filter(isObject).map(x => {
    const rank = intAtLeast(x.rank, 1);
    const place = intAtLeast(x.place, 1);
    return rank !== null && place !== null ? { ...(str(x.groupId) ? { groupId: str(x.groupId) } : {}), rank, place } : null;
  }).filter((x): x is RankPlace => !!x);
  if (rp.length > 0) out.rankPlaces = rp;
  const mp = toList<unknown>(v.matchPlaces).filter(isObject).map(x => {
    const matchKey = str(x.matchKey);
    const winner = intAtLeast(x.winner, 1);
    const loser = intAtLeast(x.loser, 1);
    return matchKey && (winner !== null || loser !== null) ? { matchKey, ...(winner !== null ? { winner } : {}), ...(loser !== null ? { loser } : {}) } : null;
  }).filter((x): x is MatchPlace => !!x);
  if (mp.length > 0) out.matchPlaces = mp;
  return out;
}

export function parseFlow(v: unknown): StageFlow | null {
  if (!isObject(v)) return null;
  const generator = v.generator === 'knockout' ? 'knockout' : v.generator === 'round_robin' ? 'round_robin' : null;
  if (!generator) return null;
  const flow: StageFlow = { generator };
  if (FLOW_ROLES.includes(v.role as FlowRole)) flow.role = v.role as FlowRole;
  if (generator === 'round_robin' && v.groups !== undefined) {
    flow.groups = toList<unknown>(v.groups).filter(isObject).map(g => {
      const legs = intAtLeast(g.legs, 1);
      const gp = isObject(g.places) ? { from: intAtLeast(g.places.from, 1), to: intAtLeast(g.places.to, 1) } : null;
      return {
        id: str(g.id), name: str(g.name) || str(g.id), entrants: refList(g.entrants).filter(r => r.kind !== 'bye' && r.kind !== 'draw'),
        ...(legs !== null && legs > 1 ? { legs } : {}),
        ...(gp && gp.from !== null && gp.to !== null && gp.to >= gp.from ? { places: { from: gp.from, to: gp.to } } : {}),
      };
    }).filter(g => !!g.id);
  }
  if (generator === 'round_robin') {
    const legs = intAtLeast(v.legs, 1);
    if (legs !== null && legs > 1) flow.legs = legs;
    if (v.carryOver === 'points' || v.carryOver === 'matches') flow.carryOver = v.carryOver;
  }
  if (generator === 'knockout') {
    flow.slots = refList(v.slots);
    const rounds = intAtLeast(v.rounds, 1);
    if (rounds !== null) flow.rounds = rounds;
    if (v.thirdPlace === true) flow.thirdPlace = true;
    const pots = toList<unknown>(v.pots).filter(isObject).map(p => ({
      id: str(p.id), name: str(p.name) || str(p.id), members: refList(p.members).filter(r => r.kind !== 'bye' && r.kind !== 'draw'),
    })).filter(p => !!p.id);
    if (pots.length > 0) flow.pots = pots;
    if (isObject(v.draw)) {
      const d = v.draw;
      const draw: FlowDrawSettings = {};
      if (str(d.seed)) draw.seed = str(d.seed);
      if (d.avoidSameGroup === true) draw.avoidSameGroup = true;
      if (d.avoidSameAffiliation === true) draw.avoidSameAffiliation = true;
      if (isObject(d.affiliations)) {
        const aff: Record<string, string> = {};
        for (const [k, x] of Object.entries(d.affiliations)) if (typeof x === 'string' && x.trim()) aff[k] = x.trim();
        if (Object.keys(aff).length > 0) draw.affiliations = aff;
      }
      if (Object.keys(draw).length > 0) flow.draw = draw;
    }
  }
  Object.assign(flow, placeMapsOf(v));
  if (isObject(v.places)) {
    const from = intAtLeast(v.places.from, 1);
    const to = intAtLeast(v.places.to, 1);
    if (from !== null && to !== null && to >= from) flow.places = { from, to };
  }
  if (v.placesPolicy === 'joint' || v.placesPolicy === 'record') flow.placesPolicy = v.placesPolicy;
  const pc = parseCriteria(v.placesCriteria);
  if (pc) flow.placesCriteria = pc;
  if (typeof v.preset === 'string' && (FLOW_PRESETS as readonly string[]).includes(v.preset)) flow.preset = v.preset as FlowPreset;
  if (str(v.divisionId)) flow.divisionId = str(v.divisionId);
  return flow;
}

/** 대회의 단계 목록 (순서대로). 흐름이 없는 기존 단계도 넣는다(참조 대상이 될 수 있다). */
export function flowStagesOf(t: TournamentLike | null | undefined): FlowStage[] {
  const raw = toList<unknown>(t?.stages).filter(isObject);
  return raw
    .map((s, i) => {
      const flow = parseFlow(s.flow);
      const legacyGroups: FlowSourceGroup[] = toList<unknown>(s.groups).filter(isObject).map(g => ({
        id: str(g.id), name: str(g.name) || str(g.id),
        memberIds: [...toList<unknown>(g.playerIds), ...toList<unknown>(g.teamIds)].filter((x): x is string => typeof x === 'string' && !!x),
      })).filter(g => !!g.id);
      const groups = flow?.generator === 'round_robin' && flow.groups
        ? flow.groups.map(g => ({ id: g.id, name: g.name, memberIds: [] }))
        : flow?.generator === 'knockout' ? [] : legacyGroups;
      const w = isObject(s.rules) && isObject(s.rules.walkover) ? s.rules.walkover.byeCountsAsWalkover : undefined;
      const stage: FlowStage = { id: str(s.id), name: str(s.name), order: typeof s.order === 'number' ? s.order : i, type: str(s.type), groups, flow };
      if (typeof w === 'boolean') stage.byeCountsAsWalkover = w;
      return { stage, i };
    })
    .filter(x => !!x.stage.id)
    .sort((a, b) => a.stage.order - b.stage.order || a.i - b.i)
    .map(x => x.stage);
}

/** 이 대회가 다단계 흐름(단계별 진출 매핑)을 쓰는가 */
export function usesFlow(t: TournamentLike | null | undefined): boolean {
  return flowStagesOf(t).some(s => !!s.flow);
}

export function overridesOf(t: FlowTournamentLike | null | undefined): Record<string, Record<string, FlowOverride>> {
  const out: Record<string, Record<string, FlowOverride>> = {};
  if (!t || !isObject(t.flowOverrides)) return out;
  for (const [stageId, slots] of Object.entries(t.flowOverrides)) {
    if (!isObject(slots)) continue;
    const m: Record<string, FlowOverride> = {};
    for (const [slotKey, o] of Object.entries(slots)) {
      if (!isObject(o)) continue;
      m[slotKey] = { id: str(o.id), name: str(o.name), at: typeof o.at === 'number' ? o.at : 0 };
    }
    out[stageId] = m;
  }
  return out;
}

export function generatedOf(t: FlowTournamentLike | null | undefined): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  if (!t || !isObject(t.flowGenerated)) return out;
  for (const [stageId, dests] of Object.entries(t.flowGenerated)) {
    if (!isObject(dests)) continue;
    out[stageId] = {};
    for (const [k, v] of Object.entries(dests)) if (typeof v === 'number') out[stageId][k] = v;
  }
  return out;
}

// ===== 키 =====

/** 와일드카드 후보 모음의 키 (같은 모음 = 같은 비교 순서) */
export function bestPoolKey(r: Pick<BestOfRankRef, 'stageId' | 'rank' | 'groupIds' | 'minGroupSize' | 'criteria' | 'vsTopN'>): string {
  const opts = [r.minGroupSize ? `mg${r.minGroupSize}` : '', r.criteria ? `c${r.criteria.join('+')}` : '', r.vsTopN ? `vs${r.vsTopN}` : ''].filter(Boolean).join('|');
  return `${r.stageId}|${r.rank}|${(r.groupIds ?? []).join(',')}${opts ? `|${opts}` : ''}`;
}

/** 전체 재순위 시드 모음의 키 */
export function seedPoolKey(r: Omit<SeedRef, 'kind' | 'index'>): string {
  const ex = r.extra ? `x${r.extra.rank}:${r.extra.count}:${r.extra.minGroupSize ?? ''}` : '';
  return `${r.stageId}|${r.ranks.join(',')}|${(r.groupIds ?? []).join(',')}|${r.tierFirst === false ? 'rec' : 'tier'}|${(r.criteria ?? []).join('+')}|${r.vsTopN ?? ''}|${ex}`;
}

export function refKey(r: SourceRef): string {
  switch (r.kind) {
    case 'rank': return `rank:${r.stageId}:${r.groupId}:${r.rank}`;
    case 'bestOfRank': {
      const base = `best:${r.stageId}:${r.rank}:${(r.groupIds ?? []).join(',')}:${r.index}`;
      const pk = bestPoolKey(r);
      const plain = bestPoolKey({ stageId: r.stageId, rank: r.rank, groupIds: r.groupIds });
      return pk === plain ? base : `${base}:${pk.slice(plain.length + 1)}`;
    }
    case 'seed': return `seed:${seedPoolKey(r)}:${r.index}`;
    case 'match': return `match:${r.stageId}:${r.matchKey}:${r.outcome}`;
    case 'entrant': return `entrant:${r.id}`;
    case 'draw': return `draw:${r.pot}`;
    case 'bye': return 'bye';
  }
}

/** 참조가 가리키는 단계 (entrant/bye/draw는 없음) */
export function refStageId(r: SourceRef): string | null {
  return r.kind === 'rank' || r.kind === 'bestOfRank' || r.kind === 'match' || r.kind === 'seed' ? r.stageId : null;
}

/** 단계가 앞 단계를 가리키는 모든 참조 (목적지 자리 + 추첨 포트 구성원). draw 자리 자체는 빼고 포트 구성원을 넣는다. */
export function allRefsOf(stage: FlowStage): SourceRef[] {
  const out: SourceRef[] = [];
  for (const d of destinationsOf(stage)) for (const r of d.refs) if (r.kind !== 'draw') out.push(r);
  for (const p of stage.flow?.pots ?? []) out.push(...p.members);
  return out;
}

/** 자리 참조의 출처 단계 목록 (draw 자리는 그 포트 구성원의 단계) */
export function slotSourceStageIds(stage: FlowStage, ref: SourceRef): string[] {
  if (ref.kind === 'draw') {
    const pot = stage.flow?.pots?.find(p => p.id === ref.pot);
    return [...new Set((pot?.members ?? []).map(refStageId).filter((x): x is string => !!x))];
  }
  const sid = refStageId(ref);
  return sid ? [sid] : [];
}

/** 조의 선언된 인원 (기존 조 편성 인원 또는 흐름 조 참조 수) */
export function declaredGroupSize(stage: FlowStage, groupId: string): number {
  const fg = stage.flow?.generator === 'round_robin' ? stage.flow.groups?.find(g => g.id === groupId) : undefined;
  if (fg) return fg.entrants.filter(r => r.kind !== 'bye').length;
  return stage.groups.find(g => g.id === groupId)?.memberIds.length ?? 0;
}

export interface FlowDestination {
  /** 'g:{groupId}' (조) 또는 'ko' (토너먼트) */
  key: string;
  groupId: string | null;
  name: string;
  refs: SourceRef[];
}

export const KO_DEST = 'ko';
export const groupDestKey = (groupId: string) => `g:${groupId}`;
export const slotKeyOf = (destKey: string, index: number) => `${destKey}:${index}`;

/** 단계의 목적지 (참조 목록을 가진 조/토너먼트). 기존 조 편성을 쓰는 단계는 빈 목록. */
export function destinationsOf(stage: FlowStage): FlowDestination[] {
  const f = stage.flow;
  if (!f) return [];
  if (f.generator === 'knockout') return [{ key: KO_DEST, groupId: null, name: stage.name, refs: f.slots ?? [] }];
  return (f.groups ?? []).map(g => ({ key: groupDestKey(g.id), groupId: g.id, name: g.name, refs: g.entrants }));
}

/** 토너먼트 경기 키: R{라운드}-M{번호}, 3/4위전 P3 */
export interface KnockoutKey { key: string; round: number; index: number; participants: number; thirdPlace: boolean }

export function knockoutMatchKeys(size: number, rounds?: number, thirdPlace?: boolean): KnockoutKey[] {
  const bracket = nextPowerOfTwo(Math.max(2, size));
  const total = Math.log2(bracket);
  const played = Math.min(total, rounds && rounds > 0 ? rounds : total);
  const out: KnockoutKey[] = [];
  for (let r = 1; r <= played; r++) {
    const participants = bracket / Math.pow(2, r - 1);
    for (let k = 0; k < participants / 2; k++) out.push({ key: `R${r}-M${k + 1}`, round: r, index: k, participants, thirdPlace: false });
  }
  if (thirdPlace && played === total && bracket >= 4) out.push({ key: 'P3', round: total + 1, index: 0, participants: 2, thirdPlace: true });
  return out;
}

// ===== 단계 경기 =====

function hasRealSide(m: MatchLike): boolean {
  return isRealParticipantId(m.player1Id) || isRealParticipantId(m.player2Id) || isRealParticipantId(m.team1Id) || isRealParticipantId(m.team2Id);
}

/** 단계에 속한 경기 (stageId가 같거나 '{id}_'로 시작, 기존 예선은 stageId 없는 조 경기도) */
export function stageMatchesOf<M extends MatchLike>(stage: Pick<FlowStage, 'id' | 'type'>, matches: ReadonlyArray<M>): M[] {
  return matches.filter(m => {
    const sid = str(m.stageId);
    if (sid === stage.id || sid.startsWith(`${stage.id}_`)) return true;
    return !sid && stage.type === 'qualifying' && !!str(m.groupId);
  });
}

/**
 * 경기가 이미 있는 단계 ID. 저장된(기존) 단계 목록으로 계산해야 한다 — 새 목록에서 빠진 단계도 지우지 못하게 막기 위해.
 * stageMatchesOf를 쓰므로 stageId 없는 기존 예선 조 경기도 센다.
 */
export function stagesWithMatchesOf(stages: ReadonlyArray<Pick<FlowStage, 'id' | 'type'>>, matches: ReadonlyArray<MatchLike>): Set<string> {
  return new Set(stages.filter(s => stageMatchesOf(s, matches).length > 0).map(s => s.id));
}

/** 참조 대상이 되는 조 ID (흐름/기존 조 편성, 없으면 경기의 groupId) */
export function sourceGroupIds(stage: FlowStage, matches: ReadonlyArray<MatchLike>): string[] {
  if (stage.groups.length > 0) return stage.groups.map(g => g.id);
  if (stage.flow?.generator === 'knockout') return [];
  return [...new Set(stageMatchesOf(stage, matches).map(m => str(m.groupId)))].sort();
}

// ===== 풀이 =====

export interface ResolvedEntrant {
  id: string;
  name: string;
  /** 출처 조와 조 순위 (rank/bestOfRank/seed 참조) */
  groupId?: string;
  groupRank?: number;
  /** 출처 조가 속한 단계 */
  sourceStageId?: string;
}

export type PendingReason = 'source_not_generated' | 'source_incomplete' | 'unknown_source' | 'no_draw_seed' | 'draw_impossible';

export type SlotState =
  | { state: 'resolved'; entrant: ResolvedEntrant }
  | { state: 'empty' }
  | { state: 'pending'; reason: PendingReason }
  | { state: 'blocked'; tie: UnresolvedTie };

export interface SlotResolution {
  key: string;
  index: number;
  ref: SourceRef;
  state: SlotState;
  /** 관리자가 고친 자리 */
  override: FlowOverride | null;
  /** 같은 단계에 같은 참가자가 두 번 */
  duplicate: boolean;
}

export interface DestinationResolution {
  key: string;
  groupId: string | null;
  name: string;
  slots: SlotResolution[];
  /** 모든 자리가 정해졌고(참가자 또는 빈 자리), 중복이 없고, 경기를 만들 인원이 있다(조는 1명도 됨: 경기 없이 순위만) */
  ready: boolean;
  blockingTies: UnresolvedTie[];
  /** 조건부 추첨에서 지키지 못해 푼 제약 (none = 모두 지킴) */
  drawRelaxed?: DrawRelaxation;
}

export interface StageResolution {
  stageId: string;
  destinations: DestinationResolution[];
  ready: boolean;
  blockingTies: UnresolvedTie[];
  /** 두 자리 이상에 들어간 참가자 ID */
  duplicates: string[];
}

interface GroupInfo {
  generated: boolean;
  complete: boolean;
  ranking: RankingResult;
  /** 순위 계산에 쓴 경기 (이 조 경기 + 이월된 앞 단계 경기) */
  matches: MatchLike[];
  /** 조 인원 (경기 참가자와 선언 인원 중 큰 값) */
  size: number;
}

type PoolOutcome =
  | { state: 'ok'; order: ResolvedEntrant[]; ties: UnresolvedTie[] }
  | { state: 'pending'; reason: PendingReason }
  | { state: 'blocked'; tie: UnresolvedTie };

export interface FlowContext {
  tournament: FlowTournamentLike | null | undefined;
  stages: FlowStage[];
  matches: ReadonlyArray<MatchLike>;
  overrides: Record<string, Record<string, FlowOverride>>;
  names: ReadonlyMap<string, string>;
  /** 캐시 */
  groupInfo: Map<string, GroupInfo>;
  tokens: ConsumerTokens | null;
  pools: Map<string, PoolOutcome>;
  resolutions: Map<string, StageResolution>;
}

export function createFlowContext(
  tournament: FlowTournamentLike | null | undefined,
  matches: ReadonlyArray<MatchLike>,
  opts: { names?: ReadonlyMap<string, string>; stages?: FlowStage[] } = {},
): FlowContext {
  return {
    tournament,
    stages: opts.stages ?? flowStagesOf(tournament),
    matches,
    overrides: overridesOf(tournament),
    names: opts.names ?? new Map(),
    groupInfo: new Map(),
    tokens: null,
    pools: new Map(),
    resolutions: new Map(),
  };
}

function stageById(ctx: FlowContext, id: string): FlowStage | undefined {
  return ctx.stages.find(s => s.id === id);
}

function realIdsOf(ms: ReadonlyArray<MatchLike>): Set<string> {
  const out = new Set<string>();
  for (const m of ms) for (const side of [1, 2] as const) { const s = sideOf(m, side); if (isRealParticipantId(s.id)) out.add(s.id); }
  return out;
}

/**
 * 이월(carryOver)할 앞 단계 경기: 이 조 참가자끼리 앞 단계에서 이미 치른 완료 경기 (BYE 제외).
 * own: 이 조 경기, extraIds: 아직 경기가 없을 때 참가자(생성 계획용)
 */
export function carriedMatchesFor(stages: readonly FlowStage[], stage: FlowStage, matches: ReadonlyArray<MatchLike>, memberIds: ReadonlySet<string>): MatchLike[] {
  if (stage.flow?.generator !== 'round_robin' || !stage.flow.carryOver || stage.flow.carryOver === 'none' || memberIds.size < 2) return [];
  const out: MatchLike[] = [];
  for (const s of stages) {
    if (s.order >= stage.order || s.id === stage.id) continue;
    for (const m of stageMatchesOf(s, matches)) {
      if (m.status !== 'completed' || m.isBye === true || m.bye === true) continue;
      const a = sideOf(m, 1).id;
      const b = sideOf(m, 2).id;
      if (isRealParticipantId(a) && isRealParticipantId(b) && memberIds.has(a) && memberIds.has(b)) out.push(m);
    }
  }
  return out;
}

/** 흐름 조에 참가자가 한 명뿐이면(경기 없음) 그 사람 */
function soloEntrant(ctx: FlowContext, stage: FlowStage, groupId: string): ResolvedEntrant | null {
  if (stage.flow?.generator !== 'round_robin' || !stage.flow.groups?.some(g => g.id === groupId)) return null;
  const res = resolveFlowStage(ctx, stage.id);
  const d = res.destinations.find(x => x.groupId === groupId);
  if (!d) return null;
  const settled = d.slots.every(s => s.state.state === 'resolved' || s.state.state === 'empty');
  const people = d.slots.filter(s => s.state.state === 'resolved');
  if (!settled || people.length !== 1 || people[0].duplicate) return null;
  return (people[0].state as { entrant: ResolvedEntrant }).entrant;
}

function groupInfo(ctx: FlowContext, stage: FlowStage, groupId: string): GroupInfo {
  const key = `${stage.id}|${groupId}`;
  const cached = ctx.groupInfo.get(key);
  if (cached) return cached;
  const own = stageMatchesOf(stage, ctx.matches).filter(m => str(m.groupId) === groupId);
  const playable = own.filter(hasRealSide);
  const carried = carriedMatchesFor(ctx.stages, stage, ctx.matches, realIdsOf(own));
  const all = [...own, ...carried];
  let generated = playable.length > 0;
  let complete = generated && playable.every(m => m.status === 'completed');
  let ranking = rankMatches(all, resultContextFor(ctx.tournament, 'standings', stage.id), groupId);
  if (!generated) {
    const solo = soloEntrant(ctx, stage, groupId);
    if (solo) {
      generated = true;
      complete = true;
      ranking = { ranked: [{ row: emptyRow(solo.id, solo.name), rank: 1, tied: false, decidedBy: null }], unresolved: [] };
    }
  }
  const info: GroupInfo = { generated, complete, ranking, matches: all, size: Math.max(ranking.ranked.length, declaredGroupSize(stage, groupId)) };
  ctx.groupInfo.set(key, info);
  return info;
}

/** 조 순위 (이월 경기 포함, 1명 조는 경기 없이 1위). 최종 순위·화면이 풀이와 같은 계산을 쓰게 한다. */
export function groupRankingOf(ctx: FlowContext, stage: FlowStage, groupId: string): { generated: boolean; complete: boolean; ranking: RankingResult; size: number } {
  const g = groupInfo(ctx, stage, groupId);
  return { generated: g.generated, complete: g.complete, ranking: g.ranking, size: g.size };
}

/**
 * 참가자의 가장 가까운 앞 조별 단계 성적 (order보다 앞 단계 중 마지막): 같은 라운드 탈락자 등
 * 경기로 갈리지 않는 사람끼리 순위를 정할 때 쓴다.
 */
export function priorGroupStanding(ctx: FlowContext, beforeOrder: number, id: string): { stageId: string; groupId: string; rank: number; size: number; row: StandingRow } | null {
  const earlier = ctx.stages.filter(s => s.order < beforeOrder && s.flow?.generator !== 'knockout').sort((a, b) => b.order - a.order);
  for (const s of earlier) {
    for (const gid of sourceGroupIds(s, ctx.matches)) {
      const g = groupInfo(ctx, s, gid);
      const r = g.ranking.ranked.find(x => x.row.id === id);
      if (r) return { stageId: s.id, groupId: gid, rank: r.rank, size: g.size, row: r.row };
    }
  }
  return null;
}

// --- 동률 판단용: 각 순위가 어느 목적지로 가는가 ---

interface ConsumerTokens {
  /** `${stageId}|${groupId}|${rank}` → 목적지 토큰 */
  rank: Map<string, Set<string>>;
  /** bestPoolKey → index → 목적지 토큰 */
  best: Map<string, Map<number, string>>;
  /** seedPoolKey → index → 목적지 토큰 */
  seed: Map<string, Map<number, string>>;
}

function consumerTokens(ctx: FlowContext): ConsumerTokens {
  if (ctx.tokens) return ctx.tokens;
  const tokens: ConsumerTokens = { rank: new Map(), best: new Map(), seed: new Map() };
  const addRank = (k: string, tok: string) => {
    if (!tokens.rank.has(k)) tokens.rank.set(k, new Set());
    tokens.rank.get(k)!.add(tok);
  };
  const groupsOf = (stageId: string, groupIds?: string[]) => {
    if (groupIds?.length) return groupIds;
    const src = stageById(ctx, stageId);
    return src ? sourceGroupIds(src, ctx.matches) : [];
  };
  const addBest = (ref: Pick<BestOfRankRef, 'stageId' | 'rank' | 'groupIds' | 'minGroupSize' | 'criteria' | 'vsTopN'>, index: number, tok: string) => {
    const pk = bestPoolKey(ref);
    if (!tokens.best.has(pk)) tokens.best.set(pk, new Map());
    tokens.best.get(pk)!.set(index, tok);
    for (const g of groupsOf(ref.stageId, ref.groupIds)) addRank(`${ref.stageId}|${g}|${ref.rank}`, `pool:${pk}`);
  };
  const add = (ref: SourceRef, tok: string) => {
    if (ref.kind === 'rank') addRank(`${ref.stageId}|${ref.groupId}|${ref.rank}`, tok);
    if (ref.kind === 'bestOfRank') addBest(ref, ref.index, tok);
    if (ref.kind === 'seed') {
      const pk = seedPoolKey(ref);
      if (!tokens.seed.has(pk)) tokens.seed.set(pk, new Map());
      tokens.seed.get(pk)!.set(ref.index, tok);
      for (const r of ref.ranks) for (const g of groupsOf(ref.stageId, ref.groupIds)) addRank(`${ref.stageId}|${g}|${r}`, ref.tierFirst === false ? `seedpool:${pk}` : `seedpool:${pk}:${r}`);
      if (ref.extra) {
        const ex = { stageId: ref.stageId, rank: ref.extra.rank, groupIds: ref.groupIds, minGroupSize: ref.extra.minGroupSize, criteria: ref.criteria, vsTopN: ref.vsTopN };
        for (let i = 1; i <= ref.extra.count; i++) addBest(ex, i, ref.tierFirst === false ? `seedpool:${pk}` : `seedpool:${pk}:${ref.extra.rank}`);
      }
    }
  };
  for (const stage of ctx.stages) {
    for (const dest of destinationsOf(stage)) {
      dest.refs.forEach((ref, i) => add(ref, stage.flow?.generator === 'knockout' ? `${stage.id}|${slotKeyOf(dest.key, i)}` : `${stage.id}|${dest.key}`));
    }
    // 포트 구성원은 모두 같은 추첨으로 간다 (포트 안 순서는 결과를 바꾸지 않는다)
    for (const pot of stage.flow?.pots ?? []) for (const m of pot.members) add(m, `${stage.id}|pot:${pot.id}`);
  }
  ctx.tokens = tokens;
  return tokens;
}

/** 동률 집단의 순위들이 모두 같은 목적지로 가면 순서가 결과를 바꾸지 않는다 */
function rankTieHarmless(ctx: FlowContext, stageId: string, groupId: string, tie: UnresolvedTie): boolean {
  const t = consumerTokens(ctx);
  const sig = (r: number) => [...(t.rank.get(`${stageId}|${groupId}|${r}`) ?? [])].sort().join(';');
  const first = sig(tie.fromRank);
  for (let r = tie.fromRank + 1; r <= tie.toRank; r++) if (sig(r) !== first) return false;
  return true;
}

function indexTieHarmless(m: Map<number, string> | undefined, tie: UnresolvedTie): boolean {
  const map = m ?? new Map<number, string>();
  const first = map.get(tie.fromRank) ?? '';
  for (let i = tie.fromRank + 1; i <= tie.toRank; i++) if ((map.get(i) ?? '') !== first) return false;
  return true;
}

function rankAt(ctx: FlowContext, stage: FlowStage, groupId: string, rank: number): SlotState {
  const g = groupInfo(ctx, stage, groupId);
  if (!g.generated) return { state: 'pending', reason: 'source_not_generated' };
  if (!g.complete) return { state: 'pending', reason: 'source_incomplete' };
  const ranked = g.ranking.ranked;
  if (rank > ranked.length) return { state: 'empty' };
  const tie = g.ranking.unresolved.find(u => u.fromRank <= rank && rank <= u.toRank);
  if (tie && !rankTieHarmless(ctx, stage.id, groupId, tie)) return { state: 'blocked', tie };
  const row = ranked[rank - 1].row;
  return { state: 'resolved', entrant: { id: row.id, name: row.name, groupId, groupRank: rank, sourceStageId: stage.id } };
}

/** 후보의 비교용 기록: 조 전체 기록 또는 자기 조 상위 N명과의 경기만 */
function poolRow(ctx: FlowContext, stage: FlowStage, c: ResolvedEntrant, vsTopN?: number): StandingRow {
  const g = groupInfo(ctx, stage, c.groupId ?? '');
  const own = g.ranking.ranked.find(r => r.row.id === c.id)?.row ?? emptyRow(c.id, c.name);
  if (!vsTopN) return own;
  const top = new Set(g.ranking.ranked.slice(0, vsTopN).map(r => r.row.id));
  top.delete(c.id);
  const sctx = resultContextFor(ctx.tournament, 'standings', stage.id);
  const results = normalizeResults(g.matches, sctx).filter(r => (r.a === c.id && top.has(r.b)) || (r.b === c.id && top.has(r.a)));
  return aggregateStandings(results, sctx.rules).get(c.id) ?? emptyRow(c.id, c.name);
}

/** 후보 순서: 기준이 없으면 단계 동률 규칙(기존 와일드카드와 같은 계산), 있으면 그 기준 → 관리자 결정 → 추첨 */
function orderPool(ctx: FlowContext, stage: FlowStage, cands: ResolvedEntrant[], spec: { criteria?: RecordCriterion[]; vsTopN?: number }, scope: string): { order: ResolvedEntrant[]; ties: UnresolvedTie[] } {
  const sctx = resultContextFor(ctx.tournament, 'standings', stage.id);
  const rows = new Map(cands.map(c => [c.id, poolRow(ctx, stage, c, spec.vsTopN)]));
  if (!spec.criteria && !spec.vsTopN) {
    const results = normalizeResults(stageMatchesOf(stage, ctx.matches), sctx);
    const r = rankStandings([...rows.values()], results, sctx.rules, scope);
    return { order: r.ranked.map(x => cands.find(c => c.id === x.row.id)!), ties: r.unresolved };
  }
  const rules = sctx.rules;
  const res = orderByRecord(cands, c => c.id, c => rows.get(c.id), spec.criteria ?? FAIR_RECORD_CRITERIA, {
    scope, lot: rules.tiebreak.unresolved === 'lot', lotSeed: rules.tiebreak.lotSeed, decisions: rules.tiebreakDecisions,
  });
  return { order: res.ordered.map(o => o.item), ties: res.unresolved };
}

/** 와일드카드 후보 모음 (그 순위 선수들, 후보 조 제한, 비교 순서) */
function bestPool(ctx: FlowContext, ref: Pick<BestOfRankRef, 'stageId' | 'rank' | 'groupIds' | 'minGroupSize' | 'criteria' | 'vsTopN'>): PoolOutcome {
  const key = `best:${bestPoolKey(ref)}`;
  const cached = ctx.pools.get(key);
  if (cached) return cached;
  const out = ((): PoolOutcome => {
    const stage = stageById(ctx, ref.stageId);
    if (!stage) return { state: 'pending', reason: 'unknown_source' };
    const gids = ref.groupIds?.length ? ref.groupIds : sourceGroupIds(stage, ctx.matches);
    if (gids.length === 0) return { state: 'pending', reason: 'source_not_generated' };
    const cands: ResolvedEntrant[] = [];
    for (const g of gids) {
      const s = rankAt(ctx, stage, g, ref.rank);
      if (s.state === 'pending' || s.state === 'blocked') return s;
      if (s.state !== 'resolved') continue;
      if (ref.minGroupSize && groupInfo(ctx, stage, g).size < ref.minGroupSize) continue;
      cands.push(s.entrant);
    }
    const { order, ties } = orderPool(ctx, stage, cands, ref, `best_${stage.id}_${ref.rank}`);
    return { state: 'ok', order, ties };
  })();
  ctx.pools.set(key, out);
  return out;
}

/** 전체 재순위 시드 모음 */
function seedPool(ctx: FlowContext, ref: SeedRef): PoolOutcome {
  const key = `seed:${seedPoolKey(ref)}`;
  const cached = ctx.pools.get(key);
  if (cached) return cached;
  const out = ((): PoolOutcome => {
    const stage = stageById(ctx, ref.stageId);
    if (!stage) return { state: 'pending', reason: 'unknown_source' };
    const gids = ref.groupIds?.length ? ref.groupIds : sourceGroupIds(stage, ctx.matches);
    if (gids.length === 0) return { state: 'pending', reason: 'source_not_generated' };
    const tiers = new Map<number, ResolvedEntrant[]>();
    for (const r of ref.ranks) {
      const list: ResolvedEntrant[] = [];
      for (const g of gids) {
        const s = rankAt(ctx, stage, g, r);
        if (s.state === 'pending' || s.state === 'blocked') return s;
        if (s.state === 'resolved') list.push(s.entrant);
      }
      tiers.set(r, list);
    }
    if (ref.extra) {
      const bp = bestPool(ctx, { stageId: ref.stageId, rank: ref.extra.rank, groupIds: ref.groupIds, minGroupSize: ref.extra.minGroupSize, criteria: ref.criteria, vsTopN: ref.vsTopN });
      if (bp.state !== 'ok') return bp;
      const take = Math.min(ref.extra.count, bp.order.length);
      const cross = bp.ties.find(t => t.fromRank <= take && t.toRank > take);
      if (cross) return { state: 'blocked', tie: cross };
      tiers.set(ref.extra.rank, bp.order.slice(0, take));
    }
    const scope = `seed_${stage.id}`;
    if (ref.tierFirst === false) {
      const all = [...tiers.values()].flat();
      const { order, ties } = orderPool(ctx, stage, all, ref, scope);
      return { state: 'ok', order, ties };
    }
    const order: ResolvedEntrant[] = [];
    const ties: UnresolvedTie[] = [];
    for (const r of [...tiers.keys()].sort((a, b) => a - b)) {
      const o = orderPool(ctx, stage, tiers.get(r)!, ref, `${scope}_${r}`);
      const offset = order.length;
      order.push(...o.order);
      for (const t of o.ties) ties.push({ ...t, fromRank: t.fromRank + offset, toRank: t.toRank + offset });
    }
    return { state: 'ok', order, ties };
  })();
  ctx.pools.set(key, out);
  return out;
}

/** 완료된 경기의 승자·패자 (부전승 포함, 집계 설정과 무관). 패자가 없으면(BYE) null. 쌍방 불참은 둘 다 없음. */
export function matchOutcome(m: MatchLike, tournament: TournamentLike | null | undefined): { winner: ResolvedEntrant | null; loser: ResolvedEntrant | null } | null {
  if (m.status !== 'completed') return null;
  if ((m as { doubleForfeit?: unknown }).doubleForfeit === true) return { winner: null, loser: null };
  const ctx = resultContextFor(tournament, 'standings', str(m.stageId) || undefined);
  const r = normalizeResult(m, { ...ctx, walkoverFor: undefined, rules: { ...ctx.rules, walkover: { ...ctx.rules.walkover, countInStandings: true, countInPlayerStats: true, byeCountsAsWalkover: true } } });
  const s1 = sideOf(m, 1);
  const s2 = sideOf(m, 2);
  if (!r) {
    // 양쪽 다 빈 BYE 경기: 승자 없음
    if (!isRealParticipantId(s1.id) && !isRealParticipantId(s2.id)) return { winner: null, loser: null };
    return null;
  }
  if (!r.winner) return null;
  const w = r.winner === s1.id ? s1 : s2;
  const l = r.winner === s1.id ? s2 : s1;
  return { winner: { id: w.id, name: w.name }, loser: isRealParticipantId(l.id) ? { id: l.id, name: l.name } : null };
}

function fromPool(pool: PoolOutcome, index: number, harmless: (tie: UnresolvedTie) => boolean): SlotState {
  if (pool.state !== 'ok') return pool;
  if (index > pool.order.length) return { state: 'empty' };
  const tie = pool.ties.find(u => u.fromRank <= index && index <= u.toRank);
  if (tie && !harmless(tie)) return { state: 'blocked', tie };
  return { state: 'resolved', entrant: pool.order[index - 1] };
}

export function resolveRef(ctx: FlowContext, ref: SourceRef): SlotState {
  switch (ref.kind) {
    case 'bye': return { state: 'empty' };
    case 'draw': return { state: 'pending', reason: 'source_not_generated' }; // 단계 풀이(resolveFlowStage)에서 추첨한다
    case 'entrant': return { state: 'resolved', entrant: { id: ref.id, name: ref.name || ctx.names.get(ref.id) || ref.id } };
    case 'rank': {
      const stage = stageById(ctx, ref.stageId);
      if (!stage) return { state: 'pending', reason: 'unknown_source' };
      return rankAt(ctx, stage, ref.groupId, ref.rank);
    }
    case 'bestOfRank':
      return fromPool(bestPool(ctx, ref), ref.index, tie => indexTieHarmless(consumerTokens(ctx).best.get(bestPoolKey(ref)), tie));
    case 'seed':
      return fromPool(seedPool(ctx, ref), ref.index, tie => indexTieHarmless(consumerTokens(ctx).seed.get(seedPoolKey(ref)), tie));
    case 'match': {
      const stage = stageById(ctx, ref.stageId);
      if (!stage) return { state: 'pending', reason: 'unknown_source' };
      const m = stageMatchesOf(stage, ctx.matches).find(x => str(x.matchKey) === ref.matchKey);
      if (!m) return { state: 'pending', reason: 'source_not_generated' };
      const o = matchOutcome(m, ctx.tournament);
      if (!o) return { state: 'pending', reason: 'source_incomplete' };
      const who = ref.outcome === 'loser' ? o.loser : o.winner;
      return who ? { state: 'resolved', entrant: who } : { state: 'empty' };
    }
  }
}

const POT_BYE = '__pot_bye__';

/** 조건부 추첨 자리 풀이: 모든 포트 구성원이 정해지면 seed로 추첨한다 (고정 자리·관리자 자리와의 제약 포함) */
function resolveDraws(ctx: FlowContext, stage: FlowStage, dest: DestinationResolution): void {
  const flow = stage.flow;
  const drawSlots = dest.slots.filter(s => s.ref.kind === 'draw' && !s.override);
  if (!flow || drawSlots.length === 0) return;
  const set = (state: SlotState) => { for (const s of drawSlots) s.state = state; };
  const pots = flow.pots ?? [];
  if (drawSlots.some(s => !pots.some(p => p.id === (s.ref as DrawRef).pot))) { set({ state: 'pending', reason: 'unknown_source' }); return; }
  const fixedIds = new Set(dest.slots.filter(s => s.ref.kind !== 'draw' || s.override).flatMap(s => (s.state.state === 'resolved' ? [s.state.entrant.id] : [])));
  const members = new Map<string, DrawEntrant[]>();
  for (const pot of pots) {
    const list: DrawEntrant[] = [];
    for (const m of pot.members) {
      const st = resolveRef(ctx, m);
      if (st.state === 'pending' || st.state === 'blocked') { set(st); return; }
      if (st.state === 'resolved' && !fixedIds.has(st.entrant.id)) list.push(st.entrant);
    }
    const need = drawSlots.filter(s => (s.ref as DrawRef).pot === pot.id).length;
    // 구성원이 모자라면(없는 순위 등) 남는 자리는 부전승
    for (let i = list.length; i < need; i++) list.push({ id: `${POT_BYE}${pot.id}_${i}`, name: '' });
    members.set(pot.id, list);
  }
  const seed = flow.draw?.seed || str(ctx.tournament?.drawSeed);
  if (!seed) { set({ state: 'pending', reason: 'no_draw_seed' }); return; }
  const arr = dest.slots.map(s => {
    if (s.ref.kind === 'draw' && !s.override) return (s.ref as DrawRef).pot;
    return s.state.state === 'resolved' ? s.state.entrant : null;
  });
  const res = drawPots(arr, members, {
    seed: `${seed}|${stage.id}`,
    avoidSameGroup: !!flow.draw?.avoidSameGroup,
    avoidSameAffiliation: !!flow.draw?.avoidSameAffiliation,
    affiliations: flow.draw?.affiliations,
  });
  if (!res) { set({ state: 'pending', reason: 'draw_impossible' }); return; }
  for (const s of drawSlots) {
    const e = res.assignment.get(s.index);
    s.state = !e || e.id.startsWith(POT_BYE) ? { state: 'empty' } : { state: 'resolved', entrant: e };
  }
  dest.drawRelaxed = res.relaxed;
}

/** 단계 하나의 모든 자리를 풀이한다 (관리자 수정 반영, 조건부 추첨, 중복 검사) */
export function resolveFlowStage(ctx: FlowContext, stageId: string): StageResolution {
  const cached = ctx.resolutions.get(stageId);
  if (cached) return cached;
  const stage = stageById(ctx, stageId);
  const empty: StageResolution = { stageId, destinations: [], ready: false, blockingTies: [], duplicates: [] };
  if (!stage || !stage.flow) return empty;
  const overrides = ctx.overrides[stageId] ?? {};
  const destinations: DestinationResolution[] = destinationsOf(stage).map(dest => {
    const slots = dest.refs.map((ref, index): SlotResolution => {
      const key = slotKeyOf(dest.key, index);
      const override = overrides[key] ?? null;
      let state: SlotState;
      if (override) {
        state = override.id ? { state: 'resolved', entrant: { id: override.id, name: override.name || ctx.names.get(override.id) || override.id } } : { state: 'empty' };
      } else state = ref.kind === 'draw' ? { state: 'pending', reason: 'source_not_generated' } : resolveRef(ctx, ref);
      return { key, index, ref, state, override, duplicate: false };
    });
    const d: DestinationResolution = { key: dest.key, groupId: dest.groupId, name: dest.name, slots, ready: false, blockingTies: [] };
    if (stage.flow?.generator === 'knockout') resolveDraws(ctx, stage, d);
    return d;
  });
  const seen = new Map<string, number>();
  for (const d of destinations) for (const s of d.slots) if (s.state.state === 'resolved') seen.set(s.state.entrant.id, (seen.get(s.state.entrant.id) ?? 0) + 1);
  const duplicates = [...seen.entries()].filter(([, n]) => n > 1).map(([id]) => id);
  const dupSet = new Set(duplicates);
  const ties = new Map<string, UnresolvedTie>();
  for (const d of destinations) {
    for (const s of d.slots) {
      if (s.state.state === 'resolved' && dupSet.has(s.state.entrant.id)) s.duplicate = true;
      if (s.state.state === 'blocked') {
        const tie = s.state.tie;
        const tk = `${tie.scope}|${tie.fromRank}|${tie.ids.join(',')}`;
        if (!ties.has(tk)) ties.set(tk, tie);
        if (!d.blockingTies.some(x => `${x.scope}|${x.fromRank}|${x.ids.join(',')}` === tk)) d.blockingTies.push(tie);
      }
    }
    const settled = d.slots.every(s => s.state.state === 'resolved' || s.state.state === 'empty');
    const count = d.slots.filter(s => s.state.state === 'resolved').length;
    // 조는 1명이어도 정해진다(경기 없이 그 순위만). 토너먼트는 2명 이상.
    d.ready = settled && !d.slots.some(s => s.duplicate) && count >= (stage.flow?.generator === 'knockout' ? 2 : 1);
  }
  const out: StageResolution = { stageId, destinations, ready: destinations.length > 0 && destinations.every(d => d.ready), blockingTies: [...ties.values()], duplicates };
  ctx.resolutions.set(stageId, out);
  return out;
}

// ===== 검증 (정적: 결과 없이) =====

export type FlowIssueCode =
  | 'name_missing'
  | 'no_entrants'
  | 'unknown_stage'
  | 'forward_ref'
  | 'unknown_group'
  | 'rank_out_of_range'
  | 'duplicate_ref'
  | 'ref_reused'
  | 'rank_and_best_overlap'
  | 'best_index_range'
  | 'unknown_match'
  | 'match_source_not_knockout'
  | 'bracket_size'
  | 'group_too_small'
  | 'group_single'
  | 'empty_ref'
  | 'bye_vs_bye'
  | 'duplicate_group'
  | 'group_id_clash'
  | 'places_overlap'
  | 'places_count'
  | 'unplaced_entrants'
  | 'unknown_pot'
  | 'pot_size'
  | 'place_map_outside_range'
  | 'place_map_duplicate'
  | 'unknown_place_match'
  | 'unknown_place_group'
  | 'beyond_ranking_range';

export interface FlowIssue {
  severity: 'error' | 'warning';
  code: FlowIssueCode;
  stageId: string;
  slotKey?: string;
  params?: Record<string, string | number>;
}

function isPowerOfTwo(n: number): boolean {
  return n >= 2 && (n & (n - 1)) === 0;
}

/** 단계에 들어오는 참가자 수 (참조 수, 기존 조 편성이면 조 인원 합). draw 자리도 한 명. */
export function stageEntrantCount(stage: FlowStage): number {
  const dests = destinationsOf(stage);
  if (dests.length > 0) return dests.reduce((n, d) => n + d.refs.filter(r => r.kind !== 'bye').length, 0);
  return stage.groups.reduce((n, g) => n + g.memberIds.length, 0);
}

/** 뒤 단계가 이 단계에서 데려가는 인원 (참조 수, 포트 구성원 포함 — 포트에서 뽑히는 인원만큼) */
export function consumedCount(stages: FlowStage[], stageId: string): number {
  let n = 0;
  for (const s of stages) {
    for (const d of destinationsOf(s)) for (const r of d.refs) if (refStageId(r) === stageId) n++;
    for (const pot of s.flow?.pots ?? []) {
      const need = destinationsOf(s).reduce((k, d) => k + d.refs.filter(r => r.kind === 'draw' && r.pot === pot.id).length, 0);
      const fromHere = pot.members.filter(m => refStageId(m) === stageId).length;
      n += Math.min(need, fromHere);
    }
  }
  return n;
}

/** 단계가 정하는 최종 순위 (범위 + 직접 지정) */
export function claimedPlaces(flow: StageFlow | null | undefined): number[] {
  if (!flow) return [];
  const out = new Set<number>();
  if (flow.places) for (let p = flow.places.from; p <= flow.places.to; p++) out.add(p);
  for (const g of flow.groups ?? []) if (g.places) for (let p = g.places.from; p <= g.places.to; p++) out.add(p);
  for (const r of flow.rankPlaces ?? []) out.add(r.place);
  for (const m of flow.matchPlaces ?? []) { if (m.winner) out.add(m.winner); if (m.loser) out.add(m.loser); }
  return [...out].sort((a, b) => a - b);
}

/**
 * 순위 결정 단계가 순위 산출 범위(rankingUpTo) 밖에 있는가: 순위 결정 그룹(classification)이고, 정하는 순위가
 * 모두 N위보다 뒤면 경기를 만들지 않는다(범위 밖 처리 정책으로 순위). upTo 0 = 전원 순위.
 */
export function stageBeyondRange(flow: StageFlow | null | undefined, upTo: number): boolean {
  if (!flow || upTo <= 0 || flow.role !== 'classification') return false;
  const claimed = claimedPlaces(flow);
  return claimed.length > 0 && claimed.every(p => p > upTo);
}

/** 1라운드 단판 순위전의 순위 (경기 k: 승자 from+2k, 패자 from+2k+1). 같은 순위끼리 교차 순위전(M1-N1 → 17·18위) */
export function pairMatchPlaces(from: number, matches: number): MatchPlace[] {
  return rangeOf(1, matches).map(k => ({ matchKey: `R1-M${k}`, winner: from + 2 * (k - 1), loser: from + 2 * (k - 1) + 1 }));
}

/**
 * 흐름 정의 검증. 오류(error)가 있으면 저장/생성을 막고, 경고(warning)는 보여 준다.
 * rankingUpTo를 주면 범위 밖 순위 결정 단계(경기를 만들지 않음)를 경고한다.
 */
export function validateFlow(stages: FlowStage[], opts: { rankingUpTo?: number } = {}): FlowIssue[] {
  const issues: FlowIssue[] = [];
  const push = (i: FlowIssue) => issues.push(i);
  const orderOf = new Map(stages.map((s, i) => [s.id, i]));
  const refUse = new Map<string, string[]>();
  const allGroupIds = new Map<string, string>();

  const checkRef = (stage: FlowStage, si: number, ref: SourceRef, slotKey: string, inStage: Set<string>) => {
    if (ref.kind === 'bye' || ref.kind === 'draw') return;
    const k = refKey(ref);
    if (inStage.has(k)) push({ severity: 'error', code: 'duplicate_ref', stageId: stage.id, slotKey });
    inStage.add(k);
    if (!refUse.has(k)) refUse.set(k, []);
    refUse.get(k)!.push(stage.id);
    const srcId = refStageId(ref);
    if (!srcId) return;
    const srcOrder = orderOf.get(srcId);
    const src = stages.find(s => s.id === srcId);
    if (srcOrder === undefined || !src) { push({ severity: 'error', code: 'unknown_stage', stageId: stage.id, slotKey }); return; }
    if (srcOrder >= si) { push({ severity: 'error', code: 'forward_ref', stageId: stage.id, slotKey }); return; }
    if (ref.kind === 'rank') {
      const g = src.groups.find(x => x.id === ref.groupId);
      if (src.groups.length > 0 && !g) push({ severity: 'error', code: 'unknown_group', stageId: stage.id, slotKey });
      else if (g) {
        const size = declaredGroupSize(src, g.id);
        if (size > 0 && ref.rank > size) push({ severity: 'warning', code: 'rank_out_of_range', stageId: stage.id, slotKey, params: { rank: ref.rank, size } });
      }
    } else if (ref.kind === 'bestOfRank' || ref.kind === 'seed') {
      for (const g of ref.groupIds ?? []) if (src.groups.length > 0 && !src.groups.some(x => x.id === g)) push({ severity: 'error', code: 'unknown_group', stageId: stage.id, slotKey });
      if (ref.kind === 'bestOfRank') {
        const pool = (ref.groupIds?.length ? ref.groupIds : src.groups.map(g => g.id))
          .filter(g => !ref.minGroupSize || declaredGroupSize(src, g) === 0 || declaredGroupSize(src, g) >= ref.minGroupSize);
        if (pool.length > 0 && ref.index > pool.length) push({ severity: 'error', code: 'best_index_range', stageId: stage.id, slotKey, params: { index: ref.index, groups: pool.length } });
      }
    } else if (ref.kind === 'match') {
      if (src.flow?.generator !== 'knockout') { push({ severity: 'error', code: 'match_source_not_knockout', stageId: stage.id, slotKey }); return; }
      const keys = knockoutMatchKeys((src.flow.slots ?? []).length, src.flow.rounds, src.flow.thirdPlace).map(x => x.key);
      if (!keys.includes(ref.matchKey)) push({ severity: 'error', code: 'unknown_match', stageId: stage.id, slotKey, params: { match: ref.matchKey } });
    }
  };

  stages.forEach((stage, si) => {
    if (!stage.name.trim()) push({ severity: 'error', code: 'name_missing', stageId: stage.id });
    for (const g of stage.groups) {
      const owner = allGroupIds.get(g.id);
      if (owner && owner !== stage.id) push({ severity: 'error', code: 'group_id_clash', stageId: stage.id, params: { group: g.id } });
      allGroupIds.set(g.id, stage.id);
    }
    if (stage.groups.length !== new Set(stage.groups.map(g => g.id)).size) push({ severity: 'error', code: 'duplicate_group', stageId: stage.id });
    const f = stage.flow;
    if (!f) return;
    const dests = destinationsOf(stage);
    if (f.generator === 'round_robin' && !f.groups) return; // 기존 조 편성을 쓰는 첫 단계
    if (dests.every(d => d.refs.filter(r => r.kind !== 'bye').length === 0)) push({ severity: 'error', code: 'no_entrants', stageId: stage.id });
    if (f.generator === 'knockout') {
      const slots = f.slots ?? [];
      const n = slots.length;
      if (!isPowerOfTwo(n)) push({ severity: 'error', code: 'bracket_size', stageId: stage.id, params: { size: n } });
      for (let k = 0; k + 1 < slots.length; k += 2) {
        if (slots[k].kind === 'bye' && slots[k + 1].kind === 'bye') push({ severity: 'warning', code: 'bye_vs_bye', stageId: stage.id, slotKey: slotKeyOf(KO_DEST, k), params: { match: k / 2 + 1 } });
      }
      // 조건부 추첨: 자리가 가리키는 포트가 있고, 포트 인원이 뽑는 자리 수와 같아야 한다
      const pots = f.pots ?? [];
      slots.forEach((r, i) => { if (r.kind === 'draw' && !pots.some(p => p.id === r.pot)) push({ severity: 'error', code: 'unknown_pot', stageId: stage.id, slotKey: slotKeyOf(KO_DEST, i), params: { pot: r.pot } }); });
      for (const pot of pots) {
        const need = slots.filter(r => r.kind === 'draw' && r.pot === pot.id).length;
        if (pot.members.length !== need) push({ severity: need > pot.members.length ? 'error' : 'warning', code: 'pot_size', stageId: stage.id, params: { pot: pot.name || pot.id, members: pot.members.length, slots: need } });
      }
      const keys = new Set(knockoutMatchKeys(n, f.rounds, f.thirdPlace).map(x => x.key));
      for (const m of f.matchPlaces ?? []) if (!keys.has(m.matchKey)) push({ severity: 'error', code: 'unknown_place_match', stageId: stage.id, params: { match: m.matchKey } });
    } else {
      for (const d of dests) {
        const real = d.refs.filter(r => r.kind !== 'bye').length;
        if (real === 0) push({ severity: 'error', code: 'group_too_small', stageId: stage.id, slotKey: d.key, params: { group: d.name } });
        else if (real === 1) push({ severity: 'warning', code: 'group_single', stageId: stage.id, slotKey: d.key, params: { group: d.name } });
        d.refs.forEach((r, i) => { if (r.kind === 'bye') push({ severity: 'error', code: 'empty_ref', stageId: stage.id, slotKey: slotKeyOf(d.key, i), params: { group: d.name } }); });
      }
    }
    // 순위 직접 지정: 범위 안, 같은 순위 두 번 금지
    const mapped = [...(f.rankPlaces ?? []).map(r => r.place), ...(f.matchPlaces ?? []).flatMap(m => [m.winner, m.loser].filter((x): x is number => !!x))];
    if (new Set(mapped).size !== mapped.length) push({ severity: 'error', code: 'place_map_duplicate', stageId: stage.id });
    if (f.places) for (const p of mapped) if (p < f.places.from || p > f.places.to) { push({ severity: 'warning', code: 'place_map_outside_range', stageId: stage.id, params: { place: p, from: f.places.from, to: f.places.to } }); break; }
    for (const rp of f.rankPlaces ?? []) {
      if (rp.groupId && stage.groups.length > 0 && !stage.groups.some(g => g.id === rp.groupId)) push({ severity: 'error', code: 'unknown_place_group', stageId: stage.id, params: { group: rp.groupId } });
    }
    if (opts.rankingUpTo && stageBeyondRange(f, opts.rankingUpTo)) push({ severity: 'warning', code: 'beyond_ranking_range', stageId: stage.id, params: { upTo: opts.rankingUpTo } });
    const inStage = new Set<string>();
    for (const d of dests) d.refs.forEach((ref, i) => checkRef(stage, si, ref, slotKeyOf(d.key, i), inStage));
    for (const pot of f.pots ?? []) pot.members.forEach((ref, i) => checkRef(stage, si, ref, `pot:${pot.id}:${i}`, inStage));
  });

  // 같은 순위를 직접 참조하면서 같은 순위의 조 간 비교(bestOfRank)에도 넣으면 한 사람이 두 번 뽑힐 수 있다
  const allRank: RankRef[] = [];
  const allBest: BestOfRankRef[] = [];
  for (const s of stages) for (const r of allRefsOf(s)) {
    if (r.kind === 'rank') allRank.push(r);
    if (r.kind === 'bestOfRank') allBest.push(r);
  }
  for (const b of allBest) {
    const overlap = allRank.find(r => r.stageId === b.stageId && r.rank === b.rank && (!b.groupIds?.length || b.groupIds.includes(r.groupId)));
    if (overlap) {
      const owner = stages.find(s => allRefsOf(s).includes(b));
      push({ severity: 'error', code: 'rank_and_best_overlap', stageId: owner?.id ?? b.stageId, params: { rank: b.rank, group: overlap.groupId } });
      break;
    }
  }
  for (const [k, users] of refUse) {
    if (users.length > 1 && new Set(users).size > 1) push({ severity: 'warning', code: 'ref_reused', stageId: users[1], params: { ref: k } });
  }

  // 순위 범위 (범위 + 직접 지정 순위가 단계끼리 겹치면 안 된다)
  const ranged = stages.filter(s => claimedPlaces(s.flow).length > 0);
  for (let i = 0; i < ranged.length; i++) {
    const a = new Set(claimedPlaces(ranged[i].flow));
    for (let j = i + 1; j < ranged.length; j++) {
      if (claimedPlaces(ranged[j].flow).some(p => a.has(p))) push({ severity: 'error', code: 'places_overlap', stageId: ranged[j].id, params: { other: ranged[i].name || ranged[i].id } });
    }
  }
  if (ranged.length > 0) {
    for (const s of stages) {
      const entrants = stageEntrantCount(s);
      const leaving = Math.max(0, entrants - consumedCount(stages, s.id));
      const claimed = claimedPlaces(s.flow).length;
      if (claimed > 0) {
        if (entrants > 0 && claimed !== leaving) push({ severity: 'warning', code: 'places_count', stageId: s.id, params: { size: claimed, count: leaving } });
      } else if (leaving > 0 && entrants > 0) {
        push({ severity: 'warning', code: 'unplaced_entrants', stageId: s.id, params: { count: leaving } });
      }
    }
  }
  return issues;
}

export function hasFlowErrors(issues: readonly FlowIssue[]): boolean {
  return issues.some(i => i.severity === 'error');
}

// ===== 프리셋 (참조 목록 생성기) =====

/** 조마다 순위 목록을 참조로 (순위 우선: A1, B1, C1, ..., A2, B2, ...) */
export function expandRanks(stageId: string, groupIds: readonly string[], ranks: readonly number[]): RankRef[] {
  const out: RankRef[] = [];
  for (const rank of ranks) for (const groupId of groupIds) out.push({ kind: 'rank', stageId, groupId, rank });
  return out;
}

export function rangeOf(from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = from; i <= to; i++) out.push(i);
  return out;
}

/**
 * 교차 프리셋 (토너먼트): 조 1위들 → 2위들 → ... 순으로 시드를 주고(seeding.ts crossGroupSeedOrder),
 * 표준 시드 위치에 놓는다(placeSeeds). 2개 조면 A1-B2, B1-A2. 와일드카드는 bestOfRank 참조.
 * 기존 본선 생성(computeFinalsSeeding·generate_finals)과 같은 배치다.
 */
export function presetCross(opts: {
  stageId: string;
  groupIds: readonly string[];
  perGroup: number;
  wildcards?: number;
  avoidSameGroup?: boolean;
  size?: number;
}): SourceRef[] {
  type Cand = { id: string; groupId: string; tier: number; ref: SourceRef };
  const cands: Cand[] = [];
  for (const r of expandRanks(opts.stageId, opts.groupIds, rangeOf(1, opts.perGroup))) cands.push({ id: refKey(r), groupId: r.groupId, tier: r.rank, ref: r });
  for (let i = 1; i <= (opts.wildcards ?? 0); i++) {
    const r: BestOfRankRef = { kind: 'bestOfRank', stageId: opts.stageId, rank: opts.perGroup + 1, index: i };
    cands.push({ id: refKey(r), groupId: '', tier: opts.perGroup + 1, ref: r });
  }
  const order = crossGroupSeedOrder(cands, { avoidSameGroup: opts.avoidSameGroup ?? true });
  const size = nextPowerOfTwo(Math.max(2, order.length, opts.size ?? 0));
  return placeSeeds(order, size).map(c => (c ? c.ref : BYE));
}

/** 같은 수의 자리를 가진 토너먼트 슬롯으로 (표준 시드 위치) */
export function slotsFromSeedOrder(refs: readonly SourceRef[], size?: number): SourceRef[] {
  const n = nextPowerOfTwo(Math.max(2, refs.length, size ?? 0));
  return placeSeeds(refs, n).map(r => r ?? BYE);
}

/**
 * 교차 분배 (조 → 조): 순위 r, 출처 조 g를 (g + r) mod 목적지 수 조에 넣는다.
 * 예: 4개 조 1·2위 → 2개 조: 1조 = A1, C1, B2, D2 / 2조 = B1, D1, A2, C2 (같은 조 선수는 갈라진다)
 */
export function distributeCross(stageId: string, groupIds: readonly string[], ranks: readonly number[], destCount: number): RankRef[][] {
  const out: RankRef[][] = Array.from({ length: Math.max(1, destCount) }, () => []);
  ranks.forEach((rank, ti) => {
    groupIds.forEach((groupId, gi) => out[(gi + ti) % out.length].push({ kind: 'rank', stageId, groupId, rank }));
  });
  return out;
}

/** 지그재그 분배: 참조 목록(시드 순)을 목적지 조에 1→N, N→1 순서로 */
export function distributeSnake<T>(items: readonly T[], destCount: number): T[][] {
  const n = Math.max(1, destCount);
  const out: T[][] = Array.from({ length: n }, () => []);
  items.forEach((it, i) => {
    const round = Math.floor(i / n);
    const pos = i % n;
    out[round % 2 === 0 ? pos : n - 1 - pos].push(it);
  });
  return out;
}

/** 같은 순위끼리 (1위 전원 → 1조, 2위 전원 → 2조 ...) */
export function distributeSameRank(stageId: string, groupIds: readonly string[], ranks: readonly number[]): RankRef[][] {
  return ranks.map(rank => groupIds.map(groupId => ({ kind: 'rank' as const, stageId, groupId, rank })));
}

export type CrossVariant = 'standard' | 'adjacent' | 'skip' | 'fold' | 'same_rank_pairs';
export const CROSS_VARIANTS: readonly CrossVariant[] = ['standard', 'adjacent', 'skip', 'fold', 'same_rank_pairs'];

/**
 * 교차 대진 변형 (토너먼트 1라운드 자리, 대진표 위치 순서 — 경기 번호가 아니다). 조 G개, 조당 perGroup명.
 * - standard: presetCross (표준 시드 위치 + 같은 조 회피)
 * - adjacent (A↔B, C↔D): 위쪽 절반 A1-B2, C1-D2 …, 아래쪽 B1-A2, D1-C2 … (조당 2명, 2G가 2의 거듭제곱일 때)
 * - skip (A↔C, B↔D): 위쪽 A1-C2, B1-D2, 아래쪽 D1-B2, C1-A2 (조 i ↔ 조 i+G/2)
 * - fold (접기): i번째 조 1위 vs 끝에서 i번째 조 2위 (A1-P2, B1-O2 …), 1위들은 표준 시드 위치
 * - same_rank_pairs: 같은 순위끼리 A1-B1, C1-D1, …, A2-B2 … (조 1위끼리 1라운드)
 * 조건이 맞지 않으면(조 수 홀수 등) standard로 만든다. 모두 시작점이고 자리마다 고칠 수 있다.
 */
export function presetCrossVariant(variant: CrossVariant, opts: { stageId: string; groupIds: readonly string[]; perGroup?: number; wildcards?: number; size?: number }): SourceRef[] {
  const per = Math.max(1, opts.perGroup ?? 2);
  const G = opts.groupIds.length;
  const r = (gi: number, rank: number): SourceRef => ({ kind: 'rank', stageId: opts.stageId, groupId: opts.groupIds[gi], rank });
  const standard = () => presetCross({ stageId: opts.stageId, groupIds: opts.groupIds, perGroup: per, wildcards: opts.wildcards, avoidSameGroup: true, size: opts.size });
  const pow2 = (n: number) => n >= 2 && (n & (n - 1)) === 0;
  const pairs = per === 2 && !opts.wildcards && G >= 2 && G % 2 === 0 && pow2(2 * G);
  if (variant === 'adjacent' && pairs) {
    const top: SourceRef[] = [];
    const bottom: SourceRef[] = [];
    for (let p = 0; p < G / 2; p++) { top.push(r(2 * p, 1), r(2 * p + 1, 2)); bottom.push(r(2 * p + 1, 1), r(2 * p, 2)); }
    return slotsFromSeedOrderFixed([...top, ...bottom], opts.size);
  }
  if (variant === 'skip' && pairs && G >= 4) {
    const h = G / 2;
    const top: SourceRef[] = [];
    const bottom: SourceRef[] = [];
    for (let i = 0; i < h; i++) top.push(r(i, 1), r(i + h, 2));
    for (let i = h - 1; i >= 0; i--) bottom.push(r(i + h, 1), r(i, 2));
    return slotsFromSeedOrderFixed([...top, ...bottom], opts.size);
  }
  if (variant === 'fold') {
    const order: SourceRef[] = [];
    for (let rank = 1; rank <= per; rank++) for (let gi = 0; gi < G; gi++) order.push(r(gi, rank));
    for (let i = 1; i <= (opts.wildcards ?? 0); i++) order.push({ kind: 'bestOfRank', stageId: opts.stageId, rank: per + 1, index: i });
    return slotsFromSeedOrder(order, opts.size);
  }
  if (variant === 'same_rank_pairs') {
    const out: SourceRef[] = [];
    for (let rank = 1; rank <= per; rank++) {
      for (let gi = 0; gi + 1 < G; gi += 2) out.push(r(gi, rank), r(gi + 1, rank));
      if (G % 2 === 1) out.push(r(G - 1, rank), BYE);
    }
    return slotsFromSeedOrderFixed(out, opts.size);
  }
  return standard();
}

/** 자리 순서를 그대로 두고 2의 거듭제곱까지 BYE로 채운다 */
function slotsFromSeedOrderFixed(refs: readonly SourceRef[], size?: number): SourceRef[] {
  const n = nextPowerOfTwo(Math.max(2, refs.length, size ?? 0));
  return [...refs, ...Array.from({ length: n - refs.length }, () => BYE)];
}

/**
 * 전체 재순위 시드 대진: 여러 조의 ranks위(+ extra: 다른 순위 중 상위 몇 명)를 기록으로 1..N 다시 매겨
 * 표준 시드 위치에 놓는다 (16명: 1-16, 8-9, 4-13, 5-12, 2-15, 7-10, 3-14, 6-11).
 */
export function presetRecordSeed(opts: { stageId: string; groupIds: readonly string[]; ranks: number[]; extra?: SeedRef['extra']; tierFirst?: boolean; criteria?: RecordCriterion[]; vsTopN?: number; groupSizes?: readonly number[]; size?: number }): SourceRef[] {
  const sizes = opts.groupSizes ?? [];
  const count = opts.ranks.reduce((n, rank) => n + opts.groupIds.filter((_, gi) => !sizes.length || (sizes[gi] ?? 0) >= rank).length, 0) + (opts.extra?.count ?? 0);
  const base: Omit<SeedRef, 'index'> = {
    kind: 'seed', stageId: opts.stageId, ranks: [...opts.ranks].sort((a, b) => a - b),
    ...(opts.extra ? { extra: opts.extra } : {}), ...(opts.tierFirst === false ? { tierFirst: false } : {}),
    ...(opts.criteria ? { criteria: opts.criteria } : {}), ...(opts.vsTopN ? { vsTopN: opts.vsTopN } : {}),
  };
  const refs: SourceRef[] = rangeOf(1, count).map(index => ({ ...base, index } as SeedRef));
  return slotsFromSeedOrder(refs, opts.size);
}

/**
 * 조건부 추첨 대진 (포트): fixed(예: 조 1위들)를 표준 시드 위치에 두고, 나머지 자리는 pool 포트에서 seed로 뽑는다.
 * drawFixed면 fixed도 시드 자리 안에서 추첨한다(포트 'p1'). 자리가 남으면 상위 시드가 부전승.
 */
export function presetPotDraw(opts: { fixed: SourceRef[]; pool: SourceRef[]; drawFixed?: boolean; size?: number; potNames?: { fixed: string; pool: string } }): { slots: SourceRef[]; pots: FlowPot[] } {
  const F = opts.fixed.length;
  const N = F + opts.pool.length;
  const size = nextPowerOfTwo(Math.max(2, N, opts.size ?? 0));
  const positions = standardSeedPositions(size);
  const slots: SourceRef[] = positions.map(seed => {
    if (seed <= F) return opts.drawFixed ? { kind: 'draw', pot: 'p1' } : opts.fixed[seed - 1];
    if (seed <= N) return { kind: 'draw', pot: 'p2' };
    return BYE;
  });
  const pots: FlowPot[] = [];
  if (opts.drawFixed && F > 0) pots.push({ id: 'p1', name: opts.potNames?.fixed ?? 'p1', members: [...opts.fixed] });
  if (opts.pool.length > 0) pots.push({ id: 'p2', name: opts.potNames?.pool ?? 'p2', members: [...opts.pool] });
  return { slots, pots };
}

// ===== 시드 =====

export interface SeedAssignment {
  id: string;
  name: string;
  /** 1부터 */
  seed: number;
  /** custom 배치: 1라운드 자리 번호(0부터). 없으면 표준 시드 위치 */
  slot?: number;
}

export type SeedIssueCode = 'seed_duplicate' | 'seed_out_of_range' | 'seed_slot_out_of_range' | 'seed_slot_taken' | 'seed_unknown_entrant';

export interface SeededDrawResult {
  slots: SourceRef[];
  issues: Array<{ code: SeedIssueCode; id?: string; seed?: number; slot?: number }>;
}

/**
 * 시드 추첨 (예선 없는 토너먼트). 시드 선수는 표준 시드 위치(1번은 맨 위, 2번은 맨 아래 ...) 또는
 * 관리자가 고른 자리(custom)에, 나머지는 저장된 추첨 seed로 섞어 남은 자리에 넣는다. BYE는 상위 시드 쪽에 간다.
 */
export function seededDrawSlots(
  entrants: ReadonlyArray<{ id: string; name: string }>,
  seeds: ReadonlyArray<SeedAssignment>,
  opts: { mode: 'standard' | 'custom'; lotSeed: string; size?: number },
): SeededDrawResult {
  const issues: SeededDrawResult['issues'] = [];
  const ids = new Set(entrants.map(e => e.id));
  const n = entrants.length;
  const size = nextPowerOfTwo(Math.max(2, n, opts.size ?? 0));
  const usedSeed = new Set<number>();
  const valid: SeedAssignment[] = [];
  for (const s of [...seeds].sort((a, b) => a.seed - b.seed)) {
    if (!ids.has(s.id)) { issues.push({ code: 'seed_unknown_entrant', id: s.id }); continue; }
    if (s.seed < 1 || s.seed > n) { issues.push({ code: 'seed_out_of_range', id: s.id, seed: s.seed }); continue; }
    if (usedSeed.has(s.seed) || valid.some(v => v.id === s.id)) { issues.push({ code: 'seed_duplicate', id: s.id, seed: s.seed }); continue; }
    usedSeed.add(s.seed);
    valid.push(s);
  }
  const seededIds = new Set(valid.map(v => v.id));
  const rest = seededShuffle(entrants.filter(e => !seededIds.has(e.id)), opts.lotSeed);
  const toRef = (e: { id: string; name: string }): EntrantRef => ({ kind: 'entrant', id: e.id, name: e.name });
  const nameOf = new Map(entrants.map(e => [e.id, e.name]));

  if (opts.mode === 'standard') {
    // 시드 번호 순서 목록: 지정한 번호에 시드 선수, 빈 번호는 추첨 선수로 채운다
    const order: Array<{ id: string; name: string }> = [];
    let ri = 0;
    for (let k = 1; k <= n; k++) {
      const s = valid.find(v => v.seed === k);
      order.push(s ? { id: s.id, name: nameOf.get(s.id) || s.name } : rest[ri++]);
    }
    return { slots: placeSeeds(order, size).map(e => (e ? toRef(e) : BYE)), issues };
  }

  const slots: Array<SourceRef | null> = Array.from({ length: size }, () => null);
  const positions = standardSeedPositions(size);
  const pending: SeedAssignment[] = [];
  for (const s of valid) {
    if (s.slot === undefined) { pending.push(s); continue; }
    if (s.slot < 0 || s.slot >= size) { issues.push({ code: 'seed_slot_out_of_range', id: s.id, slot: s.slot }); pending.push(s); continue; }
    if (slots[s.slot]) { issues.push({ code: 'seed_slot_taken', id: s.id, slot: s.slot }); pending.push(s); continue; }
    slots[s.slot] = toRef({ id: s.id, name: nameOf.get(s.id) || s.name });
  }
  // 남은 자리: 표준 시드 번호가 작은 자리부터 (자리를 고르지 않은 시드 → 추첨 선수), 큰 번호 자리는 BYE
  const free = positions.map((seed, slot) => ({ seed, slot })).filter(x => !slots[x.slot]).sort((a, b) => a.seed - b.seed);
  const queue = [...pending.map(s => ({ id: s.id, name: nameOf.get(s.id) || s.name })), ...rest];
  for (const f of free) {
    const e = queue.shift();
    if (!e) break;
    slots[f.slot] = toRef(e);
  }
  return { slots: slots.map(s => s ?? BYE), issues };
}

/**
 * 시드를 조 대표(조 머리)로: 시드 1 → 1조, 2 → 2조 ... (조 수보다 많으면 지그재그),
 * 나머지는 추첨 seed로 섞어 인원이 적은 조부터 채운다.
 */
export function seededGroupDraw(
  entrants: ReadonlyArray<{ id: string; name: string }>,
  seeds: ReadonlyArray<SeedAssignment>,
  groupCount: number,
  lotSeed: string,
): EntrantRef[][] {
  const n = Math.max(1, groupCount);
  const ids = new Set(entrants.map(e => e.id));
  const valid = [...seeds].filter(s => ids.has(s.id)).sort((a, b) => a.seed - b.seed).filter((s, i, arr) => arr.findIndex(x => x.id === s.id) === i);
  const nameOf = new Map(entrants.map(e => [e.id, e.name]));
  const toRef = (id: string): EntrantRef => ({ kind: 'entrant', id, name: nameOf.get(id) || id });
  const groups = distributeSnake(valid.map(s => toRef(s.id)), n);
  const seeded = new Set(valid.map(s => s.id));
  for (const e of seededShuffle(entrants.filter(x => !seeded.has(x.id)), lotSeed)) {
    let best = 0;
    for (let g = 1; g < n; g++) if (groups[g].length < groups[best].length) best = g;
    groups[best].push(toRef(e.id));
  }
  return groups;
}

// ===== 기존 대회 어댑터 (읽기 전용) =====

/**
 * 예선 → 본선(finalsConfig/rankingMatchConfig)만 있는 기존 대회를 흐름 모델로 읽는다(DB는 바꾸지 않는다).
 * 본선 자리는 교차 프리셋 = 기존 본선 생성기(computeFinalsSeeding·generate_finals)와 같은 배치.
 */
export function legacyFlowOf(
  t: TournamentLike | null | undefined,
  opts: { perGroup: number; wildcards: number; avoidSameGroup: boolean; thirdPlace: boolean; groupIds?: string[] },
): FlowStage[] {
  const stages = flowStagesOf(t);
  if (stages.some(s => s.flow)) return stages;
  const qual = stages.find(s => s.type === 'qualifying');
  const finals = stages.find(s => s.type === 'finals');
  if (!qual || !finals) return stages;
  const groupIds = opts.groupIds ?? qual.groups.map(g => g.id);
  const slots = customPairingSlots(t, qual.id, groupIds)
    ?? presetCross({ stageId: qual.id, groupIds, perGroup: opts.perGroup, wildcards: opts.wildcards, avoidSameGroup: opts.avoidSameGroup });
  return stages.map(s => {
    if (s.id === qual.id) return { ...s, flow: { generator: 'round_robin' as const } };
    if (s.id === finals.id) return { ...s, flow: { generator: 'knockout' as const, role: 'main' as const, slots, thirdPlace: opts.thirdPlace, places: { from: 1, to: slots.filter(r => r.kind !== 'bye').length }, preset: 'cross' as const } };
    return s;
  });
}

/**
 * 대회 만들기 마법사의 직접 대진(finalsConfig.bracketArrangement 'custom' + customBracketPairings: 'A1' 대 'F2' …)을
 * 1라운드 자리 참조로 바꾼다. 글자는 예선 조 순서(A = 첫 조)다. 대진이 없거나 읽을 수 없는 자리가 있으면 null.
 */
export function customPairingSlots(t: TournamentLike | null | undefined, stageId: string, groupIds: readonly string[]): SourceRef[] | null {
  const raw = t?.finalsConfig;
  const fc = isObject(raw) ? raw : null;
  if (!fc || fc.bracketArrangement !== 'custom') return null;
  const pairings = toList<unknown>(fc.customBracketPairings).filter(isObject)
    .map(p => ({ position: typeof p.position === 'number' ? p.position : 0, slot1: str(p.slot1), slot2: str(p.slot2) }))
    .sort((a, b) => a.position - b.position);
  if (pairings.length === 0) return null;
  const refOf = (label: string): SourceRef | null => {
    const m = /^([A-Z])(\d+)$/.exec(label.trim().toUpperCase());
    if (!m) return null;
    const groupId = groupIds[m[1].charCodeAt(0) - 65];
    return groupId ? { kind: 'rank', stageId, groupId, rank: Number(m[2]) } : null;
  };
  const out: SourceRef[] = [];
  for (const p of pairings) {
    const a = refOf(p.slot1);
    const b = refOf(p.slot2);
    if (!a || !b) return null;
    out.push(a, b);
  }
  const size = nextPowerOfTwo(Math.max(2, out.length));
  while (out.length < size) out.push({ kind: 'bye' });
  return out;
}

/**
 * 기존 본선 생성(generate_finals·관리자 본선 생성)에서 마법사의 직접 대진을 따른다 (M1b).
 * 진출자 목록(조 ID·조 순위)을 직접 대진 자리 순서로 놓는다. 직접 대진이 없거나, 자리가 가리키는 진출자가 없거나,
 * 진출자 중 대진에 없는 사람이 있으면 null(호출부가 교차 시드 배치를 쓴다).
 * groupIds: 예선 조 순서 (A = 첫 조). 없으면 진출자 조 ID 정렬 순서.
 */
export function customPairingOrder<T extends { id: string; groupId: string; groupRank: number }>(
  t: TournamentLike | null | undefined,
  stageId: string,
  qualifiers: readonly T[],
  groupIds?: readonly string[],
): Array<T | null> | null {
  const gids = groupIds && groupIds.length > 0 ? groupIds : [...new Set(qualifiers.map(q => q.groupId))].sort();
  const slots = customPairingSlots(t, stageId, gids);
  if (!slots) return null;
  const out: Array<T | null> = [];
  const used = new Set<string>();
  for (const r of slots) {
    if (r.kind === 'bye') { out.push(null); continue; }
    if (r.kind !== 'rank') return null;
    const q = qualifiers.find(x => x.groupId === r.groupId && x.groupRank === r.rank);
    if (!q || used.has(q.id)) return null;
    used.add(q.id);
    out.push(q);
  }
  if (qualifiers.some(q => !used.has(q.id))) return null;
  return out;
}

// ===== 흐름 요약 (스크린리더용 문장 재료) =====

export interface FlowTextLabels {
  stage: (name: string) => string;
  group: (stageName: string, groupName: string) => string;
  rank: (groupLabel: string, rank: number) => string;
  ranks: (groupLabel: string, ranks: number[]) => string;
  best: (stageName: string, rank: number, index: number) => string;
  match: (stageName: string, matchKey: string, outcome: FlowOutcome) => string;
  bye: string;
  arrow: (from: string, to: string) => string;
  places: (from: number, to: number) => string;
  slot: (index: number) => string;
  join: (items: string[]) => string;
  vs: (a: string, b: string) => string;
  decides: (stageName: string, places: string) => string;
  legacyGroups: (stageName: string) => string;
  /** 와일드카드 조건 설명 ('' = 없음): 4명 이상 조만, 상위 N명과의 경기만 */
  poolNote: (minGroupSize: number, vsTopN: number) => string;
  seed: (stageName: string, ranks: number[], index: number, extra: string) => string;
  /** 다른 순위 중 상위 몇 명 (시드 모음에 더하는 사람) */
  seedExtra: (rank: number, count: number) => string;
  draw: (potName: string) => string;
  pot: (stageName: string, potName: string, members: string) => string;
  drawRules: (stageName: string, avoidGroup: boolean, avoidAffiliation: boolean) => string;
  placeOf: (who: string, place: number) => string;
  legs: (stageName: string, legs: number) => string;
  carryOver: (stageName: string, mode: 'points' | 'matches') => string;
  /** "8위까지 경기로 결정, 그 밖은 순위 없음" */
  outOfRange: (upTo: number, policy: 'unranked' | 'joint_round' | 'record') => string;
  /** "17~24위 순위 그룹: 범위 밖이라 경기 없음" */
  beyondRange: (stageName: string) => string;
}

/** 한국어 기본 문구 (서버·챗봇용. 화면은 i18n 문구로 만든 라벨을 넘긴다) */
export const KO_FLOW_LABELS: FlowTextLabels = {
  stage: name => name,
  group: (stage, group) => `${stage} ${group}`,
  rank: (g, r) => `${g} ${r}위`,
  ranks: (g, rs) => `${g} ${rs.join('·')}위`,
  best: (stage, r, i) => `${stage} ${r}위 중 ${i}순위`,
  match: (stage, key, o) => `${stage} ${key} ${o === 'loser' ? '패자' : '승자'}`,
  bye: '부전승',
  arrow: (a, b) => `${a} → ${b}`,
  places: (a, b) => (a === b ? `${a}위` : `${a}~${b}위`),
  slot: i => `${i + 1}번 자리`,
  join: items => items.join(', '),
  vs: (a, b) => `${a} 대 ${b}`,
  decides: (stage, p) => `${stage}: ${p} 결정`,
  legacyGroups: stage => `${stage}: 등록 조 편성으로 진행`,
  poolNote: (mg, vs) => [mg ? `${mg}명 이상 조` : '', vs ? `상위 ${vs}명과의 경기만 비교` : ''].filter(Boolean).join(', '),
  seed: (stage, rs, i, extra) => `${stage} ${rs.join('·')}위${extra ? `+${extra}` : ''} 기록순 ${i}번 시드`,
  seedExtra: (r, n) => `${r}위 중 상위 ${n}명`,
  draw: pot => `${pot} 추첨`,
  pot: (stage, pot, members) => `${stage} ${pot}: ${members}`,
  drawRules: (stage, g, a) => `${stage}: 추첨 제약 ${[g ? '같은 조 피하기' : '', a ? '같은 소속 피하기' : ''].filter(Boolean).join(', ') || '없음'}`,
  placeOf: (who, p) => `${who} → ${p}위`,
  legs: (stage, n) => `${stage}: 같은 상대와 ${n}번`,
  carryOver: (stage, mode) => `${stage}: 앞 단계 결과 이월 (${mode === 'matches' ? '이미 만난 상대와는 다시 경기하지 않음' : '다시 경기함'})`,
  outOfRange: (upTo, policy) => `${upTo}위까지 경기로 결정, 그 밖은 ${policy === 'unranked' ? '순위 없음(도달 라운드 표시)' : policy === 'joint_round' ? '같은 라운드 공동 순위' : '예선 성적순'}`,
  beyondRange: stage => `${stage}: 순위 산출 범위 밖이라 경기를 만들지 않음`,
};

function groupLabelOf(stages: FlowStage[], stageId: string, groupId: string, L: FlowTextLabels): string {
  const s = stages.find(x => x.id === stageId);
  const g = s?.groups.find(x => x.id === groupId);
  return L.group(s?.name || stageId, g?.name || groupId);
}

export function describeRef(stages: FlowStage[], ref: SourceRef, L: FlowTextLabels, names?: ReadonlyMap<string, string>): string {
  const sname = (id: string) => stages.find(s => s.id === id)?.name || id;
  switch (ref.kind) {
    case 'rank': return L.rank(groupLabelOf(stages, ref.stageId, ref.groupId, L), ref.rank);
    case 'bestOfRank': {
      const note = L.poolNote(ref.minGroupSize ?? 0, ref.vsTopN ?? 0);
      const base = L.best(sname(ref.stageId), ref.rank, ref.index);
      return note ? `${base} (${note})` : base;
    }
    case 'seed': return L.seed(sname(ref.stageId), ref.ranks, ref.index, ref.extra ? L.seedExtra(ref.extra.rank, ref.extra.count) : '');
    case 'draw': return L.draw(ref.pot);
    case 'match': return L.match(sname(ref.stageId), ref.matchKey, ref.outcome);
    case 'entrant': return ref.name || names?.get(ref.id) || ref.id;
    case 'bye': return L.bye;
  }
}

/**
 * 흐름을 쉬운 문장 목록으로.
 * 1) 출처 조마다 "예선 A조 1·2위 → 상위 그룹 1조, 3·4위 → 하위 그룹 1조"
 * 2) 목적지마다 "상위 그룹 1조: 예선 A조 1위, ..." (토너먼트는 경기별 "1번 자리 vs 2번 자리")
 * 3) 단계마다 "상위 토너먼트: 1~4위 결정"
 */
export function describeFlow(stages: FlowStage[], L: FlowTextLabels = KO_FLOW_LABELS, names?: ReadonlyMap<string, string>, range?: { rankingUpTo: number; outOfRange: 'unranked' | 'joint_round' | 'record' }): string[] {
  const lines: string[] = [];
  // 1) 출처 조 관점
  const bySource = new Map<string, Map<string, number[]>>();
  const destLabel = new Map<string, string>();
  for (const s of stages) {
    for (const d of destinationsOf(s)) {
      const label = s.flow?.generator === 'knockout' ? L.stage(s.name) : L.group(s.name, d.name);
      destLabel.set(`${s.id}|${d.key}`, label);
      for (const r of d.refs) {
        if (r.kind !== 'rank') continue;
        const src = `${r.stageId}|${r.groupId}`;
        if (!bySource.has(src)) bySource.set(src, new Map());
        const m = bySource.get(src)!;
        const dk = `${s.id}|${d.key}`;
        if (!m.has(dk)) m.set(dk, []);
        m.get(dk)!.push(r.rank);
      }
    }
  }
  for (const [src, dests] of bySource) {
    const [stageId, groupId] = src.split('|');
    const parts = [...dests.entries()]
      .map(([dk, ranks]) => ({ dk, ranks: [...ranks].sort((a, b) => a - b) }))
      .sort((a, b) => a.ranks[0] - b.ranks[0])
      .map(({ dk, ranks }, i) => {
        const g = groupLabelOf(stages, stageId, groupId, L);
        const from = i === 0 ? L.ranks(g, ranks) : L.ranks('', ranks).trim();
        return L.arrow(from, destLabel.get(dk) || dk);
      });
    lines.push(L.join(parts));
  }
  // 2) 목적지 관점
  for (const s of stages) {
    if (!s.flow) continue;
    if (s.flow.generator === 'round_robin' && !s.flow.groups) { lines.push(L.legacyGroups(s.name)); continue; }
    const potName = (id: string) => s.flow?.pots?.find(p => p.id === id)?.name || id;
    for (const d of destinationsOf(s)) {
      const refs = d.refs.map(r => (r.kind === 'draw' ? L.draw(potName(r.pot)) : describeRef(stages, r, L, names)));
      if (s.flow.generator === 'knockout') {
        const pairs: string[] = [];
        for (let k = 0; k + 1 < refs.length; k += 2) pairs.push(L.vs(refs[k], refs[k + 1]));
        lines.push(`${L.stage(s.name)}: ${L.join(pairs)}`);
      } else {
        lines.push(`${L.group(s.name, d.name)}: ${L.join(refs)}`);
        const fg = (s.flow.groups ?? []).find(g => g.id === d.groupId);
        if (fg?.legs && fg.legs > 1 && fg.legs !== s.flow.legs) lines.push(L.legs(L.group(s.name, d.name), fg.legs));
        if (fg?.places) lines.push(L.decides(L.group(s.name, d.name), L.places(fg.places.from, fg.places.to)));
      }
    }
    for (const pot of s.flow.pots ?? []) lines.push(L.pot(s.name, pot.name || pot.id, L.join(pot.members.map(m => describeRef(stages, m, L, names)))));
    if (s.flow.pots?.length) lines.push(L.drawRules(s.name, !!s.flow.draw?.avoidSameGroup, !!s.flow.draw?.avoidSameAffiliation));
    if (s.flow.legs && s.flow.legs > 1) lines.push(L.legs(s.name, s.flow.legs));
    if (s.flow.carryOver === 'points' || s.flow.carryOver === 'matches') lines.push(L.carryOver(s.name, s.flow.carryOver));
  }
  // 3) 순위 범위·직접 지정 순위
  for (const s of stages) {
    if (s.flow?.places) lines.push(L.decides(s.name, L.places(s.flow.places.from, s.flow.places.to)));
    for (const rp of s.flow?.rankPlaces ?? []) {
      const who = rp.groupId ? L.rank(groupLabelOf(stages, s.id, rp.groupId, L), rp.rank) : L.rank(L.stage(s.name), rp.rank);
      lines.push(L.placeOf(who, rp.place));
    }
    for (const mp of s.flow?.matchPlaces ?? []) {
      if (mp.winner) lines.push(L.placeOf(L.match(s.name, mp.matchKey, 'winner'), mp.winner));
      if (mp.loser) lines.push(L.placeOf(L.match(s.name, mp.matchKey, 'loser'), mp.loser));
    }
    if (range && stageBeyondRange(s.flow, range.rankingUpTo)) lines.push(L.beyondRange(s.name));
  }
  if (range && range.rankingUpTo > 0) lines.push(L.outOfRange(range.rankingUpTo, range.outOfRange));
  return lines;
}

// ===== 자리 수정 검증 (관리자 화면·챗봇 공통) =====

export type OverrideIssue = 'unknown_stage' | 'unknown_slot' | 'already_generated' | 'duplicate_entrant';

/**
 * 자리 하나를 관리자가 정한 참가자로 바꿀 수 있는가. entrantId ''는 비움(부전승), null은 되돌리기(항상 가능).
 * 이미 경기를 만든 목적지는 경기 화면에서 고쳐야 한다(여기서 막는다).
 */
export function checkOverride(
  ctx: FlowContext,
  stageId: string,
  slotKey: string,
  entrantId: string | null,
  generated: Record<string, Record<string, number>> = {},
  hasMatches: (destKey: string) => boolean = () => false,
): OverrideIssue | null {
  const stage = ctx.stages.find(s => s.id === stageId);
  if (!stage || !stage.flow) return 'unknown_stage';
  const dest = destinationsOf(stage).find(d => slotKey.startsWith(`${d.key}:`) && Number(slotKey.slice(d.key.length + 1)) < d.refs.length);
  if (!dest) return 'unknown_slot';
  if (generated[stageId]?.[dest.key] || hasMatches(dest.key)) return 'already_generated';
  if (!entrantId) return null;
  const res = resolveFlowStage(ctx, stageId);
  for (const d of res.destinations) for (const s of d.slots) {
    if (s.key !== slotKey && s.state.state === 'resolved' && s.state.entrant.id === entrantId) return 'duplicate_entrant';
  }
  return null;
}
