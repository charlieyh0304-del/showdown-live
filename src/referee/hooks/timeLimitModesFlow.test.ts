/**
 * 심판 화면의 시간 종료 모드 흐름 (M1c): 시간 만료 계획 → (세트 끝까지) → 세트 종료 판정 → 다음 세트 골든골 → 경기 끝.
 * 개인전·단체전 훅이 쓰는 순수 함수(planTimeExpiry, finishedSetSets, setEndOutcome, nextSetClockPatch)를 그대로 이어 붙인다.
 */
import { describe, it, expect } from 'vitest';
import type { Match, SetScore } from '@shared/types';
import { DEFAULT_INDIVIDUAL_SCORING, DEFAULT_TEAM_SCORING, type ScoringRuleSet } from '@shared/rules/competitionRules';
import { applyGoldenPoint, clockFrom, newClock, startClock, timeLimitOf } from '@shared/rules/timeLimit';
import { finishedSetSets, nextSetClockPatch, pendingTimeExpirySetEnd, planTimeExpiry, scoringBlockedByClock, undoneSetClockPatch } from './timeLimitModel';
import { setEndOutcome } from './teamScoringModel';

const set = (a: number, b: number, extra: Partial<SetScore> = {}): SetScore => ({
  player1Score: a, player2Score: b, player1Faults: 0, player2Faults: 0, player1Violations: 0, player2Violations: 0, winnerId: null, ...extra,
});
const opts = { sideIds: ['A', 'B'] as [string, string], time: '10:00', label: 'time up', serverName: 'A' };
const endOpts = { sideIds: ['A', 'B'] as [string, string], serverName: () => 'x', time: '10:00', sideChangeLabel: 'side change' };
const rulesFor = (mode: ScoringRuleSet['timeExpiryMode'], base: ScoringRuleSet = DEFAULT_INDIVIDUAL_SCORING): ScoringRuleSet => ({ ...base, timeLimitSeconds: 1500, timeExpiryMode: mode });

type M = Pick<Match, 'status' | 'currentSet' | 'sets' | 'currentServe' | 'serveCount' | 'scoreHistory' | 'clock' | 'player1Id' | 'player2Id'>;
function matchAt(rules: ScoringRuleSet, sets: SetScore[]): M {
  const clock = startClock(newClock(timeLimitOf(rules), sets.length - 1), { autoPause: null, inProgress: true }, 0);
  return { status: 'in_progress', currentSet: sets.length - 1, sets, currentServe: 'player1', serveCount: 0, scoreHistory: [], clock, player1Id: 'A', player2Id: 'B' };
}

describe('finish_set on the referee screen (2025-26 서울시장배)', () => {
  const rules = rulesFor('finish_set');

  it('expiry in set 2 → keep scoring; set 2 ends 1:1 → next set starts with the golden-goal coin toss; golden point wins 2:1', () => {
    const m = matchAt(rules, [set(11, 5, { winnerId: 'A' }), set(3, 7)]);
    const plan = planTimeExpiry(m, rules, timeLimitOf(rules), 1_500_000, opts);
    expect(plan?.kind).toBe('finish_set');
    if (plan?.kind !== 'finish_set') throw new Error('x');
    const afterExpiry: M = { ...m, ...(plan.update as Partial<M>) };
    expect(scoringBlockedByClock(afterExpiry.clock)).toBe(false);
    // 새로고침해도 '세트 종료 확인' 창을 열지 않는다 (세트를 끝까지 하는 중)
    expect(pendingTimeExpirySetEnd(afterExpiry as never, rules)).toBeNull();

    // 2세트 8:11로 끝 → 경기 계속(1:1) → 다음 세트
    const ended = finishedSetSets(afterExpiry.clock, [set(11, 5, { winnerId: 'A' }), set(8, 11, { winnerId: 'B' })], 1, rules);
    const outcome = setEndOutcome(afterExpiry as never, ended, 1, rules, endOpts);
    expect(outcome?.kind).toBe('next_set');
    if (outcome?.kind !== 'next_set') throw new Error('x');
    const patch = nextSetClockPatch(afterExpiry.clock, outcome.currentSet, 1_600_000);
    expect(patch.goldenGoalActive).toBe(true);
    expect(clockFrom(patch.clock)).toMatchObject({ setIndex: 2, goldenGoal: 'coin_toss', expired: true });
    // 세트 전환을 되돌리면 다시 '세트를 끝까지 하는 중'
    expect(clockFrom(undoneSetClockPatch(patch.clock, 1).clock)).toMatchObject({ setIndex: 1, finishingSet: true });

    const golden = applyGoldenPoint([...ended, set(0, 0)], 2, { actionType: 'goal', scorer: 1, points: 2, toOpponent: false }, { goldenGoalMode: 'next_point', unit: 'per_match' }, rules);
    expect(golden.matchWinner).toBe(1);
  });

  it('expiry in set 1 → the finished set decides the match 1:0 (completed, not a next set)', () => {
    const m = matchAt(rules, [set(4, 2)]);
    const plan = planTimeExpiry(m, rules, timeLimitOf(rules), 1_500_000, opts);
    if (plan?.kind !== 'finish_set') throw new Error('x');
    const after: M = { ...m, ...(plan.update as Partial<M>) };
    const ended = finishedSetSets(after.clock, [set(11, 7, { winnerId: 'A' })], 0, rules);
    const outcome = setEndOutcome(after as never, ended, 0, rules, endOpts);
    expect(outcome).toMatchObject({ kind: 'completed', winnerId: 'A' });
  });

  it('without a time limit the finished-set helper changes nothing (normal set end)', () => {
    const ended = finishedSetSets(undefined, [set(11, 7, { winnerId: 'A' })], 0, rules);
    expect(ended[0].matchTimeUp).toBeUndefined();
    expect(setEndOutcome({ currentServe: 'player1', scoreHistory: [] } as never, ended, 0, rules, endOpts)?.kind).toBe('next_set');
  });
});

describe('completed_sets and set_then_golden on the referee screen', () => {
  it('completed_sets: expiry during set 2 → set-1 winner wins 1:0 straight away', () => {
    const rules = rulesFor('completed_sets');
    const m = matchAt(rules, [set(11, 5, { winnerId: 'A' }), set(2, 9)]);
    const plan = planTimeExpiry(m, rules, timeLimitOf(rules), 1_500_000, opts);
    expect(plan).toMatchObject({ kind: 'decided', matchWinner: 1, setWinner: null });
    if (plan?.kind !== 'decided') throw new Error('x');
    expect(setEndOutcome(m as never, plan.sets, 1, rules, endOpts)).toMatchObject({ kind: 'completed', winnerId: 'A' });
  });

  it('set_then_golden: the leader takes set 2 → 1:1 → next set is golden from the coin toss', () => {
    const rules = rulesFor('set_then_golden');
    const m = matchAt(rules, [set(11, 5, { winnerId: 'A' }), set(2, 9)]);
    const plan = planTimeExpiry(m, rules, timeLimitOf(rules), 1_500_000, opts);
    expect(plan).toMatchObject({ kind: 'decided', setWinner: 2, matchWinner: null, goldenNextSet: true });
    if (plan?.kind !== 'decided') throw new Error('x');
    expect(plan.sets[1].winnerId).toBe('B');
    const outcome = setEndOutcome(m as never, plan.sets, 1, rules, endOpts);
    expect(outcome?.kind).toBe('next_set');
    expect(clockFrom(nextSetClockPatch(plan.clock, 2, 1_600_000).clock)?.goldenGoal).toBe('coin_toss');
  });

  it('team 31-point single set: finish_set treats the only set as the deciding set (score at expiry)', () => {
    const rules = rulesFor('finish_set', DEFAULT_TEAM_SCORING);
    const m = matchAt(rules, [set(20, 17)]);
    expect(planTimeExpiry(m, rules, timeLimitOf(rules), 1_500_000, opts)).toMatchObject({ kind: 'decided', matchWinner: 1 });
  });
});
