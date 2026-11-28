import { describe, it, expect } from 'vitest';
import {
  checkOverride,
  createFlowContext,
  customPairingSlots,
  describeFlow,
  distributeCross,
  flowStagesOf,
  knockoutMatchKeys,
  legacyFlowOf,
  matchOutcome,
  presetCross,
  resolveFlowStage,
  seededDrawSlots,
  seededGroupDraw,
  stagesWithMatchesOf,
  usesFlow,
  validateFlow,
  refKey,
  type FlowStage,
  type SourceRef,
} from './progression';
import { planReadyFlowGenerations, planDestinationMatches, circleRoundRobin } from './flowGenerate';
import { buildFlowTemplate } from './flowTemplates';
import { flowPlacements, finalPlacementsFor } from './finalRanking';
import { flowStageToStored, mergeFlowStages } from './flowTemplates';
import { crossGroupSeedOrder, placeSeeds } from './seeding';
import { selectQualifiers } from './qualification';
import { resultContextFor, type MatchLike } from './standings';
import { tiebreakDecisionKey } from './competitionRules';

// ===== 도우미 =====

type M = MatchLike & { id: string; [k: string]: unknown };

let keyN = 0;
const makeKey = () => `k${++keyN}`;

/** 강한 순서: 이름 끝 숫자가 작을수록 강하다 (p01 > p02 ...) */
const strength = (id: string) => Number(id.replace(/\D/g, ''));

function win(m: M, side: 1 | 2): M {
  const winnerId = side === 1 ? m.player1Id : m.player2Id;
  const set = side === 1 ? { player1Score: 11, player2Score: 5 } : { player1Score: 5, player2Score: 11 };
  return { ...m, status: 'completed', winnerId, sets: [set, set] };
}

/** 미완료 실제 경기를 강한 쪽 승리로 끝낸다 */
function playAll(ms: M[], filter: (m: M) => boolean = () => true, pick?: (m: M) => 1 | 2): M[] {
  return ms.map(m => {
    if (m.status === 'completed' || !filter(m)) return m;
    const a = String(m.player1Id || '');
    const b = String(m.player2Id || '');
    if (!a || !b) return m;
    return win(m, pick ? pick(m) : strength(a) < strength(b) ? 1 : 2);
  });
}

/** 진출 링크(sourceMatch1/2) 채우기 (서버 진출 트리거 대신) */
function propagate(ms: M[], tour: Record<string, unknown>): M[] {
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

function groupsOf(n: number, size: number): Array<{ id: string; name: string; playerIds: string[]; teamIds: string[]; stageId: string }> {
  // 지그재그 배치: p01 → A, p02 → B, ... (각 조에 강한 선수가 고르게)
  const groups = Array.from({ length: n }, (_, i) => ({ id: `g${String.fromCharCode(65 + i)}`, name: `${String.fromCharCode(65 + i)}조`, playerIds: [] as string[], teamIds: [] as string[], stageId: 'q' }));
  let p = 1;
  for (let r = 0; r < size; r++) {
    for (let i = 0; i < n; i++) {
      const gi = r % 2 === 0 ? i : n - 1 - i;
      groups[gi].playerIds.push(`p${String(p++).padStart(2, '0')}`);
    }
  }
  return groups;
}

function qualMatches(groups: ReturnType<typeof groupsOf>): M[] {
  const out: M[] = [];
  for (const g of groups) {
    for (const { a, b } of circleRoundRobin(g.playerIds)) {
      out.push({ id: makeKey(), stageId: 'q', groupId: g.id, status: 'pending', type: 'individual', player1Id: a, player2Id: b, player1Name: a, player2Name: b, sets: [] });
    }
  }
  return out;
}

function tournamentWith(groups: ReturnType<typeof groupsOf>, flowStages: FlowStage[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  const stages = flowStages.map(s => (s.id === 'q' ? { ...flowStageToStored(s), groups } : flowStageToStored(s)));
  return { id: 't', name: 'T', type: 'individual', stages, ...extra };
}

/** 흐름 전체를 끝까지 진행: 만들 수 있는 단계를 만들고 강한 쪽 승리로 끝내기를 반복 */
function runFlow(tour: Record<string, unknown>, start: M[]): M[] {
  let ms = playAll(start);
  for (let guard = 0; guard < 30; guard++) {
    const { plans } = planReadyFlowGenerations('t', tour, ms, { makeKey, now: 1 });
    ms = propagate(ms, tour);
    if (plans.length === 0 && ms.every(m => m.status === 'completed' || !m.player1Id || !m.player2Id)) {
      const before = ms.length;
      ms = propagate(playAll(ms), tour);
      if (ms.length === before && ms.every(m => m.status === 'completed' || !(m.player1Id && m.player2Id))) {
        const again = planReadyFlowGenerations('t', tour, ms, { makeKey, now: 1 });
        if (again.plans.length === 0) break;
      }
    }
    for (const p of plans) for (const { key, match } of p.matches) ms.push({ id: key, ...match } as M);
    ms = propagate(playAll(ms), tour);
  }
  return ms;
}

// ===== 참조 풀이 =====

describe('progression: ref resolution', () => {
  const groups = groupsOf(4, 4); // 16명
  const q: FlowStage = { id: 'q', name: '예선', order: 0, type: 'qualifying', groups: groups.map(g => ({ id: g.id, name: g.name, memberIds: g.playerIds })), flow: null };

  function koStage(slots: SourceRef[], extra: Partial<FlowStage['flow']> = {}): FlowStage {
    return { id: 'ko', name: '본선', order: 1, type: '', groups: [], flow: { generator: 'knockout', slots, ...extra } };
  }

  it('rank, bestOfRank (wildcard), entrant, bye refs resolve after groups complete', () => {
    const slots: SourceRef[] = [
      { kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 },
      { kind: 'bestOfRank', stageId: 'q', rank: 3, index: 1 },
      { kind: 'entrant', id: 'guest', name: '초청' },
      { kind: 'bye' },
    ];
    const tour = tournamentWith(groups, [q, koStage(slots)]);
    const pending = resolveFlowStage(createFlowContext(tour, qualMatches(groups)), 'ko');
    expect(pending.destinations[0].slots[0].state).toEqual({ state: 'pending', reason: 'source_incomplete' });
    const ms = playAll(qualMatches(groups));
    const res = resolveFlowStage(createFlowContext(tour, ms), 'ko');
    const ids = res.destinations[0].slots.map(s => (s.state.state === 'resolved' ? s.state.entrant.id : s.state.state));
    // A조: p01, p08, p09, p16 → 1위 p01. 3위들: p09(A), p10(B), p11(C), p12(D) → 전체 기록 동률이면 미해결... 모두 1승 2패, 점수 같음
    expect(ids[0]).toBe('p01');
    expect(ids[2]).toBe('guest');
    expect(ids[3]).toBe('empty');
    // 3위 네 명의 기록이 완전히 같고 추첨 규칙이 없으면 조 간 비교는 막힌다(동률 결정 필요)
    expect(ids[1]).toBe('blocked');
    expect(res.blockingTies.some(t => ['p09', 'p10', 'p11', 'p12'].every(id => t.ids.includes(id)))).toBe(true);
  });

  it('bestOfRank picks the same wildcards as selectQualifiers when records differ', () => {
    const g3 = groupsOf(4, 3); // A: p01 p08 p09, B: p02 p07 p10, C: p03 p06 p11, D: p04 p05 p12
    const q3: FlowStage = { ...q, groups: g3.map(g => ({ id: g.id, name: g.name, memberIds: g.playerIds })) };
    // 3위(모두 2패)가 세트마다 얻은 점수가 다르다: p09 9점 > p11 7점 > p10 3점 > p12 1점
    const thirdPts: Record<string, number> = { p09: 9, p10: 3, p11: 7, p12: 1 };
    const ms = qualMatches(g3).map(m => {
      const a = String(m.player1Id), b = String(m.player2Id);
      const side: 1 | 2 = strength(a) < strength(b) ? 1 : 2;
      const lp = thirdPts[side === 1 ? b : a] ?? 5;
      const set = side === 1 ? { player1Score: 11, player2Score: lp } : { player1Score: lp, player2Score: 11 };
      return { ...m, status: 'completed', winnerId: side === 1 ? a : b, sets: [set, set] } as M;
    });
    const slots: SourceRef[] = [{ kind: 'bestOfRank', stageId: 'q', rank: 3, index: 1 }, { kind: 'bestOfRank', stageId: 'q', rank: 3, index: 2 }];
    const tour = tournamentWith(g3, [q3, koStage(slots)]);
    const res = resolveFlowStage(createFlowContext(tour, ms), 'ko');
    const ids = res.destinations[0].slots.map(x => (x.state.state === 'resolved' ? x.state.entrant.id : x.state.state));
    expect(ids).toEqual(['p09', 'p11']);
    const sel = selectQualifiers(ms, resultContextFor(tour, 'standings', 'q'), { perGroup: 2, wildcards: 2 });
    expect(sel.qualifiers.filter(x => x.wildcard).map(x => x.id)).toEqual(ids);
  });

  it('rank range shorthand + distributeCross gives A1,C1,B2,D2 / B1,D1,A2,C2', () => {
    const d = distributeCross('q', ['gA', 'gB', 'gC', 'gD'], [1, 2], 2);
    expect(d[0].map(r => `${r.groupId}${r.rank}`)).toEqual(['gA1', 'gC1', 'gB2', 'gD2']);
    expect(d[1].map(r => `${r.groupId}${r.rank}`)).toEqual(['gB1', 'gD1', 'gA2', 'gC2']);
  });

  it('custom pairing A1 vs F2 (any slot ref) is honoured by generation', () => {
    const g6 = groupsOf(6, 3);
    const q6: FlowStage = { ...q, groups: g6.map(g => ({ id: g.id, name: g.name, memberIds: g.playerIds })) };
    const slots: SourceRef[] = [
      { kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'gF', rank: 2 },
      { kind: 'rank', stageId: 'q', groupId: 'gB', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'gE', rank: 2 },
    ];
    const tour = tournamentWith(g6, [q6, koStage(slots)]);
    const ms = playAll(qualMatches(g6));
    const { plans } = planReadyFlowGenerations('t', tour, ms, { makeKey, now: 1 });
    expect(plans).toHaveLength(1);
    const r1 = plans[0].matches.map(x => x.match).filter(m => m.round === 1);
    const ctx = createFlowContext(tour, ms);
    const res = resolveFlowStage(ctx, 'ko');
    const a1 = res.destinations[0].slots[0].state;
    const f2 = res.destinations[0].slots[1].state;
    expect(a1.state === 'resolved' && f2.state === 'resolved').toBe(true);
    if (a1.state === 'resolved' && f2.state === 'resolved') {
      expect(r1[0].player1Id).toBe(a1.entrant.id);
      expect(r1[0].player2Id).toBe(f2.entrant.id);
      expect(a1.entrant.groupId).toBe('gA');
      expect(f2.entrant.groupId).toBe('gF');
    }
    expect(r1[0].matchKey).toBe('R1-M1');
  });

  it('cross preset equals crossGroupSeedOrder + placeSeeds (current seeding)', () => {
    const gids = ['gA', 'gB', 'gC', 'gD'];
    const slots = presetCross({ stageId: 'q', groupIds: gids, perGroup: 2, avoidSameGroup: true });
    const cands = gids.flatMap(g => [1, 2].map(r => ({ id: `${g}${r}`, groupId: g, tier: r })));
    const expected = placeSeeds(crossGroupSeedOrder(cands, { avoidSameGroup: true }), 8).map(c => c?.id ?? 'bye');
    expect(slots.map(r => (r.kind === 'rank' ? `${r.groupId}${r.rank}` : 'bye'))).toEqual(expected);
  });

  it('BYE slots become 11:0 walkovers and empty refs (rank 4 of a 3-player group) become BYE', () => {
    const g3 = groupsOf(2, 3);
    const q3: FlowStage = { ...q, groups: g3.map(g => ({ id: g.id, name: g.name, memberIds: g.playerIds })) };
    const slots: SourceRef[] = [
      { kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'gB', rank: 4 },
      { kind: 'rank', stageId: 'q', groupId: 'gB', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'gA', rank: 2 },
    ];
    const tour = tournamentWith(g3, [q3, koStage(slots)]);
    const ms = playAll(qualMatches(g3));
    const { plans } = planReadyFlowGenerations('t', tour, ms, { makeKey, now: 1 });
    const m1 = plans[0].matches[0].match;
    expect(m1.isBye).toBe(true);
    expect(m1.status).toBe('completed');
    expect(m1.walkoverReason).toBe('bye');
    expect(m1.sets).toEqual([expect.objectContaining({ player1Score: 11, player2Score: 0 }), expect.objectContaining({ player1Score: 11, player2Score: 0 })]);
  });

  it('validation: duplicate refs, unknown group, forward refs, bracket size, rank/best overlap', () => {
    const bad = koStage([
      { kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 },
      { kind: 'rank', stageId: 'q', groupId: 'gZ', rank: 1 },
    ]);
    const codes = validateFlow([q, bad]).map(i => i.code);
    expect(codes).toContain('duplicate_ref');
    expect(codes).toContain('unknown_group');
    expect(codes).toContain('bracket_size');
    const fwd = validateFlow([{ ...koStage([{ kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 }, { kind: 'bye' }]), order: 0 }, { ...q, order: 1 }]);
    expect(fwd.map(i => i.code)).toContain('forward_ref');
    const overlap = validateFlow([q, koStage([{ kind: 'rank', stageId: 'q', groupId: 'gA', rank: 2 }, { kind: 'bestOfRank', stageId: 'q', rank: 2, index: 1 }])]);
    expect(overlap.map(i => i.code)).toContain('rank_and_best_overlap');
    const missingMatch = validateFlow([q, koStage([{ kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'gB', rank: 1 }]),
      { id: 'n', name: '다음', order: 2, type: '', groups: [], flow: { generator: 'knockout', slots: [{ kind: 'match', stageId: 'ko', matchKey: 'R3-M1', outcome: 'winner' }, { kind: 'bye' }] } }]);
    expect(missingMatch.map(i => i.code)).toContain('unknown_match');
  });

  it('duplicate entrant after resolution blocks the stage (error by default)', () => {
    const slots: SourceRef[] = [{ kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 }, { kind: 'entrant', id: 'p01' }];
    const tour = tournamentWith(groups, [q, koStage(slots)]);
    const res = resolveFlowStage(createFlowContext(tour, playAll(qualMatches(groups))), 'ko');
    expect(res.duplicates).toEqual(['p01']);
    expect(res.ready).toBe(false);
  });

  it('partial per-group resolution: an upper group fills as soon as its source groups finish', () => {
    // 1조 = A1, B2 / 2조 = C1, D2 → A·B조만 끝나도 1조를 만든다
    const st: FlowStage = { id: 'up', name: '상위', order: 1, type: '', groups: [], flow: { generator: 'round_robin', groups: [
      { id: 'u1', name: '1조', entrants: [{ kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'gB', rank: 2 }] },
      { id: 'u2', name: '2조', entrants: [{ kind: 'rank', stageId: 'q', groupId: 'gC', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'gD', rank: 2 }] },
    ] } };
    const tour = tournamentWith(groups, [q, st]);
    const ms = playAll(qualMatches(groups), m => m.groupId === 'gA' || m.groupId === 'gB');
    const { plans } = planReadyFlowGenerations('t', tour, ms, { makeKey, now: 1 });
    expect(plans.map(p => p.destinationKey)).toEqual(['g:u1']);
    expect(plans[0].matches).toHaveLength(1);
    expect(plans[0].matches[0].match.groupId).toBe('u1');
    // 이미 만든 조는 다시 만들지 않는다 (경기 존재 또는 생성 표시)
    const after = [...ms, ...plans[0].matches.map(x => ({ id: x.key, ...x.match } as M))];
    expect(planReadyFlowGenerations('t', tour, after, { makeKey, now: 1 }).plans).toHaveLength(0);
    expect(planReadyFlowGenerations('t', { ...tour, flowGenerated: { up: { 'g:u1': 5 } } }, ms, { makeKey, now: 1 }).plans).toHaveLength(0);
  });

  it('unresolved tie across different destinations blocks; within the same destination does not', () => {
    // A조 3명 순환 동률(모두 1승 1패, 같은 점수): 1위 → 토너먼트, 2·3위 → 같은 조
    const g = [{ id: 'gA', name: 'A조', playerIds: ['p01', 'p02', 'p03'], teamIds: [], stageId: 'q' }];
    const qA: FlowStage = { ...q, groups: [{ id: 'gA', name: 'A조', memberIds: ['p01', 'p02', 'p03'] }] };
    const ms: M[] = [
      win({ id: 'm1', stageId: 'q', groupId: 'gA', status: 'pending', player1Id: 'p01', player2Id: 'p02', player1Name: 'p01', player2Name: 'p02' }, 1),
      win({ id: 'm2', stageId: 'q', groupId: 'gA', status: 'pending', player1Id: 'p02', player2Id: 'p03', player1Name: 'p02', player2Name: 'p03' }, 1),
      win({ id: 'm3', stageId: 'q', groupId: 'gA', status: 'pending', player1Id: 'p03', player2Id: 'p01', player1Name: 'p03', player2Name: 'p01' }, 1),
    ];
    const ko: FlowStage = koStage([{ kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 }, { kind: 'entrant', id: 'x' }]);
    const sameDest: FlowStage = { id: 'low', name: '하위', order: 1, type: '', groups: [], flow: { generator: 'round_robin', groups: [{ id: 'l1', name: '1조', entrants: [{ kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'gA', rank: 2 }, { kind: 'rank', stageId: 'q', groupId: 'gA', rank: 3 }] }] } };
    const blocked = resolveFlowStage(createFlowContext(tournamentWith(g, [qA, ko]), ms), 'ko');
    expect(blocked.ready).toBe(false);
    expect(blocked.blockingTies).toHaveLength(1);
    expect(blocked.blockingTies[0].ids.sort()).toEqual(['p01', 'p02', 'p03']);
    const fine = resolveFlowStage(createFlowContext(tournamentWith(g, [qA, sameDest]), ms), 'low');
    expect(fine.ready).toBe(true);
    // 관리자 동률 결정을 기록하면 풀린다 (TieDecisionPanel과 같은 키)
    const tie = blocked.blockingTies[0];
    expect(tie.scope).toBe('gA');
    const key = tiebreakDecisionKey(tie.scope, tie.ids);
    const decided = tournamentWith(g, [qA, ko], { rules: { tiebreakDecisions: { [key]: { ids: ['p02', 'p01', 'p03'], scope: 'gA', decidedAt: 1 } } } });
    const r = resolveFlowStage(createFlowContext(decided, ms), 'ko');
    expect(r.ready).toBe(true);
    expect(r.destinations[0].slots[0].state).toMatchObject({ state: 'resolved', entrant: { id: 'p02' } });
  });

  it('manual override of a slot survives re-resolution until reset', () => {
    const slots: SourceRef[] = [{ kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'gB', rank: 1 }];
    const base = tournamentWith(groups, [q, koStage(slots)]);
    const ms = playAll(qualMatches(groups));
    const withOverride = { ...base, flowOverrides: { ko: { 'ko:1': { id: 'p16', name: 'p16', at: 9 } } } };
    const r1 = resolveFlowStage(createFlowContext(withOverride, ms), 'ko');
    const s1 = r1.destinations[0].slots[1];
    expect(s1.override?.id).toBe('p16');
    expect(s1.state.state === 'resolved' && s1.state.entrant.id).toBe('p16');
    // 결과가 바뀌어도(다시 풀어도) 관리자 값 유지
    const ms2 = playAll(qualMatches(groups), () => true, m => (strength(String(m.player1Id)) < strength(String(m.player2Id)) ? 2 : 1));
    const r2 = resolveFlowStage(createFlowContext(withOverride, ms2), 'ko');
    expect(r2.destinations[0].slots[1].state.state === 'resolved' && (r2.destinations[0].slots[1].state as { entrant: { id: string } }).entrant.id).toBe('p16');
    // 되돌리면 규칙 결과
    const r3 = resolveFlowStage(createFlowContext(base, ms), 'ko');
    expect(r3.destinations[0].slots[1].state.state === 'resolved' && (r3.destinations[0].slots[1].state as { entrant: { id: string } }).entrant.id).toBe('p02');
  });

  it('winner/loser refs of a knockout match', () => {
    const slots: SourceRef[] = [{ kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'gB', rank: 1 }];
    const next: FlowStage = { id: 'n', name: '다음', order: 2, type: '', groups: [], flow: { generator: 'knockout', slots: [{ kind: 'match', stageId: 'ko', matchKey: 'R1-M1', outcome: 'loser' }, { kind: 'entrant', id: 'x', name: 'X' }] } };
    const tour = tournamentWith(groups, [q, koStage(slots), next]);
    let ms = playAll(qualMatches(groups));
    const p1 = planReadyFlowGenerations('t', tour, ms, { makeKey, now: 1 });
    expect(p1.plans.map(p => p.stageId)).toEqual(['ko']);
    ms = [...ms, ...p1.plans[0].matches.map(x => ({ id: x.key, ...x.match } as M))];
    expect(resolveFlowStage(createFlowContext(tour, ms), 'n').destinations[0].slots[0].state).toEqual({ state: 'pending', reason: 'source_incomplete' });
    ms = playAll(ms);
    const res = resolveFlowStage(createFlowContext(tour, ms), 'n');
    expect(res.destinations[0].slots[0].state).toMatchObject({ state: 'resolved', entrant: { id: 'p02' } });
  });

  it('knockout keys, rounds limit and third place', () => {
    expect(knockoutMatchKeys(8).map(k => k.key)).toEqual(['R1-M1', 'R1-M2', 'R1-M3', 'R1-M4', 'R2-M1', 'R2-M2', 'R3-M1']);
    expect(knockoutMatchKeys(8, undefined, true).at(-1)?.key).toBe('P3');
    expect(knockoutMatchKeys(4, 1, true).map(k => k.key)).toEqual(['R1-M1', 'R1-M2']);
  });
});

// ===== 시드 =====

describe('progression: manual seeds', () => {
  const entrants = Array.from({ length: 6 }, (_, i) => ({ id: `e${i + 1}`, name: `E${i + 1}` }));

  it('standard: seeds at standard positions, BYEs go to top seeds, lot is reproducible', () => {
    const seeds = [{ id: 'e5', name: 'E5', seed: 1 }, { id: 'e2', name: 'E2', seed: 2 }];
    const a = seededDrawSlots(entrants, seeds, { mode: 'standard', lotSeed: 'abc' });
    const b = seededDrawSlots(entrants, seeds, { mode: 'standard', lotSeed: 'abc' });
    expect(a.slots.map(refKey)).toEqual(b.slots.map(refKey));
    expect(a.slots).toHaveLength(8);
    expect(a.slots[0]).toMatchObject({ kind: 'entrant', id: 'e5' }); // 1번 시드 맨 위
    expect(a.slots[1]).toEqual({ kind: 'bye' }); // 1번 시드가 BYE
    expect(a.slots[4]).toMatchObject({ kind: 'entrant', id: 'e2' }); // 표준 위치 [1,8,4,5,2,7,3,6]: 2번 시드는 아래쪽 반의 첫 자리
    expect(a.issues).toEqual([]);
  });

  it('custom: seed at the exact slot, duplicates/out-of-range reported', () => {
    const r = seededDrawSlots(entrants, [{ id: 'e1', name: 'E1', seed: 1, slot: 5 }, { id: 'e2', name: 'E2', seed: 1 }, { id: 'e3', name: 'E3', seed: 9 }], { mode: 'custom', lotSeed: 's' });
    expect(r.slots[5]).toMatchObject({ kind: 'entrant', id: 'e1' });
    expect(r.issues.map(i => i.code).sort()).toEqual(['seed_duplicate', 'seed_out_of_range']);
    expect(r.slots.filter(s => s.kind === 'entrant')).toHaveLength(6);
  });

  it('group heads: seed 1 → group 1, seed 2 → group 2, others drawn evenly', () => {
    const g = seededGroupDraw(entrants, [{ id: 'e6', name: 'E6', seed: 1 }, { id: 'e4', name: 'E4', seed: 2 }], 2, 'x');
    expect(g[0][0].id).toBe('e6');
    expect(g[1][0].id).toBe('e4');
    expect(g[0].length).toBe(3);
    expect(g[1].length).toBe(3);
  });
});

// ===== 템플릿·최종 순위 =====

const LOT = { tiebreak: { unresolved: 'lot', lotSeed: 'seed-1' } };

function assertUniquePlaces(places: Array<{ id: string; place: number; joint: boolean }>, n: number) {
  expect(places).toHaveLength(n);
  expect(new Set(places.map(p => p.id)).size).toBe(n);
  expect(places.map(p => p.place).sort((a, b) => a - b)).toEqual(Array.from({ length: n }, (_, i) => i + 1));
}

describe('flow templates + final ranking of every participant', () => {
  it('E1 European: qualifying → upper/lower groups → knockouts + classification → places 1..16', () => {
    const groups = groupsOf(4, 4);
    const stages = buildFlowTemplate('european', { qualifying: { id: 'q', name: '예선', groups }, groupSize: 4, idPrefix: 'e' });
    const fs = [{ ...stages[0], groups: groups.map(g => ({ id: g.id, name: g.name, memberIds: g.playerIds })) }, ...stages.slice(1)];
    expect(validateFlow(fs).filter(i => i.severity === 'error')).toEqual([]);
    expect(validateFlow(fs).filter(i => i.code === 'places_count' || i.code === 'unplaced_entrants')).toEqual([]);
    const tour = tournamentWith(groups, stages);
    expect(usesFlow(tour)).toBe(true);
    const ms = runFlow(tour, qualMatches(groups));
    const places = flowPlacements(ms, tour);
    assertUniquePlaces(places, 16);
    // 가장 강한 p01이 1위, 상위 그룹 4명이 1~4위 안에
    expect(places.find(p => p.place === 1)?.id).toBe('p01');
    expect(finalPlacementsFor(ms, tour)).toHaveLength(16);
    // 흐름 요약 문장
    const text = describeFlow(flowStagesOf(tour));
    expect(text[0]).toContain('예선 A조 1위 → 상위 그룹 1조');
    expect(text.join('\n')).toContain('하위 그룹 1조');
    expect(text.join('\n')).toContain('상위 토너먼트: 1~4위 결정');
  });

  it('E2 placement groups by same rank tier: 3rd places → 9–12, 4th → 13–16', () => {
    const groups = groupsOf(4, 4);
    const stages = buildFlowTemplate('placementTiers', { qualifying: { id: 'q', name: '예선', groups }, groupSize: 4, idPrefix: 't', perGroup: 2 });
    const tour = tournamentWith(groups, stages);
    const ms = runFlow(tour, qualMatches(groups));
    const places = flowPlacements(ms, tour);
    // 8강 패자는 순위결정전이 없으므로 공동 5위 (그 밖은 모두 단독 순위)
    expect(places).toHaveLength(16);
    expect(places.filter(p => p.place === 5 && p.joint)).toHaveLength(4);
    const thirds = ['p09', 'p10', 'p11', 'p12'];
    expect(places.filter(p => thirds.includes(p.id)).map(p => p.place).sort((a, b) => a - b)).toEqual([9, 10, 11, 12]);
  });

  it('runner-up playoff: 6 groups → 6 firsts + 2 best seconds direct + 4 seconds play off for the last 2 slots', () => {
    const groups = groupsOf(6, 4);
    const stages = buildFlowTemplate('runnerUpPlayoff', { qualifying: { id: 'q', name: '예선', groups }, groupSize: 4, idPrefix: 'r' });
    const po = stages.find(s => s.flow?.role === 'playoff')!;
    expect(po.flow!.slots!.map(r => (r.kind === 'bestOfRank' ? r.index : 0))).toEqual([3, 6, 4, 5]);
    const main = stages.at(-1)!;
    expect(main.flow!.slots).toHaveLength(16);
    expect(main.flow!.slots!.filter(r => r.kind !== 'bye')).toHaveLength(10);
    const fs = [{ ...stages[0], groups: groups.map(g => ({ id: g.id, name: g.name, memberIds: g.playerIds })) }, ...stages.slice(1)];
    expect(validateFlow(fs).filter(i => i.severity === 'error')).toEqual([]);
    // 조 간 비교가 완전히 같은 기록이면 추첨(저장된 seed)으로 정한다
    const tour = tournamentWith(groups, stages, { rules: LOT });
    const ms = runFlow(tour, qualMatches(groups));
    const places = flowPlacements(ms, tour);
    expect(places).toHaveLength(24);
    expect(new Set(places.map(p => p.id)).size).toBe(24);
    expect(places.find(p => p.place === 1)?.id).toBe('p01');
    // 결정전 패자 2명은 11~12위
    expect(places.filter(p => p.place >= 11 && p.place <= 12)).toHaveLength(2);
  });

  it('4 groups of 3, 8 of 12 qualify: 4 firsts + 2 best seconds + play-off (other 2 seconds vs 2 best thirds)', () => {
    const groups = groupsOf(4, 3);
    const q: FlowStage = { id: 'q', name: '예선', order: 0, type: 'qualifying', groups: groups.map(g => ({ id: g.id, name: g.name, memberIds: g.playerIds })), flow: { generator: 'round_robin', places: { from: 11, to: 12 } } };
    const po: FlowStage = { id: 'po', name: '결정전', order: 1, type: '', groups: [], flow: { generator: 'knockout', role: 'playoff', rounds: 1, places: { from: 9, to: 10 }, slots: [
      { kind: 'bestOfRank', stageId: 'q', rank: 2, index: 3 }, { kind: 'bestOfRank', stageId: 'q', rank: 3, index: 2 },
      { kind: 'bestOfRank', stageId: 'q', rank: 2, index: 4 }, { kind: 'bestOfRank', stageId: 'q', rank: 3, index: 1 },
    ] } };
    const order: SourceRef[] = [
      ...['gA', 'gB', 'gC', 'gD'].map(groupId => ({ kind: 'rank' as const, stageId: 'q', groupId, rank: 1 })),
      { kind: 'bestOfRank', stageId: 'q', rank: 2, index: 1 }, { kind: 'bestOfRank', stageId: 'q', rank: 2, index: 2 },
      { kind: 'match', stageId: 'po', matchKey: 'R1-M1', outcome: 'winner' }, { kind: 'match', stageId: 'po', matchKey: 'R1-M2', outcome: 'winner' },
    ];
    const ko: FlowStage = { id: 'ko', name: '본선', order: 2, type: '', groups: [], flow: { generator: 'knockout', slots: placeSeeds(order, 8).map(r => r ?? { kind: 'bye' as const }), thirdPlace: true, places: { from: 1, to: 8 } } };
    expect(validateFlow([q, po, ko]).filter(i => i.severity === 'error')).toEqual([]);
    expect(validateFlow([q, po, ko]).filter(i => i.code === 'places_count')).toEqual([]);
    const tour = tournamentWith(groups, [q, po, ko], { rules: LOT });
    const ms = runFlow(tour, qualMatches(groups));
    const places = flowPlacements(ms, tour);
    expect(places).toHaveLength(12);
    expect(new Set(places.map(p => p.id)).size).toBe(12);
    expect(places.filter(p => p.place >= 9).map(p => p.place).sort((a, b) => a - b)).toEqual([9, 10, 11, 12]); // 기본 고유 순위(M1b): 결정전 패자·남은 3위도 예선 성적 → 저장된 추첨(LOT)으로 갈린다
  });
});

// ===== 최종 순위: 토너먼트 단계 완료 판정·3/4위전 =====

describe('flow final ranking edge cases', () => {
  const groups = groupsOf(4, 4);
  const q: FlowStage = { id: 'q', name: '예선', order: 0, type: 'qualifying', groups: groups.map(g => ({ id: g.id, name: g.name, memberIds: g.playerIds })), flow: { generator: 'round_robin', places: { from: 9, to: 16 } } };
  const ko: FlowStage = { id: 'ko', name: '본선', order: 1, type: '', groups: [], flow: {
    generator: 'knockout', thirdPlace: true, places: { from: 1, to: 8 },
    slots: presetCross({ stageId: 'q', groupIds: groups.map(g => g.id), perGroup: 2, wildcards: 0, avoidSameGroup: true }),
  } };

  it('a knockout stage with empty later rounds is not treated as finished', () => {
    const tour = tournamentWith(groups, [q, ko]);
    let ms = playAll(qualMatches(groups));
    const { plans } = planReadyFlowGenerations('t', tour, ms, { makeKey, now: 1 });
    ms = [...ms, ...plans.flatMap(p => p.matches.map(x => ({ id: x.key, ...x.match } as M)))];
    // 8강만 끝내고 진출(4강 자리 채우기)은 아직: autoAdvance 꺼짐이나 트리거 반영 전과 같다
    ms = playAll(ms, m => m.stageId === 'ko' && m.round === 1);
    expect(flowPlacements(ms, tour).filter(p => p.place <= 8)).toEqual([]);
    // 4강까지 채우고 끝내도 결승·3/4위전이 남아 있으면 아직 정하지 않는다
    ms = playAll(propagate(ms, tour), m => m.stageId === 'ko' && m.round === 2);
    expect(flowPlacements(ms, tour).filter(p => p.place <= 8)).toEqual([]);
    // 모두 끝나면 1~4위 단독, 8강 패자 공동 5위
    ms = playAll(propagate(ms, tour));
    ms = playAll(propagate(ms, tour));
    const top = flowPlacements(ms, tour).filter(p => p.place <= 8);
    expect(top.filter(p => p.place <= 4).map(p => p.place).sort()).toEqual([1, 2, 3, 4]);
    expect(top.filter(p => p.place === 5)).toHaveLength(4);
  });

  it('a played third-place match decides 3/4 even when the tournament default is joint third', () => {
    const tour = tournamentWith(groups, [q, ko], { rules: { finalRanking: { thirdPlace: 'joint' } } });
    expect(resultContextFor(tour).rules.finalRanking.thirdPlace).toBe('joint');
    const ms = runFlow(tour, qualMatches(groups));
    const top = flowPlacements(ms, tour).filter(p => p.place <= 4);
    expect(top.map(p => p.place).sort()).toEqual([1, 2, 3, 4]);
    expect(top.every(p => !p.joint)).toBe(true);
  });
});

// ===== 단계 저장 가드 =====

describe('mergeFlowStages guard', () => {
  const groups = groupsOf(2, 4);
  const stored = [
    { id: 'q', name: '예선', type: 'qualifying', order: 0, groups },
    { id: 'f', name: '본선', type: 'finals', order: 1 },
  ];
  const tour = { id: 't', type: 'individual', stages: stored };
  const flowQ: FlowStage = { id: 'q', name: '예선', order: 0, type: 'qualifying', groups: [], flow: { generator: 'round_robin' } };

  it('refuses to drop a stored stage that has matches, even when the new list leaves it out', () => {
    const ms: M[] = [{ id: 'm1', stageId: 'f', status: 'completed', player1Id: 'p01', player2Id: 'p02' }];
    const withMatches = stagesWithMatchesOf(flowStagesOf(tour), ms);
    expect([...withMatches]).toEqual(['f']);
    expect(mergeFlowStages(stored, [flowQ], withMatches)).toMatchObject({ code: 'stage_has_matches', stageId: 'f' });
  });

  it('counts old qualifying matches written without stageId', () => {
    const ms = qualMatches(groups).map(m => ({ ...m, stageId: undefined }));
    const withMatches = stagesWithMatchesOf(flowStagesOf(tour), ms);
    expect([...withMatches]).toEqual(['q']);
    const k: FlowStage = { id: 'k', name: 'K', order: 1, type: '', groups: [], flow: { generator: 'knockout', slots: [{ kind: 'bye' }, { kind: 'bye' }] } };
    expect(mergeFlowStages(stored, [k], withMatches)).toMatchObject({ code: 'stage_has_matches', stageId: 'q' });
    // 경기 없는 단계는 지울 수 있다
    const ok = mergeFlowStages(stored, [flowQ], withMatches);
    expect('stages' in ok && ok.stages.map(x => x.id)).toEqual(['q']);
  });
});

// ===== 자리 수정 검증 =====

describe('checkOverride', () => {
  const groups = groupsOf(4, 4); // A1 p01, B1 p02, A2 p08, B2 p07
  const q: FlowStage = { id: 'q', name: '예선', order: 0, type: 'qualifying', groups: groups.map(g => ({ id: g.id, name: g.name, memberIds: g.playerIds })), flow: null };
  const ko: FlowStage = { id: 'ko', name: '본선', order: 1, type: '', groups: [], flow: { generator: 'knockout', slots: [
    { kind: 'rank', stageId: 'q', groupId: 'gA', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'gB', rank: 2 },
    { kind: 'rank', stageId: 'q', groupId: 'gB', rank: 1 }, { kind: 'rank', stageId: 'q', groupId: 'gA', rank: 2 },
  ] } };
  const tour = tournamentWith(groups, [q, ko]);
  const ctx = createFlowContext(tour, playAll(qualMatches(groups)));

  it('rejects an entrant already resolved in another slot of the stage', () => {
    expect(checkOverride(ctx, 'ko', 'ko:0', 'p02')).toBe('duplicate_entrant');
    expect(checkOverride(ctx, 'ko', 'ko:2', 'p02')).toBeNull(); // 같은 자리
    expect(checkOverride(ctx, 'ko', 'ko:0', 'p03')).toBeNull();
  });

  it('rejects after a generation marker or once matches exist', () => {
    expect(checkOverride(ctx, 'ko', 'ko:0', 'p03', { ko: { ko: 1 } })).toBe('already_generated');
    expect(checkOverride(ctx, 'ko', 'ko:0', 'p03', {}, () => true)).toBe('already_generated');
  });

  it('rejects unknown stage / slot keys', () => {
    expect(checkOverride(ctx, 'nope', 'ko:0', 'p03')).toBe('unknown_stage');
    expect(checkOverride(ctx, 'q', 'ko:0', 'p03')).toBe('unknown_stage'); // 흐름 없는 단계
    expect(checkOverride(ctx, 'ko', 'ko:4', 'p03')).toBe('unknown_slot');
    expect(checkOverride(ctx, 'ko', 'g:gA:0', 'p03')).toBe('unknown_slot');
  });

  it('clearing (empty = bye) or resetting (null) is allowed on an open slot', () => {
    expect(checkOverride(ctx, 'ko', 'ko:0', '')).toBeNull();
    expect(checkOverride(ctx, 'ko', 'ko:0', null)).toBeNull();
  });
});

// ===== 기존 대회 어댑터 =====

// 어댑터(legacyFlowOf) 자체를 검증한다. 기존 대회는 지금도 옛 본선 생성기(planFinals·FinalsSection)로 만든다.
// 실제 planFinals 결과와의 비교(와일드카드 포함)는 functions/src/lib/flow-advance.test.ts에 있다.
describe('legacy adapter', () => {
  it('adapter: old qualifying→finals tournaments resolve to the same first-round seeding as the legacy seeding modules', () => {
    const groups = groupsOf(4, 4);
    const tour = {
      id: 't', name: 'T', type: 'individual',
      stages: [{ id: 'q', name: '예선', type: 'qualifying', order: 0, groups }, { id: 'f', name: '본선', type: 'finals', order: 1 }],
      rules: { qualification: { perGroup: 2, avoidSameGroupFirstRound: true } },
    };
    expect(usesFlow(tour)).toBe(false);
    const ms = playAll(qualMatches(groups));
    // 기존 본선 배치 (computeFinalsSeeding·generate_finals와 같은 계산)
    const ctx = resultContextFor(tour, 'standings', 'q');
    const qual = selectQualifiers(ms, ctx, { perGroup: 2 });
    const legacy = placeSeeds(crossGroupSeedOrder(qual.qualifiers, { avoidSameGroup: true }), 8).map(q => q?.id ?? null);
    const stages = legacyFlowOf(tour, { perGroup: 2, wildcards: 0, avoidSameGroup: true, thirdPlace: true });
    const fctx = createFlowContext(tour, ms, { stages });
    const res = resolveFlowStage(fctx, 'f');
    const viaFlow = res.destinations[0].slots.map(s => (s.state.state === 'resolved' ? s.state.entrant.id : null));
    expect(viaFlow).toEqual(legacy);
    // 생성 결과도 같은 1라운드
    const plan = planDestinationMatches('t', tour, stages[1], res.destinations[0], { makeKey, now: 1 });
    const r1 = plan.matches.map(x => x.match).filter(m => m.round === 1);
    expect(r1.flatMap(m => [m.player1Id || null, m.player2Id || null])).toEqual(legacy);
  });

  it('wizard custom pairings (bracketArrangement custom, A1 vs F2) map to first-round slots', () => {
    const g6 = groupsOf(6, 3); // A1 p01, F2 p07, B1 p02, E2 p08
    const pairings = [{ position: 2, slot1: 'B1', slot2: 'E2' }, { position: 1, slot1: 'A1', slot2: 'F2' }];
    const tour = {
      id: 't', name: 'T', type: 'individual',
      stages: [{ id: 'q', name: '예선', type: 'qualifying', order: 0, groups: g6 }, { id: 'f', name: '본선', type: 'finals', order: 1 }],
      finalsConfig: { bracketArrangement: 'custom', customBracketPairings: pairings },
    };
    const gids = g6.map(g => g.id);
    expect(customPairingSlots(tour, 'q', gids)?.map(refKey)).toEqual(['rank:q:gA:1', 'rank:q:gF:2', 'rank:q:gB:1', 'rank:q:gE:2']);
    // 읽을 수 없는 자리(없는 조)가 있거나 직접 대진이 아니면 쓰지 않는다
    expect(customPairingSlots({ finalsConfig: { bracketArrangement: 'custom', customBracketPairings: [{ position: 1, slot1: 'A1', slot2: 'Z2' }] } }, 'q', gids)).toBeNull();
    expect(customPairingSlots({ finalsConfig: { bracketArrangement: 'cross_group', customBracketPairings: pairings } }, 'q', gids)).toBeNull();
    const ms = playAll(qualMatches(g6));
    const stages = legacyFlowOf(tour, { perGroup: 2, wildcards: 0, avoidSameGroup: true, thirdPlace: false });
    const res = resolveFlowStage(createFlowContext(tour, ms, { stages }), 'f');
    const plan = planDestinationMatches('t', tour, stages[1], res.destinations[0], { makeKey, now: 1 });
    const r1 = plan.matches.map(x => x.match).filter(m => m.round === 1);
    expect(r1.map(m => [m.player1Id, m.player2Id])).toEqual([['p01', 'p07'], ['p02', 'p08']]);
  });
});
