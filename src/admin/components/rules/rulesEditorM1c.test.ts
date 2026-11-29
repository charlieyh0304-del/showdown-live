import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../shared/config/firebase', () => ({
  database: {},
  auth: { currentUser: null },
  authReady: Promise.resolve(),
  default: {},
}));
import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';
import CompetitionRulesEditor from './CompetitionRulesEditor';
import {
  TOURNAMENT_SCOPE,
  applyPointsPreset,
  applyTiebreakPreset,
  buildRulesWritePayload,
  effectiveRules,
  emptyDraft,
  matchScoringEntries,
  removeMatchScoring,
  setFieldValue,
  setMatchScoring,
  validateDraft,
  withDraft,
} from './rulesEditorModel';
import { TIEBREAK_PRESETS, resolveMatchScoring } from '@shared/rules/competitionRules';

const t = { type: 'individual', stages: [{ id: 'q', type: 'qualifying' }, { id: 'f', type: 'finals' }] };

describe('rules editor model (M1c)', () => {
  it('points preset fills the scope; tiebreak preset sets order, restart and unresolved policy', () => {
    let d = applyPointsPreset(emptyDraft(), TOURNAMENT_SCOPE, 'ec2008');
    expect(effectiveRules(t, d, TOURNAMENT_SCOPE).standingsPoints).toMatchObject({ system: 'by_sets', win: 4, winDecider: 3, lossDecider: 1, loss: 0 });
    d = applyTiebreakPreset(d, 'q', 'kbsa');
    expect(effectiveRules(t, d, 'q').tiebreak).toMatchObject({ criteria: TIEBREAK_PRESETS.kbsa.criteria, headToHeadMode: 'single_pass' });
    expect(effectiveRules(t, d, TOURNAMENT_SCOPE).tiebreak.criteria).not.toEqual(TIEBREAK_PRESETS.kbsa.criteria);
  });

  it('per-match rules: add at tournament scope, clear inherited at a stage with the 0 marker', () => {
    const d = setMatchScoring(t, emptyDraft(), TOURNAMENT_SCOPE, 'final', 'individual', { setsToWin: 3, maxSets: 5 });
    expect(matchScoringEntries(t, d, 'f').map(e => e.target)).toEqual(['final']);
    expect(resolveMatchScoring({ type: 'individual', stageId: 'f', roundLabel: '결승' }, withDraft(t, d)).setsToWin).toBe(3);
    const cleared = removeMatchScoring(t, d, 'f', 'final');
    expect(cleared.stages.f).toEqual({ matchScoring: { final: 0 } });
    expect(matchScoringEntries(t, cleared, 'f')).toEqual([]);
    // 대회 범위에서 지우면 층에서 사라진다
    expect(removeMatchScoring(t, d, TOURNAMENT_SCOPE, 'final').tournament.matchScoring).toBeUndefined();
    // 저장 쓰기에 rules/matchScoring 섹션이 들어간다
    expect(buildRulesWritePayload(t, d)).toHaveProperty('rules/matchScoring');
  });

  it('validation: bad match target, out-of-range sets, bad new points values', () => {
    let d = setFieldValue(emptyDraft(), TOURNAMENT_SCOPE, 'matchScoring.semi', { individual: { setsToWin: 3 } });
    expect(validateDraft(t, d).map(i => i.code)).toContain('matchTarget');
    d = setFieldValue(emptyDraft(), TOURNAMENT_SCOPE, 'matchScoring.final', { individual: { setsToWin: 12 } });
    expect(validateDraft(t, d)).toContainEqual(expect.objectContaining({ path: 'matchScoring', code: 'max' }));
    d = setFieldValue(emptyDraft(), TOURNAMENT_SCOPE, 'standingsPoints.winDecider', Number.NaN);
    expect(validateDraft(t, d)).toContainEqual(expect.objectContaining({ path: 'standingsPoints.winDecider', code: 'required' }));
    expect(validateDraft(t, applyPointsPreset(emptyDraft(), TOURNAMENT_SCOPE, 'team_league'))).toEqual([]);
  });

  it('DNP policy and retirement keep_sets are saved as rule sections', () => {
    let d = setFieldValue(emptyDraft(), TOURNAMENT_SCOPE, 'dnp.groupPolicy', 'remove');
    d = setFieldValue(d, TOURNAMENT_SCOPE, 'retirement.mode', 'keep_sets');
    const p = buildRulesWritePayload(t, d);
    expect(p['rules/dnp']).toEqual({ groupPolicy: 'remove' });
    expect(p['rules/retirement']).toEqual({ mode: 'keep_sets' });
  });
});

describe('rules editor render (M1c sections, accessibility ids)', () => {
  it('renders points system, time expiry modes, retirement/DNP options, tiebreak presets and per-match rules', () => {
    let d = setFieldValue(emptyDraft(), TOURNAMENT_SCOPE, 'scoring.individual.timeLimitSeconds', 1500);
    d = applyPointsPreset(d, TOURNAMENT_SCOPE, 'ec2008');
    d = setFieldValue(d, TOURNAMENT_SCOPE, 'tiebreak.criteria', ['points', 'age_younger']);
    d = setMatchScoring(t, d, TOURNAMENT_SCOPE, 'final', 'individual', { setsToWin: 3, maxSets: 5 });
    const html = renderToString(h(CompetitionRulesEditor, { tournament: t, draft: d, onChange: () => {}, stageOptions: [{ id: 'f', label: 'F' }], idPrefix: 'p', issues: [], showIssues: false }));
    for (const id of [
      'p-standingsPoints-system', 'p-standingsPoints-winDecider', 'p-standingsPoints-lossDecider', 'p-standingsPoints-doubleForfeit', 'p-points-preset',
      'p-scoring-individual-timeExpiryMode', 'p-retirement-mode', 'p-dnp-groupPolicy', 'p-tb-preset', 'p-matchScoring', 'p-matchScoring-add-target', 'p-matchScoring-final',
    ]) expect(html).toContain(`id="${id}"`);
    expect(html).toContain('admin.rulesEditor.tiebreak.ageNote');
    // 세트당 시계에서는 시간 종료 모드를 고르지 않는다
    const perSet = setFieldValue(d, TOURNAMENT_SCOPE, 'scoring.individual.timeLimitUnit', 'per_set');
    expect(renderToString(h(CompetitionRulesEditor, { tournament: t, draft: perSet, onChange: () => {}, stageOptions: [], idPrefix: 'p', issues: [], showIssues: false }))).not.toContain('p-scoring-individual-timeExpiryMode');
  });
});
