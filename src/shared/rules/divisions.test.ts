/**
 * 부(division) 모델 테스트 (M1d, docs/05 부록 5·12).
 * - 기존 대회 어댑터(부 노드 없음 = 보이지 않는 기본 부)와 지연 변환(두 번째 부 추가) 뒤 결과가 같다.
 * - 규칙 우선순위: 대회 → 부 → 단계 → 라운드 → 경기.
 * - 부별 순위표·최종 순위·흐름 진출, 부를 넘는 일정 휴식·겹침, 참가 자격.
 * - KBSA 제45회 전국체전형: 남자 개인(조별 → 토너먼트), 여자 개인(풀리그), 혼성 단체(31점 단체전)를 한 대회에.
 */
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_DIVISION_ID, divisionIdOfMatch, divisionOfStageId, divisionView, divisionsOfParticipant, divisionWritePath, eligibilityIssues,
  conversionEntrantIds, hasDivisionNodes, listDivisions, matchDivisionName, matchesOfDivision, normalizeEligibility, planAddDivision, planMoveDivision,
  planRemoveDivision, planSetEntries, planUpdateDivision, resolveDivisionArg, scopeTournamentUpdate, stageIdConflict, withInitialDivisions,
} from './divisions';
import { resolveCompetitionRules, resolveMatchScoring } from './competitionRules';
import { circleRoundRobin, planReadyFlowGenerations } from './flowGenerate';
import { flowStageToStored } from './flowTemplates';
import { finalRankingFor } from './finalRanking';
import { matchOutcome, usesFlow, type FlowStage, type SourceRef } from './progression';
import { aggregateStandings, normalizeResults, resultContextFor, type MatchLike } from './standings';
import { allocateMatches, teamMemberMap, toAllocMatch, toFixedMatches } from './scheduling';
import { manualScheduleIssues } from './adminOps';

type Data = Record<string, unknown>;
type M = MatchLike & { id: string; [k: string]: unknown };

// ===== 도우미 =====

/** 다중 경로 갱신(대회 노드 기준 'a/b/c' 키, null = 삭제)을 복사본에 적용한다 (RTDB update와 같다) */
function applyUpdates<T extends Data>(t: T, updates: Record<string, unknown>): T {
  const out = JSON.parse(JSON.stringify(t)) as Data;
  for (const [path, v] of Object.entries(updates)) {
    const keys = path.split('/');
    let cur = out;
    for (const k of keys.slice(0, -1)) {
      if (!cur[k] || typeof cur[k] !== 'object') { if (v === null) { cur = {}; break; } cur[k] = {}; }
      cur = cur[k] as Data;
    }
    const last = keys[keys.length - 1];
    if (v === null) delete cur[last]; else cur[last] = JSON.parse(JSON.stringify(v));
  }
  return out as T;
}

let keyN = 0;
const makeKey = () => `k${++keyN}`;
const strength = (id: string) => Number(id.replace(/\D/g, ''));

function win(m: M, side: 1 | 2, tour: Data): M {
  const team = m.type === 'team';
  const winnerId = side === 1 ? (team ? m.team1Id : m.player1Id) : (team ? m.team2Id : m.player2Id);
  const sc = resolveMatchScoring(m, tour);
  const set = side === 1 ? { player1Score: sc.winScore, player2Score: 5 } : { player1Score: 5, player2Score: sc.winScore };
  return { ...m, status: 'completed', winnerId, sets: Array.from({ length: sc.setsToWin }, () => ({ ...set })) };
}

function playAll(ms: M[], tour: Data): M[] {
  return ms.map(m => {
    if (m.status === 'completed') return m;
    const a = String(m.player1Id || m.team1Id || '');
    const b = String(m.player2Id || m.team2Id || '');
    if (!a || !b) return m;
    return win(m, strength(a) < strength(b) ? 1 : 2, tour);
  });
}

function propagate(ms: M[], tour: Data): M[] {
  let changed = true;
  let out = ms;
  while (changed) {
    changed = false;
    const byId = new Map(out.map(m => [m.id, m]));
    out = out.map(m => {
      if (m.status !== 'pending' || !m.sourceMatch1) return m;
      const next = { ...m };
      for (const side of [1, 2] as const) {
        if (next[`player${side}Id`]) continue;
        const src = byId.get(String(m[`sourceMatch${side}`]));
        const o = src ? matchOutcome(src, tour) : null;
        const who = o ? (m.sourceType === 'loser' ? o.loser : o.winner) : undefined;
        if (who) { next[`player${side}Id`] = who.id; next[`player${side}Name`] = who.name; changed = true; }
      }
      return next;
    });
  }
  return out;
}

/** 대회의 한 부에서 흐름을 끝까지 돌린다 (서버 진출 트리거처럼 부 보기 + 그 부의 경기만) */
function runDivision(raw: Data, did: string, all: M[]): M[] {
  let ms = all;
  for (let guard = 0; guard < 30; guard++) {
    const view = divisionView(raw, did);
    const mine = matchesOfDivision(raw, ms, did);
    const { plans } = planReadyFlowGenerations('t', view, mine, { makeKey, now: 1 });
    for (const p of plans) for (const { key, match } of p.matches) ms = [...ms, { id: key, ...match } as M];
    const before = JSON.stringify(ms.map(m => [m.id, m.status, m.player1Id, m.player2Id]));
    const own = new Set(matchesOfDivision(raw, ms, did).map(m => m.id));
    const played = propagate(playAll(propagate(ms.filter(m => own.has(m.id)), view), view), view);
    const byId = new Map(played.map(m => [m.id, m]));
    ms = ms.map(m => byId.get(m.id) ?? m);
    if (plans.length === 0 && before === JSON.stringify(ms.map(m => [m.id, m.status, m.player1Id, m.player2Id]))) break;
  }
  return ms;
}

const rrQual = (id: string, groups: Array<{ id: string; name: string; memberIds: string[] }>): FlowStage => ({
  id, name: '예선', order: 0, type: 'qualifying', groups, flow: { generator: 'round_robin' },
});
const rank = (stageId: string, groupId: string, r: number): SourceRef => ({ kind: 'rank', stageId, groupId, rank: r });

function qualMatches(stageId: string, groups: Array<{ id: string; memberIds: string[] }>, type: 'individual' | 'team' = 'individual', divisionId?: string): M[] {
  const out: M[] = [];
  for (const g of groups) {
    for (const { a, b } of circleRoundRobin(g.memberIds)) {
      out.push(type === 'team'
        ? { id: makeKey(), stageId, groupId: g.id, status: 'pending', type, team1Id: a, team2Id: b, team1Name: a, team2Name: b, sets: [], ...(divisionId ? { divisionId } : {}) }
        : { id: makeKey(), stageId, groupId: g.id, status: 'pending', type, player1Id: a, player2Id: b, player1Name: a, player2Name: b, sets: [], ...(divisionId ? { divisionId } : {}) });
    }
  }
  return out;
}

// 기존(부 없는) 대회: 8명 2조 → 조 1·2위 교차 4강(3/4위전) → 1~4위
const legacyGroups = [
  { id: 'gA', name: 'A조', memberIds: ['p1', 'p4', 'p5', 'p8'] },
  { id: 'gB', name: 'B조', memberIds: ['p2', 'p3', 'p6', 'p7'] },
];
const legacyKo: FlowStage = {
  id: 'ko', name: '본선', order: 1, type: '', groups: [],
  flow: { generator: 'knockout', slots: [rank('q', 'gA', 1), rank('q', 'gB', 2), rank('q', 'gB', 1), rank('q', 'gA', 2)], thirdPlace: true, places: { from: 1, to: 4 } },
};
function legacyTournament(): Data {
  const q = { ...flowStageToStored(rrQual('q', legacyGroups)), groups: legacyGroups.map(g => ({ id: g.id, name: g.name, playerIds: g.memberIds, stageId: 'q' })) };
  return {
    id: 't', name: '봄 대회', type: 'individual', date: '2025-10-18',
    rules: { scoring: { individual: { winScore: 11, setsToWin: 2, maxSets: 3 } }, tiebreak: { unresolved: 'lot', lotSeed: 's1' } },
    stages: [q, flowStageToStored(legacyKo)],
    seeds: [{ position: 1, playerId: 'p1', name: 'p1' }],
    placeOverrides: {},
  };
}

// ===== 기존 대회 어댑터 =====

describe('legacy adapter (no division nodes = one implicit default division)', () => {
  it('lists one implicit default division and divisionView returns the tournament itself', () => {
    const t = legacyTournament();
    expect(hasDivisionNodes(t)).toBe(false);
    const ds = listDivisions(t);
    expect(ds).toHaveLength(1);
    expect(ds[0]).toMatchObject({ id: DEFAULT_DIVISION_ID, implicit: true, entries: null, stageIds: ['q', 'ko'] });
    expect(divisionView(t, 'anything')).toBe(t);
    expect(divisionIdOfMatch(t, { stageId: 'zzz' })).toBe(DEFAULT_DIVISION_ID);
    expect(matchDivisionName(t, { stageId: 'q' })).toBe('');
    // 쓰기 경로도 그대로
    expect(divisionWritePath(t, 'x', 'stages/0/groups')).toBe('stages/0/groups');
    expect(scopeTournamentUpdate(t, 'x', { seeds: [], name: 'n' })).toEqual({ seeds: [], name: 'n' });
  });

  it('adding a second division converts lazily: same rules, same flow, same final ranking for the old matches', () => {
    const legacy = legacyTournament();
    const people = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];
    const plan = planAddDivision(legacy, { name: '여자부', eligibility: { gender: 'female' } }, { now: 1000, currentEntrantIds: people, defaultName: '남자부' });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.converted).toBe(true);
    // 최상위 부 범위 필드는 지우고 기본 부로 옮긴다. 대회 규칙은 대회 층에 남는다.
    expect(plan.updates.stages).toBeNull();
    expect(plan.updates.seeds).toBeNull();
    expect(plan.updates.rules).toBeUndefined();
    const converted = applyUpdates(legacy, plan.updates);
    expect(converted.stages).toBeUndefined();
    expect(hasDivisionNodes(converted)).toBe(true);
    const ds = listDivisions(converted);
    expect(ds.map(d => [d.id, d.name, d.order])).toEqual([[DEFAULT_DIVISION_ID, '남자부', 0], [plan.divisionId, '여자부', 1]]);
    expect(ds[0].entries).toEqual(people);
    expect(ds[1].eligibility.gender).toBe('female');

    // 규칙: 단계마다 같은 유효 규칙
    for (const sid of [undefined, 'q', 'ko', 'ko_3rd']) {
      expect(resolveCompetitionRules(converted, sid)).toEqual(resolveCompetitionRules(legacy, sid));
    }
    // 흐름·최종 순위: 옛 경기(divisionId 없음)는 단계로 기본 부에 속하고 결과가 같다
    const legacyRun = runDivision(legacy, DEFAULT_DIVISION_ID, qualMatches('q', legacyGroups));
    const view = divisionView(converted, DEFAULT_DIVISION_ID);
    expect(usesFlow(view)).toBe(true);
    expect(legacyRun.every(m => divisionIdOfMatch(converted, m) === DEFAULT_DIVISION_ID)).toBe(true);
    const before = finalRankingFor(legacyRun, legacy).placements.map(p => [p.place, p.id]);
    const after = finalRankingFor(matchesOfDivision(converted, legacyRun, DEFAULT_DIVISION_ID), view).placements.map(p => [p.place, p.id]);
    // M1b 기본 = 전원 고유 순위 (1~4위 대진 + 5~8위 예선 기록)
    expect(before).toHaveLength(8);
    expect(before.slice(0, 4).map(x => x[1])).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(after).toEqual(before);
    // 새 부는 경기가 없다
    expect(matchesOfDivision(converted, legacyRun, plan.divisionId)).toEqual([]);
  });

  it('a tie decision made before conversion moves to the default division and can be cleared afterwards', () => {
    const legacy = legacyTournament();
    const key = 'gA__p1_p2';
    (legacy.rules as Data).tiebreakDecisions = { [key]: { ids: ['p2', 'p1'], scope: 'gA' } };
    const plan = planAddDivision(legacy, { name: '여자부' }, { now: 1, currentEntrantIds: [] });
    if (!plan.ok) throw new Error('plan failed');
    expect(plan.updates['rules/tiebreakDecisions']).toBeNull();
    const converted = applyUpdates(legacy, plan.updates);
    // 다른 대회 규칙은 대회 층에 그대로
    expect((converted.rules as Data).scoring).toEqual((legacy.rules as Data).scoring);
    expect(resolveCompetitionRules(converted, { divisionId: DEFAULT_DIVISION_ID }).tiebreakDecisions[key]?.ids).toEqual(['p2', 'p1']);
    // 새 부에는 적용되지 않는다
    expect(resolveCompetitionRules(converted, { divisionId: plan.divisionId }).tiebreakDecisions[key]).toBeUndefined();
    // 변환 뒤 지우기(decide_tie clear = 부 층 경로)로 실제로 사라진다
    const cleared = applyUpdates(converted, { [divisionWritePath(converted, DEFAULT_DIVISION_ID, `rules/tiebreakDecisions/${key}`)]: null });
    expect(resolveCompetitionRules(cleared, { divisionId: DEFAULT_DIVISION_ID }).tiebreakDecisions[key]).toBeUndefined();
  });

  it('converting a team tournament keeps players not yet in a team (random team league before the draw)', () => {
    expect(conversionEntrantIds('randomTeamLeague', ['p1', 'p2', 'p3'], [])).toEqual(['p1', 'p2', 'p3']);
    expect(conversionEntrantIds('team', ['p1', 'p2', 'p3', 'p4'], [{ id: 'T1', memberIds: ['p1'], roster: [{ playerId: 'p2' }] }])).toEqual(['T1', 'p3', 'p4']);
    expect(conversionEntrantIds('individual', ['p1'], [{ id: 'T1' }])).toEqual(['p1']);
  });

  it('second add on a converted tournament does not convert again', () => {
    const one = applyUpdates(legacyTournament(), (planAddDivision(legacyTournament(), { name: '여자부' }, { now: 1, currentEntrantIds: [] }) as { updates: Data }).updates);
    const plan = planAddDivision(one, { name: '시니어부' }, { now: 2 });
    expect(plan.ok && plan.converted).toBe(false);
    expect(plan.ok && Object.keys(plan.updates)).toEqual([`divisions/${(plan as { divisionId: string }).divisionId}`]);
    expect(planAddDivision(one, { name: ' 여자 부 ' }, { now: 3 })).toMatchObject({ ok: false, code: 'duplicate_name' });
    expect(planAddDivision(one, { name: '' }, { now: 3 })).toMatchObject({ ok: false, code: 'name_required' });
    expect(planAddDivision(one, { name: '학생부', stages: [{ id: 'q' }] }, { now: 3 })).toMatchObject({ ok: false, code: 'stage_id_conflict', stageId: 'q' });
  });
});

// ===== 규칙 우선순위 =====

describe('rules precedence: tournament → division → stage → round → match', () => {
  const t: Data = {
    id: 't', type: 'individual',
    rules: { scoring: { individual: { winScore: 11, setsToWin: 2, maxSets: 3 } }, schedule: { minRestMinutes: 30 } },
    divisions: {
      men: { name: '남자부', order: 0, stages: [{ id: 'm_q', type: 'qualifying' }, { id: 'm_ko', type: 'finals', rules: { scoring: { individual: { setsToWin: 3, maxSets: 5 } } } }] },
      women: {
        name: '여자부', order: 1, rules: { scoring: { individual: { winScore: 9 } }, schedule: { minRestMinutes: 45 }, roundScoring: { fromRound: 2, individual: { setsToWin: 4, maxSets: 7 } } },
        stages: [{ id: 'w_rr', type: 'qualifying' }, { id: 'w_ko', type: 'finals', rules: { scoring: { individual: { minLead: 1 } } } }],
      },
    },
  };

  it('division layer sits between tournament and stage', () => {
    expect(resolveCompetitionRules(t, { divisionId: 'men' }).scoring.individual).toMatchObject({ winScore: 11, setsToWin: 2 });
    expect(resolveCompetitionRules(t, { divisionId: 'women' }).scoring.individual).toMatchObject({ winScore: 9, setsToWin: 2 });
    // 단계 ID만 줘도 단계의 부를 찾는다
    expect(resolveCompetitionRules(t, 'w_rr').schedule.minRestMinutes).toBe(45);
    expect(resolveCompetitionRules(t, 'm_q').schedule.minRestMinutes).toBe(30);
    // 단계 규칙이 부 규칙 위
    expect(resolveCompetitionRules(t, { stageId: 'w_ko' }).scoring.individual).toMatchObject({ winScore: 9, minLead: 1 });
    expect(resolveCompetitionRules(t, 'm_ko').scoring.individual).toMatchObject({ winScore: 11, setsToWin: 3, maxSets: 5 });
    // 부 보기(activeDivisionId)도 부 층을 쓴다
    expect(resolveCompetitionRules(divisionView(t, 'women')).scoring.individual.winScore).toBe(9);
    // 대회 층(부를 정하지 않음)은 부 규칙을 쓰지 않는다
    expect(resolveCompetitionRules(t).scoring.individual.winScore).toBe(11);
  });

  it('match scoring: division → stage → round → match override', () => {
    expect(resolveMatchScoring({ type: 'individual', divisionId: 'women' }, t)).toMatchObject({ winScore: 9, setsToWin: 2 });
    expect(resolveMatchScoring({ type: 'individual', stageId: 'w_ko', roundLabel: '4강' }, t)).toMatchObject({ winScore: 9, setsToWin: 2, minLead: 1 });
    // 부 규칙의 라운드 규칙(결승부터 4선승)
    expect(resolveMatchScoring({ type: 'individual', stageId: 'w_ko', roundLabel: '결승' }, t)).toMatchObject({ winScore: 9, setsToWin: 4, maxSets: 7, minLead: 1 });
    // 남자부 결승은 여자부 라운드 규칙을 받지 않는다
    expect(resolveMatchScoring({ type: 'individual', stageId: 'm_ko', roundLabel: '결승' }, t)).toMatchObject({ winScore: 11, setsToWin: 3 });
    // 경기에 적용된 규칙이 최우선
    expect(resolveMatchScoring({ type: 'individual', divisionId: 'women', appliedScoringRules: { winScore: 7, setsToWin: 1, maxSets: 1, minLead: 2 } }, t).winScore).toBe(7);
  });

  it('a division preset overrides the tournament preset before the division layer', () => {
    const tt = { ...t, rules: { presetId: 'ibsa' }, divisions: { a: { name: 'A', rules: { scoring: { individual: { winScore: 7 } } } } } };
    expect(resolveCompetitionRules(tt, { divisionId: 'a' }).scoring.individual.winScore).toBe(7);
  });
});

// ===== 부 관리 =====

describe('division management plans', () => {
  const base = (): Data => ({
    id: 't', type: 'individual',
    divisions: {
      default: { name: '남자부', order: 0, entries: { p1: true, p2: true }, stages: [{ id: 'q' }, { id: 'ko' }] },
      dw: { name: '여자부', order: 1, entries: { p3: true }, eligibility: { gender: 'female' } },
      ds: { name: '시니어부', order: 2 },
    },
  });

  it('derived stage IDs (_3rd) map to the owning division; unknown stage → primary', () => {
    expect(divisionOfStageId(base(), 'ko_3rd')).toBe('default');
    expect(divisionOfStageId(base(), 'nope')).toBeNull();
    expect(divisionIdOfMatch(base(), { stageId: 'nope' })).toBe('default');
    expect(divisionIdOfMatch(base(), { divisionId: 'dw', stageId: 'q' })).toBe('dw');
    expect(divisionIdOfMatch(base(), { divisionId: 'gone', stageId: 'q' })).toBe('default');
    expect(matchDivisionName(base(), { divisionId: 'dw' })).toBe('여자부');
  });

  it('remove guards matches and the last division; move swaps order', () => {
    expect(planRemoveDivision(base(), 'default', [{ stageId: 'q' }])).toMatchObject({ ok: false, code: 'division_has_matches' });
    expect(planRemoveDivision(base(), 'dw', [{ stageId: 'q' }])).toMatchObject({ ok: true, updates: { 'divisions/dw': null } });
    expect(planRemoveDivision({ divisions: { a: { name: 'A' } } }, 'a', [])).toMatchObject({ ok: false, code: 'last_division' });
    const up = planMoveDivision(base(), 'ds', -1);
    expect(up.ok && up.updates).toEqual({ 'divisions/dw/order': 2, 'divisions/ds/order': 1 });
    expect(listDivisions(applyUpdates(base(), (up as { updates: Data }).updates)).map(d => d.id)).toEqual(['default', 'ds', 'dw']);
    expect(planMoveDivision(base(), 'default', -1)).toMatchObject({ ok: true, updates: {} });
  });

  it('update: rename, eligibility merge, kind locked when matches exist', () => {
    const u = planUpdateDivision(base(), 'dw', { name: '여자 개인', eligibility: { classes: ['B1'] } });
    expect(u.ok && u.updates).toEqual({ 'divisions/dw/name': '여자 개인', 'divisions/dw/eligibility': { gender: 'female', classes: ['B1'] } });
    expect(planUpdateDivision(base(), 'dw', { name: '남자부' })).toMatchObject({ ok: false, code: 'duplicate_name' });
    expect(planUpdateDivision(base(), 'default', { kind: 'team' }, [{ stageId: 'q' }])).toMatchObject({ ok: false, code: 'kind_locked' });
    expect(planUpdateDivision(base(), 'dw', { kind: 'team' }, [{ stageId: 'q' }])).toMatchObject({ ok: true });
  });

  it('entries: one player in several divisions (direct + through a team)', () => {
    const t = applyUpdates(base(), (planSetEntries(base(), 'dw', ['p1'], ['p3']) as { updates: Data }).updates);
    expect(listDivisions(t).find(d => d.id === 'dw')!.entries).toEqual(['p1']);
    expect(planSetEntries(base(), 'dw', ['a/b'])).toMatchObject({ ok: false, code: 'invalid_entry' });
    const withTeam = applyUpdates(t, { 'divisions/ds/entries/team1': true, 'divisions/ds/kind': 'team' });
    const teams = [{ id: 'team1', memberIds: ['p1', 'p9'] }];
    expect(divisionsOfParticipant(withTeam, 'p1', teams).map(d => d.name)).toEqual(['남자부', '여자부', '시니어부']);
    expect(divisionsOfParticipant(withTeam, 'p9', teams).map(d => d.name)).toEqual(['시니어부']);
  });

  it('write paths: scoped fields and tie decisions go under the division; rules layer only when asked', () => {
    const t = base();
    expect(divisionWritePath(t, 'dw', 'stages')).toBe('divisions/dw/stages');
    expect(divisionWritePath(t, 'dw', 'placeOverrides/p3')).toBe('divisions/dw/placeOverrides/p3');
    expect(divisionWritePath(t, 'dw', 'rules/tiebreakDecisions/k')).toBe('divisions/dw/rules/tiebreakDecisions/k');
    expect(divisionWritePath(t, 'dw', 'rules/scoring')).toBe('rules/scoring');
    expect(divisionWritePath(t, 'gone', 'seeds')).toBe('divisions/default/seeds');
    expect(scopeTournamentUpdate(t, 'dw', { seeds: [], name: 'x', 'rules/scoring': {}, activeDivisionId: 'dw', type: 'team' }, { rulesLayer: 'division' }))
      .toEqual({ 'divisions/dw/seeds': [], name: 'x', 'divisions/dw/rules/scoring': {} });
    expect(stageIdConflict(t, 'dw', [{ id: 'ko' }])).toBe('ko');
    expect(stageIdConflict(t, 'default', [{ id: 'ko' }])).toBeNull();
  });

  it('chatbot division argument: id, name, single division, ambiguous', () => {
    expect(resolveDivisionArg(base(), '여자부')).toEqual({ ok: true, divisionId: 'dw' });
    expect(resolveDivisionArg(base(), 'ds')).toEqual({ ok: true, divisionId: 'ds' });
    expect(resolveDivisionArg(base(), '')).toMatchObject({ ok: false, code: 'division_required' });
    expect(resolveDivisionArg(base(), '청소년부')).toMatchObject({ ok: false, code: 'division_not_found' });
    expect(resolveDivisionArg({ type: 'individual' }, '')).toEqual({ ok: true, divisionId: DEFAULT_DIVISION_ID });
  });
});

// ===== 참가 자격 =====

describe('eligibility', () => {
  it('flags a male player in 여자부, wrong class and age; unknown values are not issues; any = mixed', () => {
    const women = normalizeEligibility({ gender: 'female', classes: ['B1', 'B2'], minAge: 40 });
    const issues = eligibilityIssues(women, [
      { name: '김철수', gender: 'male', class: 'B1', birthYear: 1970 },
      { name: '이영희', gender: 'female', class: 'B3', birthYear: 1990 },
      { name: '박모름' },
    ], 2025);
    expect(issues).toEqual([
      { code: 'gender', expected: 'female', actual: 'male', name: '김철수' },
      { code: 'class', expected: ['B1', 'B2'], actual: 'B3', name: '이영희' },
      { code: 'age', minAge: 40, maxAge: 0, age: 35, name: '이영희' },
    ]);
    expect(eligibilityIssues(normalizeEligibility({ gender: 'any' }), [{ name: 'a', gender: 'male' }, { name: 'b', gender: 'female' }])).toEqual([]);
    expect(normalizeEligibility({ gender: 'x', classes: ['B1', 'B1', ' '], minAge: -3 })).toEqual({ gender: 'any', classes: ['B1'], minAge: 0, maxAge: 0, note: '' });
  });
});

// ===== 마법사 =====

describe('withInitialDivisions (tournament wizard)', () => {
  it('copies the format into every division with unique stage IDs (flow refs remapped)', () => {
    const doc = legacyTournament();
    const out = withInitialDivisions(doc, [{ name: '남자 개인전' }, { name: '여자 개인전', eligibility: { gender: 'female' } }, { name: ' ' }], 5000);
    expect(out.stages).toBeUndefined();
    expect(out.rules).toEqual(doc.rules);
    const ds = listDivisions(out);
    expect(ds.map(d => d.name)).toEqual(['남자 개인전', '여자 개인전']);
    expect(ds[0].stageIds).toEqual(['q', 'ko']);
    const second = ds[1];
    expect(second.stageIds).toEqual([`${second.id}_q`, `${second.id}_ko`]);
    // 둘째 부의 토너먼트 자리 참조도 둘째 부의 예선을 가리킨다
    const ko = (divisionView(out, second.id).stages as Data[])[1];
    expect(JSON.stringify(ko)).toContain(`"stageId":"${second.id}_q"`);
    expect(JSON.stringify(ko)).not.toContain('"stageId":"q"');
    expect(withInitialDivisions(doc, [], 1)).toBe(doc);
  });
});

// ===== 부를 넘는 일정 =====

describe('shared schedule: one person across divisions', () => {
  // p1은 남자 개인(경기 i1)과 혼성 단체 팀 T1(경기 t1)에 모두 나간다. 단체 경기에는 팀원이 적혀 있지 않다.
  const tour: Data = {
    id: 't', type: 'individual',
    divisions: {
      men: { name: '남자 개인', order: 0, entries: { p1: true, p2: true } },
      mixed: { name: '혼성 단체', order: 1, kind: 'team', entries: { T1: true, T2: true }, rules: { schedule: { minRestMinutes: 60 } } },
    },
  };
  const teams = [{ id: 'T1', memberIds: ['p1', 'p3', 'p4'] }, { id: 'T2', memberIds: ['p5', 'p6', 'p7'] }];
  const members = teamMemberMap(teams);
  const i1 = { id: 'i1', divisionId: 'men', type: 'individual', player1Id: 'p1', player2Id: 'p2', scheduledDate: '2025-10-18', scheduledTime: '10:00', courtId: 'c1', status: 'pending' };
  const t1 = { id: 't1', divisionId: 'mixed', type: 'team', team1Id: 'T1', team2Id: 'T2', status: 'pending' };

  it('manual move: same time is blocked, short rest is warned (rest from the later match division rule)', () => {
    const same = manualScheduleIssues('t1', { date: '2025-10-18', time: '10:00', courtId: 'c2' }, [i1, t1], tour, 30, members);
    expect(same.some(i => i.kind === 'same_time' && i.participantId === 'p1')).toBe(true);
    // 10:30 끝 → 11:00 시작 = 30분 휴식 < 혼성 단체 규칙 60분
    const rest = manualScheduleIssues('t1', { date: '2025-10-18', time: '11:00', courtId: 'c2' }, [i1, t1], tour, 30, members);
    expect(rest.some(i => i.kind === 'rest')).toBe(true);
    // 팀 명단 없이는 같은 사람인 줄 모른다 (부를 넘는 검사가 명단에 달려 있음을 고정)
    expect(manualScheduleIssues('t1', { date: '2025-10-18', time: '10:00', courtId: 'c2' }, [i1, t1], tour, 30)).toEqual([]);
    expect(manualScheduleIssues('t1', { date: '2025-10-18', time: '12:00', courtId: 'c2' }, [i1, t1], tour, 30, members)).toEqual([]);
  });

  it('auto allocation keeps the player rest across divisions and shares courts', () => {
    const raw = (m: Data) => m as Data & { id: string };
    const fixed = toFixedMatches([i1, t1].map(raw), new Set(['t1']), members);
    const alloc = allocateMatches([toAllocMatch(raw(t1), tour, null, members)], [{ id: 'c1', name: '1코트' }, { id: 'c2', name: '2코트' }], {
      dayStart: 600, dayEnd: 1080, nextDayStartMin: 600, breakStart: -1, breakEnd: -1, matchDuration: 30, scheduleDates: [], effectiveStartDate: '2025-10-18',
    }, fixed);
    expect(alloc.slots).toHaveLength(1);
    // i1 10:00~10:30 + 혼성 단체 휴식 60분 → 11:30 이후
    const [h, mm] = String(alloc.slots[0].scheduledTime).split(':').map(Number);
    expect(h * 60 + mm).toBeGreaterThanOrEqual(690);
  });

  it('respectFixedCourts keeps another division’s court busy when scheduling one division only', () => {
    const other = { id: 'w1', divisionId: 'mixed', type: 'team', team1Id: 'X1', team2Id: 'X2', scheduledDate: '2025-10-18', scheduledTime: '10:00', courtId: 'c1', status: 'pending' };
    const target = { id: 'm2', divisionId: 'men', type: 'individual', player1Id: 'p8', player2Id: 'p9', status: 'pending' };
    const raw = (m: Data) => m as Data & { id: string };
    const settings = { dayStart: 600, dayEnd: 1080, nextDayStartMin: 600, breakStart: -1, breakEnd: -1, matchDuration: 30, scheduleDates: [], effectiveStartDate: '2025-10-18' };
    const fixed = toFixedMatches([other, target].map(raw), new Set(['m2']));
    const shared = allocateMatches([toAllocMatch(raw(target), tour)], [{ id: 'c1', name: '1코트' }], { ...settings, respectFixedCourts: true }, fixed);
    expect(shared.slots[0].scheduledTime).toBe('10:30');
  });

  it('respectFixedCourts only blocks the busy interval: earlier gaps and earlier days stay usable', () => {
    const raw = (m: Data) => m as Data & { id: string };
    const settings = { dayStart: 600, dayEnd: 1080, nextDayStartMin: 600, breakStart: -1, breakEnd: -1, matchDuration: 30, scheduleDates: ['2025-10-18', '2025-10-19'], effectiveStartDate: '2025-10-18' };
    // 다른 부: 둘째 날 17:00, 첫째 날 10:30 (1코트)
    const late = { id: 'w9', divisionId: 'mixed', type: 'team', team1Id: 'X1', team2Id: 'X2', scheduledDate: '2025-10-19', scheduledTime: '17:00', courtId: 'c1', status: 'pending' };
    const mid = { id: 'w8', divisionId: 'mixed', type: 'team', team1Id: 'X3', team2Id: 'X4', scheduledDate: '2025-10-18', scheduledTime: '10:30', courtId: 'c1', status: 'pending' };
    const a = { id: 'a', divisionId: 'men', type: 'individual', player1Id: 'p1', player2Id: 'p2', status: 'pending' };
    const b = { id: 'b', divisionId: 'men', type: 'individual', player1Id: 'p3', player2Id: 'p4', status: 'pending' };
    const fixed = toFixedMatches([late, mid, a, b].map(raw), new Set(['a', 'b']));
    const r = allocateMatches([a, b].map(m => toAllocMatch(raw(m), tour)), [{ id: 'c1', name: '1코트' }], { ...settings, respectFixedCourts: true }, fixed);
    expect(r.skippedCount).toBe(0);
    expect(r.slots.map(x => [x.scheduledDate, x.scheduledTime])).toEqual([['2025-10-18', '10:00'], ['2025-10-18', '11:00']]);
  });
});

// ===== KBSA 제45회 전국체전형: 한 대회에 세 부 =====

describe('KBSA fixture: 제45회 전국장애인체육대회 쇼다운 — 남자 개인·여자 개인·혼성 단체 (one tournament)', () => {
  const menGroups = [
    { id: 'mA', name: 'A조', memberIds: ['m1', 'm4', 'm5', 'm8'] },
    { id: 'mB', name: 'B조', memberIds: ['m2', 'm3', 'm6', 'm7'] },
  ];
  const womenGroup = [{ id: 'wL', name: '풀리그', memberIds: ['w1', 'w2', 'w3', 'w4', 'w5'] }];
  const teamGroup = [{ id: 'tL', name: '풀리그', memberIds: ['t1', 't2', 't3', 't4'] }];
  const stored = (s: FlowStage, groups: Array<{ id: string; name: string; memberIds: string[] }>, team = false) => ({
    ...flowStageToStored(s), groups: groups.map(g => ({ id: g.id, name: g.name, ...(team ? { teamIds: g.memberIds } : { playerIds: g.memberIds }), stageId: s.id })),
  });
  const menKo: FlowStage = {
    id: 'm_ko', name: '남자 본선', order: 1, type: '', groups: [],
    flow: { generator: 'knockout', slots: [rank('m_q', 'mA', 1), rank('m_q', 'mB', 2), rank('m_q', 'mB', 1), rank('m_q', 'mA', 2)], thirdPlace: true, places: { from: 1, to: 4 } },
  };
  const tour: Data = {
    id: 't', name: '제45회 전국장애인체육대회', type: 'individual', date: '2025-10-18',
    rules: { tiebreak: { unresolved: 'lot', lotSeed: 'kbsa45' } },
    divisions: {
      men: { name: '남자 개인전', kind: 'individual', order: 0, eligibility: { gender: 'male' }, entries: Object.fromEntries(menGroups.flatMap(g => g.memberIds).map(id => [id, true])), stages: [stored({ ...rrQual('m_q', menGroups), name: '남자 예선' }, menGroups), flowStageToStored(menKo)] },
      women: {
        name: '여자 개인전', kind: 'individual', order: 1, eligibility: { gender: 'female' }, entries: Object.fromEntries(womenGroup[0].memberIds.map(id => [id, true])),
        rules: { scoring: { individual: { setsToWin: 3, maxSets: 5 } } },
        stages: [stored({ ...rrQual('w_rr', womenGroup), name: '여자 풀리그', flow: { generator: 'round_robin', places: { from: 1, to: 5 } } }, womenGroup)],
      },
      mixed: {
        name: '혼성 단체전', kind: 'team', order: 2, eligibility: { gender: 'any' }, entries: Object.fromEntries(teamGroup[0].memberIds.map(id => [id, true])),
        stages: [stored({ ...rrQual('x_rr', teamGroup), name: '단체 풀리그', flow: { generator: 'round_robin', places: { from: 1, to: 4 } } }, teamGroup, true)],
      },
    },
  };

  it('each division runs its own format, rules and final ranking; generated matches carry divisionId', () => {
    let ms: M[] = [
      ...qualMatches('m_q', menGroups, 'individual', 'men'),
      ...qualMatches('w_rr', womenGroup, 'individual', 'women'),
      ...qualMatches('x_rr', teamGroup, 'team', 'mixed'),
    ];
    for (const did of ['men', 'women', 'mixed']) ms = runDivision(tour, did, ms);

    // 남자: 조별 → 4강(+3/4위전) 생성, 새 경기에 부가 적혔다
    const menKoMatches = ms.filter(m => String(m.stageId).startsWith('m_ko'));
    expect(menKoMatches.length).toBe(4);
    expect(menKoMatches.every(m => m.divisionId === 'men')).toBe(true);
    // 부마다 다른 형식·규칙
    expect(resolveMatchScoring(ms.find(m => m.divisionId === 'women')!, tour)).toMatchObject({ winScore: 11, setsToWin: 3 });
    expect(resolveMatchScoring(ms.find(m => m.divisionId === 'men')!, tour)).toMatchObject({ winScore: 11, setsToWin: 2 });
    expect(resolveMatchScoring(ms.find(m => m.divisionId === 'mixed')!, tour)).toMatchObject({ winScore: 31, setsToWin: 1 });
    expect(divisionView(tour, 'mixed').type).toBe('team');

    const ranking = (did: string) => finalRankingFor(matchesOfDivision(tour, ms, did), divisionView(tour, did)).placements.map(p => [p.place, p.id]);
    // 1~4위 = 대진, 5~8위 = 예선 기록 (전원 고유 순위). 남자부 순위에는 남자부 선수만.
    expect(ranking('men').slice(0, 4)).toEqual([[1, 'm1'], [2, 'm2'], [3, 'm3'], [4, 'm4']]);
    expect(ranking('men').map(x => x[1]).sort()).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8']);
    expect(ranking('women')).toEqual([[1, 'w1'], [2, 'w2'], [3, 'w3'], [4, 'w4'], [5, 'w5']]);
    expect(ranking('mixed')).toEqual([[1, 't1'], [2, 't2'], [3, 't3'], [4, 't4']]);

    // 순위표도 부마다 따로 (다른 부 참가자가 섞이지 않는다)
    const womenView = divisionView(tour, 'women');
    const rows = aggregateStandings(normalizeResults(matchesOfDivision(tour, ms, 'women'), resultContextFor(womenView)), resolveCompetitionRules(womenView));
    const ids = [...rows.keys()];
    expect(ids.sort()).toEqual(['w1', 'w2', 'w3', 'w4', 'w5']);
  });

  it('a result in one division never generates matches in another (advancement scoped by division)', () => {
    const men = qualMatches('m_q', menGroups, 'individual', 'men');
    const all = playAll(men, divisionView(tour, 'men'));
    // 여자부 보기로 풀면 남자 결과는 보이지 않아 아무것도 만들지 않는다
    const { plans } = planReadyFlowGenerations('t', divisionView(tour, 'women'), matchesOfDivision(tour, all, 'women'), { makeKey, now: 1 });
    expect(plans.flatMap(p => p.matches).filter(x => String(x.match.stageId).startsWith('m_'))).toEqual([]);
    const menPlans = planReadyFlowGenerations('t', divisionView(tour, 'men'), matchesOfDivision(tour, all, 'men'), { makeKey, now: 1 }).plans;
    expect(menPlans.flatMap(p => p.matches).every(x => x.match.divisionId === 'men')).toBe(true);
    expect(menPlans.flatMap(p => p.matches).length).toBeGreaterThan(0);
  });
});
