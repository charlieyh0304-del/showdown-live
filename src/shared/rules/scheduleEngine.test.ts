import { describe, it, expect } from 'vitest';
import {
  absMinutes, applyChanges, buildGrid, checkChanges, dayRows, delayAnnounceStep, fromAbs, generateNotBefore, localDateTime, moveChange, nextOnCourts, parseBreaksText, placedScheduleDays, planBulkShift,
  planChanges, planRecompute, planSchedule, projectDelays, reasonText, scheduleConfigOf, scheduleWritePaths, storedScheduleConfig, swapChanges,
  toSchedMatches, validateSchedule, type SchedMatch, type ScheduleConfig,
} from './scheduleEngine';
import { teamMemberMap } from './scheduling';

type Raw = Record<string, unknown> & { id: string };
const courts = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${i + 1}`, name: `${i + 1}번 테이블` }));
const ind = (id: string, a: string, b: string, extra: Record<string, unknown> = {}): Raw => ({ id, type: 'individual', status: 'pending', round: 1, player1Id: a, player2Id: b, player1Name: a, player2Name: b, ...extra });
const day = (date: string, start = '09:00', end = '18:00', more: Record<string, unknown> = {}) => ({ date, start, end, ...more });
const cfgOf = (t: Record<string, unknown>, n: number, stored: Record<string, unknown>) => scheduleConfigOf(t, courts(n), { stored });
const run = (raw: Raw[], t: Record<string, unknown>, cfg: ScheduleConfig, members?: Map<string, string[]>) => {
  const ms = toSchedMatches(raw, t, cfg, members);
  return { ms, plan: planSchedule(ms, cfg) };
};
const at = (plan: ReturnType<typeof planSchedule>, id: string) => plan.assignments.find(a => a.matchId === id)!;
const roundRobin = (prefix: string, players: string[], extra: Record<string, unknown> = {}): Raw[] => {
  const out: Raw[] = [];
  // 원형 라운드로빈 (라운드 번호)
  const list = players.length % 2 ? [...players, ''] : [...players];
  const n = list.length;
  for (let r = 0; r < n - 1; r++) {
    for (let i = 0; i < n / 2; i++) {
      const a = list[i], b = list[n - 1 - i];
      if (a && b) out.push(ind(`${prefix}-r${r + 1}-${a}-${b}`, a, b, { round: r + 1, ...extra }));
    }
    list.splice(1, 0, list.pop()!);
  }
  return out;
};

describe('config', () => {
  it('parses days, breaks, tables and round-trips the stored form', () => {
    const cfg = cfgOf({}, 2, { days: [day('2025-10-31', '10:00', '17:00', { breaks: [{ start: '12:00', end: '13:00', label: '점심' }], courtIds: ['c1'] })], defaultMinutes: { individual: 25, team: 60 }, bufferMinutes: 5 });
    expect(cfg.days[0]).toMatchObject({ start: 600, end: 1020, breaks: [{ start: 720, end: 780, label: '점심' }], courtIds: ['c1'] });
    expect(cfg.defaultMinutes).toEqual({ individual: 25, team: 60 });
    const again = scheduleConfigOf({}, courts(2), { stored: storedScheduleConfig(cfg) });
    expect(again).toEqual(cfg);
  });
  it('falls back to tournament dates', () => {
    const cfg = scheduleConfigOf({ date: '2025-10-31', endDate: '2025-11-02' }, courts(1));
    expect(cfg.days.map(d => d.date)).toEqual(['2025-10-31', '2025-11-01', '2025-11-02']);
  });
  it('parses break text', () => {
    expect(parseBreaksText('12:05-13:20 점심, 18:00~18:30')).toEqual([{ start: 725, end: 800, label: '점심' }, { start: 1080, end: 1110 }]);
  });
  it('local time uses the tournament time zone', () => {
    expect(localDateTime(Date.UTC(2025, 9, 31, 1, 30), 'Asia/Seoul')).toEqual({ date: '2025-10-31', t: 630 });
  });
});

describe('hard constraints', () => {
  it('rest is measured from END of previous to START of next (30 min default)', () => {
    const cfg = cfgOf({}, 2, { days: [day('2025-01-01')] });
    const { plan } = run([ind('m1', 'A', 'B'), ind('m2', 'A', 'C')], {}, cfg);
    expect(at(plan, 'm1').start).toBe(540);
    // m1 09:00~09:30, 휴식 30 → 10:00 (시작~시작 30분이 아니다)
    expect(at(plan, 'm2').start).toBe(600);
    expect(plan.explanations.m2[0]).toMatchObject({ code: 'rest', participantId: 'A' });
    expect(plan.issues.filter(i => i.severity === 'error')).toEqual([]);
  });

  it('rest rule layers: tournament → division → stage', () => {
    const t = { rules: { schedule: { minRestMinutes: 60 } }, stages: [{ id: 'q', type: 'qualifying' }, { id: 'f', type: 'finals', rules: { schedule: { minRestMinutes: 10 } } }] };
    const cfg = cfgOf(t, 1, { days: [day('2025-01-01')] });
    const ms = toSchedMatches([ind('a', 'A', 'B', { stageId: 'q' }), ind('b', 'A', 'C', { stageId: 'f' })], t, cfg);
    expect(ms.map(m => m.minRestBefore)).toEqual([60, 10]);
  });

  it('cross-division same player and team roster are one person', () => {
    const t = {
      divisions: { men: { name: '남자부', order: 0, kind: 'individual', entries: { P: true } }, team: { name: '단체', order: 1, kind: 'team', entries: { T1: true, T2: true } } },
    };
    const teams = teamMemberMap({ T1: { roster: [{ playerId: 'P' }] }, T2: { memberIds: ['Q'] } });
    const cfg = cfgOf(t, 2, { days: [day('2025-01-01')], defaultMinutes: { individual: 30, team: 60 } });
    const raw: Raw[] = [
      ind('i1', 'P', 'X', { divisionId: 'men' }),
      { id: 't1', type: 'team', status: 'pending', round: 1, team1Id: 'T1', team2Id: 'T2', divisionId: 'team' },
    ];
    const { plan, ms } = run(raw, t, cfg, teams);
    expect(ms[1].participantIds).toEqual(expect.arrayContaining(['T1', 'T2', 'P', 'Q']));
    expect(ms[1].duration).toBe(60);
    // 같은 사람이므로 두 테이블이 있어도 동시에 놓지 않는다: i1 09:00~09:30 + 30 → 10:00
    expect(at(plan, 't1').start).toBe(600);
  });

  it('bracket dependencies wait for the source match end + rest', () => {
    const cfg = cfgOf({}, 4, { days: [day('2025-01-01')] });
    const raw = [ind('sf1', 'A', 'B'), ind('sf2', 'C', 'D'), { id: 'f', type: 'individual', status: 'pending', round: 2, sourceMatch1: 'sf1', sourceMatch2: 'sf2' } as Raw];
    const { plan } = run(raw, {}, cfg);
    expect(at(plan, 'f').start).toBe(540 + 30 + 30);
    expect(plan.explanations.f[0].code).toBe('source');
  });

  it('breaks and day end: a match never overlaps lunch and never spills past the configured days', () => {
    const cfg = cfgOf({}, 1, { days: [day('2025-01-01', '11:00', '14:00', { breaks: [{ start: '12:00', end: '13:00' }] })], defaultMinutes: { individual: 40 } });
    const { plan } = run([ind('a', 'A', 'B'), ind('b', 'C', 'D'), ind('c', 'E', 'F')], {}, cfg);
    expect(at(plan, 'a').start).toBe(660);
    // 11:40 + 40 = 12:20 → 점심과 겹치므로 13:00
    expect(at(plan, 'b').start).toBe(780);
    expect(plan.explanations.b.some(r => r.code === 'break')).toBe(true);
    // 13:40 + 40 > 14:00: 마지막 날 다음으로 넘기지 않고 보고한다 (H5)
    expect(plan.unscheduled).toEqual([expect.objectContaining({ matchId: 'c', reason: expect.objectContaining({ code: 'no_time_left' }) })]);
    expect(reasonText(plan.unscheduled[0].reason)).toContain('마지막 날짜');
  });

  it('table availability windows per day', () => {
    const cfg = cfgOf({}, 2, { days: [day('2025-01-01', '09:00', '12:00', { courtWindows: { c2: { start: '10:00', end: '12:00' } } }), day('2025-01-02', '09:00', '12:00', { courtIds: ['c2'] })] });
    const { plan } = run([ind('a', 'A', 'B'), ind('b', 'C', 'D')], {}, cfg);
    expect(at(plan, 'a')).toMatchObject({ courtId: 'c1', start: 540 });
    expect(at(plan, 'b')).toMatchObject({ courtId: 'c1', start: 570 });
    const v = validateSchedule(applyChanges(toSchedMatches([ind('x', 'A', 'B', { scheduledDate: '2025-01-02', scheduledTime: '09:00', courtId: 'c1' })], {}, cfg), []), cfg);
    expect(v.map(i => i.kind)).toContain('court_unavailable');
  });

  it("stage gap: '예선 끝나고 5분 뒤 16강'", () => {
    const t = {
      stages: [
        { id: 'q', type: 'qualifying', order: 0 },
        { id: 'r16', type: 'finals', order: 1, flow: { generator: 'knockout', slots: [{ kind: 'rank', stageId: 'q', groupId: 'A', rank: 1 }] }, rules: { schedule: { stageGapMinutes: 5, minRestMinutes: 5 } } },
      ],
    };
    const cfg = cfgOf(t, 2, { days: [day('2025-01-01')], defaultMinutes: { individual: 25 } });
    const raw = [ind('q1', 'A', 'B', { stageId: 'q' }), ind('q2', 'C', 'D', { stageId: 'q' }), ind('q3', 'E', 'F', { stageId: 'q' }), { id: 'k1', type: 'individual', status: 'pending', round: 1, stageId: 'r16', roundLabel: '16강', player1Id: 'G', player2Id: 'H' } as Raw];
    const { plan } = run(raw, t, cfg);
    // 예선 마지막 경기 q3 09:25~09:50 → 09:55
    expect(at(plan, 'k1').start).toBe(540 + 25 + 25 + 5);
    expect(plan.explanations.k1[0]).toMatchObject({ code: 'stage', stageId: 'q', gap: 5 });
  });

  it('final and 3rd place simultaneously, final on the featured table', () => {
    const cfg = cfgOf({}, 2, { days: [day('2025-01-01')], finalsSimultaneous: true, featuredCourtId: 'c2' });
    const raw: Raw[] = [
      ind('sf1', 'A', 'B', { stageId: 'ko' }), ind('sf2', 'C', 'D', { stageId: 'ko' }),
      { id: 'fin', type: 'individual', status: 'pending', round: 2, stageId: 'ko', roundLabel: '결승', sourceMatch1: 'sf1', sourceMatch2: 'sf2' },
      { id: 'bronze', type: 'individual', status: 'pending', round: 2, stageId: 'ko', roundLabel: '3/4위', bracketRound: '3/4위', sourceMatch1: 'sf1', sourceMatch2: 'sf2', sourceType: 'loser' },
      ind('other', 'E', 'F'),
    ];
    const { plan } = run(raw, {}, cfg);
    expect(at(plan, 'fin').start).toBe(at(plan, 'bronze').start);
    expect(at(plan, 'fin').courtId).toBe('c2');
    expect(at(plan, 'bronze').courtId).toBe('c1');
    expect(plan.explanations.fin.map(r => r.code)).toEqual(expect.arrayContaining(['simultaneous', 'featured_court']));
    expect(plan.issues.filter(i => i.kind === 'simultaneous')).toEqual([]);
  });

  it('finals last: final starts after every other match of that day has started', () => {
    const cfg = cfgOf({}, 3, { days: [day('2025-01-01')] });
    const raw: Raw[] = [{ id: 'fin', type: 'individual', status: 'pending', round: 9, roundLabel: '결승', player1Id: 'X', player2Id: 'Y' }, ind('a', 'A', 'B'), ind('b', 'C', 'D'), ind('c', 'E', 'F'), ind('d', 'G', 'H')];
    const { plan } = run(raw, {}, cfg);
    expect(at(plan, 'fin').start).toBeGreaterThanOrEqual(Math.max(...['a', 'b', 'c', 'd'].map(id => at(plan, id).start)));
  });
});

describe('pins, determinism, explanations, incremental', () => {
  it('pins and started matches are never moved and are respected', () => {
    const cfg = cfgOf({}, 1, { days: [day('2025-01-01')] });
    const raw = [
      ind('pin', 'A', 'B', { scheduledDate: '2025-01-01', scheduledTime: '10:00', courtId: 'c1', schedulePinned: true }),
      ind('live', 'C', 'D', { status: 'in_progress', scheduledDate: '2025-01-01', scheduledTime: '09:00', courtId: 'c1' }),
      ind('x', 'A', 'E'),
      ind('y', 'F', 'G'),
    ];
    const { plan } = run(raw, {}, cfg);
    expect(plan.assignments.map(a => a.matchId).sort()).toEqual(['x', 'y']);
    // 09:00 live, 09:30 빈칸에 y(A와 무관), 10:00 pin, x는 A 휴식 → 11:00
    expect(at(plan, 'y').start).toBe(570);
    expect(at(plan, 'x').start).toBe(660);
    expect(plan.explanations.pin).toEqual([{ code: 'pinned' }]);
    expect(plan.explanations.live).toEqual([{ code: 'started' }]);
  });

  it('is deterministic', () => {
    const t = {};
    const cfg = cfgOf(t, 4, { days: [day('2025-01-01'), day('2025-01-02')] });
    const raw = [...roundRobin('A', ['a1', 'a2', 'a3', 'a4']), ...roundRobin('B', ['b1', 'b2', 'b3', 'b4', 'b5'])];
    const one = run(raw, t, cfg).plan;
    const two = run(raw.map(r => ({ ...r })), t, cfg).plan;
    expect(two.assignments).toEqual(one.assignments);
    expect(two.explanations).toEqual(one.explanations);
  });

  it('round-robin round order is kept inside each group and tables are balanced', () => {
    const cfg = cfgOf({}, 2, { days: [day('2025-01-01')] });
    const raw = [...roundRobin('A', ['a1', 'a2', 'a3', 'a4'], { groupId: 'A' }), ...roundRobin('B', ['b1', 'b2', 'b3', 'b4'], { groupId: 'B' })];
    const { plan } = run(raw, {}, cfg);
    expect(plan.unscheduled).toEqual([]);
    for (const g of ['A', 'B']) {
      const starts = (r: number) => plan.assignments.filter(a => a.matchId.startsWith(`${g}-r${r}-`)).map(a => a.start);
      expect(Math.max(...starts(1))).toBeLessThan(Math.min(...starts(2)));
      expect(Math.max(...starts(2))).toBeLessThan(Math.min(...starts(3)));
    }
    expect(plan.metrics.perCourtMinutes).toEqual({ c1: 180, c2: 180 });
  });

  it('incremental: only the given targets are re-planned', () => {
    const cfg = cfgOf({}, 2, { days: [day('2025-01-01')] });
    const raw = [ind('a', 'A', 'B', { scheduledDate: '2025-01-01', scheduledTime: '09:00', courtId: 'c1' }), ind('b', 'A', 'C')];
    const ms = toSchedMatches(raw, {}, cfg);
    const plan = planSchedule(ms, cfg, { targetIds: new Set(['b']) });
    expect(plan.assignments.map(a => a.matchId)).toEqual(['b']);
    expect(at(plan, 'b').start).toBe(600);
    expect(planChanges(ms, plan)).toEqual([{ matchId: 'b', from: null, to: { date: '2025-01-01', start: 600, courtId: 'c2' } }]);
    expect(plan.explanations.b.map(r => r.code)).toEqual(['rest', 'balance']);
  });

  it('auto plans never contain hard violations (64 players, 200+ matches, < 1s)', () => {
    const players = Array.from({ length: 64 }, (_, i) => `p${i}`);
    const raw: Raw[] = [];
    for (let g = 0; g < 16; g++) raw.push(...roundRobin(`G${g}`, players.slice(g * 4, g * 4 + 4), { groupId: `G${g}`, stageId: 'q' }));
    for (let g = 0; g < 4; g++) raw.push(...roundRobin(`H${g}`, players.slice(g * 8, g * 8 + 8), { groupId: `H${g}`, stageId: 'q2' }));
    expect(raw.length).toBeGreaterThanOrEqual(140);
    // 토너먼트 32강~결승
    let prev = Array.from({ length: 16 }, (_, i) => { const m = ind(`k32-${i}`, `x${i}a`, `x${i}b`, { stageId: 'ko', roundLabel: '32강' }); raw.push(m); return m.id; });
    for (const label of ['16강', '8강', '4강', '결승']) {
      const next: string[] = [];
      for (let i = 0; i < prev.length; i += 2) { const id = `${label}-${i}`; raw.push({ id, type: 'individual', status: 'pending', round: 2, stageId: 'ko', roundLabel: label, sourceMatch1: prev[i], sourceMatch2: prev[i + 1] }); next.push(id); }
      prev = next;
    }
    expect(raw.length).toBeGreaterThan(200);
    const t = { stages: [{ id: 'q', type: 'qualifying' }, { id: 'q2', type: 'qualifying' }, { id: 'ko', type: 'finals' }] };
    const cfg = cfgOf(t, 6, { days: [day('2025-01-01', '09:00', '19:00', { breaks: [{ start: '12:00', end: '13:00' }] }), day('2025-01-02'), day('2025-01-03')], defaultMinutes: { individual: 25 } });
    const t0 = performance.now();
    const { plan } = run(raw, t, cfg);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(1000);
    expect(plan.unscheduled).toEqual([]);
    expect(plan.issues.filter(i => ['participant_overlap', 'court_overlap', 'rest', 'predecessor', 'stage_gap', 'in_break', 'outside_day'].includes(i.kind))).toEqual([]);
  });
});

describe('manual edits, bulk shift, delays', () => {
  const cfg = cfgOf({}, 2, { days: [day('2025-01-01')] });
  const placedRaw = [
    ind('a', 'A', 'B', { scheduledDate: '2025-01-01', scheduledTime: '09:00', courtId: 'c1' }),
    ind('b', 'C', 'D', { scheduledDate: '2025-01-01', scheduledTime: '09:00', courtId: 'c2' }),
    ind('c', 'A', 'E', { scheduledDate: '2025-01-01', scheduledTime: '10:00', courtId: 'c1' }),
    ind('d', 'F', 'G', { scheduledDate: '2025-01-01', scheduledTime: '14:00', courtId: 'c2' }),
    ind('e', 'H', 'I', { scheduledDate: '2025-01-01', scheduledTime: '15:00', courtId: 'c2' }),
  ];

  it('manual move: same-time participant is an error, short rest is a warning', () => {
    const ms = toSchedMatches(placedRaw, {}, cfg);
    const same = checkChanges(ms, cfg, moveChange(ms, 'c', { date: '2025-01-01', start: 540, courtId: 'c2' }));
    expect(same.errors.map(i => i.kind)).toContain('participant_overlap');
    const short = checkChanges(ms, cfg, moveChange(ms, 'c', { date: '2025-01-01', start: 580, courtId: 'c1' }));
    expect(short.errors).toEqual([]);
    expect(short.warnings).toEqual([expect.objectContaining({ kind: 'rest', minutes: 10, required: 30 })]);
  });

  it('swap exchanges two placements', () => {
    const ms = toSchedMatches(placedRaw, {}, cfg);
    const ch = swapChanges(ms, 'a', 'd');
    const after = applyChanges(ms, ch);
    expect(after.find(m => m.id === 'a')!.placed).toEqual({ date: '2025-01-01', start: 840, courtId: 'c2' });
    expect(after.find(m => m.id === 'd')!.placed).toEqual({ date: '2025-01-01', start: 540, courtId: 'c1' });
  });

  it('bulk shift: table 2 after 14:00 by 20 min, never moves started matches', () => {
    const raw = placedRaw.map(r => (r.id === 'e' ? { ...r, status: 'in_progress' } : r));
    const ms = toSchedMatches(raw, {}, cfg);
    const r = planBulkShift(ms, { minutes: 20, courtId: 'c2', fromTime: 840 });
    expect(r.changes).toEqual([{ matchId: 'd', from: { date: '2025-01-01', start: 840, courtId: 'c2' }, to: { date: '2025-01-01', start: 860, courtId: 'c2' } }]);
    expect(r.skippedStarted).toBe(1);
    // 자정을 넘으면 날짜가 바뀐다
    const late = planBulkShift(ms, { minutes: 10 * 60, matchIds: ['d'] });
    expect(late.changes[0].to).toEqual({ date: '2025-01-02', start: 0, courtId: 'c2' });
  });

  it('delay projection and recompute keep order and never move started matches', () => {
    const raw = [
      ind('a', 'A', 'B', { scheduledDate: '2025-01-01', scheduledTime: '09:00', courtId: 'c1', status: 'in_progress', actualStartTime: '09:20' }),
      ind('b', 'C', 'D', { scheduledDate: '2025-01-01', scheduledTime: '09:30', courtId: 'c1' }),
      ind('c', 'E', 'F', { scheduledDate: '2025-01-01', scheduledTime: '10:00', courtId: 'c1' }),
      ind('d', 'A', 'G', { scheduledDate: '2025-01-01', scheduledTime: '10:30', courtId: 'c2' }),
      ind('p', 'H', 'I', { scheduledDate: '2025-01-01', scheduledTime: '10:30', courtId: 'c1', schedulePinned: true }),
    ];
    const ms = toSchedMatches(raw, {}, cfg);
    const now = absMinutes('2025-01-01', 9 * 60 + 25);
    const proj = projectDelays(ms, cfg, now);
    expect(proj.matches.b).toEqual({ projected: absMinutes('2025-01-01', 590), delay: 20 });
    expect(proj.courts[0]).toMatchObject({ courtId: 'c1', currentMatchId: 'a', nextMatchId: 'b', delay: 20 });
    // d: A 예상 종료 09:50 + 30 = 10:20 < 10:30 → 지연 없음
    expect(proj.matches.d.delay).toBe(0);
    const { changes, plan } = planRecompute(ms, cfg, now);
    expect(changes.find(c => c.matchId === 'a')).toBeUndefined();
    expect(changes.find(c => c.matchId === 'p')).toBeUndefined();
    const to = (id: string) => changes.find(c => c.matchId === id)?.to;
    expect(to('b')).toEqual({ date: '2025-01-01', start: 590, courtId: 'c1' });
    // c는 b 뒤 (원래 순서), 10:30 고정 경기 p를 피해 같은 테이블이 아니면 다른 테이블로
    const cTo = to('c') ?? ms.find(m => m.id === 'c')!.placed!;
    expect(absMinutes(cTo.date, cTo.start)).toBeGreaterThanOrEqual(absMinutes('2025-01-01', 590));
    expect(plan.issues.filter(i => i.severity === 'error')).toEqual([]);
    const next = nextOnCourts(ms, cfg, now);
    expect(next[0]).toMatchObject({ currentId: 'a', nextId: 'b' });
  });
});

describe('review fixes (M1e)', () => {
  const cfg = cfgOf({}, 2, { days: [day('2025-01-01')] });
  const P = (date: string, time: string, courtId: string) => ({ scheduledDate: date, scheduledTime: time, courtId });

  it('existing conflict: moving to another slot that still conflicts is reported (a: worse rest, b: same-time)', () => {
    // (a) 휴식 10분(경고) → 0분
    const a = toSchedMatches([ind('m1', 'A', 'B', P('2025-01-01', '09:00', 'c1')), ind('m2', 'A', 'C', P('2025-01-01', '09:40', 'c2'))], {}, cfg);
    const ra = checkChanges(a, cfg, moveChange(a, 'm2', { date: '2025-01-01', start: 570, courtId: 'c2' }));
    expect(ra.warnings).toEqual([expect.objectContaining({ kind: 'rest', minutes: 0 })]);
    // (b) 이미 같은 시간 겹침 → 다른 겹치는 자리로 옮기면 막는다
    const b = toSchedMatches([ind('m1', 'A', 'B', P('2025-01-01', '09:00', 'c1')), ind('m2', 'A', 'C', P('2025-01-01', '09:10', 'c2'))], {}, cfg);
    const rb = checkChanges(b, cfg, moveChange(b, 'm2', { date: '2025-01-01', start: 545, courtId: 'c2' }));
    expect(rb.errors.map(i => i.kind)).toContain('participant_overlap');
  });

  it('existing conflict: an unrelated move or a shift that keeps the pair together does not re-raise it', () => {
    const ms = toSchedMatches([
      ind('m1', 'A', 'B', P('2025-01-01', '09:00', 'c1')), ind('m2', 'A', 'C', P('2025-01-01', '09:40', 'c2')),
      ind('x', 'X', 'Y', P('2025-01-01', '12:00', 'c1')),
    ], {}, cfg);
    expect(checkChanges(ms, cfg, moveChange(ms, 'x', { date: '2025-01-01', start: 780, courtId: 'c1' }))).toMatchObject({ errors: [], warnings: [] });
    // 같은 사람 겹침 두 경기를 함께 20분 미루면 상대 위치가 같아 새 문제가 아니다
    const ov = toSchedMatches([ind('m1', 'A', 'B', P('2025-01-01', '09:00', 'c1')), ind('m2', 'A', 'C', P('2025-01-01', '09:10', 'c2'))], {}, cfg);
    expect(checkChanges(ov, cfg, planBulkShift(ov, { minutes: 20 }).changes).errors).toEqual([]);
  });

  it('pin/unpin a match without date+time keeps its table (no blanket clear); explicit unassign clears', () => {
    const ms = toSchedMatches([ind('u', 'A', 'B', { courtId: 'c1' }), ind('t', 'C', 'D', { scheduledTime: '10:00' })], {}, cfg);
    const ctx = { courtName: () => '1번 테이블', label: () => 'L', status: () => 'pending', slotKeyOf: (id: string) => `k_${id}`, updatedAt: () => 7 };
    const u = ms.find(m => m.id === 'u')!;
    expect(u.placed).toBeNull();
    expect(scheduleWritePaths('T', [{ matchId: 'u', from: u.placed, to: u.placed, pinned: true }, { matchId: 't', from: null, to: null, pinned: false }], ctx)).toEqual({
      'matches/T/u/schedulePinned': true, 'matches/T/u/updatedAt': 7, 'matches/T/t/schedulePinned': null, 'matches/T/t/updatedAt': 7,
    });
    const placed = toSchedMatches([ind('p', 'A', 'B', P('2025-01-01', '09:00', 'c1'))], {}, cfg);
    const clear = scheduleWritePaths('T', moveChange(placed, 'p', null, false), ctx);
    expect(clear).toMatchObject({ 'matches/T/p/scheduledDate': null, 'matches/T/p/scheduledTime': null, 'matches/T/p/courtId': null, 'schedule/T/k_p': null });
  });

  it('a completed match that ended late (completedAt) delays the next match on that table and the same player\'s next match', () => {
    const endMs = Date.UTC(2025, 0, 1, 1, 10); // 10:10 KST (09:00 시작 30분 경기가 40분 늦게 끝남)
    const raw = [
      ind('a', 'A', 'B', { ...P('2025-01-01', '09:00', 'c1'), status: 'completed', completedAt: endMs }),
      ind('b', 'C', 'D', P('2025-01-01', '09:30', 'c1')),
      ind('c', 'A', 'E', P('2025-01-01', '10:00', 'c2')),
    ];
    const ms = toSchedMatches(raw, {}, cfg);
    const proj = projectDelays(ms, cfg, absMinutes('2025-01-01', 9 * 60 + 5));
    // 테이블: 10:10에 빔 → b 40분 지연, 선수 A: 10:10 + 휴식 30 → c 10:40 (40분 지연)
    expect(proj.matches.b).toEqual({ projected: absMinutes('2025-01-01', 610), delay: 40 });
    expect(proj.matches.c).toEqual({ projected: absMinutes('2025-01-01', 640), delay: 40 });
  });

  it('without completedAt the planned end is used, never updatedAt (which moves on later edits)', () => {
    const raw = [
      ind('a', 'A', 'B', { ...P('2025-01-01', '09:00', 'c1'), status: 'completed', updatedAt: Date.UTC(2025, 0, 1, 1, 10) }),
      ind('b', 'C', 'D', P('2025-01-01', '09:30', 'c1')),
    ];
    const ms = toSchedMatches(raw, {}, cfg);
    expect(ms[0].actualEnd).toBeNull();
    expect(projectDelays(ms, cfg, absMinutes('2025-01-01', 9 * 60 + 5)).matches.b.delay).toBe(0);
  });

  it('auto schedule mid-tournament: notBefore = now, completed matches keep their table time', () => {
    const two = cfgOf({}, 1, { days: [day('2025-01-01'), day('2025-01-02')] });
    expect(generateNotBefore(two, absMinutes('2024-12-31', 600))).toBeUndefined();
    expect(generateNotBefore(two, absMinutes('2025-01-03', 600))).toBeUndefined();
    const now = absMinutes('2025-01-02', 15 * 60 + 2);
    expect(generateNotBefore(two, now)).toBe(absMinutes('2025-01-02', 905));
    const ms = toSchedMatches([
      ind('done', 'A', 'B', { ...P('2025-01-02', '09:00', 'c1'), status: 'completed' }),
      ind('n', 'C', 'D', P('2025-01-02', '09:00', 'c1')),
    ], {}, two);
    // 지금 하한 없이도 끝난 경기 자리(09:00~09:30)에 겹쳐 놓지 않는다 (첫날 09:00이 비어 있으면 그리로)
    const free = at(planSchedule(ms, two, { targetIds: new Set(['n']) }), 'n');
    expect(free).toMatchObject({ date: '2025-01-01', start: 540 });
    const plan = planSchedule(ms, two, { targetIds: new Set(['n']), notBefore: generateNotBefore(two, now) });
    expect(at(plan, 'n')).toMatchObject({ date: '2025-01-02', start: 905 });
    // 같은 날 하나뿐인 날이면 끝난 경기 뒤(09:30)로
    const one = cfgOf({}, 1, { days: [day('2025-01-02')] });
    const ms1 = toSchedMatches([ind('done', 'A', 'B', { ...P('2025-01-02', '09:00', 'c1'), status: 'completed' }), ind('n', 'C', 'D')], {}, one);
    expect(at(planSchedule(ms1, one), 'n').start).toBe(570);
  });

  it('delays: earlier-day leftovers are ignored; live announcements change only per step', () => {
    const two = cfgOf({}, 1, { days: [day('2025-01-01'), day('2025-01-02')] });
    const ms = toSchedMatches([
      ind('old', 'A', 'B', P('2025-01-01', '09:00', 'c1')),
      ind('t', 'C', 'D', P('2025-01-02', '09:00', 'c1')),
    ], {}, two);
    const proj = projectDelays(ms, two, absMinutes('2025-01-02', 8 * 60));
    expect(proj.matches.old).toBeUndefined();
    expect(proj.courts[0]).toMatchObject({ nextMatchId: 't', delay: 0 });
    expect([0, 4, 5, 9, 10, 12, 19, 20, 37].map(delayAnnounceStep)).toEqual([0, 0, 5, 5, 10, 10, 10, 20, 30]);
  });

  it('placed dates fill in default days (shared by the admin tab and the server)', () => {
    expect(placedScheduleDays([
      { scheduledDate: '2025-01-02', scheduledTime: '08:30' }, { scheduledDate: '2025-01-02', scheduledTime: '19:30' },
      { scheduledDate: '2025-01-01', scheduledTime: '10:00' }, { scheduledDate: '2025-01-03' },
    ], new Set(['2025-01-01']))).toEqual([{ date: '2025-01-02', start: '08:30', end: '20:30' }]);
  });
});

describe('views and writes', () => {
  const cfg = cfgOf({}, 2, { days: [day('2025-01-01', '10:00', '12:00', { breaks: [{ start: '11:00', end: '11:30' }] })] });
  const raw = [ind('a', '김OO', '이OO', { scheduledDate: '2025-01-01', scheduledTime: '10:00', courtId: 'c1', groupId: 'A' }), ind('b', 'C', 'D', { scheduledDate: '2025-01-01', scheduledTime: '10:30', courtId: 'c2' })];
  const ms: SchedMatch[] = toSchedMatches(raw, {}, cfg);

  it('day rows sorted by table then time', () => {
    expect(dayRows(ms, cfg, '2025-01-01').map(r => [r.courtName, r.start, r.label])).toEqual([['1번 테이블', 600, '김OO vs 이OO'], ['2번 테이블', 630, 'C vs D']]);
  });

  it('grid has time slots from day start with breaks marked', () => {
    const g = buildGrid(ms, cfg, '2025-01-01');
    expect(g.map(r => r.time)).toEqual([600, 630, 660, 690]);
    expect(g[0].cells[0].matchIds).toEqual(['a']);
    expect(g.find(r => r.time === 660)!.inBreak).toBe(true);
  });

  it('write paths update match fields and the schedule slot together', () => {
    const paths = scheduleWritePaths('T', moveChange(ms, 'a', { date: '2025-01-02', start: 615, courtId: 'c2' }, true), {
      courtName: id => (id === 'c2' ? '2번 테이블' : ''), label: () => 'L', status: () => 'pending', slotKeyOf: id => `k_${id}`, updatedAt: () => 5,
    });
    expect(paths).toEqual({
      'matches/T/a/scheduledDate': '2025-01-02', 'matches/T/a/scheduledTime': '10:15', 'matches/T/a/courtId': 'c2', 'matches/T/a/courtName': '2번 테이블',
      'schedule/T/k_a': { matchId: 'a', courtId: 'c2', courtName: '2번 테이블', scheduledDate: '2025-01-02', scheduledTime: '10:15', label: 'L', status: 'pending' },
      'matches/T/a/schedulePinned': true, 'matches/T/a/updatedAt': 5,
    });
    expect(fromAbs(absMinutes('2025-01-02', 615))).toEqual({ date: '2025-01-02', t: 615 });
  });
});

describe('KBSA fixtures', () => {
  const ko = (prefix: string, size: number, stageId: string, divisionId: string, kind: 'individual' | 'team' = 'individual'): Raw[] => {
    const out: Raw[] = [];
    const label = (n: number) => (n === 2 ? '결승' : `${n}강`);
    let prev: string[] = [];
    for (let i = 0; i < size / 2; i++) {
      const id = `${prefix}-${label(size)}-${i}`;
      out.push(kind === 'team'
        ? { id, type: 'team', status: 'pending', round: 1, stageId, divisionId, roundLabel: label(size), team1Id: `${prefix}T${2 * i}`, team2Id: `${prefix}T${2 * i + 1}` }
        : { id, type: 'individual', status: 'pending', round: 1, stageId, divisionId, roundLabel: label(size), player1Id: `${prefix}K${2 * i}`, player2Id: `${prefix}K${2 * i + 1}` });
      prev.push(id);
    }
    for (let n = size / 2; n >= 2; n /= 2) {
      const next: string[] = [];
      for (let i = 0; i < prev.length; i += 2) {
        const id = `${prefix}-${label(n)}-${i / 2}`;
        out.push({ id, type: kind, status: 'pending', round: 2, stageId, divisionId, roundLabel: label(n), sourceMatch1: prev[i], sourceMatch2: prev[i + 1] });
        next.push(id);
      }
      if (n === 2) out.push({ id: `${prefix}-3rd`, type: kind, status: 'pending', round: 2, stageId, divisionId, roundLabel: '3/4위', bracketRound: '3/4위', sourceMatch1: prev[0], sourceMatch2: prev[1], sourceType: 'loser' });
      prev = next;
    }
    return out;
  };

  it('제45회 전국체전: 3일 · 4테이블 · 예선 25분 / 16강·8강 30분 / 4강부터 50분 / 단체 60분, 예선 끝나고 5분 뒤 16강', () => {
    const knock = { schedule: { matchMinutesIndividual: 30, lateRoundFrom: 4, lateRoundMinutes: 50, stageGapMinutes: 5, minRestMinutes: 5 } };
    const t = {
      divisions: {
        men: { name: '남자 개인', order: 0, kind: 'individual', stages: [{ id: 'mq', type: 'qualifying', order: 0, rules: { schedule: { matchMinutesIndividual: 25 } } }, { id: 'mk', type: 'finals', order: 1, rules: knock }] },
        women: { name: '여자 개인', order: 1, kind: 'individual', stages: [{ id: 'wq', type: 'qualifying', order: 0, rules: { schedule: { matchMinutesIndividual: 25 } } }, { id: 'wk', type: 'finals', order: 1, rules: knock }] },
        team: { name: '혼성 단체', order: 2, kind: 'team', rules: { schedule: { matchMinutesTeam: 60 } }, stages: [{ id: 'tk', type: 'finals', order: 0 }] },
      },
    };
    const raw: Raw[] = [];
    const groups = (prefix: string, sizes: number[], stageId: string, divisionId: string) => {
      let n = 0;
      sizes.forEach((size, gi) => {
        const ps = Array.from({ length: size }, () => `${prefix}${n++}`);
        raw.push(...roundRobin(`${prefix}g${gi}`, ps, { groupId: `${prefix}${gi}`, stageId, divisionId }));
      });
    };
    groups('M', [4, 4, 4, 4, 4, 3, 3], 'mq', 'men');
    groups('W', [4, 4, 4, 4, 4, 3], 'wq', 'women');
    raw.push(...ko('MK', 16, 'mk', 'men'), ...ko('WK', 16, 'wk', 'women'), ...ko('TK', 8, 'tk', 'team', 'team'));
    const cfg = cfgOf(t, 4, { days: [day('2025-10-31', '09:00', '18:00', { breaks: [{ start: '12:00', end: '13:00', label: '점심' }] }), day('2025-11-01', '09:00', '18:00', { breaks: [{ start: '12:00', end: '13:00' }] }), day('2025-11-02', '09:00', '15:00')] });
    const { plan, ms } = run(raw, t, cfg);
    expect(plan.unscheduled).toEqual([]);
    const dur = (id: string) => ms.find(m => m.id === id)!.duration;
    expect(dur('Mg0-r1-M0-M3')).toBe(25);
    expect(dur('MK-16강-0')).toBe(30);
    expect(dur('MK-8강-0')).toBe(30);
    expect(dur('MK-4강-0')).toBe(50);
    expect(dur('MK-결승-0')).toBe(50);
    expect(dur('MK-3rd')).toBe(50);
    expect(dur('TK-8강-0')).toBe(60);
    const abs = (id: string) => { const a = at(plan, id); return absMinutes(a.date, a.start); };
    const qEnd = Math.max(...plan.assignments.filter(a => a.matchId.startsWith('Mg')).map(a => absMinutes(a.date, a.end)));
    const r16 = Math.min(...plan.assignments.filter(a => a.matchId.startsWith('MK-16강')).map(a => absMinutes(a.date, a.start)));
    expect(r16).toBeGreaterThanOrEqual(qEnd + 5);
    expect(abs('MK-결승-0')).toBeGreaterThan(abs('MK-4강-0'));
    expect(plan.issues.filter(i => i.severity === 'error' || ['rest', 'court_overlap', 'predecessor', 'stage_gap', 'in_break', 'outside_day'].includes(i.kind))).toEqual([]);
    expect(new Set(plan.assignments.map(a => a.date)).size).toBeLessThanOrEqual(3);
  });

  it('2023 어울림: 2일 · 2테이블 · 40분, 결승과 3·4위전 동시 진행', () => {
    const t = { type: 'team', stages: [{ id: 'q', type: 'qualifying' }, { id: 'k', type: 'finals' }] };
    const raw: Raw[] = [];
    for (let g = 0; g < 3; g++) {
      const teams = [0, 1, 2, 3].map(i => `T${g}${i}`);
      for (const m of roundRobin(`g${g}`, teams, { groupId: `G${g}`, stageId: 'q' })) raw.push({ ...m, type: 'team', team1Id: m.player1Id, team2Id: m.player2Id, player1Id: undefined, player2Id: undefined });
    }
    raw.push(...ko('K', 8, 'k', '', 'team'));
    const cfg = cfgOf(t, 2, { days: [day('2023-06-10', '10:00', '18:00'), day('2023-06-11', '10:00', '16:00')], defaultMinutes: { individual: 40, team: 40 }, finalsSimultaneous: true });
    const { plan } = run(raw, t, cfg);
    expect(plan.unscheduled).toEqual([]);
    expect(at(plan, 'K-결승-0').start).toBe(at(plan, 'K-3rd').start);
    expect(at(plan, 'K-결승-0').courtId).not.toBe(at(plan, 'K-3rd').courtId);
    expect(plan.issues.filter(i => i.severity === 'error')).toEqual([]);
  });

  it('IBSA: day longer than 11 hours is flagged', () => {
    const cfg = cfgOf({}, 1, { days: [day('2025-05-01', '08:00', '20:00')], maxDayMinutes: 660 });
    const ms = toSchedMatches([ind('a', 'A', 'B', { scheduledDate: '2025-05-01', scheduledTime: '08:00', courtId: 'c1' }), ind('b', 'C', 'D', { scheduledDate: '2025-05-01', scheduledTime: '19:00', courtId: 'c1' })], {}, cfg);
    expect(validateSchedule(ms, cfg).map(i => i.kind)).toContain('day_too_long');
  });
});
