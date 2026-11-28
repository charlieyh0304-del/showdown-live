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
import { normalizeResult, normalizeResults, resultContextFor, sideOf, type MatchLike } from './standings';
import { rankStandings, type RankingResult, type UnresolvedTie } from './tiebreak';
import { crossGroupSeedOrder, nextPowerOfTwo, placeSeeds, standardSeedPositions } from './seeding';
import { seededShuffle } from './rng';
import { isRealParticipantId } from './walkover';

// ===== 타입 =====

export type FlowOutcome = 'winner' | 'loser';

export interface RankRef { kind: 'rank'; stageId: string; groupId: string; rank: number }
export interface BestOfRankRef { kind: 'bestOfRank'; stageId: string; rank: number; index: number; groupIds?: string[] }
export interface MatchRef { kind: 'match'; stageId: string; matchKey: string; outcome: FlowOutcome }
export interface EntrantRef { kind: 'entrant'; id: string; name?: string }
export interface ByeRef { kind: 'bye' }
export type SourceRef = RankRef | BestOfRankRef | MatchRef | EntrantRef | ByeRef;
export type SourceRefKind = SourceRef['kind'];
export const SOURCE_REF_KINDS: readonly SourceRefKind[] = ['rank', 'bestOfRank', 'match', 'entrant', 'bye'];

export type FlowGenerator = 'round_robin' | 'knockout';
export const FLOW_GENERATORS: readonly FlowGenerator[] = ['round_robin', 'knockout'];
/** main: 순위를 가리는 본 단계, playoff: 다음 단계 진출자를 가리는 결정전, classification: 순위 결정 그룹 */
export type FlowRole = 'main' | 'playoff' | 'classification';
export const FLOW_ROLES: readonly FlowRole[] = ['main', 'playoff', 'classification'];
export type FlowPreset = 'cross' | 'snake' | 'same_rank' | 'seeded' | 'custom';
export type PlacesPolicy = 'record' | 'joint';

export interface FlowGroup { id: string; name: string; entrants: SourceRef[] }

export interface PlaceRange { from: number; to: number }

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
  /** 여러 조 단계의 순위: record = 조 순위 → 전체 기록, joint = 같은 조 순위끼리 공동 */
  placesPolicy?: PlacesPolicy;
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
}

export interface FlowTournamentLike extends TournamentLike {
  flowOverrides?: unknown;
  flowGenerated?: unknown;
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
      return { kind: 'bestOfRank', stageId, rank, index, ...(groupIds.length > 0 ? { groupIds } : {}) };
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

const BYE: ByeRef = { kind: 'bye' };
const refList = (v: unknown): SourceRef[] => toList<unknown>(v).map(r => parseRef(r) ?? BYE);

export function parseFlow(v: unknown): StageFlow | null {
  if (!isObject(v)) return null;
  const generator = v.generator === 'knockout' ? 'knockout' : v.generator === 'round_robin' ? 'round_robin' : null;
  if (!generator) return null;
  const flow: StageFlow = { generator };
  if (FLOW_ROLES.includes(v.role as FlowRole)) flow.role = v.role as FlowRole;
  if (generator === 'round_robin' && v.groups !== undefined) {
    flow.groups = toList<unknown>(v.groups).filter(isObject).map(g => ({
      id: str(g.id), name: str(g.name) || str(g.id), entrants: refList(g.entrants).filter(r => r.kind !== 'bye'),
    })).filter(g => !!g.id);
  }
  if (generator === 'knockout') {
    flow.slots = refList(v.slots);
    const rounds = intAtLeast(v.rounds, 1);
    if (rounds !== null) flow.rounds = rounds;
    if (v.thirdPlace === true) flow.thirdPlace = true;
  }
  if (isObject(v.places)) {
    const from = intAtLeast(v.places.from, 1);
    const to = intAtLeast(v.places.to, 1);
    if (from !== null && to !== null && to >= from) flow.places = { from, to };
  }
  if (v.placesPolicy === 'joint' || v.placesPolicy === 'record') flow.placesPolicy = v.placesPolicy;
  if (typeof v.preset === 'string' && ['cross', 'snake', 'same_rank', 'seeded', 'custom'].includes(v.preset)) flow.preset = v.preset as FlowPreset;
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
      return {
        stage: { id: str(s.id), name: str(s.name), order: typeof s.order === 'number' ? s.order : i, type: str(s.type), groups, flow } as FlowStage,
        i,
      };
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

export function refKey(r: SourceRef): string {
  switch (r.kind) {
    case 'rank': return `rank:${r.stageId}:${r.groupId}:${r.rank}`;
    case 'bestOfRank': return `best:${r.stageId}:${r.rank}:${(r.groupIds ?? []).join(',')}:${r.index}`;
    case 'match': return `match:${r.stageId}:${r.matchKey}:${r.outcome}`;
    case 'entrant': return `entrant:${r.id}`;
    case 'bye': return 'bye';
  }
}

/** 참조가 가리키는 단계 (entrant/bye는 없음) */
export function refStageId(r: SourceRef): string | null {
  return r.kind === 'rank' || r.kind === 'bestOfRank' || r.kind === 'match' ? r.stageId : null;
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
  /** 출처 조와 조 순위 (rank/bestOfRank 참조) */
  groupId?: string;
  groupRank?: number;
}

export type SlotState =
  | { state: 'resolved'; entrant: ResolvedEntrant }
  | { state: 'empty' }
  | { state: 'pending'; reason: 'source_not_generated' | 'source_incomplete' | 'unknown_source' }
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
  /** 모든 자리가 정해졌고(참가자 또는 빈 자리), 중복이 없고, 경기를 만들 인원이 있다 */
  ready: boolean;
  blockingTies: UnresolvedTie[];
}

export interface StageResolution {
  stageId: string;
  destinations: DestinationResolution[];
  ready: boolean;
  blockingTies: UnresolvedTie[];
  /** 두 자리 이상에 들어간 참가자 ID */
  duplicates: string[];
}

interface GroupInfo { generated: boolean; complete: boolean; ranking: RankingResult; matches: MatchLike[] }

export interface FlowContext {
  tournament: FlowTournamentLike | null | undefined;
  stages: FlowStage[];
  matches: ReadonlyArray<MatchLike>;
  overrides: Record<string, Record<string, FlowOverride>>;
  names: ReadonlyMap<string, string>;
  /** 캐시 */
  groupInfo: Map<string, GroupInfo>;
  tokens: ConsumerTokens | null;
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
  };
}

function stageById(ctx: FlowContext, id: string): FlowStage | undefined {
  return ctx.stages.find(s => s.id === id);
}

function groupInfo(ctx: FlowContext, stage: FlowStage, groupId: string): GroupInfo {
  const key = `${stage.id}|${groupId}`;
  const cached = ctx.groupInfo.get(key);
  if (cached) return cached;
  const ms = stageMatchesOf(stage, ctx.matches).filter(m => str(m.groupId) === groupId);
  const playable = ms.filter(hasRealSide);
  const generated = playable.length > 0;
  const complete = generated && playable.every(m => m.status === 'completed');
  const ranking = rankMatches(ms, resultContextFor(ctx.tournament, 'standings', stage.id), groupId);
  const info = { generated, complete, ranking, matches: ms };
  ctx.groupInfo.set(key, info);
  return info;
}

// --- 동률 판단용: 각 순위가 어느 목적지로 가는가 ---

interface ConsumerTokens {
  /** `${stageId}|${groupId}|${rank}` → 목적지 토큰 */
  rank: Map<string, Set<string>>;
  /** `${stageId}|${rank}|${groups}` → index → 목적지 토큰 */
  best: Map<string, Map<number, string>>;
}

const poolKey = (r: BestOfRankRef) => `${r.stageId}|${r.rank}|${(r.groupIds ?? []).join(',')}`;

function consumerTokens(ctx: FlowContext): ConsumerTokens {
  if (ctx.tokens) return ctx.tokens;
  const tokens: ConsumerTokens = { rank: new Map(), best: new Map() };
  const addRank = (k: string, tok: string) => {
    if (!tokens.rank.has(k)) tokens.rank.set(k, new Set());
    tokens.rank.get(k)!.add(tok);
  };
  for (const stage of ctx.stages) {
    for (const dest of destinationsOf(stage)) {
      dest.refs.forEach((ref, i) => {
        const tok = stage.flow?.generator === 'knockout' ? `${stage.id}|${slotKeyOf(dest.key, i)}` : `${stage.id}|${dest.key}`;
        if (ref.kind === 'rank') addRank(`${ref.stageId}|${ref.groupId}|${ref.rank}`, tok);
        if (ref.kind === 'bestOfRank') {
          const pk = poolKey(ref);
          if (!tokens.best.has(pk)) tokens.best.set(pk, new Map());
          tokens.best.get(pk)!.set(ref.index, tok);
          const src = stageById(ctx, ref.stageId);
          const gids = ref.groupIds?.length ? ref.groupIds : src ? sourceGroupIds(src, ctx.matches) : [];
          for (const g of gids) addRank(`${ref.stageId}|${g}|${ref.rank}`, `pool:${pk}`);
        }
      });
    }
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

function bestTieHarmless(ctx: FlowContext, ref: BestOfRankRef, tie: UnresolvedTie): boolean {
  const m = consumerTokens(ctx).best.get(poolKey(ref)) ?? new Map<number, string>();
  const first = m.get(tie.fromRank) ?? '';
  for (let i = tie.fromRank + 1; i <= tie.toRank; i++) if ((m.get(i) ?? '') !== first) return false;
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
  return { state: 'resolved', entrant: { id: row.id, name: row.name, groupId, groupRank: rank } };
}

/** 완료된 경기의 승자·패자 (부전승 포함, 집계 설정과 무관). 패자가 없으면(BYE) null. */
export function matchOutcome(m: MatchLike, tournament: TournamentLike | null | undefined): { winner: ResolvedEntrant | null; loser: ResolvedEntrant | null } | null {
  if (m.status !== 'completed') return null;
  const ctx = resultContextFor(tournament, 'standings', str(m.stageId) || undefined);
  const r = normalizeResult(m, { ...ctx, rules: { ...ctx.rules, walkover: { ...ctx.rules.walkover, countInStandings: true, countInPlayerStats: true, byeCountsAsWalkover: true } } });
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

export function resolveRef(ctx: FlowContext, ref: SourceRef): SlotState {
  switch (ref.kind) {
    case 'bye': return { state: 'empty' };
    case 'entrant': return { state: 'resolved', entrant: { id: ref.id, name: ref.name || ctx.names.get(ref.id) || ref.id } };
    case 'rank': {
      const stage = stageById(ctx, ref.stageId);
      if (!stage) return { state: 'pending', reason: 'unknown_source' };
      return rankAt(ctx, stage, ref.groupId, ref.rank);
    }
    case 'bestOfRank': {
      const stage = stageById(ctx, ref.stageId);
      if (!stage) return { state: 'pending', reason: 'unknown_source' };
      const gids = ref.groupIds?.length ? ref.groupIds : sourceGroupIds(stage, ctx.matches);
      if (gids.length === 0) return { state: 'pending', reason: 'source_not_generated' };
      const candidates: ResolvedEntrant[] = [];
      for (const g of gids) {
        const s = rankAt(ctx, stage, g, ref.rank);
        if (s.state === 'pending' || s.state === 'blocked') return s;
        if (s.state === 'resolved') candidates.push(s.entrant);
      }
      if (ref.index > candidates.length) return { state: 'empty' };
      const rows = candidates.map(c => groupInfo(ctx, stage, c.groupId!).ranking.ranked.find(r => r.row.id === c.id)!.row);
      const sctx = resultContextFor(ctx.tournament, 'standings', stage.id);
      const results = normalizeResults(stageMatchesOf(stage, ctx.matches), sctx);
      const pool = rankStandings(rows, results, sctx.rules, `best_${stage.id}_${ref.rank}`);
      const tie = pool.unresolved.find(u => u.fromRank <= ref.index && ref.index <= u.toRank);
      if (tie && !bestTieHarmless(ctx, ref, tie)) return { state: 'blocked', tie };
      const id = pool.ranked[ref.index - 1].row.id;
      return { state: 'resolved', entrant: candidates.find(c => c.id === id)! };
    }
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

/** 단계 하나의 모든 자리를 풀이한다 (관리자 수정 반영, 중복 검사) */
export function resolveFlowStage(ctx: FlowContext, stageId: string): StageResolution {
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
      } else state = resolveRef(ctx, ref);
      return { key, index, ref, state, override, duplicate: false };
    });
    return { key: dest.key, groupId: dest.groupId, name: dest.name, slots, ready: false, blockingTies: [] };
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
    d.ready = settled && !d.slots.some(s => s.duplicate) && count >= 2;
  }
  return { stageId, destinations, ready: destinations.length > 0 && destinations.every(d => d.ready), blockingTies: [...ties.values()], duplicates };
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
  | 'empty_ref'
  | 'bye_vs_bye'
  | 'duplicate_group'
  | 'group_id_clash'
  | 'places_overlap'
  | 'places_count'
  | 'unplaced_entrants';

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

/** 단계에 들어오는 참가자 수 (참조 수, 기존 조 편성이면 조 인원 합) */
export function stageEntrantCount(stage: FlowStage): number {
  const dests = destinationsOf(stage);
  if (dests.length > 0) return dests.reduce((n, d) => n + d.refs.filter(r => r.kind !== 'bye').length, 0);
  return stage.groups.reduce((n, g) => n + g.memberIds.length, 0);
}

/** 뒤 단계가 이 단계에서 데려가는 인원 (참조 수) */
export function consumedCount(stages: FlowStage[], stageId: string): number {
  let n = 0;
  for (const s of stages) for (const d of destinationsOf(s)) for (const r of d.refs) if (refStageId(r) === stageId) n++;
  return n;
}

/**
 * 흐름 정의 검증. 오류(error)가 있으면 저장/생성을 막고, 경고(warning)는 보여 준다.
 * groupSizes: 기존 조 편성의 조 인원(참조 순위가 조 인원보다 크면 경고).
 */
export function validateFlow(stages: FlowStage[]): FlowIssue[] {
  const issues: FlowIssue[] = [];
  const push = (i: FlowIssue) => issues.push(i);
  const orderOf = new Map(stages.map((s, i) => [s.id, i]));
  const refUse = new Map<string, string[]>();
  const allGroupIds = new Map<string, string>();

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
      const n = (f.slots ?? []).length;
      if (!isPowerOfTwo(n)) push({ severity: 'error', code: 'bracket_size', stageId: stage.id, params: { size: n } });
      const slots = f.slots ?? [];
      for (let k = 0; k + 1 < slots.length; k += 2) {
        if (slots[k].kind === 'bye' && slots[k + 1].kind === 'bye') push({ severity: 'warning', code: 'bye_vs_bye', stageId: stage.id, slotKey: slotKeyOf(KO_DEST, k), params: { match: k / 2 + 1 } });
      }
    } else {
      for (const d of dests) {
        if (d.refs.filter(r => r.kind !== 'bye').length < 2) push({ severity: 'error', code: 'group_too_small', stageId: stage.id, slotKey: d.key, params: { group: d.name } });
        d.refs.forEach((r, i) => { if (r.kind === 'bye') push({ severity: 'error', code: 'empty_ref', stageId: stage.id, slotKey: slotKeyOf(d.key, i), params: { group: d.name } }); });
      }
    }
    const inStage = new Set<string>();
    for (const d of dests) {
      d.refs.forEach((ref, i) => {
        const slotKey = slotKeyOf(d.key, i);
        if (ref.kind === 'bye') return;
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
          else if (g && g.memberIds.length > 0 && ref.rank > g.memberIds.length) push({ severity: 'warning', code: 'rank_out_of_range', stageId: stage.id, slotKey, params: { rank: ref.rank, size: g.memberIds.length } });
          else if (src.flow?.generator === 'round_robin' && src.flow.groups) {
            const fg = src.flow.groups.find(x => x.id === ref.groupId);
            if (fg && ref.rank > fg.entrants.length) push({ severity: 'warning', code: 'rank_out_of_range', stageId: stage.id, slotKey, params: { rank: ref.rank, size: fg.entrants.length } });
          }
        } else if (ref.kind === 'bestOfRank') {
          const pool = ref.groupIds?.length ? ref.groupIds : src.groups.map(g => g.id);
          for (const g of ref.groupIds ?? []) if (src.groups.length > 0 && !src.groups.some(x => x.id === g)) push({ severity: 'error', code: 'unknown_group', stageId: stage.id, slotKey });
          if (pool.length > 0 && ref.index > pool.length) push({ severity: 'error', code: 'best_index_range', stageId: stage.id, slotKey, params: { index: ref.index, groups: pool.length } });
        } else if (ref.kind === 'match') {
          if (src.flow?.generator !== 'knockout') { push({ severity: 'error', code: 'match_source_not_knockout', stageId: stage.id, slotKey }); return; }
          const keys = knockoutMatchKeys((src.flow.slots ?? []).length, src.flow.rounds, src.flow.thirdPlace).map(x => x.key);
          if (!keys.includes(ref.matchKey)) push({ severity: 'error', code: 'unknown_match', stageId: stage.id, slotKey, params: { match: ref.matchKey } });
        }
      });
    }
  });

  // 같은 순위를 직접 참조하면서 같은 순위의 조 간 비교(bestOfRank)에도 넣으면 한 사람이 두 번 뽑힐 수 있다
  const allRank: RankRef[] = [];
  const allBest: BestOfRankRef[] = [];
  for (const s of stages) for (const d of destinationsOf(s)) for (const r of d.refs) {
    if (r.kind === 'rank') allRank.push(r);
    if (r.kind === 'bestOfRank') allBest.push(r);
  }
  for (const b of allBest) {
    const overlap = allRank.find(r => r.stageId === b.stageId && r.rank === b.rank && (!b.groupIds?.length || b.groupIds.includes(r.groupId)));
    if (overlap) {
      const owner = stages.find(s => destinationsOf(s).some(d => d.refs.includes(b)));
      push({ severity: 'error', code: 'rank_and_best_overlap', stageId: owner?.id ?? b.stageId, params: { rank: b.rank, group: overlap.groupId } });
      break;
    }
  }
  for (const [k, users] of refUse) {
    if (users.length > 1 && new Set(users).size > 1) push({ severity: 'warning', code: 'ref_reused', stageId: users[1], params: { ref: k } });
  }

  // 순위 범위
  const ranged = stages.filter(s => s.flow?.places);
  for (let i = 0; i < ranged.length; i++) {
    for (let j = i + 1; j < ranged.length; j++) {
      const a = ranged[i].flow!.places!;
      const b = ranged[j].flow!.places!;
      if (a.from <= b.to && b.from <= a.to) push({ severity: 'error', code: 'places_overlap', stageId: ranged[j].id, params: { other: ranged[i].name || ranged[i].id } });
    }
  }
  if (ranged.length > 0) {
    for (const s of stages) {
      const entrants = stageEntrantCount(s);
      const leaving = Math.max(0, entrants - consumedCount(stages, s.id));
      const p = s.flow?.places;
      if (p) {
        const size = p.to - p.from + 1;
        if (entrants > 0 && size !== leaving) push({ severity: 'warning', code: 'places_count', stageId: s.id, params: { size, count: leaving } });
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
    case 'bestOfRank': return L.best(sname(ref.stageId), ref.rank, ref.index);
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
export function describeFlow(stages: FlowStage[], L: FlowTextLabels = KO_FLOW_LABELS, names?: ReadonlyMap<string, string>): string[] {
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
    for (const d of destinationsOf(s)) {
      const refs = d.refs.map(r => describeRef(stages, r, L, names));
      if (s.flow.generator === 'knockout') {
        const pairs: string[] = [];
        for (let k = 0; k + 1 < refs.length; k += 2) pairs.push(L.vs(refs[k], refs[k + 1]));
        lines.push(`${L.stage(s.name)}: ${L.join(pairs)}`);
      } else {
        lines.push(`${L.group(s.name, d.name)}: ${L.join(refs)}`);
      }
    }
  }
  // 3) 순위 범위
  for (const s of stages) if (s.flow?.places) lines.push(L.decides(s.name, L.places(s.flow.places.from, s.flow.places.to)));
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
