import { it, expect, vi, describe } from 'vitest';

// CI에는 Firebase 환경변수가 없다. 화면 렌더만 보므로 Firebase 초기화를 대체한다.
vi.mock('../../../../shared/config/firebase', () => ({
  database: {},
  auth: { currentUser: null },
  authReady: Promise.resolve(),
  default: {},
}));
import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';
import StageFlowTab from '../StageFlowTab';
import StandingsSection from '../../../../spectator/components/sections/StandingsSection';
import { buildFlowTemplate, flowStageToStored } from '@shared/rules/flowTemplates';
import { flowStagesOf, validateFlow } from '@shared/rules/progression';
import { describeFlowText, issueText } from '@shared/utils/flowText';
import { tFor, RAW_KEY } from '@shared/i18n/testing';
import { addFifthToEighth, addGroup, addStage, applyAllPlaces, applyGroupsPreset, applyKnockoutCross, applyKnockoutSeeding, applyQuickBuild, moveStage, newStage, patchGroup, removeStage, resizeDestination, setByeCounts, setGenerator, setRankPlaces, setRef } from './flowEditorModel';
import { mergeFlowStages } from '@shared/rules/flowTemplates';
import type { Match, Tournament } from '@shared/types';

const groups = ['A', 'B', 'C', 'D'].map(g => ({ id: `g${g}`, stageId: 'q', name: `${g}조`, playerIds: [1, 2, 3, 4].map(i => `${g}${i}`), teamIds: [] }));
const qualStored = { id: 'q', name: '예선', type: 'qualifying', order: 0, format: 'round_robin', status: 'pending', groups };

function europeanTournament(): Tournament {
  const stages = buildFlowTemplate('european', { qualifying: { id: 'q', name: '예선', groups }, groupSize: 4, idPrefix: 'e' });
  return { id: 't', name: 'T', type: 'individual', status: 'in_progress', stages: stages.map(s => (s.id === 'q' ? { ...qualStored, flow: s.flow } : flowStageToStored(s))) } as unknown as Tournament;
}

const noop = async () => true;
const players = groups.flatMap(g => g.playerIds.map(id => ({ id, name: `P-${id}`, createdAt: 0 })));

describe('stage flow UI', () => {
  it('editor + runner render with labels, legends and the plain-text flow summary (ko)', () => {
    const html = renderToString(h(StageFlowTab, { tournament: europeanTournament(), matches: [] as Match[], tournamentPlayers: players, teams: [], isTeamType: false, setMatchesBulk: async () => [], updateTournament: noop }));
    expect(html).toContain('flow-summary-title');
    // 테스트 렌더에는 문구 파일이 없어 키가 그대로 나온다: 요약 문장 목록이 그려지는지만 본다
    expect(html).toContain('common.stageFlow.text.arrow');
    expect(html).toContain('상위 그룹');
    expect(html).toContain('<legend');
    expect(html).toContain('for="flow-eupper-name"');
    // 조 자리 출처 선택 상자에 라벨이 붙는다
    expect(html).toMatch(/for="flow-eupper-g_eu1_0-kind"/);
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('admin.stageFlow.run.generate'); // 진행 버튼
  });

  it('spectator standings show the event flow', () => {
    const html = renderToString(h(StandingsSection, { matches: [] as Match[], tournament: europeanTournament(), isFavorite: () => false, onSelectPlayer: () => {} }));
    expect(html).toContain('standings-flow-title');
    expect(html).toContain('common.stageFlow.text.decides');
  });

  it('flow texts and issue messages exist in ko and en', () => {
    const stages = flowStagesOf(europeanTournament());
    for (const lng of ['ko', 'en'] as const) {
      const t = tFor(lng);
      for (const line of describeFlowText(stages, t)) expect(line).not.toMatch(RAW_KEY);
      const bad = [{ ...stages[1], flow: { ...stages[1].flow!, groups: [{ id: 'x', name: 'X', entrants: [{ kind: 'bye' as const }] }] } }];
      for (const issue of validateFlow([stages[0], ...bad])) expect(issueText(issue, stages, t)).not.toMatch(RAW_KEY);
    }
    expect(describeFlowText(stages, tFor('en'))[0]).toContain('예선 A조 #1 → 상위 그룹 1조');
  });
});

describe('flow editor model', () => {
  const base = flowStagesOf({ stages: [qualStored] });
  const gn = (n: number) => `${n}조`;

  it('add / move / remove stages keeps order numbers', () => {
    let d = addStage(base, newStage('k', '본선', 'knockout', gn));
    d = addStage(d, newStage('c', '순위', 'round_robin', gn));
    expect(d.map(s => s.order)).toEqual([0, 1, 2]);
    d = moveStage(d, 2, -1);
    expect(d.map(s => s.id)).toEqual(['q', 'c', 'k']);
    d = removeStage(d, 1);
    expect(d.map(s => [s.id, s.order])).toEqual([['q', 0], ['k', 1]]);
  });

  it('cross preset then custom edit of one slot (A1 vs F2 style)', () => {
    let d = addStage(base, newStage('k', '본선', 'knockout', gn));
    d = applyKnockoutCross(d, 1, { sourceStageId: 'q', perGroup: 2, wildcards: 0, avoidSameGroup: true });
    expect(d[1].flow?.slots).toHaveLength(8);
    d = setRef(d, 1, 'ko', 1, { kind: 'rank', stageId: 'q', groupId: 'gD', rank: 2 });
    expect(d[1].flow?.slots?.[1]).toEqual({ kind: 'rank', stageId: 'q', groupId: 'gD', rank: 2 });
    expect(d[1].flow?.preset).toBe('custom');
    d = resizeDestination(d, 1, 'ko', 5);
    expect(d[1].flow?.slots).toHaveLength(8);
  });

  it('groups preset: cross and same-rank, add group, switch generator', () => {
    let d = addStage(base, newStage('u', '상위', 'round_robin', gn));
    d = addGroup(d, 1, gn);
    d = applyGroupsPreset(d, 1, { sourceStageId: 'q', fromRank: 1, toRank: 2, mode: 'cross' }, gn);
    expect(d[1].flow?.groups?.map(g => g.entrants.length)).toEqual([4, 4]);
    expect(d[1].groups.map(g => g.id)).toEqual(['ug1', 'ug2']);
    d = applyGroupsPreset(d, 1, { sourceStageId: 'q', fromRank: 3, toRank: 4, mode: 'same_rank' }, gn);
    expect(d[1].flow?.groups?.map(g => g.entrants.map(r => (r.kind === 'rank' ? r.rank : 0)))).toEqual([[3, 3, 3, 3], [4, 4, 4, 4]]);
    expect(validateFlow(d).filter(i => i.severity === 'error')).toEqual([]);
    d = setGenerator(d, 1, 'knockout', gn);
    expect(d[1].flow?.slots).toHaveLength(8);
    expect(d[1].groups).toEqual([]);
  });

  it('M1b: quick builder, seeding variants, all-places, 5-8, group ranges, rank places, BYE switch', () => {
    const quick = applyQuickBuild(base, { idPrefix: 'qb', advancePerGroup: 2, mainFormat: 'knockout', mainSeeding: 'skip', rest: [{ size: 4, format: 'pairs' }, { size: 0, format: 'league' }] })!;
    expect(quick.map(s => s.flow?.places ?? null)).toEqual([null, { from: 1, to: 8 }, { from: 9, to: 12 }, { from: 13, to: 16 }]);
    expect(validateFlow(quick).filter(i => i.severity === 'error')).toEqual([]);
    // 건너 조 교차: 1경기 A1 vs C2
    expect(quick[1].flow?.slots?.slice(0, 2)).toEqual([{ kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'gC', rank: 2 }]);
    let d = addStage(base, newStage('k', '본선', 'knockout', gn));
    d = applyKnockoutSeeding(d, 1, { sourceStageId: 'q', perGroup: 2, wildcards: 0, seeding: 'record_seed' });
    expect(d[1].flow?.slots?.[0]).toMatchObject({ kind: 'seed', index: 1 });
    d = applyKnockoutSeeding(d, 1, { sourceStageId: 'q', perGroup: 3, wildcards: 0, seeding: 'pots' });
    expect(d[1].flow?.pots?.[0].members).toHaveLength(8);
    d = applyKnockoutSeeding(d, 1, { sourceStageId: 'q', perGroup: 2, wildcards: 0, seeding: 'standard' });
    d = addFifthToEighth(d, 1, 'mini_ko', { id: 'f58', name: '5-8' });
    expect(d.map(s => s.id)).toEqual(['q', 'k', 'f58']);
    const all = applyAllPlaces(addStage(base, { ...newStage('k2', '본선', 'knockout', gn), flow: { ...d[1].flow!, places: { from: 1, to: 8 } } }), 1, { idPrefix: 'ap', upTo: 0, rangeName: '{from}-{to}' });
    expect(all.map(s => s.name)).toEqual(['예선', '본선', '5-8']);
    let g = addStage(base, newStage('u', '하위', 'round_robin', gn));
    g = patchGroup(g, 1, 'ug1', { places: { from: 17, to: 18 }, legs: 2 });
    expect(g[1].flow?.groups?.[0]).toMatchObject({ places: { from: 17, to: 18 }, legs: 2 });
    g = setRankPlaces(g, 1, [{ rank: 1, place: 17 }]);
    expect(g[1].flow?.rankPlaces).toEqual([{ rank: 1, place: 17 }]);
    const b = setByeCounts(d, 1, false);
    const merged = mergeFlowStages([qualStored], b, new Set());
    expect('stages' in merged && (merged.stages[1].rules as { walkover: unknown }).walkover).toEqual({ byeCountsAsWalkover: false });
  });

  it('M1b panels render with labels: quick builder, group draw, advanced settings, final ranking adjust', () => {
    const t = { id: 't', name: 'T', type: 'individual', status: 'in_progress', stages: [qualStored], drawSeed: 's' } as unknown as Tournament;
    const html = renderToString(h(StageFlowTab, { tournament: t, matches: [] as Match[], tournamentPlayers: players, teams: [], isTeamType: false, setMatchesBulk: async () => [], updateTournament: noop }));
    for (const id of ['flow-quick-adv', 'flow-quick-r0-size', 'flow-gd-count', 'flow-gd-ranking', 'flow-gd-aff']) expect(html).toContain(`for="${id}"`);
    const html2 = renderToString(h(StageFlowTab, { tournament: europeanTournament(), matches: [] as Match[], tournamentPlayers: players, teams: [], isTeamType: false, setMatchesBulk: async () => [], updateTournament: noop }));
    expect(html2).toContain('admin.stageFlow.extras.title');
    expect(html2).toContain('flow-places-title');
    expect(html2).toContain('for="flow-euko-x-bye"');
  });
});
