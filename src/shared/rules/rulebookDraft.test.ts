/**
 * 요강 초안 (M-AI1) 순수 함수: 읽기·경로·모호점 선택·규칙 층 검사·형식별 흐름(빠른 구성·리그·토너먼트·템플릿·직접 단계)·
 * 대회 문서(부 하나/여럿)·기존 대회 적용·수정 목록·모의 실행(순위 정책, 일정 맞춤, 재현).
 */
import { describe, it, expect } from 'vitest';
import {
  applyAmbiguityChoices,
  citationFor,
  draftApplyUpdates,
  draftCorrections,
  draftToTournamentDoc,
  materializeDivision,
  parseDraft,
  rulesLayerIssues,
  setDraftPath,
  validateDraft,
  type TournamentDraft,
} from './rulebookDraft';
import { dryRunDraft } from './rulebookDryRun';
import { flowStagesOf } from './progression';
import { divisionView, listDivisions } from './divisions';
import { resolveCompetitionRules } from './competitionRules';

const base = (divisions: unknown[], extra: Record<string, unknown> = {}) => ({
  tournament: { name: '테스트 대회', date: '2026-05-01' },
  rules: {},
  divisions,
  citations: [{ path: 'tournament.name', quote: '테스트 대회 요강', location: '표지', confidence: 0.9 }],
  ambiguities: [],
  unsupported: [],
  ...extra,
});

const quickDiv = { key: 'men', name: '남자부', kind: 'individual', expectedEntrants: 16, format: { kind: 'quick', groupCount: 4, advancePerGroup: 2, mainFormat: 'knockout', thirdPlace: true } };
const draftOf = (raw: unknown): TournamentDraft => parseDraft(raw).draft;
// 직접 단계 초안의 참조 (예선 'q'의 조·순위)
const rankRef = (g: string, rank: number) => ({ kind: 'rank', stageId: 'q', groupId: g, rank });
const koFlow = (places: unknown, slots: unknown[]) => ({ generator: 'knockout', thirdPlace: true, ...(places ? { places } : {}), slots });
const errors = (d: TournamentDraft) => validateDraft(d).issues.filter(i => i.severity === 'error');

describe('parse / paths / choices', () => {
  it('unknown shapes are reported, not silently defaulted', () => {
    const r = parseDraft(base([{ key: 'X Y!', name: 'A', kind: 'weird', format: { kind: 'swiss' } }]));
    expect(r.issues.map(i => i.code)).toEqual(['format_invalid']);
    expect(r.draft.divisions[0].key).toBe('xy');
    expect(r.draft.divisions[0].kind).toBe('individual');
    expect(parseDraft('nope').issues[0].code).toBe('not_object');
  });

  it('setDraftPath writes copies under allowed roots only (no prototype pollution)', () => {
    const d = draftOf(base([quickDiv]));
    const n = setDraftPath(d, 'divisions.0.format.advancePerGroup', 1)!;
    expect(n.divisions[0].format).toMatchObject({ advancePerGroup: 1 });
    expect(d.divisions[0].format).toMatchObject({ advancePerGroup: 2 });
    expect(setDraftPath(d, 'citations.0.quote', 'x')).toBeNull();
    expect(setDraftPath(d, 'rules.__proto__.polluted', 1)).toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('ambiguity choices are applied from the original draft every time (switching back restores the default)', () => {
    const raw = base([quickDiv], {
      ambiguities: [{ id: 'adv', question: '몇 위까지?', quote: 'q', location: 'l', defaultOptionId: 'two', options: [
        { id: 'two', label: '2위', set: [{ path: 'divisions.0.format.advancePerGroup', value: 2 }] },
        { id: 'one', label: '1위', set: [{ path: 'divisions.0.format.advancePerGroup', value: 1 }] },
      ] }],
    });
    const d = draftOf(raw);
    expect(applyAmbiguityChoices(d, { adv: 'one' }).draft.divisions[0].format).toMatchObject({ advancePerGroup: 1 });
    expect(applyAmbiguityChoices(d, { adv: 'two' }).draft.divisions[0].format).toMatchObject({ advancePerGroup: 2 });
    expect(applyAmbiguityChoices(d, {}).draft.divisions[0].format).toMatchObject({ advancePerGroup: 2 });
  });

  it('citations: nearest parent path wins', () => {
    const d = draftOf(base([quickDiv], { citations: [{ path: 'divisions.0', quote: '남자부', location: 'p1', confidence: 1 }] }));
    expect(citationFor(d, 'divisions.0.format.groupCount')?.quote).toBe('남자부');
    expect(citationFor(d, 'rules.scoring')).toBeNull();
  });
});

describe('validation', () => {
  it('rules layers must round-trip through the rules resolver (same check as the chatbot update_rules)', () => {
    expect(rulesLayerIssues({ tiebreak: { criteria: ['points', 'h2h_wins'] } }, 'rules')).toEqual([]);
    expect(rulesLayerIssues({ tiebreak: { criteria: ['coin'] } } as never, 'rules')[0]).toMatchObject({ code: 'rules_value', path: 'rules.tiebreak.criteria' });
    expect(rulesLayerIssues({ bogus: 1 } as never, 'rules')[0]).toMatchObject({ code: 'rules_section' });
    expect(rulesLayerIssues({}, 'rules')).toEqual([]);
  });

  it('missing entrants, duplicate division names/keys, bad dates and schedule are errors; missing citations are warnings', () => {
    const d = draftOf(base([{ ...quickDiv, expectedEntrants: 0, format: { kind: 'league' } }, { ...quickDiv }, { ...quickDiv, key: 'x' }], {
      tournament: { name: '', date: '2026/05/01' },
      schedule: { days: [{ date: '2026-05-01', start: '18:00', end: '09:00' }], tables: 0 },
    }));
    const codes = validateDraft(d).issues.map(i => `${i.severity}:${i.code}`);
    expect(codes).toEqual(expect.arrayContaining(['error:name_missing', 'error:date_invalid', 'error:entrants_unknown', 'error:division_name_duplicate', 'error:division_key_duplicate', 'error:schedule_invalid', 'warning:schedule_tables_missing', 'warning:citation_missing']));
  });

  it('an ambiguity option whose rule value the resolver rejects is an error (caught before the admin picks it)', () => {
    const d = draftOf(base([quickDiv], { ambiguities: [{ id: 'a', question: '?', quote: 'q', location: 'l', defaultOptionId: 'x', options: [
      { id: 'x', label: 'x', set: [] },
      { id: 'y', label: 'y', set: [{ path: 'rules.matchScoring', value: { third_place: { setsToWin: 3 } } }] },
    ] }] }));
    expect(errors(d).some(i => i.code === 'rules_value' && i.path === 'ambiguities.0')).toBe(true);
  });

  it('explicit stages: refs use stage keys and group letters; unknown keys are reported', () => {
    // 2위 진출전: 6조 → 조 2위 2조(3명) 진출전 1위 → 8강 (조 1위 6 + 진출전 1위 2)
    const stagesDiv = {
      key: 'w', name: '여자부', kind: 'individual', expectedEntrants: 18,
      format: { kind: 'stages', groupCount: 6, stages: [
        { key: 'po', name: '2위 진출전', flow: { generator: 'round_robin', role: 'playoff', groups: [
          { id: 'P', name: 'P조', entrants: ['A', 'B', 'C'].map(g => ({ kind: 'rank', stageId: 'q', groupId: g, rank: 2 })) },
          { id: 'Q', name: 'Q조', entrants: ['D', 'E', 'F'].map(g => ({ kind: 'rank', stageId: 'q', groupId: `${g}조`, rank: 2 })) },
        ] } },
        { key: 'ko', name: '8강', flow: { generator: 'knockout', thirdPlace: true, places: { from: 1, to: 4 }, slots: [
          { kind: 'rank', stageId: 'q', groupId: 'A', rank: 1 }, { kind: 'rank', stageId: 'po', groupId: 'Q', rank: 1 },
          { kind: 'rank', stageId: 'q', groupId: 'C', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'E', rank: 1 },
          { kind: 'rank', stageId: 'q', groupId: 'B', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'D', rank: 1 },
          { kind: 'rank', stageId: 'q', groupId: 'F', rank: 1 }, { kind: 'rank', stageId: 'po', groupId: 'P', rank: 1 },
        ] } },
      ] },
      rules: { finalRanking: { rankingUpTo: 4 } },
    };
    const d = draftOf(base([stagesDiv]));
    expect(errors(d)).toEqual([]);
    const m = materializeDivision(d.divisions[0], 'divisions.0', { placeholders: true });
    expect(m.stages.map(s => s.id)).toEqual(['w_q', 'w_po', 'w_ko']);
    expect(m.stages[1].flow!.groups!.map(g => g.id)).toEqual(['w_po_p', 'w_po_q']);
    expect(m.stages[1].flow!.groups![1].entrants[0]).toMatchObject({ stageId: 'w_q', groupId: 'group_D' });
    const r = dryRunDraft(d, { seed: 's' });
    expect(r.ok).toBe(true);
    expect(r.divisions[0].placed).toBe(4);
    expect(r.divisions[0].stages.find(s => s.id === 'w_po')?.matches).toBe(6);
    const broken = JSON.parse(JSON.stringify(stagesDiv));
    broken.format.stages[1].flow.slots[1].stageId = 'nope';
    expect(errors(draftOf(base([broken]))).some(i => i.code === 'stage_unknown')).toBe(true);
  });
});

describe('formats and documents', () => {
  it('league (double), knockout with all places, template: every participant placed in the dry run', () => {
    const d = draftOf(base([
      { key: 'lg', name: '리그', kind: 'individual', expectedEntrants: 5, format: { kind: 'league', legs: 2 } },
      { key: 'ko', name: '토너먼트', kind: 'individual', expectedEntrants: 11, format: { kind: 'knockout', thirdPlace: true, allPlaces: true } },
      { key: 'eu', name: '유럽식', kind: 'individual', expectedEntrants: 16, format: { kind: 'template', template: 'european', groupCount: 4 } },
    ]));
    expect(errors(d)).toEqual([]);
    const r = dryRunDraft(d, { seed: 'x' });
    expect(r.divisions.map(x => [x.key, x.placed, x.problems.filter(p => p.code !== 'joint_places')])).toEqual([['lg', 5, []], ['ko', 11, []], ['eu', 16, []]]);
    expect(r.divisions[0].matches).toBe(20);
    // 같은 seed = 같은 결과 (재현)
    expect(dryRunDraft(d, { seed: 'x' })).toEqual(r);
  });

  it('5-8th playoff after a 16-player bracket: R16 losers get their own range (no duplicate places); outside 1~8 they get no matches', () => {
    const div = (upTo: number) => ({ key: 'm', name: '남자', kind: 'individual', expectedEntrants: 26, rules: upTo ? { finalRanking: { rankingUpTo: upTo } } : {},
      format: { kind: 'quick', groupCount: 7, groupSizes: [4, 4, 3, 4, 4, 3, 4], advancePerGroup: 2, wildcards: { rank: 3, count: 2, minGroupSize: 4 }, mainFormat: 'knockout', thirdPlace: true, fifthToEighth: 'mini_ko' } });
    const eight = dryRunDraft(draftOf(base([div(8)])), { seed: 'a' }).divisions[0];
    expect(eight.problems).toEqual([]);
    expect(eight.placed).toBe(8);
    expect(eight.stages.find(s => s.id === 'm_f58l1')).toMatchObject({ matches: 0, skipped: true });
    const all = dryRunDraft(draftOf(base([div(0)])), { seed: 'a' }).divisions[0];
    expect(all.problems.filter(p => p.code !== 'joint_places')).toEqual([]);
    expect(all.placed).toBe(26);
    expect(all.stages.find(s => s.id === 'm_f58l1')?.matches).toBeGreaterThan(0);
  });

  it('single division → classic shape; multiple → division nodes; stored groups are empty (no placeholder players leak)', () => {
    const one = draftToTournamentDoc(draftOf(base([quickDiv])), { now: 7 });
    expect(one.divisions).toBeUndefined();
    expect(one).toMatchObject({ name: '테스트 대회', status: 'draft', createdAt: 7, qualifyingConfig: { groupCount: 4, groupSizes: [4, 4, 4, 4] } });
    expect(JSON.stringify(one)).not.toContain('men_p01');
    const two = draftToTournamentDoc(draftOf(base([quickDiv, { ...quickDiv, key: 'women', name: '여자부', rules: { finalRanking: { rankingUpTo: 4 } } }])), { now: 7 });
    expect(listDivisions(two).map(x => x.id)).toEqual(['men', 'women']);
    expect(flowStagesOf((two.divisions as Record<string, Record<string, unknown>>).women).map(s => s.id)).toEqual(['women_q', 'women_main']);
    expect(JSON.stringify(two)).not.toMatch(/_p\d\d/);
  });

  it('apply to existing: structure fields replaced, name/date/owner kept', () => {
    const up = draftApplyUpdates(draftOf(base([quickDiv])), { now: 9 });
    expect(up.name).toBeUndefined();
    expect(up.ownerUid).toBeUndefined();
    expect(up.divisions).toBeNull();
    expect(up.flowGenerated).toBeNull();
    expect(Array.isArray(up.stages)).toBe(true);
    expect(up.updatedAt).toBe(9);
  });

  it('apply to a wizard-built team tournament: old teamRules/tiebreakerRules/matchRules are cleared, so the rules are the draft rules alone', () => {
    const teamDiv = { key: 'tm', name: '단체전', kind: 'team', expectedEntrants: 8, format: { kind: 'knockout', thirdPlace: true } };
    const draft = draftOf(base([teamDiv], { rules: { scoring: { team: { winScore: 31, setsToWin: 1, maxSets: 1 } } } }));
    const wizard = {
      name: '위저드 대회', status: 'draft', type: 'team', templateId: 'x', randomTeamDraw: { done: true },
      teamRules: { teamSize: 4, genderRatio: { male: 2, female: 2 }, maxReserves: 1 },
      tiebreakerRules: ['set_difference', 'point_difference'], matchRules: { warmupMinutes: 5 },
    };
    const up = draftApplyUpdates(draft, { now: 1 });
    for (const k of ['teamRules', 'tiebreakerRules', 'matchRules', 'templateId', 'randomTeamDraw']) expect(up[k]).toBeNull();
    const after: Record<string, unknown> = { ...wizard };
    for (const [k, v] of Object.entries(up)) { if (v === null) delete after[k]; else after[k] = v; }
    expect(resolveCompetitionRules(after)).toEqual(resolveCompetitionRules(draftToTournamentDoc(draft, { now: 1 })));
    // 남아 있었다면 옛 팀 인원·동률 기준이 초안 대신 쓰였다
    expect(resolveCompetitionRules({ ...after, teamRules: wizard.teamRules }).scoring.team.playersOnCourt).toBe(4);
  });

  it('a single division with eligibility or gender sub-ranking is stored as a division node (not silently dropped)', () => {
    const plain = draftToTournamentDoc(draftOf(base([quickDiv])), { now: 1 });
    expect(plain.divisions).toBeUndefined();
    const women = draftToTournamentDoc(draftOf(base([{ ...quickDiv, key: 'w', name: '여자부', eligibility: { gender: 'female', classes: ['B1'] } }])), { now: 1 });
    const divs = listDivisions(women);
    expect(divs.map(d => [d.id, d.name, d.implicit, d.eligibility.gender, d.eligibility.classes])).toEqual([['w', '여자부', false, 'female', ['B1']]]);
    expect(flowStagesOf(divisionView(women, 'w')).map(s => s.id)).toEqual(['w_q', 'w_main']);
    const mixed = draftToTournamentDoc(draftOf(base([{ ...quickDiv, key: 'mx', name: '혼성부', genderSubRanking: true }])), { now: 1 });
    expect(listDivisions(mixed)[0]).toMatchObject({ id: 'mx', subRankingByGender: true, implicit: false });
    // 모의 실행도 같은 모양 (일정 배정의 부 표시)
    expect(dryRunDraft(draftOf(base([{ ...quickDiv, key: 'mx', name: '혼성부', genderSubRanking: true }])), { seed: 's' }).ok).toBe(true);
  });

  it('corrections list the admin changes (learning material)', () => {
    const a = draftOf(base([quickDiv]));
    const b = setDraftPath(setDraftPath(a, 'divisions.0.expectedEntrants', 20)!, 'tournament.name', '새 이름')!;
    expect(draftCorrections(a, b)).toEqual([
      { path: 'divisions.0.expectedEntrants', from: 16, to: 20 },
      { path: 'tournament.name', from: '테스트 대회', to: '새 이름' },
    ]);
  });

  it('dry run catches broken place ranges the flow check lets through (warnings only): duplicate places, missing places', () => {
    // 4강이 1~2위만 맡고 3·4위전도 하면 그 3·4위가 아래 단계의 3~6위와 겹친다
    const dupDiv = { key: 'd', name: '겹침', kind: 'individual', expectedEntrants: 8, rules: { finalRanking: { rankingUpTo: 0 } }, format: { kind: 'stages', groupCount: 2, stages: [
      { key: 'ko', name: '상위', flow: koFlow({ from: 1, to: 2 }, [rankRef('A', 1), rankRef('B', 2), rankRef('B', 1), rankRef('A', 2)]) },
      { key: 'lo', name: '하위', flow: koFlow({ from: 3, to: 6 }, [rankRef('A', 3), rankRef('B', 4), rankRef('B', 3), rankRef('A', 4)]) },
    ] } };
    const dup = draftOf(base([dupDiv]));
    expect(errors(dup)).toEqual([]);
    const r = dryRunDraft(dup, { seed: 's' });
    expect(r.ok).toBe(false);
    expect(r.divisions[0].problems).toContainEqual({ code: 'duplicate_places', params: { places: '3, 4' } });
    // 1~8위를 정해야 하는데 4강(1~4위)만 있으면 5~8위가 없다
    const missingDiv = { key: 'm', name: '빠짐', kind: 'individual', expectedEntrants: 8, rules: { finalRanking: { rankingUpTo: 8 } }, format: { kind: 'stages', groupCount: 2, stages: [
      { key: 'ko', name: '4강', flow: koFlow({ from: 1, to: 4 }, [rankRef('A', 1), rankRef('B', 2), rankRef('B', 1), rankRef('A', 2)]) },
    ] } };
    const missing = draftOf(base([missingDiv]));
    expect(errors(missing)).toEqual([]);
    const m = dryRunDraft(missing, { seed: 's' });
    expect(m.ok).toBe(false);
    expect(m.divisions[0].problems).toContainEqual({ code: 'places_missing', params: { places: '5, 6, 7, 8' } });
  });

  it('dry run: schedule that does not fit the days/tables is reported; missing tables skip the schedule check', () => {
    const tight = draftOf(base([quickDiv], { schedule: { days: [{ date: '2026-05-01', start: '09:00', end: '10:00' }], tables: 1, defaultMinutes: { individual: 30 } } }));
    const r = dryRunDraft(tight, { seed: 's' });
    expect(r.schedule!.unscheduled).toBeGreaterThan(0);
    expect(r.ok).toBe(false);
    expect(r.problems.some(p => p.code === 'schedule_unscheduled')).toBe(true);
    const roomy = draftOf(base([quickDiv], { schedule: { days: [{ date: '2026-05-01', start: '09:00', end: '20:00' }], tables: 4 } }));
    expect(dryRunDraft(roomy, { seed: 's' }).schedule).toMatchObject({ unscheduled: 0, scheduled: 24 + 7 + 1 });
    expect(dryRunDraft(draftOf(base([quickDiv])), { seed: 's' }).problems.map(p => p.code)).toEqual(['schedule_skipped']);
    expect(dryRunDraft(draftOf(base([{ ...quickDiv, expectedEntrants: 0 }]))).problems[0].code).toBe('invalid_draft');
  });
});
