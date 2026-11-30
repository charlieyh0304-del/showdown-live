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
import { allStagesOf } from '../rules/divisions';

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
    poolNote: (minGroupSize, vsTopN) => [minGroupSize ? t(`${K}.text.minGroupSize`, { n: minGroupSize }) : '', vsTopN ? t(`${K}.text.vsTopN`, { n: vsTopN }) : ''].filter(Boolean).join(t(`${K}.text.listSep`)),
    seed: (stage, ranks, index, extra) => t(`${K}.text.seed`, { stage, ranks: ranks.join(t(`${K}.text.rankSep`)), index, extra: extra ? t(`${K}.text.seedPlus`, { extra }) : '' }),
    seedExtra: (rank, count) => t(`${K}.text.seedExtra`, { rank, count }),
    draw: pot => t(`${K}.text.draw`, { pot }),
    pot: (stage, pot, members) => t(`${K}.text.pot`, { stage, pot, members }),
    drawRules: (stage, g, a) => t(`${K}.text.drawRules`, { stage, rules: [g ? t(`${K}.text.avoidGroup`) : '', a ? t(`${K}.text.avoidAffiliation`) : ''].filter(Boolean).join(t(`${K}.text.listSep`)) || t(`${K}.text.noRules`) }),
    placeOf: (who, place) => t(`${K}.text.placeOf`, { who, place }),
    legs: (stage, n) => t(`${K}.text.legs`, { stage, n }),
    carryOver: (stage, mode) => t(mode === 'matches' ? `${K}.text.carryMatches` : `${K}.text.carryPoints`, { stage }),
    outOfRange: (upTo, policy) => t(`${K}.text.outOfRange`, { upTo, policy: t(`${K}.text.outOfRangePolicy.${policy}`) }),
    beyondRange: stage => t(`${K}.text.beyondRange`, { stage }),
  };
}

/**
 * 흐름 단계 조의 읽을 수 있는 이름('상위 그룹 1조'). 흐름 조 ID는 기계가 만든 값(fs…u1)이라 그대로 읽으면 안 된다.
 * 흐름 단계 조가 아니면 null (호출부가 기존 'A조' 문구를 쓴다). 부 보기가 아닌 대회 원본을 넘겨도 된다.
 */
export function flowGroupLabel(tournament: TournamentLike | null | undefined, groupId: string, t: Translate): string | null {
  if (!groupId) return null;
  // 부(M1d): 부가 있는 대회는 단계가 부 노드에 있다. 모든 부의 단계에서 찾는다(단계·조 ID는 대회 전체에서 하나뿐).
  for (const s of flowStagesOf({ stages: allStagesOf(tournament as Parameters<typeof allStagesOf>[0]) })) {
    if (!s.flow) continue;
    const g = s.groups.find(x => x.id === groupId);
    if (g) return t(`${K}.text.group`, { stage: s.name, group: g.name });
  }
  return null;
}

export function describeFlowText(stages: FlowStage[], t: Translate, names?: ReadonlyMap<string, string>, range?: Parameters<typeof describeFlow>[3]): string[] {
  return describeFlow(stages, flowLabels(t), names, range);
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

/** 순위 없음 표시: "순위 없음 (본선 16강 탈락)", "순위 없음 (예선)", "불참" */
export function unrankedLabel(u: { reason: 'out_of_range' | 'dnp'; reached: { stageName?: string; round: number } }, t: Translate): string {
  if (u.reason === 'dnp') return t('common.competitionRules.dnp');
  const where = u.reached.round >= 2
    ? t('common.competitionRules.reachedRound', { stage: u.reached.stageName ?? '', round: u.reached.round === 2 ? t('common.competitionRules.final') : t('common.competitionRules.roundOf', { n: u.reached.round }) }).trim()
    : t('common.competitionRules.reachedStage', { stage: u.reached.stageName || t('common.competitionRules.groupStage') });
  return t('common.competitionRules.unrankedPlace', { reached: where });
}

export function slotStateText(state: SlotState, t: Translate, names?: ReadonlyMap<string, string>): string {
  switch (state.state) {
    case 'resolved': return names?.get(state.entrant.id) || state.entrant.name;
    case 'empty': return t(`${K}.state.empty`);
    case 'pending': return t(`${K}.state.${state.reason}`);
    case 'blocked': return t(`${K}.state.blocked`, { from: state.tie.fromRank, to: state.tie.toRank });
  }
}
