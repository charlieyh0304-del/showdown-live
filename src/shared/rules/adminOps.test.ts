import { describe, it, expect } from 'vitest';
import {
  bracketSlotUpdate, conflictApplyUpdate, conflictRoster, correctionResult, firstSameTimeConflict, manualScheduleIssues, manualScheduleWrite,
  moveGroupMember, planCorrectionUpdate, planOutcomeUpdate, tieDecisionRecord,
} from './adminOps';
import { tiebreakDecisionKey } from './competitionRules';

const m = { type: 'individual', player1Id: 'a', player2Id: 'b', player1Name: 'A', player2Name: 'B' };

describe('adminOps (관리자 화면 = 챗봇 공통)', () => {
  it('correction decides the winner by the match rules; golden-goal flag dropped when an edited score flips', () => {
    const r = correctionResult(m, [{ player1Score: 11, player2Score: 5 }, { player1Score: 4, player2Score: 11 }, { player1Score: 11, player2Score: 9 }], null);
    expect(r.winnerId).toBe('a');
    expect(correctionResult(m, [{ player1Score: 11, player2Score: 5 }], null).winnerId).toBeNull();
    const g = correctionResult(m, [{ player1Score: 10, player2Score: 12, decidedWinner: 1 }], null, [{ player1Score: 10, player2Score: 10, decidedWinner: 1 }]);
    expect(g.sets[0].decidedWinner).toBeUndefined();
    expect(planCorrectionUpdate({ ...m, sets: [] }, [{ player1Score: 3, player2Score: 11 }, { player1Score: 3, player2Score: 11 }], null)).toMatchObject({ winnerId: 'b', dnpForfeit: null });
  });

  it('outcome plans: reason required, winner must be a participant, double forfeit has no winner', () => {
    expect(planOutcomeUpdate(m, null, { kind: 'forfeit', winnerId: 'a', reason: ' ' })).toMatchObject({ code: 'reason_required' });
    expect(planOutcomeUpdate(m, null, { kind: 'retired', winnerId: 'x', reason: '부상' })).toMatchObject({ code: 'invalid_winner' });
    expect(planOutcomeUpdate(m, null, { kind: 'double_forfeit', reason: '둘 다' })).toMatchObject({ updates: { winnerId: null, doubleForfeit: true, status: 'completed' } });
    const dq = planOutcomeUpdate({ ...m, sets: [{ player1Score: 9, player2Score: 2 }] }, null, { kind: 'disqualified', winnerId: 'b', reason: '위반' });
    expect('updates' in dq && dq.updates.disqualified).toBe(true);
  });

  it('conflict apply only for pending matches, with the team roster', () => {
    const c = { downstreamMatchId: 'f', side: 2 as const, sourceMatchId: 's', outcome: 'winner', expectedId: 't2', expectedName: '팀2' };
    expect(conflictApplyUpdate(c, { status: 'in_progress' }, null, '미정')).toMatchObject({ code: 'downstream_started' });
    const roster = conflictRoster(c, { team1Id: 't2', team1: { name: '팀2', memberIds: ['p'] } }, []);
    expect(roster).toMatchObject({ id: 't2', memberIds: ['p'] });
    expect(conflictApplyUpdate(c, { status: 'pending', type: 'team' }, roster, '미정')).toMatchObject({ updates: { player2Id: 't2', team2Id: 't2', team2: roster } });
  });

  it('bracket slot: BYE match completes as walkover, clearing returns to pending', () => {
    const sets = () => [{ player1Score: 11, player2Score: 0 }];
    const empty = () => ({ player1Score: 0, player2Score: 0 });
    expect(bracketSlotUpdate({ player1Id: 'x' }, 'player2', 'c', 'C', true, sets, empty)).toEqual({ player2Id: 'c', player2Name: 'C', team2Id: 'c', team2Name: 'C' });
    expect(bracketSlotUpdate({ player1Id: 'BYE', isBye: true }, 'player1', 'c', 'C', false, sets, empty)).toMatchObject({ player2Id: 'c', status: 'completed', winnerId: 'c', walkover: true });
    expect(bracketSlotUpdate({ player1Id: '', isBye: true }, 'player1', '', '', false, sets, empty)).toMatchObject({ status: 'pending', winnerId: null });
  });

  it('tie decision must be a permutation of the tied ids', () => {
    expect(tieDecisionRecord({ ids: ['a', 'b'], scope: 'g' }, ['a', 'a'], 1, 'admin')).toMatchObject({ code: 'order_mismatch' });
    expect(tieDecisionRecord({ ids: ['a', 'b'], scope: 'g' }, ['b', 'a'], 1, 'admin', 'age_younger')).toEqual({ key: tiebreakDecisionKey('g', ['a', 'b']), value: { ids: ['b', 'a'], scope: 'g', decidedAt: 1, decidedBy: 'admin', note: 'age_younger' } });
  });

  it('moveGroupMember moves players and teams; unknown target gives null', () => {
    const groups = [{ id: 'A', playerIds: ['a'], teamIds: [] as string[] }, { id: 'B', playerIds: [] as string[], teamIds: ['t'] }];
    expect(moveGroupMember(groups, 'a', 'B')?.map(g => g.playerIds)).toEqual([[], ['a']]);
    expect(moveGroupMember(groups, 't', 'A')?.map(g => g.teamIds)).toEqual([['t'], []]);
    expect(moveGroupMember(groups, 'a', 'Z')).toBeNull();
  });

  it('manual schedule issues: same time (not completed), rest by rule, court overlap, not pending', () => {
    const ms = [
      { id: 'x', ...m, status: 'pending' },
      { id: 'y', player1Id: 'a', player2Id: 'c', player1Name: 'A', player2Name: 'C', status: 'pending', scheduledDate: 'd', scheduledTime: '10:00', courtId: 'c1' },
      { id: 'z', player1Id: 'e', player2Id: 'f', status: 'pending', scheduledDate: 'd', scheduledTime: '11:00', courtId: 'c2' },
      { id: 'w', player1Id: 'b', player2Id: 'g', status: 'completed', scheduledDate: 'd', scheduledTime: '12:00' },
    ];
    expect(firstSameTimeConflict(manualScheduleIssues('x', { date: 'd', time: '10:00' }, ms, null, 30))).toMatchObject({ matchId: 'y', participantId: 'a' });
    const rest = manualScheduleIssues('x', { date: 'd', time: '10:40', courtId: 'c2' }, ms, null, 30);
    expect(rest).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'rest', matchId: 'y', restMinutes: 10, minRest: 30 })]));
    expect(manualScheduleIssues('x', { date: 'd', time: '11:10', courtId: 'c2' }, ms, null, 30).some(i => i.kind === 'court_busy')).toBe(true);
    expect(firstSameTimeConflict(manualScheduleIssues('x', { date: 'd', time: '12:00' }, ms, null, 30))).toBeNull();
    expect(manualScheduleIssues('w', { date: 'd', time: '15:00' }, ms, null, 30)[0]).toEqual({ kind: 'not_pending', status: 'completed' });
  });

  it('manual schedule issues: undecided skeleton slots (empty IDs, placeholder names) do not share a participant', () => {
    const slot = { player1Id: '', player2Id: '', player1Name: '미정', player2Name: '미정', status: 'pending', scheduledDate: 'd' };
    const ms = [
      { id: 'sf1', ...slot, scheduledTime: '10:00', courtId: 'c1' },
      { id: 'sf2', ...slot, scheduledTime: '10:30', courtId: 'c2' },
      { id: 'bye', player1Id: 'BYE', player2Id: 'a', player1Name: '?', player2Name: 'A', status: 'pending', scheduledDate: 'd', scheduledTime: '11:00' },
      { id: 'bye2', player1Id: 'BYE', player2Id: 'b', player1Name: '?', player2Name: 'B', status: 'pending', scheduledDate: 'd', scheduledTime: '11:30' },
    ];
    expect(manualScheduleIssues('sf1', { date: 'd', time: '10:30', courtId: 'c1' }, ms, null, 30)).toEqual([]);
    expect(manualScheduleIssues('sf1', { date: 'd', time: '10:00', courtId: 'c3' }, ms, null, 30)).toEqual([]);
    expect(manualScheduleIssues('bye', { date: 'd', time: '11:30' }, ms, null, 30)).toEqual([]);
    // ID 필드가 없는 옛 경기만 이름으로 비교한다
    const legacy = [{ id: 'p', player1Name: '홍', player2Name: '김', status: 'pending' }, { id: 'q', player1Name: '홍', player2Name: '이', status: 'pending', scheduledDate: 'd', scheduledTime: '10:00' }];
    expect(firstSameTimeConflict(manualScheduleIssues('p', { date: 'd', time: '10:00' }, legacy, null, 30))).toMatchObject({ matchId: 'q', participantId: '홍' });
  });

  it('manualScheduleWrite clears empty fields with null', () => {
    expect(manualScheduleWrite({ scheduledDate: '2026-01-01', scheduledTime: '', courtId: undefined, courtName: 'X' })).toEqual({ scheduledDate: '2026-01-01', scheduledTime: null, courtId: null, courtName: 'X' });
  });
});
