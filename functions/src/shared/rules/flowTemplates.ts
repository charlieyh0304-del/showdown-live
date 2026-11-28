// 자동 생성 사본: 원본은 src/shared/rules/. 직접 고치지 말고 node scripts/sync-shared-rules.mjs를 실행하세요.
/**
 * 흐름 템플릿 (M1a): 자주 쓰는 다단계 방식을 흐름 정의로 만들어 준다. 결과는 시작점일 뿐이고
 * 관리자 단계 편집기·챗봇에서 모든 단계·조·자리를 고칠 수 있다.
 *
 * - european: 예선 조 → 상위 그룹(1·2위)·하위 그룹(3위 이하) → 상위 그룹 1·2위 토너먼트 + 3·4위 순위 그룹,
 *   하위 그룹 1·2위 토너먼트 + 나머지 순위 그룹. 모든 참가자가 최종 순위를 받는다.
 * - placementTiers: 예선 조 상위 N명 토너먼트 + 같은 순위끼리 순위 그룹(3위 전원 → 9~12위 ...).
 * - runnerUpPlayoff: 조 1위 전원 + K위 중 상위 d명 직행 + 나머지 K위는 2위 결정전(1라운드 토너먼트) 승자가 남은 자리로.
 *
 * 순수 모듈. functions/src/shared/rules/flowTemplates.ts는 이 파일의 사본이다.
 */
import { isObject, toList } from './competitionRules';
import {
  distributeCross,
  parseFlow,
  expandRanks,
  pairMatchPlaces,
  presetCross,
  presetCrossVariant,
  presetRecordSeed,
  rangeOf,
  slotsFromSeedOrder,
  type BestOfRankRef,
  type CrossVariant,
  type FlowStage,
  type MatchRef,
  type SeedRef,
  type SourceRef,
  type StageFlow,
} from './progression';
import type { RecordCriterion } from './recordOrder';
import { nextPowerOfTwo } from './seeding';

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export type FlowTemplateId = 'european' | 'placementTiers' | 'runnerUpPlayoff' | 'allPlaces';
export const FLOW_TEMPLATE_IDS: readonly FlowTemplateId[] = ['european', 'placementTiers', 'runnerUpPlayoff', 'allPlaces'];

export interface FlowTemplateInput {
  /** 첫 예선 단계 (기존 조 편성을 쓴다) */
  qualifying: { id: string; name: string; groups: Array<{ id: string; name: string }> };
  /** 조 인원 (조마다 다르면 가장 큰 값) */
  groupSize: number;
  /** 새 단계 ID 접두사 (같은 대회에서 겹치지 않게) */
  idPrefix: string;
  /** placementTiers: 조당 토너먼트 진출 인원 (기본 2) */
  perGroup?: number;
  /** runnerUpPlayoff: 결정전 대상 순위 (기본 2) */
  playoffRank?: number;
  /** runnerUpPlayoff: 그 순위 중 성적 상위 직행 인원 (기본: 결정전 인원이 짝수가 되도록) */
  directBest?: number;
  /** 단계 이름 (현지화) */
  names?: Partial<Record<'upper' | 'lower' | 'upperKnockout' | 'upperClassification' | 'lowerKnockout' | 'lowerClassification' | 'knockout' | 'tier' | 'playoff' | 'groupName', string>>;
}

const KO_NAMES = {
  upper: '상위 그룹', lower: '하위 그룹', upperKnockout: '상위 토너먼트', upperClassification: '상위 순위 그룹',
  lowerKnockout: '하위 토너먼트', lowerClassification: '하위 순위 그룹', knockout: '본선 토너먼트', tier: '{rank}위 순위 그룹',
  playoff: '{rank}위 결정전', groupName: '{n}조',
};

function nameOf(input: FlowTemplateInput, key: keyof typeof KO_NAMES, vars: Record<string, string | number> = {}): string {
  let s = input.names?.[key] ?? KO_NAMES[key];
  for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}

function stage(id: string, name: string, order: number, flow: StageFlow): FlowStage {
  const groups = flow.generator === 'round_robin' ? (flow.groups ?? []).map(g => ({ id: g.id, name: g.name, memberIds: [] })) : [];
  return { id, name, order, type: '', groups, flow };
}

function qualStage(input: FlowTemplateInput, places?: { from: number; to: number }): FlowStage {
  const q = input.qualifying;
  return { id: q.id, name: q.name, order: 0, type: 'qualifying', groups: q.groups.map(g => ({ id: g.id, name: g.name, memberIds: [] })), flow: { generator: 'round_robin', ...(places ? { places } : {}) } };
}

/** 2개 목적지 조 이상에서 1·2위를 교차로 토너먼트 슬롯 */
function knockoutFromGroups(stageId: string, groupIds: string[]): SourceRef[] {
  return presetCross({ stageId, groupIds, perGroup: 2, avoidSameGroup: true });
}

export function europeanTemplate(input: FlowTemplateInput): FlowStage[] {
  const G = input.qualifying.groups.length;
  const n = Math.max(3, input.groupSize);
  const p = input.idPrefix;
  const gids = input.qualifying.groups.map(g => g.id);
  const destCount = Math.max(1, Math.floor(G / 2));
  const mk = (base: string, count: number) => Array.from({ length: count }, (_, i) => ({ id: `${p}${base}${i + 1}`, name: nameOf(input, 'groupName', { n: i + 1 }) }));
  const upperGroups = mk('u', destCount);
  const lowerGroups = mk('l', destCount);
  const upperRefs = distributeCross(input.qualifying.id, gids, [1, 2], destCount);
  const lowerRefs = distributeCross(input.qualifying.id, gids, rangeOf(3, n), destCount);
  const upperId = `${p}upper`;
  const lowerId = `${p}lower`;
  const upper = stage(upperId, nameOf(input, 'upper'), 1, { generator: 'round_robin', role: 'main', preset: 'cross', groups: upperGroups.map((g, i) => ({ ...g, entrants: upperRefs[i] })) });
  const lower = stage(lowerId, nameOf(input, 'lower'), 2, { generator: 'round_robin', role: 'classification', preset: 'cross', groups: lowerGroups.map((g, i) => ({ ...g, entrants: lowerRefs[i] })) });
  const upperSize = 2 * G; // 상위 그룹 인원
  const lowerSize = (n - 2) * G;
  const uk = knockoutFromGroups(upperId, upperGroups.map(g => g.id));
  const ukCount = 2 * destCount;
  const upperKo = stage(`${p}uko`, nameOf(input, 'upperKnockout'), 3, { generator: 'knockout', role: 'main', preset: 'cross', slots: uk, thirdPlace: true, places: { from: 1, to: ukCount } });
  const upperPerGroup = Math.ceil(upperSize / destCount);
  const ucRefs = upperGroups.flatMap(g => rangeOf(3, upperPerGroup).map(rank => ({ kind: 'rank' as const, stageId: upperId, groupId: g.id, rank })));
  const upperClass = stage(`${p}ucl`, nameOf(input, 'upperClassification'), 4, { generator: 'round_robin', role: 'classification', groups: [{ id: `${p}ucl1`, name: nameOf(input, 'upperClassification'), entrants: ucRefs }], places: { from: ukCount + 1, to: upperSize } });
  const lk = knockoutFromGroups(lowerId, lowerGroups.map(g => g.id));
  const lowerKo = stage(`${p}lko`, nameOf(input, 'lowerKnockout'), 5, { generator: 'knockout', role: 'classification', preset: 'cross', slots: lk, thirdPlace: true, places: { from: upperSize + 1, to: upperSize + ukCount } });
  const lowerPerGroup = Math.ceil(lowerSize / destCount);
  const lcRefs = lowerGroups.flatMap(g => rangeOf(3, lowerPerGroup).map(rank => ({ kind: 'rank' as const, stageId: lowerId, groupId: g.id, rank })));
  const out = [qualStage(input), upper, lower, upperKo];
  if (ucRefs.length >= 2) out.push(upperClass);
  out.push(lowerKo);
  if (lcRefs.length >= 2) {
    out.push(stage(`${p}lcl`, nameOf(input, 'lowerClassification'), 6, { generator: 'round_robin', role: 'classification', groups: [{ id: `${p}lcl1`, name: nameOf(input, 'lowerClassification'), entrants: lcRefs }], places: { from: upperSize + ukCount + 1, to: upperSize + lowerSize } }));
  }
  return out;
}

export function placementTiersTemplate(input: FlowTemplateInput): FlowStage[] {
  const G = input.qualifying.groups.length;
  const n = Math.max(2, input.groupSize);
  const k = Math.max(1, Math.min(n, input.perGroup ?? 2));
  const p = input.idPrefix;
  const gids = input.qualifying.groups.map(g => g.id);
  const slots = presetCross({ stageId: input.qualifying.id, groupIds: gids, perGroup: k, avoidSameGroup: true });
  const koCount = k * G;
  const out: FlowStage[] = [qualStage(input), stage(`${p}ko`, nameOf(input, 'knockout'), 1, { generator: 'knockout', role: 'main', preset: 'cross', slots, thirdPlace: true, places: { from: 1, to: koCount } })];
  let from = koCount + 1;
  for (let rank = k + 1; rank <= n; rank++) {
    const refs = gids.map(groupId => ({ kind: 'rank' as const, stageId: input.qualifying.id, groupId, rank }));
    const name = nameOf(input, 'tier', { rank });
    out.push(stage(`${p}t${rank}`, name, out.length, { generator: 'round_robin', role: 'classification', preset: 'same_rank', groups: [{ id: `${p}t${rank}g`, name, entrants: refs }], places: { from, to: from + G - 1 } }));
    from += G;
  }
  return out;
}

export function runnerUpPlayoffTemplate(input: FlowTemplateInput): FlowStage[] {
  const G = input.qualifying.groups.length;
  const rank = Math.max(2, input.playoffRank ?? 2);
  const p = input.idPrefix;
  const qid = input.qualifying.id;
  const gids = input.qualifying.groups.map(g => g.id);
  const defaultDirect = G % 2 === 0 ? Math.min(2, G - 2) : 1;
  const direct = Math.max(0, Math.min(G, input.directBest ?? defaultDirect));
  const playoffCount = G - direct;
  const playoffId = `${p}po`;
  // 결정전: 성적 순 (direct+1)위 vs 마지막, (direct+2)위 vs 끝에서 둘째 ... 1라운드만
  const poRefs: SourceRef[] = rangeOf(direct + 1, G).map(index => ({ kind: 'bestOfRank' as const, stageId: qid, rank, index }));
  const poSlots = slotsFromSeedOrder(poRefs);
  const n = Math.max(rank, input.groupSize);
  // 결정전 순위보다 위는 모두 직행, 결정전 순위보다 아래는 예선 성적으로 순위
  const stages: FlowStage[] = [qualStage(input, n > rank ? { from: G * rank + 1, to: G * n } : undefined)];
  const firsts: SourceRef[] = expandRanks(qid, gids, rangeOf(1, rank - 1));
  const directRefs: SourceRef[] = rangeOf(1, direct).map(index => ({ kind: 'bestOfRank' as const, stageId: qid, rank, index }));
  const winners: SourceRef[] = [];
  if (playoffCount >= 2) {
    const above = G * (rank - 1) + direct + poSlots.length / 2;
    stages.push(stage(playoffId, nameOf(input, 'playoff', { rank }), 1, { generator: 'knockout', role: 'playoff', slots: poSlots, rounds: 1, places: { from: above + 1, to: G * rank } }));
    for (let k = 1; k <= poSlots.length / 2; k++) winners.push({ kind: 'match', stageId: playoffId, matchKey: `R1-M${k}`, outcome: 'winner' });
  } else if (playoffCount === 1) {
    directRefs.push({ kind: 'bestOfRank', stageId: qid, rank, index: G });
  }
  // 시드 순: 조 1위들 → 직행 → 결정전 승자
  const order = [...firsts, ...directRefs, ...winners];
  const slots = slotsFromSeedOrder(order);
  const entrants = order.length;
  stages.push(stage(`${p}ko`, nameOf(input, 'knockout'), stages.length, { generator: 'knockout', role: 'main', slots, thirdPlace: true, places: { from: 1, to: entrants } }));
  return stages;
}

export function buildFlowTemplate(id: FlowTemplateId, input: FlowTemplateInput): FlowStage[] {
  switch (id) {
    case 'european': return europeanTemplate(input);
    case 'placementTiers': return placementTiersTemplate(input);
    case 'runnerUpPlayoff': return runnerUpPlayoffTemplate(input);
    case 'allPlaces': return quickBuild({
      qualifying: input.qualifying, groupSizes: input.qualifying.groups.map(() => input.groupSize), idPrefix: input.idPrefix,
      advancePerGroup: input.perGroup ?? 2, mainFormat: 'all_places', rest: [{ size: 0, format: 'all_places' }], names: input.names,
    });
  }
}

// ===== 모든 순위 결정 토너먼트·5~8위·같은 순위 순위전·빠른 구성 (M1b) =====

export type RangeFormat = 'league' | 'knockout' | 'all_places' | 'pairs';
export const RANGE_FORMATS: readonly RangeFormat[] = ['league', 'knockout', 'all_places', 'pairs'];

export interface AllPlacesNames {
  /** "{from}~{to}위 결정전" */
  range?: string;
}

const rangeName = (names: AllPlacesNames | undefined, from: number, to: number) =>
  (names?.range ?? '{from}~{to}위 결정전').split('{from}').join(String(from)).split('{to}').join(String(to));

/**
 * 모든 순위 결정(play-all-places): 토너먼트 단계의 각 라운드 패자를 아래 순위 토너먼트로 계속 내려보낸다.
 * 16강 패자 → 9~16위 토너먼트 → (그 1라운드 패자) 13~16위 ... 4강 패자는 3/4위전. 패자 자리는 인접 경기끼리(1·2경기 패자).
 * upTo(순위 산출 범위)를 넘는 순위만 다루는 토너먼트는 만들지 않는다. 결과: 원래 단계(places를 남는 4명으로 조정) + 아래 단계들.
 */
export function allPlacesStages(ko: FlowStage, opts: { idPrefix: string; upTo?: number; names?: AllPlacesNames; startOrder?: number }): FlowStage[] {
  const out: FlowStage[] = [];
  let n = 0;
  const walk = (stage: FlowStage) => {
    const f = stage.flow!;
    const size = nextPowerOfTwo(Math.max(2, (f.slots ?? []).length));
    const from = f.places?.from ?? 1;
    const total = Math.log2(size);
    const children: FlowStage[] = [];
    for (let r = 1; r <= total - 2; r++) {
      const P = size / Math.pow(2, r - 1);
      const lf = from + P / 2;
      const lt = from + P - 1;
      if (opts.upTo && opts.upTo > 0 && lf > opts.upTo) continue;
      const slots: SourceRef[] = rangeOf(1, P / 2).map(k => ({ kind: 'match', stageId: stage.id, matchKey: `R${r}-M${k}`, outcome: 'loser' } as MatchRef));
      const id = `${opts.idPrefix}${++n}`;
      children.push({ id, name: rangeName(opts.names, lf, lt), order: 0, type: '', groups: [], flow: { generator: 'knockout', role: 'classification', preset: 'all_places', slots, ...(P / 2 >= 4 ? { thirdPlace: true } : {}), places: { from: lf, to: lt } } });
    }
    // 이 단계에 남는 사람: 결승·3/4위전 (4명, 대진이 2명이면 2명)
    const stay = size >= 4 ? 4 : 2;
    out.push({ ...stage, flow: { ...f, ...(size >= 4 ? { thirdPlace: true } : {}), places: { from, to: from + stay - 1 } } });
    for (const c of children) walk(c);
  };
  walk(ko);
  const start = opts.startOrder ?? ko.order;
  return out.map((s, i) => ({ ...s, order: start + i }));
}

/**
 * 8강 패자 5~8위 (같은 흐름 단계의 토너먼트 경기 패자를 참조).
 * - league: 4명 풀리그 / mini_ko: 5~8 준결 → 5·6위전, 7·8위전 / pairs: 단판 2경기(승자끼리 5·6위, 패자끼리 7·8위: 기록순 또는 공동)
 */
export function fifthToEighthStage(ko: FlowStage, format: 'league' | 'mini_ko' | 'pairs', opts: { id: string; name: string; from?: number }): FlowStage {
  const size = nextPowerOfTwo(Math.max(2, (ko.flow?.slots ?? []).length));
  const qfRound = Math.max(1, Math.log2(size) - 2);
  const from = opts.from ?? 5;
  const losers: SourceRef[] = rangeOf(1, 4).map(k => ({ kind: 'match', stageId: ko.id, matchKey: `R${qfRound}-M${k}`, outcome: 'loser' } as MatchRef));
  const places = { from, to: from + 3 };
  const base = { id: opts.id, name: opts.name, order: ko.order + 1, type: '' };
  if (format === 'league') return { ...base, groups: [{ id: `${opts.id}g`, name: opts.name, memberIds: [] }], flow: { generator: 'round_robin', role: 'classification', groups: [{ id: `${opts.id}g`, name: opts.name, entrants: losers }], places } };
  if (format === 'pairs') return { ...base, groups: [], flow: { generator: 'knockout', role: 'classification', slots: losers, rounds: 1, places } };
  return { ...base, groups: [], flow: { generator: 'knockout', role: 'classification', slots: losers, thirdPlace: true, places } };
}

/** 같은 순위끼리 단판 순위전 (하위 조 교차): 두 조의 1위끼리 from·from+1위, 2위끼리 그 다음 ... (M1-N1 → 17·18위) */
export function sameRankPairsStage(opts: { id: string; name: string; order: number; stageId: string; groupA: string; groupB: string; ranks: number; from: number }): FlowStage {
  const slots: SourceRef[] = [];
  for (let r = 1; r <= opts.ranks; r++) slots.push({ kind: 'rank', stageId: opts.stageId, groupId: opts.groupA, rank: r }, { kind: 'rank', stageId: opts.stageId, groupId: opts.groupB, rank: r });
  const size = nextPowerOfTwo(Math.max(2, slots.length));
  while (slots.length < size) slots.push({ kind: 'bye' });
  return { id: opts.id, name: opts.name, order: opts.order, type: '', groups: [], flow: { generator: 'knockout', role: 'classification', preset: 'same_rank_pairs', slots, rounds: 1, matchPlaces: pairMatchPlaces(opts.from, opts.ranks), places: { from: opts.from, to: opts.from + 2 * opts.ranks - 1 } } };
}

export interface QuickBuildInput {
  /** 첫 예선 단계 (기존 조 편성) */
  qualifying: { id: string; name: string; groups: Array<{ id: string; name: string }> };
  /** 조마다 인원 (조 순서대로) */
  groupSizes: readonly number[];
  idPrefix: string;
  /** 조 k위까지 본선 */
  advancePerGroup: number;
  /** 와일드카드: 그 순위 중 성적 상위 count명 (minGroupSize 이상 조만, 비교 기준) */
  wildcards?: { rank: number; count: number; minGroupSize?: number; criteria?: RecordCriterion[]; vsTopN?: number };
  /** 본선 방식 */
  mainFormat: 'knockout' | 'all_places' | 'league';
  /** 토너먼트 1라운드 배치: 교차 변형 또는 기록 재순위 시드 (기본 standard) */
  mainSeeding?: CrossVariant | 'record_seed';
  thirdPlace?: boolean;
  /** 본선에 가지 않는 사람을 조 순위 → 기록순으로 나눈 순위 범위 (size 0 = 남은 전원). 불균등 가능 */
  rest?: Array<{ size: number; format: RangeFormat }>;
  /** 순위 산출 범위 (0 = 전원). 범위 밖 순위 범위는 만들지 않는다 */
  rankingUpTo?: number;
  names?: FlowTemplateInput['names'] & AllPlacesNames;
}

/**
 * 빠른 구성: "32명, 8조, 조 2위까지 본선, 나머지는 8명씩 순위 결정"처럼 방식만 정하면 단계·매핑·순위 범위를 모두 만든다.
 * 결과는 시작점이며 모든 자리·범위·방식을 고칠 수 있다.
 */
export function quickBuild(input: QuickBuildInput): FlowStage[] {
  const q = input.qualifying;
  const gids = q.groups.map(g => g.id);
  const sizes = q.groups.map((_, i) => Math.max(0, input.groupSizes[i] ?? input.groupSizes[0] ?? 0));
  const maxSize = Math.max(0, ...sizes);
  const k = Math.max(1, Math.min(maxSize || 1, input.advancePerGroup));
  const p = input.idPrefix;
  const upTo = input.rankingUpTo ?? 0;
  const wc = input.wildcards && input.wildcards.count > 0 ? input.wildcards : null;
  const countOfRank = (r: number, minSize = 0) => sizes.filter(s => s >= r && s >= minSize).length;
  const mainName = input.names?.knockout ?? KO_NAMES.knockout;
  const stages: FlowStage[] = [{ id: q.id, name: q.name, order: 0, type: 'qualifying', groups: q.groups.map(g => ({ id: g.id, name: g.name, memberIds: [] })), flow: { generator: 'round_robin' } }];
  // 본선
  const wcRefs: BestOfRankRef[] = wc ? rangeOf(1, wc.count).map(index => ({
    kind: 'bestOfRank' as const, stageId: q.id, rank: wc.rank, index,
    ...(wc.minGroupSize ? { minGroupSize: wc.minGroupSize } : {}), ...(wc.criteria ? { criteria: wc.criteria } : {}), ...(wc.vsTopN ? { vsTopN: wc.vsTopN } : {}),
  })) : [];
  const mainCount = rangeOf(1, k).reduce((n, r) => n + countOfRank(r), 0) + wcRefs.length;
  const mainId = `${p}main`;
  const third = input.thirdPlace !== false;
  let main: FlowStage;
  if (input.mainFormat === 'league') {
    const entrants: SourceRef[] = [...expandRanks(q.id, gids, rangeOf(1, k)).filter(r => sizes[gids.indexOf(r.groupId)] >= r.rank), ...wcRefs];
    main = { id: mainId, name: mainName, order: 1, type: '', groups: [{ id: `${mainId}g`, name: mainName, memberIds: [] }], flow: { generator: 'round_robin', role: 'main', preset: 'quick', groups: [{ id: `${mainId}g`, name: mainName, entrants }], places: { from: 1, to: mainCount } } };
  } else {
    const slots = input.mainSeeding === 'record_seed'
      ? presetRecordSeed({ stageId: q.id, groupIds: gids, ranks: rangeOf(1, k), groupSizes: sizes, tierFirst: false, ...(wc ? { extra: { rank: wc.rank, count: wc.count, ...(wc.minGroupSize ? { minGroupSize: wc.minGroupSize } : {}) } } : {}), ...(wc?.criteria ? { criteria: wc.criteria } : {}) })
      : presetCrossVariant(input.mainSeeding ?? 'standard', { stageId: q.id, groupIds: gids, perGroup: k, wildcards: wcRefs.length });
    // 와일드카드 조건(후보 조 제한·기준)을 자리 참조에 반영
    const fixed = slots.map(r => (r.kind === 'bestOfRank' && wc ? { ...wcRefs[0], index: r.index } : r));
    main = { id: mainId, name: mainName, order: 1, type: '', groups: [], flow: { generator: 'knockout', role: 'main', preset: 'quick', slots: fixed, ...(third ? { thirdPlace: true } : {}), places: { from: 1, to: mainCount } } };
  }
  if (input.mainFormat === 'all_places') stages.push(...allPlacesStages(main, { idPrefix: `${p}m`, upTo, names: input.names, startOrder: 1 }));
  else stages.push(main);
  // 나머지: 조 순위 → 기록순 전체 순서
  const restRefs: SourceRef[] = [];
  for (let r = k + 1; r <= maxSize; r++) {
    if (wc && r === wc.rank) {
      const eligible = countOfRank(r, wc.minGroupSize ?? 0);
      for (let i = wc.count + 1; i <= eligible; i++) restRefs.push({ ...wcRefs[0], index: i });
      // 후보가 아닌 작은 조의 그 순위
      if (wc.minGroupSize) gids.forEach((g, gi) => { if (sizes[gi] >= r && sizes[gi] < wc.minGroupSize!) restRefs.push({ kind: 'rank', stageId: q.id, groupId: g, rank: r }); });
      continue;
    }
    const base: Omit<SeedRef, 'index'> = { kind: 'seed', stageId: q.id, ranks: [r] };
    for (let i = 1; i <= countOfRank(r); i++) restRefs.push({ ...base, index: i } as SeedRef);
  }
  let from = mainCount + 1;
  let cursor = 0;
  (input.rest ?? []).forEach((range, ri) => {
    if (cursor >= restRefs.length) return;
    const n = range.size > 0 ? Math.min(range.size, restRefs.length - cursor) : restRefs.length - cursor;
    const refs = restRefs.slice(cursor, cursor + n);
    cursor += n;
    const to = from + n - 1;
    const id = `${p}r${ri + 1}`;
    const name = rangeName(input.names, from, to);
    const rangeFrom = from;
    from = to + 1;
    if (upTo > 0 && rangeFrom > upTo) return; // 범위 밖: 만들지 않는다 (범위 밖 처리 정책으로 순위)
    const order = stages.length;
    if (n === 1 || range.format === 'league') {
      stages.push({ id, name, order, type: '', groups: [{ id: `${id}g`, name, memberIds: [] }], flow: { generator: 'round_robin', role: 'classification', preset: 'quick', groups: [{ id: `${id}g`, name, entrants: refs }], places: { from: rangeFrom, to } } });
    } else if (range.format === 'pairs') {
      const slots = [...refs];
      const size = nextPowerOfTwo(Math.max(2, slots.length));
      while (slots.length < size) slots.push({ kind: 'bye' });
      stages.push({ id, name, order, type: '', groups: [], flow: { generator: 'knockout', role: 'classification', preset: 'quick', slots, rounds: 1, matchPlaces: pairMatchPlaces(rangeFrom, Math.floor(n / 2)), places: { from: rangeFrom, to } } });
    } else {
      const ko: FlowStage = { id, name, order, type: '', groups: [], flow: { generator: 'knockout', role: 'classification', preset: 'quick', slots: slotsFromSeedOrder(refs), ...(n >= 4 ? { thirdPlace: true } : {}), places: { from: rangeFrom, to } } };
      if (range.format === 'all_places') stages.push(...allPlacesStages(ko, { idPrefix: `${id}x`, upTo, names: input.names, startOrder: order }));
      else stages.push(ko);
    }
  });
  return stages.map((s, i) => ({ ...s, order: i }));
}

/** 흐름 단계를 DB에 저장할 스테이지 필드로 (기존 스테이지의 다른 필드는 호출부가 합친다) */
export function flowStageToStored(s: FlowStage): Record<string, unknown> {
  return {
    id: s.id,
    name: s.name,
    order: s.order,
    ...(s.type ? { type: s.type } : {}),
    format: s.flow?.generator === 'knockout' ? 'single_elimination' : 'round_robin',
    status: 'pending',
    ...(s.flow ? { flow: stripUndefinedDeep(s.flow) } : {}),
  };
}

function stripUndefinedDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripUndefinedDeep);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = stripUndefinedDeep(x);
    return out;
  }
  return v;
}

export type MergeResult = { stages: Data[] } | { error: string; code: 'stage_has_matches'; stageId: string };

/**
 * 흐름 단계를 기존 tournaments/{tid}/stages에 합친다. 기존 필드(rules, groups, scoringRules ...)는 유지한다.
 * 경기가 이미 있는 단계는 지우거나 흐름을 바꿀 수 없다.
 */
export function mergeFlowStages(existingRaw: unknown, flowStages: FlowStage[], stagesWithMatches: ReadonlySet<string>): MergeResult {
  const existing = toList<unknown>(existingRaw).filter(isObject);
  const nextIds = new Set(flowStages.map(s => s.id));
  for (const e of existing) {
    const id = str(e.id);
    if (!nextIds.has(id) && stagesWithMatches.has(id)) return { error: `경기가 있는 단계(${str(e.name) || id})는 지울 수 없습니다.`, code: 'stage_has_matches', stageId: id };
  }
  const out: Data[] = [];
  for (const s of flowStages) {
    const prev = existing.find(e => str(e.id) === s.id);
    // 경기를 만든 뒤에도 이름·순위 범위·순위 방식은 바꿀 수 있다. 참가자 매핑·대진 구조는 바꿀 수 없다.
    const structure = (f: StageFlow | null) => (f ? JSON.stringify([f.generator, f.groups ?? null, f.slots ?? null, f.rounds ?? null, !!f.thirdPlace, f.legs ?? 1, f.carryOver ?? 'none', f.pots ?? null, f.draw ?? null]) : '');
    const flowChanged = structure(parseFlow(prev?.flow)) !== structure(parseFlow(s.flow));
    if (prev && flowChanged && stagesWithMatches.has(s.id) && parseFlow(prev.flow)) {
      return { error: `경기가 있는 단계(${s.name})의 흐름은 바꿀 수 없습니다.`, code: 'stage_has_matches', stageId: s.id };
    }
    const base: Data = prev ? { ...prev } : { id: s.id, status: 'pending', format: s.flow?.generator === 'knockout' ? 'single_elimination' : 'round_robin' };
    base.name = s.name;
    base.order = s.order;
    if (s.flow) base.flow = JSON.parse(JSON.stringify(s.flow)) as StageFlow;
    else delete base.flow;
    // 단계별 'BYE를 부전승(11:0)으로 기록에 넣기' (M1b): stage.rules.walkover에 저장해 규칙 단일 설정원을 따른다
    if (typeof s.byeCountsAsWalkover === 'boolean') {
      const rules = isObject(base.rules) ? { ...base.rules } : {};
      rules.walkover = { ...(isObject(rules.walkover) ? rules.walkover : {}), byeCountsAsWalkover: s.byeCountsAsWalkover };
      base.rules = rules;
    } else if (isObject(base.rules) && isObject(base.rules.walkover) && 'byeCountsAsWalkover' in base.rules.walkover) {
      // '대회 규칙 따름'으로 되돌림: 단계 설정을 지운다(빈 walkover·rules도 지운다)
      const walkover = { ...base.rules.walkover };
      delete walkover.byeCountsAsWalkover;
      const rules: Data = { ...base.rules };
      if (Object.keys(walkover).length > 0) rules.walkover = walkover;
      else delete rules.walkover;
      if (Object.keys(rules).length > 0) base.rules = rules;
      else delete base.rules;
    }
    out.push(base);
  }
  // 흐름 목록에 없지만 남겨야 하는 기존 단계(경기 없음 → 지운다; 경기 있음 → 위에서 거절)
  return { stages: out };
}

