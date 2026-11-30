/**
 * 관리자 화면 부 범위 도우미 (M1d) — 순수 함수만 (Firebase 없음).
 */
import { describe, it, expect } from 'vitest';
import {
  adminDivisionScope, divisionPlayers, divisionTeamsWrite, entrantEligibilityIssues, otherDivisionNames, removePlayerFromDivision,
  rulesEditorSubject, rulesLayerPayload, tournamentYear,
} from './divisionScope';
import { ALL_DIVISIONS, divisionSlices, getDivisions } from './divisions';
import { findDivision } from '../rules/divisions';
import { resolveCompetitionRules } from '../rules/competitionRules';
import { buildRulesWritePayload, draftFromTournament, withDraft } from '../../admin/components/rules/rulesEditorModel';
import type { Match, Player, Team, Tournament } from '../types';

type Data = Record<string, unknown>;

function applyUpdates<T>(t: T, updates: Record<string, unknown>): T {
  const out = JSON.parse(JSON.stringify(t)) as Data;
  for (const [path, v] of Object.entries(updates)) {
    const keys = path.split('/');
    let cur = out;
    for (const k of keys.slice(0, -1)) {
      if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
      cur = cur[k] as Data;
    }
    if (v === null) delete cur[keys[keys.length - 1]]; else cur[keys[keys.length - 1]] = JSON.parse(JSON.stringify(v));
  }
  return out as T;
}

const legacy = { id: 't', name: 'T', type: 'individual', date: '2025-10-18', stages: [{ id: 'q', type: 'qualifying' }], rules: {}, createdAt: 0, updatedAt: 0 } as unknown as Tournament;
const multi = {
  ...legacy,
  stages: undefined,
  rules: { scoring: { individual: { winScore: 11 } } },
  divisions: {
    default: { name: '남자부', order: 0, entries: { p1: true, p2: true }, stages: [{ id: 'q', type: 'qualifying' }] },
    dw: { name: '여자부', order: 1, entries: { p3: true, p1: true }, eligibility: { gender: 'female' }, stages: [{ id: 'dw_q', type: 'qualifying' }] },
    dt: { name: '혼성 단체', order: 2, kind: 'team', entries: { T1: true, T9: true } },
  },
} as unknown as Tournament;
const players = [
  { id: 'p1', name: '김', gender: 'male' }, { id: 'p2', name: '이', gender: 'male' }, { id: 'p3', name: '박', gender: 'female' }, { id: 'p4', name: '최', gender: 'female' },
] as Player[];
const teams = [{ id: 'T1', name: '1팀', memberIds: ['p2', 'p4'] }, { id: 'T9', name: '9팀', roster: [{ playerId: 'p3', name: '박' }] }] as unknown as Team[];

describe('adminDivisionScope', () => {
  it('is a pass-through for legacy tournaments', () => {
    const s = adminDivisionScope(legacy, 'x');
    expect(s.multi).toBe(false);
    expect(s.view).toBe(legacy);
    expect(s.scopeUpdate({ seeds: [] })).toEqual({ seeds: [] });
    expect(s.stamp({ a: 1 })).toEqual({ a: 1 });
    expect(s.inScope({ stageId: 'zz' })).toBe(true);
  });

  it('scopes reads, writes and new matches to the chosen division', () => {
    const s = adminDivisionScope(multi, 'dw');
    expect(s.did).toBe('dw');
    expect((s.view.stages ?? []).map(x => x.id)).toEqual(['dw_q']);
    const ms = [{ id: 'a', stageId: 'q' }, { id: 'b', stageId: 'dw_q' }, { id: 'c', divisionId: 'dw' }, { id: 'd' }] as Match[];
    expect(s.matchesOf(ms).map(m => m.id)).toEqual(['b', 'c']);
    expect(s.entrantsOf(players).map(p => p.id)).toEqual(['p1', 'p3']);
    expect(s.scopeUpdate({ seeds: [], 'rules/scoring': {}, name: 'x' })).toEqual({ 'divisions/dw/seeds': [], 'divisions/dw/rules/scoring': {}, name: 'x' });
    expect(s.stamp({ round: 1 })).toEqual({ round: 1, divisionId: 'dw' });
    // 다른 부의 같은 stageId('' 포함) 경기를 지우지 않는다
    expect(s.inScope({ stageId: '' } as Match)).toBe(false);
    expect(s.inScope({ divisionId: 'dw' } as Match)).toBe(true);
    expect(adminDivisionScope(multi, 'gone').did).toBe('default');
  });
});

describe('division entries & teams', () => {
  it('team division shows its teams’ roster players; other divisions are listed', () => {
    expect(divisionPlayers(multi, 'dt', players, teams).map(p => p.id).sort()).toEqual(['p2', 'p3', 'p4']);
    expect(divisionPlayers(multi, 'dw', players, teams).map(p => p.id)).toEqual(['p1', 'p3']);
    expect(divisionPlayers(legacy, 'x', players, teams)).toHaveLength(4);
    expect(otherDivisionNames(multi, 'default', 'p1', teams)).toEqual(['여자부']);
    // p2는 남자부 + 팀 T1을 통해 혼성 단체
    expect(otherDivisionNames(multi, 'default', 'p2', teams)).toEqual(['혼성 단체']);
  });

  it('removing a player from one division keeps the roster entry if another division still has them', () => {
    const a = removePlayerFromDivision('t', multi, 'dw', 'p1', teams);
    expect(a.deletedFromRoster).toBe(false);
    expect(a.updates).toEqual({ 'tournaments/t/divisions/dw/entries/p1': null });
    const b = removePlayerFromDivision('t', multi, 'dw', 'p4', []);
    expect(b.deletedFromRoster).toBe(true);
    expect(b.updates['tournamentPlayers/t/p4']).toBeNull();
  });

  it('replacing a division’s teams leaves other divisions’ teams alone and renames clashing IDs', () => {
    const allTeams = [...teams, { id: 'team_1', name: '남자 팀', memberIds: ['p1'] } as unknown as Team];
    const { updates, teams: next } = divisionTeamsWrite('t', multi, 'dt', allTeams, [{ id: 'team_1', name: '새 팀', memberIds: ['p3'] } as unknown as Team]);
    expect(next[0].id).toBe('dt_team_1');
    expect(updates['teams/t/T1']).toBeNull();
    expect(updates['tournaments/t/divisions/dt/entries/T1']).toBeNull();
    expect(updates['teams/t/dt_team_1']).toMatchObject({ name: '새 팀' });
    expect(updates['tournaments/t/divisions/dt/entries/dt_team_1']).toBe(true);
    expect(Object.keys(updates).some(k => k.includes('team_1') && !k.includes('dt_team_1'))).toBe(false);
  });

  it('eligibility: a male player into 여자부, a team checks every roster player', () => {
    const dw = findDivision(multi, 'dw')!;
    expect(entrantEligibilityIssues(dw, players[0], players, 2025)).toMatchObject([{ code: 'gender', name: '김' }]);
    expect(entrantEligibilityIssues(dw, players[2], players, 2025)).toEqual([]);
    const femaleTeams = { ...findDivision(multi, 'dt')!, eligibility: { gender: 'female' as const, classes: [], minAge: 0, maxAge: 0, note: '' } };
    expect(entrantEligibilityIssues(femaleTeams, teams[0], players, 2025)).toMatchObject([{ code: 'gender', name: '이' }]);
    expect(tournamentYear({ date: '2024-05-01' })).toBe(2024);
  });
});

describe('rules editor layers', () => {
  it('division layer edits land in divisions/{did}/rules and the editor preview equals the real resolution', () => {
    const subject = rulesEditorSubject(multi, 'dw', 'division');
    const draft = draftFromTournament(subject);
    draft.tournament = { ...draft.tournament, scoring: { individual: { winScore: 9 } } };
    const payload = rulesLayerPayload(multi, 'dw', 'division', buildRulesWritePayload(subject, draft));
    expect(Object.keys(payload).every(k => k.startsWith('divisions/dw/'))).toBe(true);
    const saved = applyUpdates(multi, payload);
    expect(resolveCompetitionRules(saved, { divisionId: 'dw' }).scoring.individual.winScore).toBe(9);
    expect(resolveCompetitionRules(saved, { divisionId: 'default' }).scoring.individual.winScore).toBe(11);
    // 편집기 미리보기(부 층 + 상속된 대회 규칙)와 실제 해석이 같다
    expect(resolveCompetitionRules(withDraft(subject, draft), 'dw_q').scoring.individual).toEqual(resolveCompetitionRules(saved, 'dw_q').scoring.individual);
  });

  it('tournament layer never writes division-scoped fields; legacy passes through', () => {
    const subject = rulesEditorSubject(multi, 'dw', 'tournament');
    expect(subject.stages).toEqual([]);
    expect(subject.divisions).toBeUndefined();
    expect(rulesLayerPayload(multi, 'dw', 'tournament', { 'rules/scoring': {}, 'stages/0/rules': {}, finalsConfig: {} })).toEqual({ 'rules/scoring': {} });
    expect(rulesEditorSubject(legacy, null, 'division')).toBe(legacy);
    expect(rulesLayerPayload(legacy, null, 'division', { 'stages/0/rules': {} })).toEqual({ 'stages/0/rules': {} });
  });
});

describe('spectator division slices', () => {
  const ms = [{ id: 'a', stageId: 'q' }, { id: 'b', stageId: 'dw_q' }, { id: 'c', divisionId: 'dt' }] as Match[];
  it('legacy: one unlabeled slice with the tournament itself (L1 behaviour)', () => {
    const ds = getDivisions(legacy);
    const slices = divisionSlices(legacy, ms, ALL_DIVISIONS, ds);
    expect(slices).toHaveLength(1);
    expect(slices[0].label).toBe('');
    expect(slices[0].tournament).toBe(legacy);
    expect(slices[0].matches).toHaveLength(3);
  });
  it('multi: 전체 → one labeled slice per division with its own view; a choice → that division', () => {
    const ds = getDivisions(multi);
    const all = divisionSlices(multi, ms, ALL_DIVISIONS, ds);
    expect(all.map(s => [s.label, s.matches.map(m => m.id)])).toEqual([['남자부', ['a']], ['여자부', ['b']], ['혼성 단체', ['c']]]);
    expect(all[2].tournament.type).toBe('team');
    expect(all[1].tournament.stages?.map(x => x.id)).toEqual(['dw_q']);
    expect(divisionSlices(multi, ms, 'dw', ds).map(s => s.id)).toEqual(['dw']);
  });
});

describe('gender sub-rankings inside a mixed division', () => {
  it('ranks each gender by the division final place (joint places share)', async () => {
    const { genderSubRankings } = await import('./divisionScope');
    const g: Record<string, string> = { a: 'male', b: 'female', c: 'male', d: 'female', e: 'female' };
    const out = genderSubRankings([
      { id: 'a', name: 'A', place: 1 }, { id: 'b', name: 'B', place: 2 }, { id: 'c', name: 'C', place: 3 },
      { id: 'd', name: 'D', place: 3 }, { id: 'e', name: 'E', place: 3 }, { id: 'x', name: 'X', place: 6 },
    ], id => g[id]);
    expect(out.map(r => [r.gender, r.subPlace, r.id])).toEqual([
      ['female', 1, 'b'], ['female', 2, 'd'], ['female', 2, 'e'], ['male', 1, 'a'], ['male', 2, 'c'],
    ]);
  });
});
