import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveCompetitionRules } from './competitionRules';
import {
  DEFAULT_TEAM_COMPOSITION,
  LINEUP_DB_ROOT,
  canReadSecretLineup,
  canWriteSecretLineup,
  hasBlockingIssue,
  legacyTeamFields,
  lineupFrom,
  lineupPath,
  revealedLineupOf,
  rosterOf,
  staffOf,
  teamRosterWrite,
  validateLineup,
  validateOnCourt,
  validateRoster,
  visualClassFrom,
  type RosterEntry,
} from './teamComposition';

const P = (id: string, gender: 'male' | 'female' | '', visualClass: RosterEntry['visualClass'] = 'unknown'): RosterEntry => ({ playerId: id, name: id.toUpperCase(), gender, visualClass });
const codes = (issues: { code: string }[]) => issues.map(i => i.code);

describe('team composition rules in CompetitionRules (M0h)', () => {
  it('defaults to IBSA', () => {
    expect(resolveCompetitionRules({}).teamComposition).toEqual(DEFAULT_TEAM_COMPOSITION);
    expect(DEFAULT_TEAM_COMPOSITION).toMatchObject({ rosterMin: 3, rosterMax: 6, lineupMixedGender: true, substitutionsPerMatch: 1, substitutionReasons: 'technical_medical', substituteKeepsSlot: true, replacedMayReturn: false, noSubstituteInjury: 'retirement' });
  });

  it('tournament and stage layers override; 0/0 composition clears the parent value', () => {
    const t = {
      rules: { teamComposition: { rosterMax: 5, composition: { visuallyImpaired: 2, sighted: 1 }, substitutionReasons: 'any' } },
      stages: [{ id: 'f', rules: { teamComposition: { composition: { visuallyImpaired: 0, sighted: 0 }, substitutionsPerMatch: 2 } } }],
    };
    const base = resolveCompetitionRules(t).teamComposition;
    expect(base.rosterMax).toBe(5);
    expect(base.composition).toEqual({ visuallyImpaired: 2, sighted: 1 });
    expect(base.substitutionReasons).toBe('any');
    const stage = resolveCompetitionRules(t, 'f').teamComposition;
    expect(stage.composition).toBeNull();
    expect(stage.substitutionsPerMatch).toBe(2);
    expect(stage.rosterMax).toBe(5);
  });

  it('ignores invalid values', () => {
    const r = resolveCompetitionRules({ rules: { teamComposition: { rosterMin: 0, substitutionReasons: 'whatever', noSubstituteInjury: 1, lineupMixedGender: 'yes' } } }).teamComposition;
    expect(r).toEqual(DEFAULT_TEAM_COMPOSITION);
  });
});

describe('roster / staff legacy compatibility', () => {
  it('reads legacy memberIds/memberNames and fills gender/class/affiliation from players', () => {
    const team = { memberIds: ['a', 'b'], memberNames: ['Kim', 'Lee'], coachName: 'Coach' };
    const roster = rosterOf(team, [{ id: 'a', gender: 'female', class: 'b1', club: '전남' }]);
    expect(roster).toEqual([
      { playerId: 'a', name: 'Kim', gender: 'female', visualClass: 'B1', affiliation: '전남' },
      { playerId: 'b', name: 'Lee', gender: '', visualClass: 'unknown' },
    ]);
    expect(staffOf(team)).toEqual([{ role: 'coach', name: 'Coach' }]);
  });

  it('prefers the new roster/staff fields, reading Firebase object-arrays', () => {
    const team = {
      memberIds: ['old'],
      roster: { 0: { playerId: 'x', name: 'X', gender: 'male', visualClass: 'sighted' } },
      staff: { 0: { role: 'coach', name: 'C1' }, 1: { role: 'coach', name: 'C2' }, 2: { role: 'guide', name: 'G' } },
      coachName: 'Old coach',
    };
    expect(rosterOf(team).map(r => r.playerId)).toEqual(['x']);
    expect(staffOf(team).map(s => s.name)).toEqual(['C1', 'C2', 'G']);
  });

  it('writes the legacy fields together with the new ones', () => {
    const w = teamRosterWrite([P('a', 'male', 'B2'), { playerId: 'b', name: ' Lee ', gender: '', visualClass: 'unknown', affiliation: ' ' }], [{ role: 'guide', name: 'G' }, { role: 'coach', name: 'C', id: 'c1' }]);
    expect(w.memberIds).toEqual(['a', 'b']);
    expect(w.memberNames).toEqual(['A', 'Lee']);
    expect(w.coachName).toBe('C');
    expect(w.coachId).toBe('c1');
    // 빈 값은 키를 남기지 않는다 (Firebase undefined 거부)
    expect(w.roster[1]).toEqual({ playerId: 'b', name: 'Lee' });
    expect(legacyTeamFields([], []).coachName).toBeNull();
  });

  it('parses visual classes', () => {
    expect(visualClassFrom('B3')).toBe('B3');
    expect(visualClassFrom('비장애')).toBe('sighted');
    expect(visualClassFrom('')).toBe('unknown');
  });
});

describe('validation', () => {
  const rules = DEFAULT_TEAM_COMPOSITION;

  it('roster min/max and delegation size', () => {
    expect(codes(validateRoster([P('a', 'male'), P('b', 'female')], [], rules))).toEqual(['rosterTooFew']);
    const seven = 'abcdefg'.split('').map(x => P(x, 'male'));
    expect(codes(validateRoster(seven, [], rules))).toEqual(['rosterTooMany']);
    const three = [P('a', 'male'), P('b', 'female'), P('c', 'male')];
    expect(validateRoster(three, [{ role: 'coach', name: 'C' }], { ...rules, delegationMax: 3 }).map(i => i.code)).toEqual(['delegationTooMany']);
    expect(validateRoster(three, [], rules)).toEqual([]);
  });

  it('mixed gender: error when one gender only, warning when unknown', () => {
    expect(validateOnCourt([P('a', 'male'), P('b', 'female'), P('c', 'male')], rules)).toEqual([]);
    const same = validateOnCourt([P('a', 'male'), P('b', 'male'), P('c', 'male')], rules);
    expect(codes(same)).toEqual(['mixedGenderRequired']);
    expect(hasBlockingIssue(same)).toBe(true);
    const unknown = validateOnCourt([P('a', 'male'), P('b', ''), P('c', 'male')], rules);
    expect(codes(unknown)).toEqual(['genderUnknown']);
    expect(hasBlockingIssue(unknown)).toBe(false);
    expect(validateOnCourt([P('a', 'male'), P('b', 'male'), P('c', 'male')], { ...rules, lineupMixedGender: false })).toEqual([]);
  });

  it('exact composition (어울림 2 VI + 1 sighted)', () => {
    const r = { ...rules, lineupMixedGender: false, composition: { visuallyImpaired: 2, sighted: 1 } };
    expect(validateOnCourt([P('a', 'male', 'B1'), P('b', 'male', 'B3'), P('c', 'male', 'sighted')], r)).toEqual([]);
    expect(codes(validateOnCourt([P('a', 'male', 'B1'), P('b', 'male', 'sighted'), P('c', 'male', 'sighted')], r))).toEqual(['compositionMismatch']);
    expect(codes(validateOnCourt([P('a', 'male', 'B1'), P('b', 'male', 'unknown'), P('c', 'male', 'sighted')], r))).toEqual(['classUnknown']);
    // 아는 선수만으로도 넘치면 오류
    expect(codes(validateOnCourt([P('a', 'male', 'sighted'), P('b', 'male', 'sighted'), P('c', 'male', 'unknown')], r))).toEqual(['compositionMismatch']);
  });

  it('line-up: size, roster membership, duplicates, substitutes, captain', () => {
    const roster = [P('a', 'male'), P('b', 'female'), P('c', 'male'), P('d', 'female'), P('e', 'male')];
    expect(validateLineup({ order: ['a', 'b', 'c'], substituteIds: ['d'], captainId: 'a' }, roster, rules, 3)).toEqual([]);
    expect(codes(validateLineup({ order: ['a', 'b'] }, roster, rules, 3))).toContain('lineupSize');
    expect(codes(validateLineup({ order: ['a', 'b', 'zz'] }, roster, rules, 3))).toContain('notInRoster');
    expect(codes(validateLineup({ order: ['a', 'a', 'b'] }, roster, rules, 3))).toContain('duplicateInLineup');
    expect(codes(validateLineup({ order: ['a', 'b', 'c'], substituteIds: ['c'] }, roster, rules, 3))).toContain('substituteOnCourt');
    expect(codes(validateLineup({ order: ['a', 'b', 'c'], substituteIds: ['d', 'e'] }, roster, { ...rules, rosterMax: 4 }, 3))).toContain('tooManySubstitutes');
    expect(codes(validateLineup({ order: ['a', 'b', 'c'], captainId: 'e' }, roster, rules, 3))).toContain('captainNotInLineup');
    expect(codes(validateLineup({ order: ['a', 'c', 'e'] }, roster, rules, 3))).toEqual(['mixedGenderRequired']);
  });
});

describe('line-up secrecy (M0h)', () => {
  it('normalizes stored line-ups', () => {
    const l = lineupFrom({ order: { 0: 'a', 1: 'b' }, names: ['A'], substituteIds: {}, submittedAt: 5 });
    expect(l).toEqual({ order: ['a', 'b'], names: ['A', 'b'], substituteIds: [], substituteNames: [], submittedAt: 5 });
    expect(lineupFrom({ order: [] })).toBeNull();
  });

  it('only admins and referees read the secret line-up; nobody writes after reveal', () => {
    expect(canReadSecretLineup('admin')).toBe(true);
    expect(canReadSecretLineup('referee')).toBe(true);
    expect(canReadSecretLineup(undefined)).toBe(false);
    expect(canReadSecretLineup('spectator')).toBe(false);
    expect(canWriteSecretLineup('admin', false)).toBe(true);
    expect(canWriteSecretLineup('admin', true)).toBe(false);
    expect(lineupPath('t', 'm', 'team1')).toBe('lineups/t/m/team1');
  });

  it('spectators see the match copy only after the coin toss reveal', () => {
    const copy = { order: ['a'], names: ['A'], substituteIds: [], substituteNames: [], submittedAt: 1 };
    expect(revealedLineupOf({ team1Lineup: copy }, 'team1')).toBeNull();
    expect(revealedLineupOf({ team1Lineup: copy, lineupRevealedAt: 10 }, 'team1')?.order).toEqual(['a']);
  });

  it('database.rules.json mirrors canReadSecretLineup (not under the public matches node)', () => {
    const rules = JSON.parse(readFileSync(resolve(__dirname, '../../../database.rules.json'), 'utf8')).rules;
    // matches는 공개 읽기(.read true)라 하위 노드를 막을 수 없다 → 비공개 명단은 별도 노드여야 한다
    expect(rules.matches['.read']).toBe(true);
    expect(LINEUP_DB_ROOT).not.toBe('matches');
    const node = rules[LINEUP_DB_ROOT];
    expect(node).toBeDefined();
    expect(node['.read']).toBeUndefined();
    const m = node.$tournamentId.$matchId;
    // 관리자·심판 + 공개 테스트 중 그 대회 주인 테스터·그 테스터의 심판(T1, functions/src/database-rules.test.ts가 평가로 확인)
    expect(m['.read']).toMatch(/^auth\.token\.role === 'admin' \|\| auth\.token\.role === 'referee' \|\| /);
    expect(m['.read']).not.toContain('true ||');
    expect(m['.write']).toContain("lineupRevealedAt').exists()");
    expect(m['.write']).toContain("auth.token.role === 'admin' || auth.token.role === 'referee'");
    // 상위 노드에 읽기 허용이 없어야 한다 (규칙은 아래로 상속된다)
    expect(node.$tournamentId['.read']).toBeUndefined();
  });
});
