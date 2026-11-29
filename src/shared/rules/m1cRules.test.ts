/**
 * M1c: 승점 체계 · 동률 기준 확장(상대 전적 위치 자유, 동률자끼리 계산, 재시작/계속, 나이·관리자 결정) ·
 * 시간 종료 모드 · 기권/실격 · 경기별 점수 규칙 · 조 불참(DNP).
 * 실제 대회 규정(IBSA Guidelines 2024, EC 2020, SVD, Bologna 2025, KBSA 제45회, 2021 WILL-CUP, 리그컵, 서울시장배)을 픽스처로 쓴다.
 */
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_INDIVIDUAL_SCORING,
  DEFAULT_TEAM_SCORING,
  DEFAULT_COMPETITION_RULES,
  POINTS_PRESETS,
  TIEBREAK_PRESETS,
  matchScoringTargetsOf,
  matchStandingsPoints,
  matchWinnerByRules,
  resolveCompetitionRules,
  resolveMatchScoring,
  setWinsByRules,
  type CompetitionRulesInput,
  type ScoringRuleSet,
  type TiebreakCriterion,
} from './competitionRules';
import { resultContextFor, type MatchLike } from './standings';
import { rankMatches } from './qualification';
import { ageOrderSuggestion } from './tiebreak';
import {
  applyFinishedSetTimeUp,
  applyGoldenPoint,
  clockForNextSet,
  clockForUndoneSet,
  decideTimeExpiry,
  expireClock,
  isScoringBlockedByClock,
  newClock,
  startClock,
  type TimedSet,
} from './timeLimit';
import { buildDisqualificationSets, buildRetirementSets, disqualificationMatchFlags, retirementMatchFlags } from './walkover';
import { dnpMatchUpdates, type DnpMatchLike } from './dnp';

type Sets = Array<[number, number]>;
const m = (a: string, b: string, winner: string | null, sets: Sets, extra: Partial<MatchLike> = {}): MatchLike => ({
  status: 'completed', type: 'individual', groupId: 'A', player1Id: a, player2Id: b, player1Name: a, player2Name: b, winnerId: winner,
  sets: sets.map(([p1, p2]) => ({ player1Score: p1, player2Score: p2 })), ...extra,
});
const W = (a: string, b: string, extra: Partial<MatchLike> = {}) => m(a, b, a, [[11, 5], [11, 5]], extra);
const ctxOf = (rules: CompetitionRulesInput, extra: Record<string, unknown> = {}) => resultContextFor({ type: 'individual', rules, ...extra } as never);
const order = (r: ReturnType<typeof rankMatches>) => r.ranked.map(x => x.row.id);
const pts = (r: ReturnType<typeof rankMatches>) => Object.fromEntries(r.ranked.map(x => [x.row.id, x.row.points]));
const tb = (criteria: TiebreakCriterion[], restart = true, extra: Record<string, unknown> = {}): CompetitionRulesInput => ({
  tiebreak: { criteria, headToHeadMode: restart ? 'recursive' : 'single_pass', ...extra },
});
const preset = (id: keyof typeof TIEBREAK_PRESETS, extra: Record<string, unknown> = {}): CompetitionRulesInput => {
  const p = TIEBREAK_PRESETS[id];
  return tb(p.criteria, p.restart, { ...(p.unresolved ? { unresolved: p.unresolved } : {}), ...extra });
};

// ===== 1. 승점 체계 =====

describe('points systems', () => {
  it('default win/loss 1/0 is unchanged', () => {
    const r = rankMatches([W('a', 'b')], ctxOf({}));
    expect(pts(r)).toEqual({ a: 1, b: 0 });
  });

  it('3/1/0 preset', () => {
    const r = rankMatches([W('a', 'b'), W('b', 'c')], ctxOf({ standingsPoints: POINTS_PRESETS.three_one_zero }));
    expect(pts(r)).toEqual({ a: 3, b: 3, c: 0 });
  });

  it('EC 2008 4/3/1/0 by set score (2:0 4, 2:1 3, 1:2 1, 0:2 0)', () => {
    const ms = [
      m('a', 'b', 'a', [[11, 5], [11, 5]]),             // a 2:0 → 4, b 0
      m('a', 'c', 'a', [[11, 5], [5, 11], [11, 5]]),    // a 2:1 → 3, c 1
      m('b', 'c', 'b', [[11, 9], [9, 11], [11, 9]]),    // b 2:1 → 3, c 1
    ];
    const r = rankMatches(ms, ctxOf({ standingsPoints: POINTS_PRESETS.ec2008 }));
    expect(pts(r)).toEqual({ a: 7, b: 3, c: 2 });
    expect(order(r)).toEqual(['a', 'b', 'c']);
  });

  it('team league 3/2/1/0 on best of 5 (3:0·3:1 = 3, 3:2 = 2, 2:3 = 1, 1:3·0:3 = 0)', () => {
    const ms = [
      m('a', 'b', 'a', [[11, 5], [11, 5], [11, 5]]),                       // 3:0
      m('c', 'a', 'c', [[11, 5], [5, 11], [11, 5], [5, 11], [11, 5]]),     // c 3:2, a 2:3
      m('b', 'c', 'b', [[11, 5], [5, 11], [11, 5], [11, 5]]),              // b 3:1, c 1:3
    ];
    const r = rankMatches(ms, ctxOf({ scoring: { individual: { setsToWin: 3, maxSets: 5 } }, standingsPoints: POINTS_PRESETS.team_league }));
    expect(pts(r)).toEqual({ a: 3 + 1, b: 0 + 3, c: 2 + 0 });
  });

  it('per set won (1 Satz = 1 Punkt)', () => {
    const r = rankMatches([m('a', 'b', 'a', [[11, 5], [5, 11], [11, 5]])], ctxOf({ standingsPoints: POINTS_PRESETS.per_set }));
    expect(pts(r)).toEqual({ a: 2, b: 1 });
  });

  it('explicit set-score table overrides the decider values', () => {
    const sp = { ...POINTS_PRESETS.ec2008, bySetScore: { '2-1': 2 } };
    const r = rankMatches([m('a', 'b', 'a', [[11, 5], [5, 11], [11, 5]])], ctxOf({ standingsPoints: sp }));
    expect(pts(r)).toEqual({ a: 2, b: 1 });
    // 잘못된 키는 버린다
    expect(resolveCompetitionRules({ rules: { standingsPoints: { bySetScore: { 'x': 3, '2-0': 5 } } } }).standingsPoints.bySetScore).toEqual({ '2-0': 5 });
  });

  it('walkover / forfeit points (forfeit loser -1), double forfeit both 0 by default', () => {
    const ms = [
      m('a', 'b', 'a', [[11, 0], [11, 0]], { walkover: true }),
      m('c', 'd', null, [], { doubleForfeit: true }),
    ];
    const r = rankMatches(ms, ctxOf({ standingsPoints: { ...POINTS_PRESETS.ec2008, forfeitLoss: -1 } }));
    expect(pts(r)).toEqual({ a: 4, b: -1, c: 0, d: 0 });
    const r2 = rankMatches(ms, ctxOf({ standingsPoints: { doubleForfeit: -1 } }));
    expect(pts(r2)).toMatchObject({ c: -1, d: -1 });
  });

  it('matchStandingsPoints: one-set matches have no decider; 5-set 3:2 is a decider', () => {
    const sp = resolveCompetitionRules({ rules: { standingsPoints: POINTS_PRESETS.ec2008 } }).standingsPoints;
    expect(matchStandingsPoints(sp, 'win', 1, 0, 1)).toBe(4);
    expect(matchStandingsPoints(sp, 'win', 3, 2, 3)).toBe(3);
    expect(matchStandingsPoints(sp, 'loss', 2, 3, 3)).toBe(1);
    expect(matchStandingsPoints(sp, 'loss', 1, 3, 3)).toBe(0);
  });
});

// ===== 2. 동률 기준 =====

/**
 * a·b 2승, c·d 1승. b가 a를 이겼다(상대 전적). a의 세트 득실이 더 좋다(+3 대 +1).
 * d가 c를 이겼고 세트 득실도 d가 좋다.
 */
const abTie = [
  m('a', 'b', 'b', [[11, 9], [9, 11], [9, 11]]),
  m('a', 'c', 'a', [[11, 0], [11, 0]]),
  m('a', 'd', 'a', [[11, 0], [11, 0]]),
  m('b', 'c', 'c', [[11, 9], [9, 11], [9, 11]]),
  m('b', 'd', 'b', [[11, 9], [9, 11], [11, 9]]),
  m('c', 'd', 'd', [[5, 11], [5, 11]]),
];

describe('tiebreak criteria', () => {
  it('head-to-head can be first (IBSA) or last (KBSA 제45회: 승점 → 세트 득실 → 골 득실 → 승자승)', () => {
    expect(order(rankMatches(abTie, ctxOf(preset('ibsa_round_robin'))))).toEqual(['b', 'a', 'd', 'c']);
    const kbsa = rankMatches(abTie, ctxOf(preset('kbsa')));
    expect(order(kbsa)).toEqual(['a', 'b', 'd', 'c']);
    expect(kbsa.ranked[0].decidedBy).toBe('set_difference');
  });

  it('KBSA: when sets and points are level, the head-to-head at the end decides', () => {
    // a·b 2승, 세트 +2·점수 +4로 같다. a가 b를 이겼다.
    const ms = [
      m('a', 'b', 'a', [[11, 9], [11, 9]]),
      m('a', 'c', 'a', [[11, 9], [11, 9]]),
      m('d', 'a', 'd', [[11, 9], [11, 9]]),
      m('b', 'c', 'b', [[11, 9], [11, 9]]),
      m('b', 'd', 'b', [[11, 9], [11, 9]]),
      m('c', 'd', 'c', [[11, 9], [11, 9]]),
    ];
    const r = rankMatches(ms, ctxOf(preset('kbsa')));
    expect(order(r).slice(0, 2)).toEqual(['a', 'b']);
    expect(r.ranked[0].decidedBy).toBe('h2h_wins');
  });

  it('h2h criteria count only the matches among the tied players', () => {
    // 전체 승수는 a·b가 같지만 둘끼리는 b 1승 → h2h_wins는 b, wins(전체)는 못 가른다
    const r = rankMatches(abTie, ctxOf(tb(['points', 'wins', 'h2h_wins'])));
    expect(order(r).slice(0, 2)).toEqual(['b', 'a']);
    expect(r.ranked[0].decidedBy).toBe('h2h_wins');
    // 동률자끼리 세트 득실: b +1 (2:1), 동률자끼리 점수: a 29 대 b 31
    expect(order(rankMatches(abTie, ctxOf(tb(['points', 'h2h_set_difference']))))).toEqual(['b', 'a', 'd', 'c']);
    expect(order(rankMatches(abTie, ctxOf(tb(['points', 'h2h_point_difference']))))).toEqual(['b', 'a', 'd', 'c']);
    expect(order(rankMatches(abTie, ctxOf(tb(['points', 'h2h_set_ratio']))))).toEqual(['b', 'a', 'd', 'c']);
    expect(order(rankMatches(abTie, ctxOf(tb(['points', 'h2h_point_ratio']))))).toEqual(['b', 'a', 'd', 'c']);
  });

  /** a>b, b>c, c>a 순환. 세트 득실 a +3, b·c +1. 점수 득실 c가 b보다 좋다. */
  const circular = [
    m('a', 'b', 'a', [[11, 5], [11, 5]]),
    m('b', 'c', 'b', [[11, 9], [9, 11], [11, 9]]),
    m('c', 'a', 'c', [[11, 9], [9, 11], [11, 9]]),
    m('a', 'd', 'a', [[11, 5], [11, 5]]),
    m('b', 'd', 'b', [[11, 0], [11, 0]]),
    m('c', 'd', 'c', [[11, 0], [5, 11], [11, 0]]),
  ];
  it('3-way tie → 2 remain: restart from the top (IBSA) vs continue down the list', () => {
    const criteria: TiebreakCriterion[] = ['points', 'h2h_wins', 'set_difference', 'point_difference'];
    const restart = rankMatches(circular, ctxOf(tb(criteria, true)));
    expect(order(restart)).toEqual(['a', 'b', 'c', 'd']);
    expect(restart.ranked[1].decidedBy).toBe('h2h_wins'); // b·c끼리 다시: b가 c를 이겼다
    const cont = rankMatches(circular, ctxOf(tb(criteria, false)));
    expect(order(cont)).toEqual(['a', 'c', 'b', 'd']);
    expect(cont.ranked[1].decidedBy).toBe('point_difference');
  });

  it('win rate (WILL-CUP 2021) is fair when match counts differ', () => {
    // a 2승 1패(3경기), b 2승 0패(2경기, e와의 경기는 아직)
    const ms = [W('a', 'c'), W('a', 'd'), W('e', 'a'), W('c', 'e'), W('b', 'c'), W('b', 'd'), { ...m('b', 'e', null, []), status: 'pending' }];
    const r = rankMatches(ms, ctxOf(preset('willcup2021')));
    expect(order(r).slice(0, 2)).toEqual(['b', 'a']);
    expect(r.ranked[0].decidedBy).toBe('win_rate');
    // 승점 기준이면 둘 다 2점 → 못 가르고 다음 기준(세트 득실: b +4, a +2)
    expect(rankMatches(ms, ctxOf(tb(['points']))).unresolved.length).toBeGreaterThan(0);
  });

  it('total points scored and fewest points conceded', () => {
    // a·b 1승 1패, 세트 득실 같음. a는 많이 넣고 많이 잃었고, b는 적게 넣고 적게 잃었다.
    const ms = [m('a', 'c', 'a', [[15, 13], [15, 13]]), m('d', 'a', 'd', [[11, 9], [11, 9]]), m('b', 'c', 'b', [[11, 3], [11, 3]]), m('d', 'b', 'd', [[11, 0], [11, 0]]), W('d', 'c')];
    const scored = rankMatches(ms, ctxOf(tb(['points', 'points_scored'])));
    expect(order(scored).slice(1, 3)).toEqual(['a', 'b']);
    expect(scored.ranked[1].decidedBy).toBe('points_scored');
    const conceded = rankMatches(ms, ctxOf(tb(['points', 'points_conceded'])));
    expect(order(conceded).slice(1, 3)).toEqual(['b', 'a']);
    expect(conceded.ranked[1].decidedBy).toBe('points_conceded');
  });

  // 완전 대칭 3자 순환 (상대 전적·세트·점수·득점 모두 같다) + d 전패
  const symmetric = (vsD: Record<'a' | 'b' | 'c', Sets>) => [
    m('a', 'b', 'a', [[11, 5], [11, 5]]),
    m('b', 'c', 'b', [[11, 5], [11, 5]]),
    m('c', 'a', 'c', [[11, 5], [11, 5]]),
    m('a', 'd', 'a', vsD.a), m('b', 'd', 'b', vsD.b), m('c', 'd', 'c', vsD.c),
  ];
  const flat: Record<'a' | 'b' | 'c', Sets> = { a: [[11, 0], [11, 0]], b: [[11, 0], [11, 0]], c: [[11, 0], [11, 0]] };

  it('Bologna 2025: total points → age (younger first); age needs the private birth year', () => {
    const ms = symmetric(flat);
    const years: Record<string, number> = { a: 1980, b: 2001, c: 1995, d: 1970 };
    const withAge = rankMatches(ms, { ...ctxOf(preset('bologna')), birthYearOf: id => years[id] });
    expect(order(withAge)).toEqual(['b', 'c', 'a', 'd']);
    expect(withAge.ranked[0].decidedBy).toBe('age_younger');
    const older = rankMatches(ms, { ...ctxOf(tb(['points', 'age_older'])), birthYearOf: id => years[id] });
    expect(order(older)).toEqual(['a', 'c', 'b', 'd']);
    // 관전 화면·서버(출생 연도 없음): 나이 기준에서 멈추고 미해결(awaiting)
    const spectator = rankMatches(ms, ctxOf(preset('bologna')));
    expect(spectator.unresolved).toEqual([{ ids: ['a', 'b', 'c'], fromRank: 1, toRank: 3, scope: '', awaiting: 'age_younger' }]);
    // 관리자가 나이순을 결정으로 기록하면 모두 그 순서를 쓴다
    const decided = rankMatches(ms, ctxOf({ ...preset('bologna'), tiebreakDecisions: { k: { ids: ['b', 'c', 'a'] } } }));
    expect(order(decided)).toEqual(['b', 'c', 'a', 'd']);
    expect(decided.ranked[0].decidedBy).toBe('admin_decision');
  });

  it('ageOrderSuggestion (admin tie panel): younger/older order, missing and same birth years', () => {
    const years: Record<string, number | undefined> = { a: 1980, b: 2001, c: 1995, d: 1995, e: undefined };
    const yearOf = (id: string) => years[id];
    // 모두 알고 서로 다름 → 그대로 확정 가능
    expect(ageOrderSuggestion(['a', 'b', 'c'], 'age_younger', yearOf)).toEqual({ order: ['b', 'c', 'a'], complete: true, missing: [] });
    expect(ageOrderSuggestion(['a', 'b', 'c'], 'age_older', yearOf)).toEqual({ order: ['a', 'c', 'b'], complete: true, missing: [] });
    // 출생 연도 없는 선수는 맨 뒤, missing에 들어가고 확정 불가
    expect(ageOrderSuggestion(['e', 'a', 'b'], 'age_younger', yearOf)).toEqual({ order: ['b', 'a', 'e'], complete: false, missing: ['e'] });
    expect(ageOrderSuggestion(['e', 'a', 'b'], 'age_older', yearOf)).toEqual({ order: ['a', 'b', 'e'], complete: false, missing: ['e'] });
    // 같은 출생 연도 → 확정 불가, missing은 비어 있음
    const same = ageOrderSuggestion(['c', 'd', 'a'], 'age_younger', yearOf);
    expect(same.complete).toBe(false);
    expect(same.missing).toEqual([]);
    expect(same.order[2]).toBe('a');
    // rankMatches(birthYearOf)와 같은 순서 (Bologna 픽스처)
    const ms = symmetric(flat);
    const bYears: Record<string, number> = { a: 1980, b: 2001, c: 1995, d: 1970 };
    const ranked = rankMatches(ms, { ...ctxOf(preset('bologna')), birthYearOf: id => bYears[id] });
    expect(ageOrderSuggestion(['a', 'b', 'c'], 'age_younger', id => bYears[id]).order).toEqual(order(ranked).slice(0, 3));
  });

  it('IBSA round robin uses the whole-group point difference before the lot; IBSA multi-stage goes straight to the lot', () => {
    const ms = symmetric({ a: [[11, 0], [11, 0]], b: [[11, 5], [11, 5]], c: [[11, 9], [11, 9]] });
    const rr = rankMatches(ms, ctxOf(preset('ibsa_round_robin', { lotSeed: 's1' })));
    expect(order(rr)).toEqual(['a', 'b', 'c', 'd']);
    expect(rr.ranked[0].decidedBy).toBe('point_difference');
    const multi = rankMatches(ms, ctxOf(preset('ibsa_multi_stage', { lotSeed: 's1' })));
    expect(multi.ranked.slice(0, 3).every(x => x.decidedBy === 'lot')).toBe(true);
    expect(new Set(order(multi).slice(0, 3))).toEqual(new Set(['a', 'b', 'c']));
    // 추첨 seed가 없으면 추첨하지 않고 미해결
    expect(rankMatches(ms, ctxOf(preset('ibsa_multi_stage'))).unresolved[0].ids.sort()).toEqual(['a', 'b', 'c']);
  });

  it('EC 2020 and German SVD: whole-group set difference after the head-to-head criteria, then restart for the remaining pair', () => {
    // 세트: a는 d에게 2:0, b·c는 2:1 → 전체 세트 득실 a +2, b·c +1 → a, 그다음 b·c끼리 다시 → b가 c를 이겼다
    const ms = symmetric({ a: [[11, 0], [11, 0]], b: [[11, 0], [0, 11], [11, 0]], c: [[11, 0], [0, 11], [11, 0]] });
    for (const id of ['ec2020', 'svd'] as const) {
      const r = rankMatches(ms, ctxOf(preset(id)));
      expect(order(r)).toEqual(['a', 'b', 'c', 'd']);
      expect(r.ranked[0].decidedBy).toBe('set_difference');
      expect(r.ranked[1].decidedBy).toBe('h2h_wins');
    }
  });

  it('admin decision as a criterion stops before the lot until a decision is recorded', () => {
    const ms = [W('z', 'y'), W('y', 'z')];
    const rules = tb(['points', 'admin_decision', 'lot'], true, { lotSeed: 'seed' });
    const open = rankMatches(ms, ctxOf(rules), 'A');
    expect(open.unresolved).toEqual([{ ids: ['z', 'y'], fromRank: 1, toRank: 2, scope: 'A', awaiting: 'admin_decision' }]);
    const decided = rankMatches(ms, ctxOf({ ...rules, tiebreakDecisions: { k: { ids: ['y', 'z'], scope: 'A' } } }), 'A');
    expect(order(decided)).toEqual(['y', 'z']);
    // 관리자 결정 기준이 없으면 추첨
    expect(rankMatches(ms, ctxOf(tb(['points', 'lot'], true, { lotSeed: 'seed' })), 'A').ranked[0].decidedBy).toBe('lot');
  });

  it('every listed criterion is accepted by the resolver and unknown ones are dropped', () => {
    const all = TIEBREAK_PRESETS.ibsa_round_robin.criteria;
    expect(resolveCompetitionRules({ rules: { tiebreak: { criteria: [...all, 'nope'] } } }).tiebreak.criteria).toEqual(all);
  });
});

// ===== 3. 시간 종료 모드 =====

const set = (p1: number, p2: number, extra: Partial<TimedSet> = {}): TimedSet => ({ player1Score: p1, player2Score: p2, ...extra });
const R = DEFAULT_INDIVIDUAL_SCORING;
const withMode = (mode: ScoringRuleSet['timeExpiryMode'], base: ScoringRuleSet = R): ScoringRuleSet => ({ ...base, timeLimitSeconds: 1500, timeLimitUnit: 'per_match', timeExpiryMode: mode });
const expiredClock = (finishing = false) => expireClock(startClock(newClock({ limitMs: 1_500_000, unit: 'per_match' }), { autoPause: null, inProgress: true }, 0), 1_500_000, false, finishing);

describe('time expiry modes (per match)', () => {
  it('finish_set (서울시장배): the current set is played to the end; equal sets → next set is golden goal', () => {
    const rules = withMode('finish_set');
    expect(decideTimeExpiry([set(11, 5), set(3, 7)], 1, rules, 'per_match')).toEqual({ kind: 'finish_set' });
    // 끝까지 하는 동안 점수를 넣을 수 있다
    const clock = expiredClock(true);
    expect(clock.finishingSet).toBe(true);
    expect(isScoringBlockedByClock(clock)).toBe(false);
    expect(isScoringBlockedByClock(expiredClock(false))).toBe(true);
    // 2세트가 8:11로 끝남 → 1:1 → 경기는 계속, 다음 세트는 동전 던지기부터 골든골
    const done = applyFinishedSetTimeUp(clock, [set(11, 5), set(8, 11)], 1, rules);
    expect(done[1].matchTimeUp).toBeUndefined();
    expect(matchWinnerByRules(done, rules)).toBeNull();
    const next = clockForNextSet(clock, 2, 1_600_000);
    expect(next).toMatchObject({ setIndex: 2, goldenGoal: 'coin_toss', expired: true, goldenFromFinish: true });
    expect(next.finishingSet).toBeUndefined();
    const golden = applyGoldenPoint([...done, set(0, 0)], 2, { actionType: 'goal', scorer: 2, points: 2, toOpponent: false }, { goldenGoalMode: 'next_point', unit: 'per_match' }, rules);
    expect(golden.matchWinner).toBe(2);
    // 세트 전환을 되돌리면 다시 '끝까지 하는 중'
    expect(clockForUndoneSet(next, 1)).toMatchObject({ setIndex: 1, finishingSet: true });
  });

  it('finish_set: expiry in set 1 → after set 1 the set leader wins 1:0; in the deciding set the score at expiry decides', () => {
    const rules = withMode('finish_set');
    expect(decideTimeExpiry([set(4, 2)], 0, rules, 'per_match')).toEqual({ kind: 'finish_set' });
    const done = applyFinishedSetTimeUp(expiredClock(true), [set(11, 7)], 0, rules);
    expect(done[0].matchTimeUp).toBe(true);
    expect(matchWinnerByRules(done, rules)).toBe(1);
    expect(setWinsByRules(done, rules)).toEqual({ player1: 1, player2: 0 });
    const deciding = decideTimeExpiry([set(11, 5), set(5, 11), set(6, 4)], 2, rules, 'per_match');
    expect(deciding).toMatchObject({ kind: 'decided', setWinner: 1, matchWinner: 1 });
    expect(decideTimeExpiry([set(11, 5), set(5, 11), set(6, 6)], 2, rules, 'per_match')).toEqual({ kind: 'golden_goal' });
  });

  it('completed_sets (2020 WILL-CUP): only finished sets count; set-1 winner wins 1:0 even when behind in set 2', () => {
    const rules = withMode('completed_sets');
    const out = decideTimeExpiry([set(5, 11), set(7, 3)], 1, rules, 'per_match');
    expect(out).toMatchObject({ kind: 'decided', setWinner: null, matchWinner: 2 });
    if (out.kind !== 'decided') throw new Error('x');
    expect(out.sets[1].decidedBy).toBeUndefined();
    expect(matchWinnerByRules(out.sets, rules)).toBe(2);
    expect(setWinsByRules(out.sets, rules)).toEqual({ player1: 0, player2: 1 });
    // 1:1이면 진행 중 세트를 앞선 쪽, 동점이면 골든골
    expect(decideTimeExpiry([set(11, 5), set(5, 11), set(4, 6)], 2, rules, 'per_match')).toMatchObject({ kind: 'decided', setWinner: 2, matchWinner: 2 });
    expect(decideTimeExpiry([set(11, 5), set(5, 11), set(5, 5)], 2, rules, 'per_match')).toEqual({ kind: 'golden_goal' });
    // 1세트 중이면(0:0) 진행 중 세트를 앞선 쪽
    expect(decideTimeExpiry([set(6, 3)], 0, rules, 'per_match')).toMatchObject({ kind: 'decided', setWinner: 1, matchWinner: 1 });
  });

  it('set_then_golden (2019 WILL-CUP): the set leader takes the set; 1:1 → golden ball in the next set', () => {
    const rules = withMode('set_then_golden');
    const tied = decideTimeExpiry([set(11, 5), set(3, 7)], 1, rules, 'per_match');
    expect(tied).toMatchObject({ kind: 'decided', setWinner: 2, matchWinner: null, goldenNextSet: true });
    const next = clockForNextSet(expiredClock(false), 2, 1_600_000);
    expect(next.goldenGoal).toBe('coin_toss');
    expect(decideTimeExpiry([set(11, 5), set(7, 3)], 1, rules, 'per_match')).toMatchObject({ kind: 'decided', setWinner: 1, matchWinner: 1 });
    expect(decideTimeExpiry([set(7, 3)], 0, rules, 'per_match')).toMatchObject({ kind: 'decided', setWinner: 1, matchWinner: 1 });
    expect(decideTimeExpiry([set(11, 5), set(4, 4)], 1, rules, 'per_match')).toEqual({ kind: 'golden_goal' });
  });

  it('set_then_golden: a tied set at expiry is decided by golden goal; 1:1 → match continues with a golden-ball set', () => {
    const rules = withMode('set_then_golden');
    const cfg = { goldenGoalMode: 'next_point', unit: 'per_match' } as const;
    // P1이 1세트를 이기고 2세트 4:4에서 시간 종료 → 골든골을 P2가 얻음 → 세트 1:1, 경기는 계속
    const tiedSet = applyGoldenPoint([set(11, 5), set(4, 4)], 1, { actionType: 'goal', scorer: 2, points: 2, toOpponent: false }, cfg, rules);
    expect(tiedSet.decisive).toBe(true);
    expect(tiedSet.matchWinner).toBeNull();
    expect(tiedSet.sets[1]).toMatchObject({ decidedBy: 'golden_goal', decidedWinner: 2 });
    expect(tiedSet.sets[1].matchTimeUp).toBeUndefined();
    expect(setWinsByRules(tiedSet.sets, rules)).toEqual({ player1: 1, player2: 1 });
    // 다음 세트는 동전 던지기부터 골든볼, 그 골든골이 경기를 끝낸다
    expect(clockForNextSet(expiredClock(false), 2, 1_600_000).goldenGoal).toBe('coin_toss');
    const ball = applyGoldenPoint([...tiedSet.sets, set(0, 0)], 2, { actionType: 'goal', scorer: 1, points: 2, toOpponent: false }, cfg, rules);
    expect(ball.sets[2].matchTimeUp).toBe(true);
    expect(ball.matchWinner).toBe(1);
    // 세트 0:0(1세트)이 동점으로 끝나면 골든골이 세트를 정하고 1:0으로 경기가 끝난다
    const first = applyGoldenPoint([set(3, 3)], 0, { actionType: 'goal', scorer: 2, points: 2, toOpponent: false }, cfg, rules);
    expect(first.matchWinner).toBe(2);
    // 다른 모드(match_leader)는 그대로: 골든골이 경기를 끝낸다
    const leaderMode = applyGoldenPoint([set(11, 5), set(4, 4)], 1, { actionType: 'goal', scorer: 2, points: 2, toOpponent: false }, cfg, withMode('match_leader'));
    expect(leaderMode.sets[1].matchTimeUp).toBe(true);
    expect(leaderMode.matchWinner).toBe(2);
  });

  it('match_leader (default) is unchanged: 1:1 after taking the set → the set taker wins', () => {
    expect(decideTimeExpiry([set(11, 5), set(3, 7)], 1, withMode(undefined), 'per_match')).toMatchObject({ kind: 'decided', setWinner: 2, matchWinner: 2 });
  });

  it('time expiry mode is configurable per stage and round through the resolver', () => {
    const t = {
      type: 'individual',
      rules: { scoring: { individual: { timeLimitSeconds: 1500, timeExpiryMode: 'finish_set' } }, roundScoring: { fromRound: 4, individual: { timeExpiryMode: 'completed_sets' } } },
      stages: [{ id: 'q', type: 'qualifying', rules: { scoring: { individual: { timeExpiryMode: 'set_then_golden' } } } }, { id: 'f', type: 'finals' }],
    };
    expect(resolveMatchScoring({ type: 'individual', stageId: 'q' }, t).timeExpiryMode).toBe('set_then_golden');
    expect(resolveMatchScoring({ type: 'individual', stageId: 'f', roundLabel: '8강' }, t).timeExpiryMode).toBe('finish_set');
    expect(resolveMatchScoring({ type: 'individual', stageId: 'f', roundLabel: '4강' }, t).timeExpiryMode).toBe('completed_sets');
    // 잘못된 값·빈 값은 상위 값을 지운다(기본)
    expect(resolveCompetitionRules({ rules: { scoring: { individual: { timeExpiryMode: 'finish_set' } } }, stages: [{ id: 's', rules: { scoring: { individual: { timeExpiryMode: '' } } } }] }, 's').scoring.individual.timeExpiryMode).toBeUndefined();
  });
});

// ===== 4. 기권·실격 =====

describe('retirement and disqualification', () => {
  const rulesWith = (mode: 'keep_played' | 'keep_sets' | 'as_walkover' | 'as_recorded') => ({ ...DEFAULT_COMPETITION_RULES, retirement: { mode } });
  const scores = (s: Array<{ player1Score: number; player2Score: number }>) => s.map(x => `${x.player1Score}:${x.player2Score}`);

  it('keep_sets (리그컵): won set 1 then retired in set 2 → 1:2 loss; otherwise 0:2', () => {
    const a = buildRetirementSets([{ player1Score: 11, player2Score: 7 }, { player1Score: 5, player2Score: 3 }], 1, R, rulesWith('keep_sets'), 'b', 'a');
    expect(scores(a)).toEqual(['11:7', '0:11', '0:11']);
    expect(setWinsByRules(a, R)).toEqual({ player1: 1, player2: 2 });
    expect(scores(buildRetirementSets([{ player1Score: 5, player2Score: 3 }], 1, R, rulesWith('keep_sets'), 'b', 'a'))).toEqual(['0:11', '0:11']);
    // keep_played(IBSA)는 진행 중 세트의 기권 쪽 점수를 남긴다
    expect(scores(buildRetirementSets([{ player1Score: 11, player2Score: 7 }, { player1Score: 5, player2Score: 3 }], 1, R, rulesWith('keep_played'), 'b', 'a'))).toEqual(['11:7', '5:11', '0:11']);
  });

  it('team target score is used (31)', () => {
    expect(scores(buildRetirementSets([{ player1Score: 20, player2Score: 25 }], 1, DEFAULT_TEAM_SCORING, rulesWith('keep_sets'), 't2', 't1'))).toEqual(['0:31']);
    expect(scores(buildRetirementSets([{ player1Score: 20, player2Score: 25 }], 1, DEFAULT_TEAM_SCORING, rulesWith('keep_played'), 't2', 't1'))).toEqual(['20:31']);
    expect(scores(buildDisqualificationSets(DEFAULT_TEAM_SCORING, 2, 't2'))).toEqual(['0:31']);
  });

  it('disqualification voids earned points: target:0 every set regardless of the walkover score setting', () => {
    expect(scores(buildDisqualificationSets(R, 2, 'b'))).toEqual(['0:11', '0:11']);
    expect(scores(buildDisqualificationSets({ ...R, setsToWin: 3, maxSets: 5 }, 1, 'a'))).toEqual(['11:0', '11:0', '11:0']);
    expect(disqualificationMatchFlags('late')).toEqual({ walkover: true, walkoverReason: 'late', disqualified: true, disqualifiedReason: 'late', retired: null, retiredReason: null });
    // 기권 표시는 실격 표시를 지운다
    expect(retirementMatchFlags(DEFAULT_COMPETITION_RULES, 'injury')).toMatchObject({ retired: true, walkover: null, disqualified: null });
  });

  it('a disqualification counts as a forfeit in the standings; an injury retirement counts as a played match', () => {
    const dq = { ...m('a', 'b', 'b', [[0, 11], [0, 11]]), ...disqualificationMatchFlags('late') };
    const ret = m('a', 'c', 'c', [[11, 7], [0, 11], [0, 11]], { retired: true } as never);
    const r = rankMatches([dq, ret], ctxOf({ standingsPoints: { ...POINTS_PRESETS.ec2008, forfeitLoss: -1 } }));
    expect(pts(r)).toEqual({ a: -1 + 1, b: 4, c: 3 });
    expect(r.ranked.find(x => x.row.id === 'a')!.row.walkoverLosses).toBe(1);
  });

  it('resolver accepts keep_sets and rejects unknown modes', () => {
    expect(resolveCompetitionRules({ rules: { retirement: { mode: 'keep_sets' } } }).retirement.mode).toBe('keep_sets');
    expect(resolveCompetitionRules({ rules: { retirement: { mode: 'x' } } }).retirement.mode).toBe('keep_played');
  });
});

// ===== 5. 경기별 점수 규칙 =====

describe('per-match scoring overrides (stage → round → match type → match key → match id)', () => {
  const t = {
    type: 'individual',
    rules: {
      roundScoring: { fromRound: 4, individual: { setsToWin: 3, maxSets: 5 } },
      matchScoring: {
        final: { individual: { setsToWin: 4, maxSets: 7 } },
        third_place: { individual: { setsToWin: 2, maxSets: 3 } },
      },
    },
    stages: [{ id: 'f', type: 'finals', rules: { matchScoring: { 'key:R3-M1': { individual: { winScore: 15 } }, 'id:m9': { individual: { minLead: 1 } } } } }],
  };
  const S = (match: Record<string, unknown>) => resolveMatchScoring({ type: 'individual', stageId: 'f', ...match }, t);

  it('round rule from the semifinal, final only best of 7, 3rd place stays best of 3', () => {
    expect(S({ roundLabel: '8강' }).setsToWin).toBe(2);
    expect(S({ roundLabel: '4강' }).setsToWin).toBe(3);
    expect(S({ roundLabel: '결승' })).toMatchObject({ setsToWin: 4, maxSets: 7 });
    expect(S({ roundLabel: '3/4위 결정전' })).toMatchObject({ setsToWin: 2, maxSets: 3 });
    expect(S({ stageId: 'f_3rd', roundLabel: '3/4위 결정전' }).setsToWin).toBe(2);
  });

  it('match key and match id layer on top, applied rules stay highest', () => {
    expect(S({ roundLabel: '결승', matchKey: 'R3-M1' })).toMatchObject({ setsToWin: 4, winScore: 15 });
    expect(S({ roundLabel: '결승', matchKey: 'R3-M1', id: 'm9' })).toMatchObject({ setsToWin: 4, winScore: 15, minLead: 1 });
    expect(S({ roundLabel: '결승', appliedScoringRules: { winScore: 21, setsToWin: 1 } })).toMatchObject({ winScore: 21, setsToWin: 1 });
    expect(matchScoringTargetsOf({ roundLabel: '결승', matchKey: 'R3-M1', id: 'm9' })).toEqual(['final', 'key:R3-M1', 'id:m9']);
  });

  it('a stage can clear an inherited match override with 0; bad targets are ignored', () => {
    const t2 = { ...t, stages: [{ id: 'f', type: 'finals', rules: { matchScoring: { final: 0, 'bad.key': { individual: { setsToWin: 9 } } } } }] };
    const r = resolveCompetitionRules(t2, 'f');
    expect(r.matchScoring.final).toBeUndefined();
    expect(r.matchScoring.third_place).toBeDefined();
    expect(Object.keys(r.matchScoring)).not.toContain('bad.key');
    expect(resolveMatchScoring({ type: 'individual', stageId: 'f', roundLabel: '결승' }, t2).setsToWin).toBe(3);
  });
});

// ===== 6. 조 불참(DNP) =====

describe('DNP in group standings', () => {
  const group = (): DnpMatchLike[] => [
    { ...W('a', 'b'), id: 'ab' },
    { ...m('a', 'c', null, []), id: 'ac', status: 'pending' },
    { ...m('b', 'c', null, []), id: 'bc', status: 'pending' },
    { ...m('c', 'd', null, []), id: 'cd', status: 'pending' },
    { ...m('a', 'd', null, []), id: 'ad', status: 'pending' },
  ];
  const apply = (ms: DnpMatchLike[], ups: ReturnType<typeof dnpMatchUpdates>) => ms.map(x => {
    const u = ups.find(y => y.matchId === x.id);
    if (!u) return x;
    const next: Record<string, unknown> = { ...x };
    for (const [k, v] of Object.entries(u.data)) { if (v === null) delete next[k]; else next[k] = v; }
    return next as DnpMatchLike;
  });

  it('forfeit (IBSA default): the absent player stays in the group and loses every remaining match by default', () => {
    const t = { type: 'individual', dnp: { c: true } };
    const ups = dnpMatchUpdates(t, group(), 'c', true);
    expect(ups.map(u => u.matchId).sort()).toEqual(['ac', 'bc', 'cd']);
    expect(ups.find(u => u.matchId === 'ac')!.data).toMatchObject({ status: 'completed', winnerId: 'a', walkover: true, walkoverReason: 'dnp', dnpForfeit: true });
    const after = apply(group(), ups);
    const r = rankMatches(after, resultContextFor(t as never));
    const row = (id: string) => r.ranked.find(x => x.row.id === id)!.row;
    expect(row('c')).toMatchObject({ played: 3, wins: 0, losses: 3, walkoverLosses: 3, points: 0 });
    expect(row('d')).toMatchObject({ wins: 1, walkoverWins: 1, setsWon: 2 });
    expect(order(r)[3]).toBe('c');
  });

  it('both players absent → double forfeit (no winner, both doubleForfeit points)', () => {
    let ms = apply(group(), dnpMatchUpdates({ dnp: { c: true } }, group(), 'c', true));
    ms = apply(ms, dnpMatchUpdates({ dnp: { c: true, d: true } }, ms, 'd', true));
    expect(ms.find(x => x.id === 'cd')).toMatchObject({ doubleForfeit: true, status: 'completed' });
    expect(ms.find(x => x.id === 'cd')!.winnerId ?? null).toBeNull();
    expect(ms.find(x => x.id === 'ad')).toMatchObject({ winnerId: 'a', walkover: true });
    // d를 풀면: c-d는 d의 부전승, a-d는 다시 경기 전
    const cleared = apply(ms, dnpMatchUpdates({ dnp: { c: true, d: true } }, ms, 'd', false));
    expect(cleared.find(x => x.id === 'cd')).toMatchObject({ winnerId: 'd', walkover: true, dnpForfeit: true });
    expect(cleared.find(x => x.id === 'cd')!.doubleForfeit).toBeUndefined();
    expect(cleared.find(x => x.id === 'ad')).toMatchObject({ status: 'pending' });
    expect(cleared.find(x => x.id === 'ad')!.winnerId).toBeUndefined();
  });

  it('remove: the absent player leaves the group and all their group matches are void (including finished ones)', () => {
    const t = { type: 'individual', dnp: { a: true }, rules: { dnp: { groupPolicy: 'remove' } } };
    const ups = dnpMatchUpdates(t, group(), 'a', true);
    expect(ups.map(u => u.matchId).sort()).toEqual(['ab', 'ac', 'ad']);
    const after = apply(group(), ups);
    const r = rankMatches(after, resultContextFor(t as never));
    expect(order(r).sort()).toEqual(['b', 'c', 'd']);
    expect(r.ranked.find(x => x.row.id === 'b')!.row.losses).toBe(0); // a에게 진 경기도 무효
    // 풀면 원래 상태로
    const back = apply(after, dnpMatchUpdates({ ...t, dnp: {} }, after, 'a', false));
    expect(back.find(x => x.id === 'ab')).toMatchObject({ status: 'completed', winnerId: 'a' });
    expect(back.find(x => x.id === 'ab')!.voided).toBeUndefined();
    expect(back.find(x => x.id === 'ac')).toMatchObject({ status: 'pending' });
  });

  it('clearing DNP leaves results the admin changed after the DNP forfeit alone', () => {
    const t = { type: 'individual', dnp: { c: true } };
    const ms = apply(group(), dnpMatchUpdates(t, group(), 'c', true));
    // 선수가 나타나 관리자가 결과를 고침: a-c는 점수 수정(승자 c), b-c는 직접 부전승 처리(사유 변경, dnpForfeit 지움)
    const edited = ms.map(x => {
      if (x.id === 'ac') return { ...x, winnerId: 'c' };
      if (x.id === 'bc') return { ...x, walkoverReason: '지각', dnpForfeit: undefined };
      return x;
    });
    const ups = dnpMatchUpdates({ ...t, dnp: {} }, edited, 'c', false);
    // 기록한 그대로인 c-d만 되돌린다
    expect(ups.map(u => u.matchId)).toEqual(['cd']);
    expect(ups[0].data).toMatchObject({ status: 'pending', winnerId: null });
  });

  it('knockout matches are always forfeits, whatever the group policy', () => {
    const ko: DnpMatchLike = { ...m('a', 'e', null, []), id: 'qf', status: 'pending', groupId: undefined, roundLabel: '8강' };
    const ups = dnpMatchUpdates({ dnp: { a: true }, rules: { dnp: { groupPolicy: 'remove' } } }, [ko], 'a', true);
    expect(ups[0].data).toMatchObject({ winnerId: 'e', walkover: true, status: 'completed' });
  });
});
