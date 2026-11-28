/**
 * 단계 흐름 편집기 상태 (순수 함수, M1a). 화면은 이 함수들로 초안(FlowStage[])을 바꾸고,
 * 저장할 때 shared/rules의 validateFlow와 mergeFlowStages를 쓴다(챗봇과 같은 검증).
 */
import {
  KO_DEST,
  distributeCross,
  distributeSameRank,
  distributeSnake,
  expandRanks,
  groupDestKey,
  presetCross,
  rangeOf,
  seededDrawSlots,
  seededGroupDraw,
  type FlowGenerator,
  type FlowStage,
  type SeedAssignment,
  knockoutMatchKeys,
  type SourceRef,
  type SourceRefKind,
  type StageFlow,
} from '@shared/rules/progression';
import { buildFlowTemplate, type FlowTemplateId } from '@shared/rules/flowTemplates';
import { nextPowerOfTwo } from '@shared/rules/seeding';

const nextPowerOfTwoSafe = (n: number) => nextPowerOfTwo(Math.max(2, n));

export type Draft = FlowStage[];

const BYE: SourceRef = { kind: 'bye' };

function reorder(draft: Draft): Draft {
  return draft.map((s, i) => ({ ...s, order: i }));
}

function withFlow(stage: FlowStage, patch: Partial<StageFlow>): FlowStage {
  const flow: StageFlow = { ...(stage.flow ?? { generator: 'round_robin' }), ...patch };
  const groups = flow.generator === 'round_robin' && flow.groups ? flow.groups.map(g => ({ id: g.id, name: g.name, memberIds: [] })) : flow.generator === 'knockout' ? [] : stage.groups;
  return { ...stage, flow, groups };
}

export function newStage(id: string, name: string, generator: FlowGenerator, groupName: (n: number) => string): FlowStage {
  const flow: StageFlow = generator === 'knockout'
    ? { generator, role: 'main', slots: [BYE, BYE, BYE, BYE], preset: 'custom' }
    : { generator, role: 'main', groups: [{ id: `${id}g1`, name: groupName(1), entrants: [BYE, BYE] }], preset: 'custom' };
  return withFlow({ id, name, order: 0, type: '', groups: [], flow }, {});
}

export function addStage(draft: Draft, stage: FlowStage): Draft {
  return reorder([...draft, stage]);
}

export function removeStage(draft: Draft, index: number): Draft {
  return reorder(draft.filter((_, i) => i !== index));
}

export function moveStage(draft: Draft, index: number, dir: -1 | 1): Draft {
  const j = index + dir;
  if (j < 0 || j >= draft.length) return draft;
  const next = [...draft];
  [next[index], next[j]] = [next[j], next[index]];
  return reorder(next);
}

export function patchStage(draft: Draft, index: number, patch: { name?: string }): Draft {
  return draft.map((s, i) => (i === index ? { ...s, ...patch } : s));
}

export function patchFlow(draft: Draft, index: number, patch: Partial<StageFlow>): Draft {
  return draft.map((s, i) => (i === index ? withFlow(s, patch) : s));
}

/** 생성 방식 바꾸기: 조 ↔ 토너먼트 (참조는 같은 개수로 옮긴다) */
export function setGenerator(draft: Draft, index: number, generator: FlowGenerator, groupName: (n: number) => string): Draft {
  const s = draft[index];
  if (!s.flow || s.flow.generator === generator) return draft;
  const refs = s.flow.generator === 'knockout' ? (s.flow.slots ?? []) : (s.flow.groups ?? []).flatMap(g => g.entrants);
  if (generator === 'knockout') {
    const size = nextPowerOfTwoSafe(refs.length);
    return patchFlow(draft, index, { generator, slots: [...refs, ...Array(size - refs.length).fill(BYE)], groups: undefined, preset: 'custom' });
  }
  const real = refs.filter(r => r.kind !== 'bye');
  return patchFlow(draft, index, { generator, groups: [{ id: `${s.id}g1`, name: groupName(1), entrants: real.length >= 2 ? real : [BYE, BYE] }], slots: undefined, rounds: undefined, thirdPlace: undefined, preset: 'custom' });
}

export function setRef(draft: Draft, index: number, destKey: string, slot: number, ref: SourceRef): Draft {
  const s = draft[index];
  if (!s.flow) return draft;
  if (destKey === KO_DEST) {
    const slots = [...(s.flow.slots ?? [])];
    slots[slot] = ref;
    return patchFlow(draft, index, { slots, preset: 'custom' });
  }
  const groups = (s.flow.groups ?? []).map(g => {
    if (groupDestKey(g.id) !== destKey) return g;
    const entrants = [...g.entrants];
    entrants[slot] = ref;
    return { ...g, entrants };
  });
  return patchFlow(draft, index, { groups, preset: 'custom' });
}

/** 조 인원 / 대진 크기 바꾸기 (늘리면 빈 자리, 줄이면 뒤에서 뺀다) */
export function resizeDestination(draft: Draft, index: number, destKey: string, size: number): Draft {
  const s = draft[index];
  if (!s.flow) return draft;
  const fit = (refs: SourceRef[], n: number) => (refs.length >= n ? refs.slice(0, n) : [...refs, ...Array(n - refs.length).fill(BYE)]);
  if (destKey === KO_DEST) return patchFlow(draft, index, { slots: fit(s.flow.slots ?? [], nextPowerOfTwoSafe(size)) });
  const groups = (s.flow.groups ?? []).map(g => (groupDestKey(g.id) === destKey ? { ...g, entrants: fit(g.entrants, Math.max(2, size)) } : g));
  return patchFlow(draft, index, { groups });
}

export function addGroup(draft: Draft, index: number, groupName: (n: number) => string): Draft {
  const s = draft[index];
  if (!s.flow || s.flow.generator !== 'round_robin') return draft;
  const groups = s.flow.groups ?? [];
  let n = groups.length + 1;
  while (groups.some(g => g.id === `${s.id}g${n}`)) n++;
  return patchFlow(draft, index, { groups: [...groups, { id: `${s.id}g${n}`, name: groupName(groups.length + 1), entrants: [BYE, BYE] }] });
}

export function removeGroup(draft: Draft, index: number, groupId: string): Draft {
  const s = draft[index];
  if (!s.flow?.groups || s.flow.groups.length <= 1) return draft;
  return patchFlow(draft, index, { groups: s.flow.groups.filter(g => g.id !== groupId) });
}

export function renameGroup(draft: Draft, index: number, groupId: string, name: string): Draft {
  const s = draft[index];
  if (!s.flow?.groups) return draft;
  return patchFlow(draft, index, { groups: s.flow.groups.map(g => (g.id === groupId ? { ...g, name } : g)) });
}

// ===== 프리셋 =====

export type GroupsPresetMode = 'cross' | 'snake' | 'same_rank';

export function applyKnockoutCross(draft: Draft, index: number, opts: { sourceStageId: string; perGroup: number; wildcards: number; avoidSameGroup: boolean }): Draft {
  const src = draft.find(s => s.id === opts.sourceStageId);
  if (!src) return draft;
  const slots = presetCross({ stageId: src.id, groupIds: src.groups.map(g => g.id), perGroup: Math.max(1, opts.perGroup), wildcards: Math.max(0, opts.wildcards), avoidSameGroup: opts.avoidSameGroup });
  return patchFlow(draft, index, { slots, preset: 'cross' });
}

export function applyGroupsPreset(draft: Draft, index: number, opts: { sourceStageId: string; fromRank: number; toRank: number; mode: GroupsPresetMode }, groupName: (n: number) => string): Draft {
  const s = draft[index];
  const src = draft.find(x => x.id === opts.sourceStageId);
  if (!s.flow || s.flow.generator !== 'round_robin' || !src) return draft;
  const gids = src.groups.map(g => g.id);
  const ranks = rangeOf(Math.max(1, opts.fromRank), Math.max(opts.fromRank, opts.toRank));
  const current = s.flow.groups ?? [];
  let lists: SourceRef[][];
  if (opts.mode === 'same_rank') lists = distributeSameRank(src.id, gids, ranks);
  else if (opts.mode === 'snake') lists = distributeSnake(expandRanks(src.id, gids, ranks), Math.max(1, current.length));
  else lists = distributeCross(src.id, gids, ranks, Math.max(1, current.length));
  const groups = lists.map((entrants, i) => ({ id: current[i]?.id ?? `${s.id}g${i + 1}`, name: current[i]?.name ?? groupName(i + 1), entrants }));
  return patchFlow(draft, index, { groups, preset: opts.mode });
}

export function applyTemplate(draft: Draft, templateId: FlowTemplateId, opts: { idPrefix: string; perGroup?: number; names?: Parameters<typeof buildFlowTemplate>[1]['names'] }): Draft | null {
  const qual = draft.find(s => s.groups.length > 0 && (s.type === 'qualifying' || !s.flow || (s.flow.generator === 'round_robin' && !s.flow.groups)));
  if (!qual) return null;
  const groupSize = Math.max(2, ...qual.groups.map(g => g.memberIds.length));
  const stages = buildFlowTemplate(templateId, {
    qualifying: { id: qual.id, name: qual.name, groups: qual.groups.map(g => ({ id: g.id, name: g.name })) },
    groupSize, idPrefix: opts.idPrefix, perGroup: opts.perGroup, names: opts.names,
  });
  const before = draft.filter(s => s.order < qual.order);
  return reorder([...before, ...stages.map(s => (s.id === qual.id ? { ...qual, flow: s.flow } : s))]);
}

export function applySeededKnockout(draft: Draft, index: number, entrants: Array<{ id: string; name: string }>, seeds: SeedAssignment[], mode: 'standard' | 'custom', lotSeed: string) {
  const r = seededDrawSlots(entrants, seeds, { mode, lotSeed });
  return { draft: patchFlow(draft, index, { slots: r.slots, preset: 'seeded' }), issues: r.issues };
}

export function applySeededGroups(draft: Draft, index: number, entrants: Array<{ id: string; name: string }>, seeds: SeedAssignment[], lotSeed: string, groupName: (n: number) => string): Draft {
  const s = draft[index];
  if (!s.flow || s.flow.generator !== 'round_robin') return draft;
  const current = s.flow.groups ?? [];
  const lists = seededGroupDraw(entrants, seeds, Math.max(1, current.length), lotSeed);
  const groups = lists.map((list, i) => ({ id: current[i]?.id ?? `${s.id}g${i + 1}`, name: current[i]?.name ?? groupName(i + 1), entrants: list }));
  return patchFlow(draft, index, { groups, preset: 'seeded' });
}

/** 단계 하나를 조 편성 사용(기존 조)으로 두는가: 흐름 없거나 조 목록 없는 조별 단계 */
export function usesRegisteredGroups(stage: FlowStage): boolean {
  return !stage.flow || (stage.flow.generator === 'round_robin' && !stage.flow.groups);
}

/** 출처 종류를 바꿨을 때의 기본 참조 (가장 가까운 앞 단계) */
export function defaultRef(kind: SourceRefKind, earlier: FlowStage[], participants: Array<{ id: string; name: string }>): SourceRef {
  const withGroups = [...earlier].reverse().find(s => s.groups.length > 0);
  const ko = [...earlier].reverse().find(s => s.flow?.generator === 'knockout');
  switch (kind) {
    case 'rank': return withGroups ? { kind: 'rank', stageId: withGroups.id, groupId: withGroups.groups[0].id, rank: 1 } : { kind: 'bye' };
    case 'bestOfRank': return withGroups ? { kind: 'bestOfRank', stageId: withGroups.id, rank: 2, index: 1 } : { kind: 'bye' };
    case 'match': {
      if (!ko) return { kind: 'bye' };
      const key = knockoutMatchKeys((ko.flow?.slots ?? []).length, ko.flow?.rounds, ko.flow?.thirdPlace)[0]?.key ?? 'R1-M1';
      return { kind: 'match', stageId: ko.id, matchKey: key, outcome: 'winner' };
    }
    case 'entrant': return participants[0] ? { kind: 'entrant', id: participants[0].id, name: participants[0].name } : { kind: 'bye' };
    case 'bye': return { kind: 'bye' };
  }
}

