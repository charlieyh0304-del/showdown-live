/**
 * M1b 대진·순위 보완 테스트: 전원 고유 순위 기본, 순위 산출 범위·범위 밖 처리, 와일드카드 세부, 기록 재순위 시드,
 * 조건부 추첨 포트, 조 편성 추첨 제약, 이월, 부분 진출 조(순위별 최종 순위), BYE 집계 스위치, 쌍방 불참·DNP,
 * 더블 라운드로빈, 성별 시상, 관리자 순위 이동. 실제 대회 재현 픽스처(docs/05 부록 8)를 포함한다.
 */
import { describe, it, expect } from 'vitest';
import {
  createFlowContext,
  describeFlow,
  flowStagesOf,
  matchOutcome,
  presetCrossVariant,
  presetPotDraw,
  presetRecordSeed,
  resolveFlowStage,
  seededDrawSlots,
  validateFlow,
  type FlowGroup,
  type FlowStage,
  type SourceRef,
  type StageFlow,
} from './progression';
import { circleRoundRobin, planReadyFlowGenerations } from './flowGenerate';
import { allPlacesStages, fifthToEighthStage, flowStageToStored, mergeFlowStages, quickBuild, sameRankPairsStage } from './flowTemplates';
import { applyAdminPlaces, computeFinalPlacements, computeFinalRanking, finalRankingFor, flowRanking, genderAwards, type Placement } from './finalRanking';
import { drawGroups, drawPots, evenGroupSizes, parseRankingList, seedGroupsForKnockout, snakeGroupIndex } from './flowDraw';
import { orderByRecord } from './recordOrder';
import { rankMatches } from './qualification';
import { aggregateStandings, normalizeResults, resultContextFor, type MatchLike } from './standings';

// ===== 도우미 (progression.test.ts와 같은 방식) =====

type M = MatchLike & { id: string; [k: string]: unknown };
let keyN = 0;
const makeKey = () => `k${++keyN}`;
const strength = (id: string) => Number(id.replace(/\D/g, ''));
const LOT = { tiebreak: { unresolved: 'lot', lotSeed: 'seed-1' } };

function win(m: M, side: 1 | 2): M {
  const winnerId = side === 1 ? m.player1Id : m.player2Id;
  const set = side === 1 ? { player1Score: 11, player2Score: 5 } : { player1Score: 5, player2Score: 11 };
  return { ...m, status: 'completed', winnerId, sets: [set, set] };
}

function playAll(ms: M[], pick?: (m: M) => 1 | 2): M[] {
  return ms.map(m => {
    if (m.status === 'completed') return m;
    const a = String(m.player1Id || '');
    const b = String(m.player2Id || '');
    if (!a || !b) return m;
    return win(m, pick ? pick(m) : strength(a) < strength(b) ? 1 : 2);
  });
}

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
      // 한쪽이 영영 비면(BYE 경로) 남은 쪽 부전승
      return next;
    });
  }
  return out;
}

type G = { id: string; name: string; playerIds: string[]; teamIds: string[]; stageId: string };

/** 조 크기 목록대로 지그재그 배치 (p01 → A, p02 → B ...). 강한 선수가 고르게 퍼진다. */
function groupsWith(sizes: number[], prefix = 'g'): G[] {
  const groups: G[] = sizes.map((_, i) => ({ id: `${prefix}${String.fromCharCode(65 + i)}`, name: `${String.fromCharCode(65 + i)}조`, playerIds: [], teamIds: [], stageId: 'q' }));
  let p = 1;
  const total = sizes.reduce((a, b) => a + b, 0);
  for (let row = 0; p <= total; row++) {
    const order = row % 2 === 0 ? groups.map((_, i) => i) : groups.map((_, i) => groups.length - 1 - i);
    for (const gi of order) if (groups[gi].playerIds.length < sizes[gi] && p <= total) groups[gi].playerIds.push(`p${String(p++).padStart(2, '0')}`);
  }
  return groups;
}

function qualMatches(groups: G[]): M[] {
  const out: M[] = [];
  for (const g of groups) {
    for (const { a, b } of circleRoundRobin(g.playerIds)) {
      out.push({ id: makeKey(), stageId: 'q', groupId: g.id, status: 'pending', type: 'individual', player1Id: a, player2Id: b, player1Name: a, player2Name: b, sets: [] });
    }
  }
  return out;
}

const qStage = (groups: G[], flow: StageFlow = { generator: 'round_robin' }): FlowStage => ({ id: 'q', name: '예선', order: 0, type: 'qualifying', groups: groups.map(g => ({ id: g.id, name: g.name, memberIds: g.playerIds })), flow });

function tournamentWith(groups: G[], flowStages: FlowStage[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  const stages = flowStages.map(s => (s.id === 'q' ? { ...flowStageToStored(s), groups } : flowStageToStored(s)));
  return { id: 't', name: 'T', type: 'individual', stages, ...extra };
}

function runFlow(tour: Record<string, unknown>, start: M[], pick?: (m: M) => 1 | 2): M[] {
  let ms = playAll(start, pick);
  for (let guard = 0; guard < 40; guard++) {
    const { plans } = planReadyFlowGenerations('t', tour, ms, { makeKey, now: 1 });
    for (const p of plans) for (const { key, match } of p.matches) ms.push({ id: key, ...match } as M);
    const before = JSON.stringify(ms.map(m => [m.id, m.status, m.player1Id, m.player2Id]));
    ms = propagate(playAll(propagate(ms, tour), pick), tour);
    if (plans.length === 0 && before === JSON.stringify(ms.map(m => [m.id, m.status, m.player1Id, m.player2Id]))) break;
  }
  return ms;
}

function assertUniquePlaces(places: Array<{ id: string; place: number }>, n: number) {
  expect(places).toHaveLength(n);
  expect(new Set(places.map(p => p.id)).size).toBe(n);
  expect(places.map(p => p.place).sort((a, b) => a - b)).toEqual(Array.from({ length: n }, (_, i) => i + 1));
}

const rank = (groupId: string, r: number, stageId = 'q'): SourceRef => ({ kind: 'rank', stageId, groupId, rank: r });
const loser = (stageId: string, matchKey: string): SourceRef => ({ kind: 'match', stageId, matchKey, outcome: 'loser' });
const koStage = (id: string, name: string, order: number, flow: Omit<StageFlow, 'generator'>): FlowStage => ({ id, name, order, type: '', groups: [], flow: { generator: 'knockout', ...flow } });
const rrStage = (id: string, name: string, order: number, groups: FlowGroup[], flow: Omit<StageFlow, 'generator' | 'groups'> = {}): FlowStage => ({
  id, name, order, type: '', groups: groups.map(g => ({ id: g.id, name: g.name, memberIds: [] })), flow: { generator: 'round_robin', groups, ...flow },
});

// ===== 기본: 전원 고유 순위 =====

describe('M1b default unique places', () => {
  const ko = (label: string, a: string, b: string, w: string | null, extra: Record<string, unknown> = {}): M => ({
    id: makeKey(), stageId: 'fin', status: w ? 'completed' : 'pending', type: 'individual', player1Id: a, player2Id: b, player1Name: a, player2Name: b,
    roundLabel: label, bracketRound: label, winnerId: w, sets: w ? [{ player1Score: w === a ? 11 : 3, player2Score: w === a ? 3 : 11 }, { player1Score: w === a ? 11 : 3, player2Score: w === a ? 3 : 11 }] : [], ...extra,
  });
  const g = (a: string, b: string, w: string, gid: string, pts = 5): M => ({ id: makeKey(), stageId: 'q', groupId: gid, status: 'completed', type: 'individual', player1Id: a, player2Id: b, player1Name: a, player2Name: b, winnerId: w, sets: [{ player1Score: w === a ? 11 : pts, player2Score: w === a ? pts : 11 }, { player1Score: w === a ? 11 : pts, player2Score: w === a ? pts : 11 }] });
  // 예선 4조 × 3명: 8강 = 각 조 1·2위. 8강 패자 e,f,g,h는 예선 기록이 모두 다르다.
  const quals = [
    g('a', 'e', 'a', 'A', 1), g('a', 'x1', 'a', 'A'), g('e', 'x1', 'e', 'A', 1),
    g('b', 'f', 'b', 'B', 2), g('b', 'x2', 'b', 'B'), g('f', 'x2', 'f', 'B', 2),
    g('c', 'g', 'c', 'C', 3), g('c', 'x3', 'c', 'C'), g('g', 'x3', 'g', 'C', 3),
    g('d', 'h', 'd', 'D', 4), g('d', 'x4', 'd', 'D'), g('h', 'x4', 'h', 'D', 4),
  ];
  const bracket = [
    ko('8강', 'a', 'e', 'a'), ko('8강', 'b', 'f', 'b'), ko('8강', 'c', 'g', 'c'), ko('8강', 'd', 'h', 'd'),
    ko('4강', 'a', 'b', 'a'), ko('4강', 'c', 'd', 'd'), ko('결승', 'a', 'd', 'a'), ko('3/4위 결정전', 'b', 'c', 'b', { stageId: 'fin_3rd' }),
  ];
  it('quarterfinal losers get unique places 5..8 by qualifying record (default), joint only as an option', () => {
    const view = finalRankingFor([...quals, ...bracket], { stages: [{ id: 'q', type: 'qualifying' }, { id: 'fin', type: 'finals' }] });
    const byId = new Map(view.placements.map(p => [p.id, p]));
    // 예선 2위들 중 점수 득실이 좋은 순 (h: 4점 내줌 → 가장 적게 짐?) 패배 점수 pts가 클수록 득실이 낫다
    expect([5, 6, 7, 8].map(p => view.placements.find(x => x.place === p)?.id)).toEqual(['h', 'g', 'f', 'e']);
    expect(byId.get('e')?.joint).toBe(false);
    // 예선 탈락(조 3위)도 전원 순위: 9~12위
    expect(view.placements.filter(p => p.place >= 9).map(p => p.id).sort()).toEqual(['x1', 'x2', 'x3', 'x4']);
    assertUniquePlaces(view.placements, 12);
    const joint = finalRankingFor([...quals, ...bracket], { stages: [{ id: 'q', type: 'qualifying' }, { id: 'fin', type: 'finals' }], rules: { finalRanking: { fifthToEighth: 'joint' } } });
    expect(joint.placements.filter(p => p.place === 5)).toHaveLength(4);
  });

  it('ranking up to 4: out-of-range unranked (with round reached) / joint per round / by record', () => {
    const base = { stages: [{ id: 'q', type: 'qualifying' }, { id: 'fin', type: 'finals' }] };
    const un = finalRankingFor([...quals, ...bracket], { ...base, rules: { finalRanking: { rankingUpTo: 4 } } });
    expect(un.placements.map(p => p.place)).toEqual([1, 2, 3, 4]);
    expect(un.unranked.find(u => u.id === 'e')?.reached.round).toBe(8);
    expect(un.unranked.find(u => u.id === 'x1')?.reached.round).toBe(0);
    const jr = finalRankingFor([...quals, ...bracket], { ...base, rules: { finalRanking: { rankingUpTo: 4, outOfRange: 'joint_round' } } });
    expect(jr.placements.filter(p => p.place === 5).map(p => p.id).sort()).toEqual(['e', 'f', 'g', 'h']);
    expect(jr.placements.filter(p => p.place === 9).map(p => p.id).sort()).toEqual(['x1', 'x2', 'x3', 'x4']);
    const rec = finalRankingFor([...quals, ...bracket], { ...base, rules: { finalRanking: { rankingUpTo: 4, outOfRange: 'record' } } });
    assertUniquePlaces(rec.placements, 12);
  });

  it('no third-place match: semifinal losers by record (unique); explicit joint 3rd still joint', () => {
    const noThird = bracket.slice(0, 7);
    const p = computeFinalPlacements({ matches: [...quals, ...noThird], ctx: resultContextFor({}) });
    expect(p.filter(x => x.place === 3)).toHaveLength(1);
    const j = computeFinalPlacements({ matches: [...quals, ...noThird], ctx: resultContextFor({ rules: { finalRanking: { thirdPlace: 'joint' } } }) });
    expect(j.filter(x => x.place === 3)).toHaveLength(2);
  });

  it('identical records with no stored seed stay unresolved (never ordered silently); lot seed decides reproducibly', () => {
    const p = computeFinalPlacements({ matches: bracket, ctx: resultContextFor({}) });
    expect(p.filter(x => x.place === 5).every(x => x.unresolved)).toBe(true);
    const lot = { rules: LOT };
    const a = computeFinalPlacements({ matches: bracket, ctx: resultContextFor(lot), tournament: lot });
    const b = computeFinalPlacements({ matches: bracket, ctx: resultContextFor(lot), tournament: lot });
    expect(a.filter(x => x.place >= 5).map(x => x.place).sort()).toEqual([5, 6, 7, 8]);
    expect(a.map(x => x.id)).toEqual(b.map(x => x.id));
  });

  it('admin moves a player (swap, survives recompute) and DNP is removed from the ranking', () => {
    const t = { stages: [{ id: 'q', type: 'qualifying' }, { id: 'fin', type: 'finals' }], placeOverrides: { e: { place: 5, at: 1 } }, dnp: { x4: true } };
    const v = finalRankingFor([...quals, ...bracket], t);
    expect(v.placements.find(p => p.id === 'e')).toMatchObject({ place: 5, basis: 'admin' });
    expect(v.placements.find(p => p.id === 'h')?.place).toBe(8);
    expect(v.unranked.find(u => u.id === 'x4')?.reason).toBe('dnp');
    assertUniquePlaces(v.placements, 11);
    // 순수 함수: 같은 입력이면 같은 결과
    expect(applyAdminPlaces({ placements: [], unranked: [] }, t)).toEqual({ placements: [], unranked: [] });
  });

  it('pending 3/4 match: semifinal losers stay undecided and group-stage losers wait (no early places)', () => {
    const base = { stages: [{ id: 'q', type: 'qualifying' }, { id: 'fin', type: 'finals' }] };
    const pending = [...bracket.slice(0, 7), ko('3/4위 결정전', 'b', 'c', null, { stageId: 'fin_3rd' })];
    const v = finalRankingFor([...quals, ...pending], base);
    expect(v.placements.map(p => [p.id, p.place])).toEqual([['a', 1], ['d', 2], ['h', 5], ['g', 6], ['f', 7], ['e', 8]]);
    expect(v.placements.some(p => ['b', 'c', 'x1', 'x2', 'x3', 'x4'].includes(p.id))).toBe(false);
    // 범위 4위까지 + 범위 밖 '순위 없음'이어도 4강 패자를 예선 탈락으로 내보내지 않는다
    const capped = finalRankingFor([...quals, ...pending], { ...base, rules: { finalRanking: { rankingUpTo: 4 } } });
    expect(capped.unranked.some(u => u.id === 'b' || u.id === 'c')).toBe(false);
    expect(capped.placements.map(p => p.id)).toEqual(['a', 'd']);
    // 3/4위전이 끝나면 전원 고유 순위
    assertUniquePlaces(finalRankingFor([...quals, ...bracket], base).placements, 12);
  });

  it('pending 5-8 placement matches: quarterfinal losers are not placed by qualifying record meanwhile', () => {
    const base = { stages: [{ id: 'q', type: 'qualifying' }, { id: 'fin', type: 'finals' }] };
    const c58 = (w1: string | null, w2: string | null) => [ko('5-8위 결정전', 'e', 'h', w1, { stageId: 'fin_5to8' }), ko('5-8위 결정전', 'f', 'g', w2, { stageId: 'fin_5to8' })];
    const v = finalRankingFor([...quals, ...bracket, ...c58(null, null)], base);
    expect(v.placements.map(p => [p.id, p.place])).toEqual([['a', 1], ['d', 2], ['b', 3], ['c', 4]]);
    // 교차전이 끝나면 승자 5·6위, 패자 7·8위, 예선 탈락 9~12위
    const done = finalRankingFor([...quals, ...bracket, ...c58('e', 'f')], base);
    expect(done.placements.filter(p => p.place === 5 || p.place === 6).map(p => p.id).sort()).toEqual(['e', 'f']);
    expect(done.placements.filter(p => p.place >= 9).map(p => p.id).sort()).toEqual(['x1', 'x2', 'x3', 'x4']);
    assertUniquePlaces(done.placements, 12);
  });

  it('admin place moves settle an unresolved joint place one player at a time', () => {
    const view = computeFinalRanking({ matches: bracket, ctx: resultContextFor({}) });
    expect(view.placements.filter(p => p.place === 5 && p.unresolved)).toHaveLength(4);
    const one = applyAdminPlaces(view, { placeOverrides: { e: { place: 5, at: 1 } } });
    expect(one.placements.find(p => p.id === 'e')).toMatchObject({ place: 5, joint: false, basis: 'admin' });
    expect(one.placements.filter(p => p.place === 6).map(p => p.id).sort()).toEqual(['f', 'g', 'h']);
    const all = applyAdminPlaces(view, { placeOverrides: { e: { place: 5, at: 1 }, f: { place: 6, at: 2 }, g: { place: 7, at: 3 } } });
    expect(all.placements.filter(p => p.place >= 5).map(p => [p.id, p.place, p.joint, !!p.unresolved])).toEqual([['e', 5, false, false], ['f', 6, false, false], ['g', 7, false, false], ['h', 8, false, false]]);
  });

  it('place override survives a recompute after results change', () => {
    const t = { stages: [{ id: 'q', type: 'qualifying' }, { id: 'fin', type: 'finals' }], placeOverrides: { e: { place: 5, at: 1 } } };
    expect(finalRankingFor([...quals, ...bracket], t).placements.find(p => p.id === 'e')?.place).toBe(5);
    expect(finalRankingFor([...quals, ...bracket], t).placements.find(p => p.id === 'g')?.place).toBe(6);
    // 결과 수정: h의 예선 패배 점수를 0으로 바꾼다(h가 8강 패자 중 기록 최하위) → 다시 계산해도 e는 5위, 나머지는 새 기록순
    const edited = quals.map(m => (m.player1Id === 'd' && m.player2Id === 'h' ? g('d', 'h', 'd', 'D', 0) : m));
    const v = finalRankingFor([...edited, ...bracket], t);
    expect(v.placements.find(p => p.id === 'e')).toMatchObject({ place: 5, basis: 'admin' });
    expect([6, 7, 8].map(n => v.placements.find(p => p.place === n)?.id)).toEqual(['f', 'g', 'h']);
    expect(new Set(v.placements.map(p => p.place)).size).toBe(v.placements.length);
  });
});

// ===== 기록 순서 · 추첨 =====

describe('record ordering, pots, group draw', () => {
  it('wildcard vsTopN: only matches against the own group top 2 count (groups of 4 and 3), changing the order', () => {
    const groups = groupsWith([4, 4, 3]);
    const [A, B, C] = groups.map(g => g.id);
    // A3 p07: 상위 2명에게 9:11로 아깝게 지고 4위를 11:9로 이김 / B3 p08: 상위에 5:11, 4위를 11:0 / C3 p09: 상위에 0:11
    const score = (w: string, l: string): [number, number] => {
      if (l === 'p07') return [11, 9];
      if (w === 'p07' && l === 'p11') return [11, 9];
      if (w === 'p08' && l === 'p10') return [11, 0];
      if (l === 'p09') return [11, 0];
      return [11, 5];
    };
    const quals = qualMatches(groups).map(m => {
      const a = String(m.player1Id);
      const b = String(m.player2Id);
      const [w, l] = strength(a) < strength(b) ? [a, b] : [b, a];
      const [ws, ls] = score(w, l);
      const set = w === a ? { player1Score: ws, player2Score: ls } : { player1Score: ls, player2Score: ws };
      return { ...m, status: 'completed', winnerId: w, sets: [set, set] } as M;
    });
    const best = (index: number, vsTopN?: number): SourceRef => ({ kind: 'bestOfRank', stageId: 'q', rank: 3, index, criteria: ['win_rate', 'set_difference_per_match', 'point_difference_per_match'], ...(vsTopN ? { vsTopN } : {}) });
    const order = (vsTopN?: number) => {
      const t = tournamentWith(groups, [qStage(groups), koStage('ko', '4강', 1, { slots: [rank(A, 1), best(1, vsTopN), rank(B, 1), best(2, vsTopN)] })], { rules: LOT });
      const slots = resolveFlowStage(createFlowContext(t, quals), 'ko').destinations[0].slots;
      return [1, 3].map(i => { const st = slots[i].state; return st.state === 'resolved' ? st.entrant.id : null; });
    };
    // 전체 기록: 승률·세트 득실 같음 → 경기당 점수 득실 B3(-2/3) > A3(-4/3)
    expect(order()).toEqual(['p08', 'p07']);
    // 상위 2명과의 경기만: A3(-4) > B3(-12). 3명 조 C3(-22)는 어느 쪽이든 3순위
    expect(order(2)).toEqual(['p07', 'p08']);
    expect(groups.find(g => g.id === C)?.playerIds).toContain('p09');
  });

  it('win rate and per-match criteria are fair across unequal group sizes', () => {
    const rows = [
      { id: 'a', row: { id: 'a', name: 'a', played: 4, wins: 2, draws: 0, losses: 2, walkoverWins: 0, walkoverLosses: 0, points: 2, setsWon: 4, setsLost: 4, pointsFor: 80, pointsAgainst: 80 } },
      { id: 'b', row: { id: 'b', name: 'b', played: 2, wins: 2, draws: 0, losses: 0, walkoverWins: 0, walkoverLosses: 0, points: 2, setsWon: 4, setsLost: 0, pointsFor: 44, pointsAgainst: 10 } },
    ];
    expect(orderByRecord(rows, x => x.id, x => x.row, ['points'], { scope: 's' }).ordered.every(o => o.tied)).toBe(true);
    expect(orderByRecord(rows, x => x.id, x => x.row, ['win_rate'], { scope: 's' }).ordered.map(o => o.item.id)).toEqual(['b', 'a']);
  });

  it('pot draw: group winners fixed, opponents drawn from the 2nd/3rd pool, same group avoided, reproducible', () => {
    const fixed = ['A', 'B', 'C', 'D'].map(g => ({ id: `${g}1`, name: `${g}1`, groupId: g }));
    const pool = ['A', 'B', 'C', 'D'].map(g => ({ id: `${g}2`, name: `${g}2`, groupId: g }));
    const slots = [fixed[0], 'p', fixed[1], 'p', fixed[2], 'p', fixed[3], 'p'];
    const r1 = drawPots(slots, new Map([['p', pool]]), { seed: 's1', avoidSameGroup: true, avoidSameAffiliation: false })!;
    const r2 = drawPots(slots, new Map([['p', pool]]), { seed: 's1', avoidSameGroup: true, avoidSameAffiliation: false })!;
    expect([...r1.assignment.entries()]).toEqual([...r2.assignment.entries()]);
    expect(r1.relaxed).toBe('none');
    for (let k = 0; k < 4; k++) expect(r1.assignment.get(2 * k + 1)!.groupId).not.toBe(fixed[k].groupId);
    // 다른 seed는 (보통) 다른 결과지만 제약은 지킨다
    const r3 = drawPots(slots, new Map([['p', pool]]), { seed: 'other', avoidSameGroup: true, avoidSameAffiliation: false })!;
    for (let k = 0; k < 4; k++) expect(r3.assignment.get(2 * k + 1)!.groupId).not.toBe(fixed[k].groupId);
    // 같은 소속 피하기를 지킬 수 없으면 소속 제약을 풀고 알린다
    const aff = { A1: 'X', A2: 'X', B1: 'X', B2: 'X', C1: 'X', C2: 'X', D1: 'X', D2: 'X' };
    const r4 = drawPots(slots, new Map([['p', pool]]), { seed: 's1', avoidSameGroup: true, avoidSameAffiliation: true, affiliations: aff })!;
    expect(r4.relaxed).toBe('affiliation');
  });

  it('pot draw inside a flow (2021 WILL-CUP men: group winners vs a 2nd/3rd pool) resolves with the stored seed', () => {
    const groups = groupsWith([4, 4, 4, 4]);
    const gids = groups.map(g => g.id);
    const { slots, pots } = presetPotDraw({ fixed: gids.map(g => rank(g, 1)), pool: [...gids.map(g => rank(g, 2)), ...gids.map(g => rank(g, 3))], size: 16 });
    const ko = koStage('ko', '16강', 1, { slots, pots, draw: { avoidSameGroup: true }, thirdPlace: true, places: { from: 1, to: 12 } });
    const stages = [qStage(groups), ko];
    expect(validateFlow(stages).filter(i => i.severity === 'error')).toEqual([]);
    const noSeed = tournamentWith(groups, stages, { rules: LOT });
    const ms = playAll(qualMatches(groups));
    const pending = resolveFlowStage(createFlowContext(noSeed, ms), 'ko');
    expect(pending.ready).toBe(false); // 추첨 seed 없음
    const tour = tournamentWith(groups, stages, { rules: LOT, drawSeed: 'draw-2021' });
    const a = resolveFlowStage(createFlowContext(tour, ms), 'ko');
    const b = resolveFlowStage(createFlowContext(tour, ms), 'ko');
    expect(a.ready).toBe(true);
    const ids = (r: typeof a) => r.destinations[0].slots.map(s => (s.state.state === 'resolved' ? s.state.entrant.id : '-'));
    expect(ids(a)).toEqual(ids(b));
    // 조 1위와 같은 조 출신은 1라운드에서 만나지 않는다
    const slotsR = a.destinations[0].slots;
    for (let k = 0; k + 1 < slotsR.length; k += 2) {
      const x = slotsR[k].state;
      const y = slotsR[k + 1].state;
      if (x.state === 'resolved' && y.state === 'resolved') expect(x.entrant.groupId).not.toBe(y.entrant.groupId);
    }
  });

  it('group draw: host fixed at A1, last champion at L1, snake seeding, same-province separation', () => {
    const entrants = Array.from({ length: 36 }, (_, i) => ({ id: `e${i + 1}`, name: `선수${i + 1}`, affiliation: `시도${(i % 18) + 1}` }));
    const r = drawGroups({ entrants, groupSizes: evenGroupSizes(36, 12), fixed: [{ id: 'e5', group: 0, position: 0 }, { id: 'e9', group: 11, position: 0 }], avoidSameAffiliation: true, lotSeed: 'x' });
    expect(r.groups[0][0]?.id).toBe('e5');
    expect(r.groups[11][0]?.id).toBe('e9');
    expect(r.issues).toEqual([]);
    for (const g of r.groups) {
      const affs = g.map(e => e?.affiliation);
      expect(new Set(affs).size).toBe(affs.length);
    }
    // 재현
    expect(drawGroups({ entrants, groupSizes: evenGroupSizes(36, 12), lotSeed: 'x' })).toEqual(drawGroups({ entrants, groupSizes: evenGroupSizes(36, 12), lotSeed: 'x' }));
    // EC 2020: 랭킹 스네이크 A = 1,16,17,32
    const ranked = Array.from({ length: 32 }, (_, i) => ({ id: `r${i + 1}`, name: `r${i + 1}` }));
    const snake = drawGroups({ entrants: ranked, groupSizes: evenGroupSizes(32, 8), ranking: ranked.map(e => e.id), lotSeed: 'x' });
    expect(snake.groups[0].map(e => e?.id)).toEqual(['r1', 'r16', 'r17', 'r32']);
    expect(snake.groups[7].map(e => e?.id)).toEqual(['r8', 'r9', 'r24', 'r25']);
    expect(snakeGroupIndex(8, 8)).toBe(7);
  });

  it('ranking list paste: numbered lines, tabs, parentheses; unknown names reported', () => {
    const people = [{ id: 'a', name: '김하나' }, { id: 'b', name: '이둘' }, { id: 'c', name: '박셋' }];
    const r = parseRankingList('2. 이둘 (서울)\n1위 김하나\t부산\n없는사람\n3) 박셋', people);
    expect(r.order).toEqual(['a', 'b', 'c']);
    expect(r.affiliations).toEqual({ b: '서울', a: '부산' });
    expect(r.unknown).toEqual(['없는사람']);
  });

  it('seeds 1-4 into the groups whose winners sit at standard seed positions (제2회 대제전: A1, H1, D1, E1)', () => {
    const gids = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
    // 제2회 대제전 16강 자리: ①A1-B2 ②C1-D2 ③E1-F2 ④G1-H2 ⑤B1-A2 ⑥D1-C2 ⑦F1-E2 ⑧H1-G2
    const order = [['A', 1], ['B', 2], ['C', 1], ['D', 2], ['E', 1], ['F', 2], ['G', 1], ['H', 2], ['B', 1], ['A', 2], ['D', 1], ['C', 2], ['F', 1], ['E', 2], ['H', 1], ['G', 2]] as const;
    const at = (slot: number) => ({ groupId: order[slot][0], rank: order[slot][1] });
    const seeds = seedGroupsForKnockout(16, at, 4);
    expect(seeds[0]).toBe('A'); // 시드1: 맨 위 자리의 조
    // 시드 1~4의 조 1위 자리는 서로 다른 사분면 (1·2는 결승, 1~4는 4강에서야 만난다) — 문서의 A1·H1·D1·E1도 이 성질
    const quarter = (g: string | null) => Math.floor(order.findIndex(([x, r]) => x === g && r === 1) / 4);
    expect(new Set(seeds.map(quarter)).size).toBe(4);
    expect(Math.floor(quarter(seeds[0]) / 2)).not.toBe(Math.floor(quarter(seeds[1]) / 2));
    expect(gids).toEqual(expect.arrayContaining(seeds as string[]));
    const doc = ['A', 'H', 'D', 'E'];
    expect(new Set(doc.map(quarter)).size).toBe(4);
    expect(new Set(seeds).size).toBe(4);
  });
});

// ===== 표준 결과·특수 조 =====

describe('special groups and results', () => {
  it('double forfeit: no winner, both get a loss and forfeit points; standings count it', () => {
    const m: M = { id: 'x', status: 'completed', type: 'individual', player1Id: 'a', player2Id: 'b', player1Name: 'a', player2Name: 'b', doubleForfeit: true, walkover: true, winnerId: null, sets: [] };
    const ctx = resultContextFor({});
    const rows = aggregateStandings(normalizeResults([m], ctx), ctx.rules);
    expect(rows.get('a')).toMatchObject({ played: 1, losses: 1, wins: 0, points: 0, draws: 0 });
    expect(rows.get('b')).toMatchObject({ played: 1, losses: 1, points: 0 });
    expect(matchOutcome(m, {})).toEqual({ winner: null, loser: null });
  });

  it('double round robin: two players play twice with sides swapped (제15회 학생체전 여자부)', () => {
    const groups = groupsWith([2]);
    const stages: FlowStage[] = [
      { id: 'pre', name: '접수', order: 0, type: '', groups: [], flow: null },
      rrStage('lg', '여자부', 1, [{ id: 'lg1', name: '여자부', entrants: [{ kind: 'entrant', id: 'p01', name: 'p01' }, { kind: 'entrant', id: 'p02', name: 'p02' }], legs: 2 }], { places: { from: 1, to: 2 } }),
    ];
    const tour = tournamentWith(groups, stages);
    const { plans } = planReadyFlowGenerations('t', tour, [], { makeKey, now: 1 });
    expect(plans[0].matches).toHaveLength(2);
    const [m1, m2] = plans[0].matches.map(x => x.match);
    expect([m1.player1Id, m2.player1Id]).toEqual(['p01', 'p02']);
    expect(describeFlow(flowStagesOf(tour)).join('\n')).toContain('같은 상대와 2번');
  });

  it('group of one and vacant slot: a single entrant gets its place without matches (EC 2022 PLACE 29)', () => {
    const groups = groupsWith([3, 3, 2]);
    const solo = rrStage('pl', '29위', 1, [{ id: 'pl1', name: 'O3', entrants: [rank('gC', 2)] }], { role: 'classification', places: { from: 8, to: 8 } });
    const top = rrStage('top', '상위', 2, [{ id: 'top1', name: '상위', entrants: ['gA', 'gB', 'gC'].map(g => rank(g, 1)) }], { places: { from: 1, to: 3 } });
    const mid = rrStage('mid', '중위', 3, [{ id: 'mid1', name: '중위', entrants: [rank('gA', 2), rank('gB', 2), rank('gA', 3), rank('gB', 3)] }], { places: { from: 4, to: 7 } });
    const stages = [qStage(groups), solo, top, mid];
    const tour = tournamentWith(groups, stages, { rules: LOT });
    const ms = runFlow(tour, qualMatches(groups));
    const v = flowRanking(ms, tour);
    expect(v.placements.find(p => p.place === 8)?.id).toBe(groups[2].playerIds[1]);
    assertUniquePlaces(v.placements, 8);
    // 없는 순위(2명 조의 3위)는 빈 자리 → 조 인원만큼만
    expect(resolveFlowStage(createFlowContext(tour, ms), 'mid').ready).toBe(true);
  });

  it('BYE counting switch per stage: off → the BYE win is not in records, advancement still works', () => {
    const groups = groupsWith([5, 5]);
    // 2022 WILL-CUP 여자 6명 본선: A1·B1은 부전승, 6강 A2:B3, B2:A3
    const slots: SourceRef[] = [rank('gA', 1), { kind: 'bye' }, rank('gB', 2), rank('gA', 3), rank('gB', 1), { kind: 'bye' }, rank('gA', 2), rank('gB', 3)];
    const ko = koStage('ko', '본선', 1, { slots, thirdPlace: true, places: { from: 1, to: 6 } });
    const off: FlowStage = { ...ko, byeCountsAsWalkover: false };
    const stages = [qStage(groups, { generator: 'round_robin', places: { from: 7, to: 10 } }), off];
    const stored = mergeFlowStages([], stages, new Set());
    expect('stages' in stored && (stored.stages[1].rules as { walkover: { byeCountsAsWalkover: boolean } }).walkover.byeCountsAsWalkover).toBe(false);
    const tour = { ...tournamentWith(groups, stages, { rules: LOT }), stages: ('stages' in stored ? stored.stages : []).map((s, i) => (i === 0 ? { ...s, groups } : s)) };
    expect(flowStagesOf(tour)[1].byeCountsAsWalkover).toBe(false);
    const ms = runFlow(tour, qualMatches(groups));
    // A1(p01)의 개인 기록: 예선 4승 + 본선 실제 경기만 (BYE 제외)
    const stats = rankMatches(ms, resultContextFor(tour, 'stats'), 'all').ranked.find(r => r.row.id === 'p01')!.row;
    const playedReal = ms.filter(m => m.status === 'completed' && !m.isBye && (m.player1Id === 'p01' || m.player2Id === 'p01')).length;
    expect(stats.played).toBe(playedReal);
    const on = { ...tour, stages: (tour.stages as Array<Record<string, unknown>>).map((s, i) => (i === 1 ? { ...s, rules: {} } : s)) };
    expect(rankMatches(ms, resultContextFor(on, 'stats'), 'all').ranked.find(r => r.row.id === 'p01')!.row.played).toBe(playedReal + 1);
    // 6강 구조: 4강1 = A1 vs (B2:A3 승자), 4강2 = B1 vs (A2:B3 승자) → 1~6위 + 예선 3·4·5위 아래(7~10)
    const v = flowRanking(ms, tour);
    expect(v.placements.find(p => p.place === 1)?.id).toBe('p01');
    assertUniquePlaces(v.placements, 10);
  });

  it('BYE counting switch back to "tournament rule" removes the stored stage setting', () => {
    const stage: FlowStage = { ...koStage('ko', '본선', 1, { slots: [{ kind: 'bye' }, { kind: 'bye' }] }) };
    const prev = [{ id: 'ko', name: '본선', rules: { walkover: { byeCountsAsWalkover: false } } }, { id: 'k2', name: 'x', rules: { walkover: { byeCountsAsWalkover: true, setScore: 3 }, tiebreak: { unresolved: 'lot' } } }];
    const r = mergeFlowStages(prev, [stage, { ...stage, id: 'k2', name: 'x' }], new Set());
    expect('stages' in r).toBe(true);
    if (!('stages' in r)) return;
    expect(r.stages[0].rules).toBeUndefined();
    expect(r.stages[1].rules).toEqual({ walkover: { setScore: 3 }, tiebreak: { unresolved: 'lot' } });
    expect(flowStagesOf({ stages: r.stages })[0].byeCountsAsWalkover).toBeUndefined();
  });

  it('league top 2 → final, 3rd/4th from league standing (2021 WILL-CUP women)', () => {
    const groups = groupsWith([4]);
    const fin = koStage('f', '결승', 1, { slots: [rank('gA', 1), rank('gA', 2)], places: { from: 1, to: 2 } });
    const stages = [qStage(groups, { generator: 'round_robin', places: { from: 3, to: 4 } }), fin];
    const tour = tournamentWith(groups, stages);
    // 결승은 리그 2위가 이긴다
    const ms = runFlow(tour, qualMatches(groups), m => (m.stageId === 'f' ? 2 : strength(String(m.player1Id)) < strength(String(m.player2Id)) ? 1 : 2));
    const v = flowRanking(ms, tour);
    expect(v.placements.map(p => [p.place, p.id])).toEqual([[1, 'p02'], [2, 'p01'], [3, 'p03'], [4, 'p04']]);
  });

  it('"5-6위전 only" (one round of the 5-8 bracket) is allowed: record → unique, joint when the admin chooses', () => {
    const groups = groupsWith([4, 4, 4, 4]);
    const qf = presetCrossVariant('adjacent', { stageId: 'q', groupIds: groups.map(g => g.id), perGroup: 2 });
    const ko = koStage('ko', '본선', 1, { slots: qf, thirdPlace: true, places: { from: 1, to: 4 } });
    const pairs = fifthToEighthStage(ko, 'pairs', { id: 'c58', name: '5-6위전' });
    const stages = [qStage(groups), ko, { ...pairs, order: 2 }];
    const rec = tournamentWith(groups, stages, { rules: { ...LOT, finalRanking: { rankingUpTo: 8 } } });
    const ms = runFlow(rec, qualMatches(groups));
    const v = flowRanking(ms, rec);
    expect(v.placements.map(p => p.place)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const jointStages = [qStage(groups), ko, { ...pairs, order: 2, flow: { ...pairs.flow!, placesPolicy: 'joint' as const } }];
    const jt = tournamentWith(groups, jointStages, { rules: { ...LOT, finalRanking: { rankingUpTo: 8 } } });
    const v2 = flowRanking(runFlow(jt, qualMatches(groups)), jt);
    expect(v2.placements.filter(p => p.place === 5)).toHaveLength(2);
    expect(v2.placements.filter(p => p.place === 7)).toHaveLength(2);
  });

  it('mixed-gender sub-ranking: separate 1st per gender, 2nd-3rd combined, fallback by qualifying record', () => {
    const placements: Placement[] = ['m1', 'm2', 'm3', 'm4'].map((id, i) => ({ id, name: id, place: i + 1, joint: false, basis: 'stage' }));
    const gender = (id: string) => (id.startsWith('m') ? 'male' : 'female');
    const awards = genderAwards(placements, gender, ['male', 'female'], { separateTop: 1, combined: 2 }, ['m1', 'f2', 'f1'], new Map([['f2', '여2']]));
    expect(awards).toEqual([
      { gender: 'male', place: 1, id: 'm1', name: 'm1', basis: 'final' },
      { gender: 'female', place: 1, id: 'f2', name: '여2', basis: 'qualifying_record' },
      { gender: null, place: 2, id: 'm2', name: 'm2', basis: 'final' },
      { gender: null, place: 3, id: 'm3', name: 'm3', basis: 'final' },
    ]);
  });
});

// ===== 실제 대회 재현 (docs/05 부록 8, 조사 보고서) =====

describe('fixtures from real events', () => {
  it('제45회 전국체전 남자: 4명 조 3위 중 상위 2명 → 3위 1순위 ②, 2순위 ⑦ / 1~8위만, 범위 밖 9~16 경기 없음', () => {
    // A·B·D·E·G 4명, C·F 3명 = 26명
    const groups = groupsWith([4, 4, 3, 4, 4, 3, 4]);
    const [A, B, C, D, E, F, G] = groups.map(g => g.id);
    // 조 크기가 달라 승률 기준으로 비교한다. minGroupSize 4 = 3명 조(C·F)의 3위는 후보가 아니다.
    const third = (index: number, minGroupSize: number): SourceRef => ({ kind: 'bestOfRank', stageId: 'q', rank: 3, index, criteria: ['win_rate', 'set_difference_per_match', 'point_difference_per_match'], ...(minGroupSize ? { minGroupSize } : {}) });
    const slotsWith = (min: number): SourceRef[] => [
      rank(A, 1), rank(D, 2), rank(C, 1), third(1, min), rank(E, 1), rank(F, 2), rank(G, 2), rank(B, 2),
      rank(B, 1), rank(A, 2), rank(D, 1), rank(C, 2), rank(F, 1), third(2, min), rank(G, 1), rank(E, 2),
    ];
    const ko = koStage('ko', '16강', 1, { slots: slotsWith(4), thirdPlace: true, places: { from: 1, to: 4 } });
    const c58 = { ...fifthToEighthStage(ko, 'mini_ko', { id: 'c58', name: '5-8위 결정전' }), order: 2 };
    const c916 = koStage('c916', '9-16위 결정전', 3, { role: 'classification', slots: [1, 2, 3, 4, 5, 6, 7, 8].map(k => loser('ko', `R1-M${k}`)), thirdPlace: true, places: { from: 9, to: 16 } });
    const stages = [qStage(groups), ko, c58, c916];
    expect(validateFlow(stages, { rankingUpTo: 8 }).filter(i => i.severity === 'error')).toEqual([]);
    expect(validateFlow(stages, { rankingUpTo: 8 }).some(i => i.code === 'beyond_ranking_range' && i.stageId === 'c916')).toBe(true);
    const tour = tournamentWith(groups, stages, { rules: { ...LOT, finalRanking: { rankingUpTo: 8 } } });
    // 예선 결과: C조는 세 명이 1승 1패씩(3위도 승률 0.5 — 4명 조 3위의 1/3보다 좋다),
    // G조는 위 세 명이 2승 1패씩(G조 3위 승률 2/3 = 3위 1순위), E조 3위(p19)는 4위를 11:0으로 이겨 점수 득실이 가장 좋다(3위 2순위).
    const pickQ = (m: M): 1 | 2 => {
      const pair = [m.player1Id, m.player2Id].sort().join('-');
      if (pair === 'p03-p17' || pair === 'p07-p21') return m.player1Id === 'p03' || m.player1Id === 'p07' ? 2 : 1;
      return strength(String(m.player1Id)) < strength(String(m.player2Id)) ? 1 : 2;
    };
    const quals = playAll(qualMatches(groups), pickQ).map(m => {
      if ([m.player1Id, m.player2Id].sort().join('-') !== 'p19-p23') return m;
      const set = m.player1Id === 'p19' ? { player1Score: 11, player2Score: 0 } : { player1Score: 0, player2Score: 11 };
      return { ...m, sets: [set, set] };
    });
    const ms = runFlow(tour, quals);
    const slotState = (t: Record<string, unknown>, i: number) => {
      const x = resolveFlowStage(createFlowContext(t, ms), 'ko').destinations[0].slots[i].state;
      return x.state === 'resolved' ? x.entrant : null;
    };
    // ②(자리 3) = 3위 1순위 = G조 3위, ⑦(자리 13) = 3위 2순위 = E조 3위 p19
    expect(slotState(tour, 3)).toMatchObject({ groupId: G, groupRank: 3 });
    expect(slotState(tour, 13)).toMatchObject({ id: 'p19', groupId: E, groupRank: 3 });
    // minGroupSize를 빼면 C조 3위(승률 0.5)가 2순위로 들어온다: 제외는 오직 조 인원 조건 때문이다
    const noMin = tournamentWith(groups, [qStage(groups), { ...ko, flow: { ...ko.flow!, slots: slotsWith(0) } }, c58, c916], { rules: { ...LOT, finalRanking: { rankingUpTo: 8 } } });
    expect(slotState(noMin, 3)).toMatchObject({ groupId: G, groupRank: 3 });
    expect(slotState(noMin, 13)).toMatchObject({ groupId: C, groupRank: 3 });
    expect([slotState(tour, 3), slotState(tour, 13)].some(x => x?.groupId === F)).toBe(false);
    // 범위 밖 9~16위 결정전은 경기를 만들지 않는다
    expect(ms.some(m => m.stageId === 'c916')).toBe(false);
    const v = flowRanking(ms, tour);
    expect(v.placements.map(p => p.place)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(v.unranked).toHaveLength(18);
    expect(v.unranked.filter(u => u.reached.round === 16)).toHaveLength(8);
    expect(describeFlow(flowStagesOf(tour), undefined, undefined, { rankingUpTo: 8, outOfRange: 'unranked' }).join('\n')).toContain('9-16위 결정전: 순위 산출 범위 밖');
  });

  it('제3회 대제전 남자: 12조 → 2위 진출전 4조(3명) 1위 → 16강 문서 자리 그대로, 1~4위', () => {
    const groups = groupsWith(Array(12).fill(3));
    const g = groups.map(x => x.id);
    const po = rrStage('r2', '2R 진출전', 1, [0, 1, 2, 3].map(i => ({ id: `r2${'ABCD'[i]}`, name: `2R ${'ABCD'[i]}조`, entrants: [rank(g[3 * i], 2), rank(g[3 * i + 1], 2), rank(g[3 * i + 2], 2)] })), { role: 'playoff' });
    const r2 = (i: number) => rank(`r2${'ABCD'[i]}`, 1, 'r2');
    // ①1R A1-2R A1 ②C1-E1 ③G1-I1 ④K1-2R C1 ⑤B1-2R B1 ⑥D1-F1 ⑦H1-J1 ⑧L1-2R D1
    const slots: SourceRef[] = [rank(g[0], 1), r2(0), rank(g[2], 1), rank(g[4], 1), rank(g[6], 1), rank(g[8], 1), rank(g[10], 1), r2(2), rank(g[1], 1), r2(1), rank(g[3], 1), rank(g[5], 1), rank(g[7], 1), rank(g[9], 1), rank(g[11], 1), r2(3)];
    const ko = koStage('ko', '16강', 2, { slots, thirdPlace: true, places: { from: 1, to: 16 } });
    const stages = [qStage(groups), po, ko];
    expect(validateFlow(stages).filter(i => i.severity === 'error')).toEqual([]);
    const tour = tournamentWith(groups, stages, { rules: { ...LOT, finalRanking: { rankingUpTo: 4 } } });
    const ms = runFlow(tour, qualMatches(groups));
    expect(ms.filter(m => m.stageId === 'r2')).toHaveLength(12);
    const res = resolveFlowStage(createFlowContext(tour, ms), 'ko').destinations[0].slots;
    expect(res[1].state.state === 'resolved' && res[1].state.entrant.groupId).toBe('r2A');
    const v = flowRanking(ms, tour);
    expect(v.placements.map(p => p.place)).toEqual([1, 2, 3, 4]);
    expect(v.unranked).toHaveLength(32);
  });

  it('2022 WILL-CUP 남자: 1·2위 + 3위 상위 2명을 기록으로 1~16위 재순위 → 1:16, 8:9, 4:13, 5:12, 2:15, 7:10, 3:14, 6:11', () => {
    const groups = groupsWith([4, 4, 4, 4, 4, 4, 5]);
    const slots = presetRecordSeed({ stageId: 'q', groupIds: groups.map(g => g.id), ranks: [1, 2], tierFirst: false, extra: { rank: 3, count: 2 }, criteria: ['win_rate', 'set_difference_per_match', 'point_difference_per_match'] });
    const idx = slots.map(r => (r.kind === 'seed' ? r.index : 0));
    expect(idx).toEqual([1, 16, 8, 9, 4, 13, 5, 12, 2, 15, 7, 10, 3, 14, 6, 11]);
    const ko = koStage('ko', '16강', 1, { slots, thirdPlace: true, places: { from: 1, to: 4 } });
    const stages = [qStage(groups), ko];
    expect(validateFlow(stages).filter(i => i.severity === 'error')).toEqual([]);
    const tour = tournamentWith(groups, stages, { rules: { ...LOT, finalRanking: { rankingUpTo: 4 } } });
    const ms = playAll(qualMatches(groups));
    const res = resolveFlowStage(createFlowContext(tour, ms), 'ko');
    expect(res.ready).toBe(true);
    const seedOf = (i: number) => { const st = res.destinations[0].slots[idx.indexOf(i)].state; return st.state === 'resolved' ? st.entrant : null; };
    // 시드 1~7은 조 1위(기록이 모두 같아 저장된 추첨), 시드 15·16은 3위 와일드카드
    expect([1, 2, 3, 4, 5, 6, 7].map(i => seedOf(i)?.groupRank)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect([seedOf(15)?.groupRank, seedOf(16)?.groupRank]).toEqual([3, 3]);
    expect(new Set(res.destinations[0].slots.map(s => (s.state.state === 'resolved' ? s.state.entrant.id : ''))).size).toBe(16);
  });

  it('2022 WILL-CUP 여자 6명 본선과 EC 2020 32명 system of play (130경기, 1~32위 전원 고유)', () => {
    // EC 2020: 1R 8조(스네이크), 2R 상위 I~L(1·2위), QF I1-L2 / J1-K2 / K1-J2 / L1-I2, SF Q1-Q4, Q2-Q3,
    // 5~8 QF 패자 리그 T, 9~12 R(2R 3위), 13~16 S(2R 4위), 17~24 M·N(1R 3위) → 같은 순위 순위전, 25~32 O·P(1R 4위)
    const groups = groupsWith(Array(8).fill(4));
    const [A, B, C, D, E, F, G, H] = groups.map(g => g.id);
    const up = rrStage('r2', '2R', 1, [
      { id: 'I', name: 'I조', entrants: [rank(A, 1), rank(E, 1), rank(H, 2), rank(D, 2)] },
      { id: 'J', name: 'J조', entrants: [rank(B, 1), rank(F, 1), rank(G, 2), rank(C, 2)] },
      { id: 'K', name: 'K조', entrants: [rank(C, 1), rank(G, 1), rank(F, 2), rank(B, 2)] },
      { id: 'L', name: 'L조', entrants: [rank(D, 1), rank(H, 1), rank(E, 2), rank(A, 2)] },
    ]);
    const qf = koStage('qf', '결승 토너먼트', 2, { slots: [rank('I', 1, 'r2'), rank('L', 2, 'r2'), rank('L', 1, 'r2'), rank('I', 2, 'r2'), rank('J', 1, 'r2'), rank('K', 2, 'r2'), rank('K', 1, 'r2'), rank('J', 2, 'r2')], thirdPlace: true, places: { from: 1, to: 4 } });
    const t58 = { ...fifthToEighthStage(qf, 'league', { id: 't58', name: 'T조' }), order: 3 };
    const r912 = rrStage('r912', '9-12위', 4, [{ id: 'R', name: 'R조', entrants: ['I', 'J', 'K', 'L'].map(x => rank(x, 3, 'r2')) }], { role: 'classification', places: { from: 9, to: 12 } });
    const s1316 = rrStage('s1316', '13-16위', 5, [{ id: 'S', name: 'S조', entrants: ['I', 'J', 'K', 'L'].map(x => rank(x, 4, 'r2')) }], { role: 'classification', places: { from: 13, to: 16 } });
    const mn = rrStage('mn', '17-24위 조', 6, [
      { id: 'M', name: 'M조', entrants: [A, C, E, G].map(x => rank(x, 3)) },
      { id: 'N', name: 'N조', entrants: [B, D, F, H].map(x => rank(x, 3)) },
    ], { role: 'classification' });
    const mnp = sameRankPairsStage({ id: 'mnp', name: '17-24위 순위전', order: 7, stageId: 'mn', groupA: 'M', groupB: 'N', ranks: 4, from: 17 });
    const op = rrStage('op', '25-32위 조', 8, [
      { id: 'O', name: 'O조', entrants: [H, F, D, B].map(x => rank(x, 4)) },
      { id: 'P', name: 'P조', entrants: [G, E, C, A].map(x => rank(x, 4)) },
    ], { role: 'classification' });
    const opp = sameRankPairsStage({ id: 'opp', name: '25-32위 순위전', order: 9, stageId: 'op', groupA: 'O', groupB: 'P', ranks: 4, from: 25 });
    const stages = [qStage(groups), up, qf, t58, r912, s1316, mn, mnp, op, opp];
    expect(validateFlow(stages).filter(i => i.severity === 'error')).toEqual([]);
    const tour = tournamentWith(groups, stages, { rules: LOT });
    const ms = runFlow(tour, qualMatches(groups));
    expect(ms.filter(m => m.player1Id && m.player2Id && !m.isBye)).toHaveLength(130);
    const v = flowRanking(ms, tour);
    assertUniquePlaces(v.placements, 32);
    expect(v.placements.find(p => p.place === 1)?.id).toBe('p01');
    // 17위 = M1-N1 승자, 18위 = 패자
    const m17 = ms.find(m => m.stageId === 'mnp' && m.matchKey === 'R1-M1')!;
    expect(v.placements.find(p => p.place === 17)?.id).toBe(m17.winnerId);
  });

  it('Slovak Open style: all-places knockout (16 → every place 1..16 decided by matches)', () => {
    const entrants = Array.from({ length: 16 }, (_, i) => ({ id: `p${String(i + 1).padStart(2, '0')}`, name: `p${i + 1}` }));
    const draw = seededDrawSlots(entrants, entrants.map((e, i) => ({ id: e.id, name: e.name, seed: i + 1 })), { mode: 'standard', lotSeed: 'x' });
    const ko = koStage('ko', '본선', 1, { slots: draw.slots, thirdPlace: true, places: { from: 1, to: 16 } });
    const stages: FlowStage[] = [{ id: 'reg', name: '접수', order: 0, type: '', groups: [], flow: null }, ...allPlacesStages(ko, { idPrefix: 'ap', names: { range: '{from}-{to}' } })];
    expect(stages.map(s => [s.name, s.flow?.places])).toEqual([
      ['접수', undefined], ['본선', { from: 1, to: 4 }], ['9-16', { from: 9, to: 12 }], ['13-16', { from: 13, to: 16 }], ['5-8', { from: 5, to: 8 }],
    ]);
    expect(validateFlow(stages).filter(i => i.severity === 'error')).toEqual([]);
    const tour = tournamentWith([], stages);
    const ms = runFlow(tour, []);
    const v = flowRanking(ms, tour);
    assertUniquePlaces(v.placements, 16);
    // 강한 선수가 이기므로 최종 순위 = 시드 순서
    expect(v.placements.map(p => p.id)).toEqual(entrants.map(e => e.id));
    expect(v.placements.every(p => !p.joint)).toBe(true);
    // 범위 8위까지면 9~16 토너먼트를 만들지 않는다
    const capped = allPlacesStages(ko, { idPrefix: 'ap', upTo: 8 });
    expect(capped.map(s => s.flow?.places?.from)).toEqual([1, 5]);
  });

  it('Byczkowski-style 3 tiers of different sizes: upper 12 (2×6, QF), middle 6, lower 4+2 → 1..24 unique', () => {
    const groups = groupsWith(Array(6).fill(4));
    const [A, B, C, D, E, F] = groups.map(g => g.id);
    const upper = rrStage('up', '1-12 그룹', 1, [
      { id: 'GU', name: 'G조', entrants: [rank(A, 1), rank(C, 1), rank(E, 1), rank(B, 2), rank(D, 2), rank(F, 2)] },
      { id: 'HU', name: 'H조', entrants: [rank(B, 1), rank(D, 1), rank(F, 1), rank(A, 2), rank(C, 2), rank(E, 2)] },
    ]);
    const mid = rrStage('mid', '13-18 그룹', 2, [{ id: 'MI', name: 'I조', entrants: [A, B, C, D, E, F].map(x => rank(x, 3)) }], { role: 'classification', places: { from: 13, to: 18 } });
    const low = rrStage('low', '19-24 그룹', 3, [
      { id: 'LJ', name: 'J조', entrants: [A, B, C, D].map(x => rank(x, 4)) },
      { id: 'LK', name: 'K조', entrants: [E, F].map(x => rank(x, 4)) },
    ], { role: 'classification', places: { from: 19, to: 24 } });
    const qf = koStage('qf', '8강', 4, { slots: [rank('GU', 1, 'up'), rank('HU', 4, 'up'), rank('HU', 3, 'up'), rank('GU', 2, 'up'), rank('HU', 1, 'up'), rank('GU', 4, 'up'), rank('GU', 3, 'up'), rank('HU', 2, 'up')], thirdPlace: true, places: { from: 1, to: 4 } });
    const c58 = { ...fifthToEighthStage(qf, 'mini_ko', { id: 'c58', name: '5-8' }), order: 5 };
    const p912 = sameRankPairsStage({ id: 'p912', name: '9-12', order: 6, stageId: 'up', groupA: 'GU', groupB: 'HU', ranks: 0, from: 9 });
    // 5·6위끼리 단판: G5-H5 → 9·10위, G6-H6 → 11·12위
    p912.flow!.slots = [rank('GU', 5, 'up'), rank('HU', 5, 'up'), rank('GU', 6, 'up'), rank('HU', 6, 'up')];
    p912.flow!.matchPlaces = [{ matchKey: 'R1-M1', winner: 9, loser: 10 }, { matchKey: 'R1-M2', winner: 11, loser: 12 }];
    p912.flow!.places = { from: 9, to: 12 };
    const stages = [qStage(groups), upper, mid, low, qf, c58, p912];
    expect(validateFlow(stages).filter(i => i.severity === 'error')).toEqual([]);
    const tour = tournamentWith(groups, stages, { rules: LOT });
    const ms = runFlow(tour, qualMatches(groups));
    const v = flowRanking(ms, tour);
    assertUniquePlaces(v.placements, 24);
    expect(v.placements.find(p => p.place === 1)?.id).toBe('p01');
    // 하위 조 크기가 달라도(4명·2명) 경기당 기록으로 비교해 19~24위
    expect(v.placements.filter(p => p.place >= 19).map(p => p.id).sort()).toEqual(groups.map(g => g.playerIds[3]).sort());
  });

  it('EC 2008 Tuusula: carry-over (no rematch) into E/F/G, E1-4 semifinal, E5-E12 = places 5..12 directly', () => {
    const groups = groupsWith([7, 6, 6, 6]);
    const gids = groups.map(g => g.id);
    const e = rrStage('r2', '2R', 1, [
      { id: 'E', name: 'E조', entrants: [1, 2, 3].flatMap(r => gids.map(g => rank(g, r))) },
      { id: 'F', name: 'F조', entrants: [4, 5].flatMap(r => gids.map(g => rank(g, r))), places: { from: 13, to: 20 } },
      { id: 'G', name: 'G조', entrants: [...gids.map(g => rank(g, 6)), rank(gids[0], 7)], places: { from: 21, to: 25 } },
    ], { carryOver: 'matches', rankPlaces: [5, 6, 7, 8, 9, 10, 11, 12].map(r => ({ groupId: 'E', rank: r, place: r })) });
    const sf = koStage('sf', '준결승', 2, { slots: [rank('E', 1, 'r2'), rank('E', 4, 'r2'), rank('E', 2, 'r2'), rank('E', 3, 'r2')], thirdPlace: true, places: { from: 1, to: 4 } });
    const stages = [qStage(groups), e, sf];
    expect(validateFlow(stages).filter(i => i.severity === 'error')).toEqual([]);
    const tour = tournamentWith(groups, stages, { rules: LOT });
    const ms = runFlow(tour, qualMatches(groups));
    // E: 12명 66경기 중 1R 같은 조끼리 12경기는 이월 → 54경기만 새로
    expect(ms.filter(m => m.stageId === 'r2' && m.groupId === 'E')).toHaveLength(54);
    expect(ms.filter(m => m.stageId === 'r2' && m.groupId === 'F')).toHaveLength(24);
    expect(ms.filter(m => m.stageId === 'r2' && m.groupId === 'G')).toHaveLength(9);
    // E 순위표는 이월 경기 포함 11경기
    const v = flowRanking(ms, tour);
    assertUniquePlaces(v.placements, 25);
    const e5 = v.placements.find(p => p.place === 5)!;
    expect(e5.reached?.stageId).toBe('r2');
    // F조(4·5위 8명) = 13~20, G조(5명) = 21~25
    expect(v.placements.filter(p => p.place >= 21).map(p => p.id).sort()).toEqual([...gids.map((_, i) => groups[i].playerIds[5]), groups[0].playerIds[6]].sort());
  });

  it('quick builder: "32명, 8조, 조 2위까지 본선(모든 순위), 나머지 8명씩 순위 결정" → full flow, 1..32 unique', () => {
    const groups = groupsWith(Array(8).fill(4));
    const stages = quickBuild({
      qualifying: { id: 'q', name: '예선', groups }, groupSizes: groups.map(g => g.playerIds.length), idPrefix: 'qb',
      advancePerGroup: 2, mainFormat: 'all_places', rest: [{ size: 8, format: 'league' }, { size: 8, format: 'knockout' }],
    });
    const fs = stages.map(s => (s.id === 'q' ? { ...s, groups: groups.map(g => ({ id: g.id, name: g.name, memberIds: g.playerIds })) } : s));
    expect(validateFlow(fs).filter(i => i.severity === 'error')).toEqual([]);
    expect(validateFlow(fs).filter(i => i.code === 'unplaced_entrants')).toEqual([]);
    const tour = tournamentWith(groups, stages, { rules: LOT });
    const ms = runFlow(tour, qualMatches(groups));
    const v = flowRanking(ms, tour);
    assertUniquePlaces(v.placements, 32);
    expect(v.placements.find(p => p.place === 1)?.id).toBe('p01');
    // 17~24 = 조 3위 8명 리그, 25~32 = 조 4위 8명 토너먼트
    expect(v.placements.filter(p => p.place >= 17 && p.place <= 24).map(p => p.id).sort()).toEqual(groups.map(g => g.playerIds[2]).sort());
    // 범위 16위까지: 나머지 순위 범위는 만들지 않는다
    const capped = quickBuild({ qualifying: { id: 'q', name: '예선', groups }, groupSizes: groups.map(() => 4), idPrefix: 'qb', advancePerGroup: 2, mainFormat: 'knockout', rest: [{ size: 8, format: 'league' }, { size: 0, format: 'all_places' }], rankingUpTo: 16 });
    expect(capped).toHaveLength(2);
    // 와일드카드: 4명 조 3위 중 상위 2명 (제45회 전국체전형)
    const wc = quickBuild({ qualifying: { id: 'q', name: '예선', groups: groupsWith([4, 4, 3, 4, 4, 3, 4]) }, groupSizes: [4, 4, 3, 4, 4, 3, 4], idPrefix: 'w', advancePerGroup: 2, wildcards: { rank: 3, count: 2, minGroupSize: 4 }, mainFormat: 'knockout' });
    const koSlots = wc[1].flow!.slots!;
    expect(koSlots.filter(r => r.kind === 'bestOfRank' && r.minGroupSize === 4)).toHaveLength(2);
    expect(koSlots.filter(r => r.kind !== 'bye')).toHaveLength(16);
  });
});
