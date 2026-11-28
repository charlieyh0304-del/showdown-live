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
  presetCross,
  rangeOf,
  slotsFromSeedOrder,
  type FlowStage,
  type SourceRef,
  type StageFlow,
} from './progression';

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export type FlowTemplateId = 'european' | 'placementTiers' | 'runnerUpPlayoff';
export const FLOW_TEMPLATE_IDS: readonly FlowTemplateId[] = ['european', 'placementTiers', 'runnerUpPlayoff'];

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
  }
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
    const structure = (f: StageFlow | null) => (f ? JSON.stringify([f.generator, f.groups ?? null, f.slots ?? null, f.rounds ?? null, !!f.thirdPlace]) : '');
    const flowChanged = structure(parseFlow(prev?.flow)) !== structure(parseFlow(s.flow));
    if (prev && flowChanged && stagesWithMatches.has(s.id) && parseFlow(prev.flow)) {
      return { error: `경기가 있는 단계(${s.name})의 흐름은 바꿀 수 없습니다.`, code: 'stage_has_matches', stageId: s.id };
    }
    const base: Data = prev ? { ...prev } : { id: s.id, status: 'pending', format: s.flow?.generator === 'knockout' ? 'single_elimination' : 'round_robin' };
    base.name = s.name;
    base.order = s.order;
    if (s.flow) base.flow = JSON.parse(JSON.stringify(s.flow)) as StageFlow;
    else delete base.flow;
    out.push(base);
  }
  // 흐름 목록에 없지만 남겨야 하는 기존 단계(경기 없음 → 지운다; 경기 있음 → 위에서 거절)
  return { stages: out };
}

