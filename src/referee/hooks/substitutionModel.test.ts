import { describe, it, expect } from 'vitest';
import { DEFAULT_TEAM_COMPOSITION, revealedLineupOf, validateLineup, type RosterEntry } from '@shared/rules/teamComposition';
import { DEFAULT_COMPETITION_RULES, DEFAULT_TEAM_SCORING } from '@shared/rules/competitionRules';
import { buildRetirementSets, retirementMatchFlags } from '@shared/rules/walkover';
import type { SubstitutionRecord } from '@shared/types';
import {
  eligibleSubstitutes,
  planSubstitution,
  shouldOfferRetirement,
  substitutionBlock,
  substitutionReasonsFor,
  substitutionsUsed,
  type SubstitutionContext,
} from './substitutionModel';
import {
  declaredSubstitutes,
  hasExplicitTeamComposition,
  initialOrder,
  revealPatch,
  replaceInOrder,
  softenDefaultRuleIssues,
  startingOrder,
  substitutesFor,
} from './lineupModel';

const P = (id: string, gender: 'male' | 'female' | ''): RosterEntry => ({ playerId: id, name: id.toUpperCase(), gender, visualClass: 'unknown' });
const roster = [P('a', 'male'), P('b', 'female'), P('c', 'male'), P('d', 'female'), P('e', 'male')];
const ctx = (over: Partial<SubstitutionContext> = {}): SubstitutionContext => ({
  rules: DEFAULT_TEAM_COMPOSITION,
  roster,
  order: ['a', 'b', 'c'],
  lineupSubstitutes: null,
  records: [],
  ...over,
});
const input = { slot: 0, inId: 'e', reason: 'medical' as const, set: 1, time: 0, currentIndex: 0 };

describe('substitution enforcement (M0h)', () => {
  it('substitute takes the replaced player serve slot (serve rotation stays consistent)', () => {
    const plan = planSubstitution(ctx(), { ...input, slot: 1, inId: 'd', currentIndex: 2 });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.order).toEqual(['a', 'd', 'c']);
    expect(plan.names).toEqual(['A', 'D', 'C']);
    expect(plan.currentIndex).toBe(2);
    expect(plan.record).toMatchObject({ outId: 'b', inId: 'd', slot: 1, reason: 'medical' });
  });

  it('without slot inheritance the substitute goes last and the serve index follows', () => {
    const r = { ...DEFAULT_TEAM_COMPOSITION, substituteKeepsSlot: false };
    const plan = planSubstitution(ctx({ rules: r }), { ...input, slot: 0, inId: 'e', currentIndex: 2 });
    expect(plan.ok && plan.order).toEqual(['b', 'c', 'e']);
    expect(plan.ok && plan.currentIndex).toBe(1);
  });

  it('limits substitutions per match (records and legacy SubUsed flag)', () => {
    const rec: SubstitutionRecord = { outId: 'a', outName: 'A', inId: 'e', inName: 'E', slot: 0, reason: 'medical', set: 1, time: 0 };
    expect(substitutionsUsed([rec])).toBe(1);
    expect(substitutionsUsed([], true)).toBe(1);
    expect(substitutionBlock(ctx({ order: ['e', 'b', 'c'], records: [rec] }))).toBe('limitReached');
    expect(substitutionBlock(ctx({ legacyUsed: true }))).toBe('limitReached');
    expect(planSubstitution(ctx({ legacyUsed: true }), input)).toMatchObject({ ok: false, code: 'limitReached' });
    expect(substitutionBlock(ctx({ rules: { ...DEFAULT_TEAM_COMPOSITION, substitutionsPerMatch: 0 } }))).toBe('notAllowed');
    expect(substitutionBlock(ctx({ order: ['e', 'b', 'c'], records: [rec], rules: { ...DEFAULT_TEAM_COMPOSITION, substitutionsPerMatch: 2 } }))).toBeNull();
  });

  it('replaced player cannot return (unless the rule allows it)', () => {
    const rec: SubstitutionRecord = { outId: 'a', outName: 'A', inId: 'd', inName: 'D', slot: 0, reason: 'medical', set: 1, time: 0 };
    const two = { ...DEFAULT_TEAM_COMPOSITION, substitutionsPerMatch: 2 };
    const c = ctx({ order: ['d', 'b', 'c'], records: [rec], rules: two });
    expect(eligibleSubstitutes(c).map(p => p.playerId)).toEqual(['e']);
    expect(planSubstitution(c, { ...input, inId: 'a' })).toMatchObject({ ok: false, code: 'notEligible' });
    expect(eligibleSubstitutes({ ...c, rules: { ...two, replacedMayReturn: true } }).map(p => p.playerId)).toEqual(['a', 'e']);
  });

  it('keeps the on-court mix valid after the substitution', () => {
    // 유일한 여자 선수(b)를 남자(e)로 바꾸면 혼성이 깨진다
    const plan = planSubstitution(ctx(), { ...input, slot: 1, inId: 'e' });
    expect(plan).toMatchObject({ ok: false, code: 'composition' });
    expect(!plan.ok && plan.issues.map(i => i.code)).toEqual(['mixedGenderRequired']);
    // 성별을 모르면 경고(확인 후 진행)
    const r2 = [...roster.slice(0, 4), P('e', '')];
    const p2 = planSubstitution(ctx({ roster: r2 }), { ...input, slot: 1, inId: 'e' });
    expect(p2.ok && p2.warnings.map(i => i.code)).toEqual(['genderUnknown']);
  });

  it('requires an allowed reason', () => {
    expect(planSubstitution(ctx(), { ...input, reason: '' })).toMatchObject({ ok: false, code: 'reasonRequired' });
    expect(planSubstitution(ctx(), { ...input, reason: 'tactical' })).toMatchObject({ ok: false, code: 'reasonRequired' });
    expect(substitutionReasonsFor({ substitutionReasons: 'any' })).toContain('tactical');
    expect(planSubstitution(ctx({ rules: { ...DEFAULT_TEAM_COMPOSITION, substitutionReasons: 'any' } }), { ...input, reason: 'tactical' }).ok).toBe(true);
  });

  it('only line-up substitutes may come in when a line-up named them', () => {
    expect(eligibleSubstitutes(ctx({ lineupSubstitutes: ['d'] })).map(p => p.playerId)).toEqual(['d']);
  });

  it('offers retirement when an injury cannot be covered; the retirement result uses the retirement rules', () => {
    expect(shouldOfferRetirement(ctx())).toBe(false);
    const noSub = ctx({ roster: roster.slice(0, 3) });
    expect(substitutionBlock(noSub)).toBe('noSubstitute');
    expect(shouldOfferRetirement(noSub)).toBe(true);
    expect(shouldOfferRetirement({ ...noSub, rules: { ...DEFAULT_TEAM_COMPOSITION, noSubstituteInjury: 'manual' } })).toBe(false);
    // 팀 31점 단판, 기권 팀(1)이 20:25로 뒤진 상태 → 20:31, 이미 얻은 점수 유지 (IBSA 경기 포기)
    const sets = buildRetirementSets([{ player1Score: 20, player2Score: 25 }], 1, DEFAULT_TEAM_SCORING, DEFAULT_COMPETITION_RULES, 't2', 't1');
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ player1Score: 20, player2Score: 31, winnerId: 't2' });
    expect(retirementMatchFlags(DEFAULT_COMPETITION_RULES, 'injury')).toMatchObject({ retired: true, walkover: null });
  });
  it('offers retirement when substitutes exist but none keeps the on-court team valid for the slot', () => {
    // 코트 위 a(남) b(여) c(남), 벤치 e(남)만: b가 다치면 혼성을 맞출 교체 선수가 없다
    const c = ctx({ roster: [P('a', 'male'), P('b', 'female'), P('c', 'male'), P('e', 'male')] });
    expect(substitutionBlock(c)).toBeNull();
    expect(planSubstitution(c, { ...input, slot: 1, inId: 'e' })).toMatchObject({ ok: false, code: 'composition' });
    expect(shouldOfferRetirement(c, 1)).toBe(true);
    // a(남)는 e(남)로 바꿔도 혼성이 맞으므로 제안하지 않는다. 자리를 고르기 전에도 제안하지 않는다.
    expect(shouldOfferRetirement(c, 0)).toBe(false);
    expect(shouldOfferRetirement(c)).toBe(false);
    expect(shouldOfferRetirement({ ...c, rules: { ...DEFAULT_TEAM_COMPOSITION, noSubstituteInjury: 'manual' } }, 1)).toBe(false);
  });

  it('tournaments without explicit team rules turn the composition error into a warning', () => {
    const c = ctx({ roster: [P('a', 'male'), P('b', 'female'), P('c', 'male'), P('e', 'male')], softComposition: true });
    const plan = planSubstitution(c, { ...input, slot: 1, inId: 'e' });
    expect(plan.ok).toBe(true);
    expect(plan.ok && plan.warnings.map(w => w.code)).toEqual(['mixedGenderRequired']);
    expect(shouldOfferRetirement(c, 1)).toBe(false);
  });
});

describe('referee line-up step (M0h)', () => {
  const lineup = { order: ['c', 'b', 'a'], names: ['C', 'B', 'A'], captainId: 'b', substituteIds: ['d'], substituteNames: ['D'], submittedAt: 7, submittedBy: 'admin' };

  it('starts from the submitted line-up, otherwise the first roster players', () => {
    expect(initialOrder(lineup, roster, 3)).toEqual({ ids: ['c', 'b', 'a'], names: ['C', 'B', 'A'] });
    expect(initialOrder(null, roster, 3)).toEqual({ ids: ['a', 'b', 'c'], names: ['A', 'B', 'C'] });
    expect(substitutesFor(null, roster, ['a', 'b', 'c'])).toEqual(['d', 'e']);
    expect(substitutesFor(lineup, roster, ['d', 'b', 'a'])).toEqual([]);
    expect(replaceInOrder({ ids: ['a', 'b', 'c'], names: ['A', 'B', 'C'] }, 2, roster[4])).toEqual({ ids: ['a', 'b', 'e'], names: ['A', 'B', 'E'] });
  });

  it('reveal copies both confirmed orders to the match with the submit metadata', () => {
    const patch = revealPatch({
      team1: { order: { ids: ['c', 'b', 'a'], names: ['C', 'B', 'A'] }, lineup, roster },
      team2: { order: { ids: ['a', 'b', 'c'], names: ['A', 'B', 'C'] }, lineup: null, roster },
    }, 100);
    expect(patch.lineupRevealedAt).toBe(100);
    expect(patch.team1Lineup).toMatchObject({ order: ['c', 'b', 'a'], captainId: 'b', substituteIds: ['d'], submittedAt: 7, submittedBy: 'admin' });
    expect(patch.team2Lineup).toMatchObject({ order: ['a', 'b', 'c'], substituteIds: ['d', 'e'], submittedAt: 100, submittedBy: 'referee' });
  });
  it('after the reveal a reload starts from the revealed order, not the roster order', () => {
    const patch = revealPatch({
      team1: { order: { ids: ['c', 'b', 'a'], names: ['C', 'B', 'A'] }, lineup: null, roster },
      team2: { order: { ids: ['e', 'd', 'a'], names: ['E', 'D', 'A'] }, lineup: null, roster },
    }, 100);
    const match = { ...patch };
    // 새로 고침 뒤: 비공개 라인업은 읽지 않는다(null), 명단 순서는 a,b,c...
    expect(startingOrder(revealedLineupOf(match, 'team1'), null, roster, 3)).toEqual({ ids: ['c', 'b', 'a'], names: ['C', 'B', 'A'] });
    expect(startingOrder(revealedLineupOf(match, 'team2'), null, roster, 3)).toEqual({ ids: ['e', 'd', 'a'], names: ['E', 'D', 'A'] });
    // 공개 전이면 이전과 같다
    expect(startingOrder(revealedLineupOf({}, 'team1'), lineup, roster, 3).ids).toEqual(['c', 'b', 'a']);
    expect(startingOrder(null, null, roster, 3).ids).toEqual(['a', 'b', 'c']);
  });

  it('a large legacy roster with no submitted line-up is not blocked by the substitute count', () => {
    const big = [...roster, P('f', 'female'), P('g', 'male')]; // 7명 > 기본 최대 6
    const order = ['a', 'b', 'c'];
    expect(declaredSubstitutes(null, order)).toEqual([]);
    const issues = validateLineup({ order, substituteIds: declaredSubstitutes(null, order) }, big, DEFAULT_TEAM_COMPOSITION, 3);
    expect(issues.filter(i => i.severity === 'error')).toEqual([]);
    // 낸 라인업의 교체 선수는 여전히 검사한다
    const tooMany = { ...lineup, order, substituteIds: ['d', 'e', 'f', 'g'] };
    expect(validateLineup({ order, substituteIds: declaredSubstitutes(tooMany, order) }, big, DEFAULT_TEAM_COMPOSITION, 3).map(i => i.code)).toContain('tooManySubstitutes');
  });

  it('composition errors are warnings only when the tournament has no explicit team rules', () => {
    const males = [P('a', 'male'), P('c', 'male'), P('e', 'male')];
    const issues = validateLineup({ order: ['a', 'c', 'e'], substituteIds: [] }, males, DEFAULT_TEAM_COMPOSITION, 3);
    expect(issues).toEqual([{ code: 'mixedGenderRequired', severity: 'error' }]);
    expect(softenDefaultRuleIssues(issues, false)).toEqual([{ code: 'mixedGenderRequired', severity: 'warning' }]);
    expect(softenDefaultRuleIssues(issues, true)).toEqual(issues);
    // 구조 오류는 낮추지 않는다
    const size = validateLineup({ order: ['a'], substituteIds: [] }, males, DEFAULT_TEAM_COMPOSITION, 3);
    expect(softenDefaultRuleIssues(size, false).find(i => i.code === 'lineupSize')?.severity).toBe('error');
    expect(hasExplicitTeamComposition({ rules: { teamComposition: { rosterMax: 8 } } })).toBe(true);
    expect(hasExplicitTeamComposition({ rules: { scoring: {} } })).toBe(false);
    expect(hasExplicitTeamComposition({ stages: [{ id: 's1', rules: { teamComposition: { lineupMixedGender: false } } }] }, 's1')).toBe(true);
    expect(hasExplicitTeamComposition(null)).toBe(false);
  });
});
