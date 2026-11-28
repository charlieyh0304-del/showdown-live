/**
 * 다단계 흐름 문구 (M1a): 흐름 요약 문장·참조 설명·검증 문제·자리 상태를 현지화된 문장으로 만든다.
 * 관리자 단계 편집기와 관전 화면이 같이 쓴다. 문장 구성은 shared/rules/progression.ts describeFlow.
 */
import type { TournamentLike } from '../rules/competitionRules';
import {
  describeFlow,
  describeRef,
  flowStagesOf,
  type FlowIssue,
  type FlowStage,
  type FlowTextLabels,
  type SlotState,
  type SourceRef,
} from '../rules/progression';

export type Translate = (key: string, opts?: Record<string, unknown>) => string;

const K = 'common.stageFlow';

export function flowLabels(t: Translate): FlowTextLabels {
  return {
    stage: name => name,
    group: (stage, group) => t(`${K}.text.group`, { stage, group }),
    rank: (group, rank) => t(`${K}.text.rank`, { group, rank }).trim(),
    ranks: (group, ranks) => t(`${K}.text.ranks`, { group, ranks: ranks.join(t(`${K}.text.rankSep`)) }).trim(),
    best: (stage, rank, index) => t(`${K}.text.best`, { stage, rank, index }),
    match: (stage, match, outcome) => t(outcome === 'loser' ? `${K}.text.loser` : `${K}.text.winner`, { stage, match }),
    bye: t(`${K}.text.bye`),
    arrow: (from, to) => t(`${K}.text.arrow`, { from, to }),
    places: (from, to) => (from === to ? t(`${K}.text.place`, { from }) : t(`${K}.text.places`, { from, to })),
    slot: i => t(`${K}.text.slot`, { n: i + 1 }),
    join: items => items.join(t(`${K}.text.listSep`)),
    vs: (a, b) => t(`${K}.text.vs`, { a, b }),
    decides: (stage, places) => t(`${K}.text.decides`, { stage, places }),
    legacyGroups: stage => t(`${K}.text.legacyGroups`, { stage }),
  };
}

/**
 * 흐름 단계 조의 읽을 수 있는 이름('상위 그룹 1조'). 흐름 조 ID는 기계가 만든 값(fs…u1)이라 그대로 읽으면 안 된다.
 * 흐름 단계 조가 아니면 null (호출부가 기존 'A조' 문구를 쓴다).
 */
export function flowGroupLabel(tournament: TournamentLike | null | undefined, groupId: string, t: Translate): string | null {
  if (!groupId) return null;
  for (const s of flowStagesOf(tournament)) {
    if (!s.flow) continue;
    const g = s.groups.find(x => x.id === groupId);
    if (g) return t(`${K}.text.group`, { stage: s.name, group: g.name });
  }
  return null;
}

export function describeFlowText(stages: FlowStage[], t: Translate, names?: ReadonlyMap<string, string>): string[] {
  return describeFlow(stages, flowLabels(t), names);
}

export function describeRefText(stages: FlowStage[], ref: SourceRef, t: Translate, names?: ReadonlyMap<string, string>): string {
  return describeRef(stages, ref, flowLabels(t), names);
}

/** 자리 키(g:{groupId}:{i}, ko:{i})를 사람이 읽는 말로 */
export function slotKeyText(stages: FlowStage[], stageId: string, slotKey: string, t: Translate): string {
  const stage = stages.find(s => s.id === stageId);
  const m = /^(.*):(\d+)$/.exec(slotKey);
  const destKey = m ? m[1] : slotKey;
  const index = m ? Number(m[2]) : -1;
  const dest = destKey.startsWith('g:') ? stage?.flow?.groups?.find(g => `g:${g.id}` === destKey)?.name ?? destKey.slice(2) : stage?.name ?? '';
  return index >= 0 ? t(`${K}.text.slotOf`, { dest, n: index + 1 }) : dest;
}

export function issueText(issue: FlowIssue, stages: FlowStage[], t: Translate): string {
  const stage = stages.find(s => s.id === issue.stageId);
  const where = issue.slotKey ? slotKeyText(stages, issue.stageId, issue.slotKey, t) : '';
  const params: Record<string, unknown> = { ...(issue.params ?? {}) };
  if (issue.code === 'ref_reused' && typeof params.ref === 'string') params.ref = '';
  const msg = t(`${K}.issues.${issue.code}`, params);
  const head = [stage?.name || issue.stageId, where].filter(Boolean).join(' · ');
  return `${head}: ${msg}`;
}

export function slotStateText(state: SlotState, t: Translate, names?: ReadonlyMap<string, string>): string {
  switch (state.state) {
    case 'resolved': return names?.get(state.entrant.id) || state.entrant.name;
    case 'empty': return t(`${K}.state.empty`);
    case 'pending': return t(`${K}.state.${state.reason}`);
    case 'blocked': return t(`${K}.state.blocked`, { from: state.tie.fromRank, to: state.tie.toRank });
  }
}
