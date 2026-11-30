// 자동 생성 사본: 원본은 src/shared/rules/. 직접 고치지 말고 node scripts/sync-shared-rules.mjs를 실행하세요.
/**
 * 요강 초안 모의 실행 (M-AI1): 부마다 자리 채움 참가자로 흐름 전체를 끝까지 돌려 본다.
 * 결과는 seed로 재현 가능한 가상 결과(AI가 정하지 않는다)이고, 판정·진출·순위는 실제 엔진 함수
 * (planReadyFlowGenerations, matchOutcome, finalRankingFor, planSchedule)가 결정적으로 한다.
 *
 * 확인: 모든 참가자가 순위 정책대로 순위를 받는가(범위 밖은 '순위 없음'), 멈춘 경기·빠진 순위가 없는가,
 * 단계별 경기 수, 일정이 정한 날짜·테이블 안에 들어가는가(M1e 엔진).
 * functions/src/shared/rules/rulebookDryRun.ts는 이 파일의 사본이다.
 */
import { isTeamType, resolveCompetitionRules, resolveMatchScoring, type TournamentLike } from './competitionRules';
import { matchOutcome, type FlowStage } from './progression';
import { circleRoundRobin, planReadyFlowGenerations } from './flowGenerate';
import { finalRankingFor } from './finalRanking';
import { createRng } from './rng';
import type { MatchLike } from './standings';
import { planSchedule, scheduleConfigOf, toSchedMatches } from './scheduleEngine';
import {
  draftScheduleConfig,
  draftToTournamentDoc,
  draftUsesDivisionNodes,
  mergeRulesLayers,
  validateDraft,
  type MaterializedDivision,
  type TournamentDraft,
} from './rulebookDraft';

type Data = Record<string, unknown>;
type M = MatchLike & { id: string; [k: string]: unknown };

export type DryRunProblemCode =
  | 'invalid_draft' | 'stuck_matches' | 'not_all_placed' | 'places_missing' | 'participants_missing' | 'joint_places' | 'unresolved_places'
  | 'schedule_unscheduled' | 'schedule_skipped' | 'duplicate_places';

export interface DryRunProblem { code: DryRunProblemCode; params?: Record<string, string | number> }

/** 적용 전에 고쳐야 하는 문제 (공동 순위는 정책일 수 있고, 일정 생략은 정보) */
export const FATAL_DRY_RUN_PROBLEMS: ReadonlySet<DryRunProblemCode> = new Set(['invalid_draft', 'duplicate_places', 'stuck_matches', 'not_all_placed', 'places_missing', 'participants_missing', 'unresolved_places', 'schedule_unscheduled']);
const FATAL = FATAL_DRY_RUN_PROBLEMS;

export interface DivisionDryRun {
  key: string;
  name: string;
  entrants: number;
  /** 치른 경기 수 (BYE 제외) */
  matches: number;
  stages: Array<{ id: string; name: string; matches: number; skipped: boolean }>;
  placed: number;
  unranked: number;
  rankingUpTo: number;
  /** 1위부터 순위 (자리 채움 이름) — 모의 결과 확인용 */
  podium: string[];
  problems: DryRunProblem[];
}

export interface ScheduleDryRun {
  totalMatches: number;
  scheduled: number;
  unscheduled: number;
  days: number;
  tables: number;
  daysUsed: number;
  lastEnd: string;
  /** 못 놓은 이유 코드 → 경기 수 */
  reasons: Record<string, number>;
}

export interface DryRunReport {
  seed: string;
  ok: boolean;
  divisions: DivisionDryRun[];
  schedule: ScheduleDryRun | null;
  problems: DryRunProblem[];
}

/** 가상 결과: 강한 쪽(번호가 작은 쪽)이 대체로 이기되 seed로 뒤집기도 한다. 점수는 그 경기의 점수 규칙대로 */
function playMatch(m: M, tour: TournamentLike, rng: () => number): M {
  const a = String(m.player1Id || '');
  const b = String(m.player2Id || '');
  if (!a || !b || m.status === 'completed') return m;
  const strength = (id: string) => Number(id.replace(/^.*p/, '')) || 0;
  const favored: 1 | 2 = strength(a) <= strength(b) ? 1 : 2;
  const winner: 1 | 2 = rng() < 0.75 ? favored : favored === 1 ? 2 : 1;
  const rules = resolveMatchScoring(m, tour);
  const setsToWin = Math.max(1, rules.setsToWin);
  const maxSets = Math.max(setsToWin, rules.maxSets || setsToWin * 2 - 1);
  const loserSets = Math.min(setsToWin - 1, Math.floor(rng() * setsToWin), maxSets - setsToWin);
  const sets: Array<{ player1Score: number; player2Score: number }> = [];
  const win = rules.winScore;
  const lose = () => Math.floor(rng() * Math.max(1, win - 2));
  for (let i = 0; i < loserSets; i++) sets.push(winner === 1 ? { player1Score: lose(), player2Score: win } : { player1Score: win, player2Score: lose() });
  for (let i = 0; i < setsToWin; i++) sets.push(winner === 1 ? { player1Score: win, player2Score: lose() } : { player1Score: lose(), player2Score: win });
  return { ...m, status: 'completed', winnerId: winner === 1 ? a : b, sets };
}

/**
 * 토너먼트 다음 라운드 자리 채우기 (서버 진출 트리거 lib/advancement와 같은 규약: sourceMatch1/2 + sourceType).
 * 원천 경기가 끝났는데 보낼 사람이 없으면(BYE의 패자 등) 그 자리는 영구히 빈다: 한쪽만 비면 남은 쪽 부전승,
 * 양쪽 모두 비면 승자 없는 BYE로 끝낸다 (트리거의 자동 부전승과 같다).
 */
function propagate(ms: M[], tour: TournamentLike): M[] {
  let out = ms;
  const team = isTeamType(tour.type);
  for (let changed = true; changed;) {
    changed = false;
    const byId = new Map(out.map(m => [m.id, m]));
    out = out.map(m => {
      if (m.status !== 'pending' || !m.sourceMatch1) return m;
      const next: M = { ...m };
      const empty: Record<1 | 2, boolean> = { 1: false, 2: false };
      for (const side of [1, 2] as const) {
        if (next[`player${side}Id`]) continue;
        const src = byId.get(String(m[`sourceMatch${side}`]));
        if (!src || src.status !== 'completed') continue;
        const o = matchOutcome(src, tour);
        const who = o ? (m.sourceType === 'loser' ? o.loser : o.winner) : null;
        if (who) {
          next[`player${side}Id`] = who.id;
          next[`player${side}Name`] = who.name;
          if (m.type === 'team' || team) { next[`team${side}Id`] = who.id; next[`team${side}Name`] = who.name; }
          changed = true;
        } else empty[side] = true;
      }
      const filled = (side: 1 | 2) => !!next[`player${side}Id`];
      if ((empty[1] && (filled(2) || empty[2])) || (empty[2] && filled(1))) {
        const winner = filled(1) ? String(next.player1Id) : filled(2) ? String(next.player2Id) : null;
        changed = true;
        return { ...next, status: 'completed', isBye: true, autoWalkover: true, winnerId: winner, ...(winner ? { walkover: true } : {}), sets: [] };
      }
      return next;
    });
  }
  return out;
}

function qualifyingMatches(stage: FlowStage, legs: number, keyOf: () => string): M[] {
  const out: M[] = [];
  for (const g of stage.groups) {
    const base = circleRoundRobin(g.memberIds);
    const perLeg = base.length > 0 ? Math.max(...base.map(x => x.round)) : 0;
    for (let leg = 1; leg <= legs; leg++) {
      for (const { round, a, b } of base) {
        const [x, y] = leg % 2 === 0 ? [b, a] : [a, b];
        out.push({ id: keyOf(), stageId: stage.id, groupId: g.id, status: 'pending', type: 'individual', round: round + (leg - 1) * perLeg, player1Id: x, player2Id: y, player1Name: x, player2Name: y, sets: [] });
      }
    }
  }
  return out;
}

/** 부 하나를 끝까지 돌린다 (단일 부 대회 모양: 대회 규칙 + 부 규칙, 남은 동률은 seed 추첨) */
export function simulateDivision(m: MaterializedDivision, draft: TournamentDraft, index: number, seed: string): { tour: Data; matches: M[]; report: DivisionDryRun } {
  const d = draft.divisions[index];
  const rules = mergeRulesLayers(mergeRulesLayers(draft.rules, d.rules), { tiebreak: { unresolved: 'lot', lotSeed: `${seed}-${d.key}` } });
  const tour: Data = { id: `dry-${d.key}`, name: d.name, type: d.kind === 'team' ? 'team' : 'individual', stages: m.stored, rules, drawSeed: `${seed}-${d.key}` };
  const rng = createRng(`${seed}-${d.key}-results`);
  let n = 0;
  const keyOf = () => `${d.key}-m${++n}`;
  const nameOf = new Map(m.people.map(p => [p.id, p.name]));
  // 예선(조별) 경기: 서버 generate_round_robin과 같은 원형 방식
  let ms: M[] = [];
  const qual = m.stages.find(s => s.type === 'qualifying');
  const team = d.kind === 'team';
  if (qual) {
    ms = qualifyingMatches(qual, qual.flow?.legs ?? 1, keyOf).map(x => {
      const n1 = nameOf.get(String(x.player1Id)) ?? '';
      const n2 = nameOf.get(String(x.player2Id)) ?? '';
      return { ...x, type: team ? 'team' : 'individual', player1Name: n1, player2Name: n2, ...(team ? { team1Id: x.player1Id, team2Id: x.player2Id, team1Name: n1, team2Name: n2 } : {}) };
    });
  }
  const play = (list: M[]) => list.map(x => playMatch(x, tour, rng));
  ms = play(ms);
  for (let guard = 0; guard < 80; guard++) {
    const { plans } = planReadyFlowGenerations(String(tour.id), tour, ms, { makeKey: keyOf, now: 1 });
    for (const p of plans) for (const { key, match } of p.matches) ms.push({ id: key, ...match } as M);
    const before = JSON.stringify(ms.map(x => [x.id, x.status, x.player1Id, x.player2Id]));
    ms = propagate(play(propagate(ms, tour)), tour);
    if (plans.length === 0 && before === JSON.stringify(ms.map(x => [x.id, x.status, x.player1Id, x.player2Id]))) break;
  }
  const problems: DryRunProblem[] = [];
  const stuck = ms.filter(x => x.status !== 'completed');
  if (stuck.length > 0) problems.push({ code: 'stuck_matches', params: { count: stuck.length } });
  const upTo = resolveCompetitionRules(tour).finalRanking.rankingUpTo;
  const view = finalRankingFor(ms, tour);
  const ids = new Set([...view.placements.map(p => p.id), ...view.unranked.map(u => u.id)]);
  const missing = m.people.filter(p => !ids.has(p.id)).length;
  if (missing > 0) problems.push({ code: 'participants_missing', params: { count: missing } });
  if (upTo === 0) {
    if (view.placements.length < m.people.length) problems.push({ code: 'not_all_placed', params: { placed: view.placements.length, entrants: m.people.length } });
  } else {
    const have = new Set(view.placements.map(p => p.place));
    const need = Math.min(upTo, m.people.length);
    const lacking = Array.from({ length: need }, (_, i) => i + 1).filter(p => !have.has(p));
    if (lacking.length > 0) problems.push({ code: 'places_missing', params: { places: lacking.join(', ') } });
  }
  // 공동 순위가 아닌데 같은 순위가 둘 이상이면 흐름의 순위 범위가 겹친 것이다
  const seen = new Map<number, number>();
  for (const p of view.placements) if (!p.joint) seen.set(p.place, (seen.get(p.place) ?? 0) + 1);
  const dup = [...seen.entries()].filter(([, n]) => n > 1).map(([p]) => p).sort((a, b) => a - b);
  if (dup.length > 0) problems.push({ code: 'duplicate_places', params: { places: dup.join(', ') } });
  const joint = view.placements.filter(p => p.joint).length;
  if (joint > 0) problems.push({ code: 'joint_places', params: { count: joint } });
  const unresolved = view.placements.filter(p => p.unresolved).length;
  if (unresolved > 0) problems.push({ code: 'unresolved_places', params: { count: unresolved } });
  const played = ms.filter(x => x.isBye !== true && x.player1Id && x.player2Id);
  const report: DivisionDryRun = {
    key: d.key, name: d.name, entrants: m.people.length, matches: played.length,
    stages: m.stages.map(s => ({ id: s.id, name: s.name, matches: played.filter(x => x.stageId === s.id || String(x.stageId).startsWith(`${s.id}_`)).length, skipped: !played.some(x => x.stageId === s.id || String(x.stageId).startsWith(`${s.id}_`)) })),
    placed: view.placements.length, unranked: view.unranked.length, rankingUpTo: upTo,
    podium: [...view.placements].sort((a, b) => a.place - b.place).slice(0, 4).map(p => `${p.place}. ${p.name}`),
    problems,
  };
  return { tour, matches: ms, report };
}

/**
 * 초안 모의 실행. 초안 오류가 있으면 돌리지 않는다(invalid_draft). 일정 모의 배정은 일정 설정과 테이블 수가 있을 때만.
 */
export function dryRunDraft(draft: TournamentDraft, opts: { seed?: string } = {}): DryRunReport {
  const seed = opts.seed ?? 'dry-run';
  const v = validateDraft(draft, { lotSeed: seed });
  if (v.issues.some(i => i.severity === 'error')) return { seed, ok: false, divisions: [], schedule: null, problems: [{ code: 'invalid_draft', params: { count: v.issues.filter(i => i.severity === 'error').length } }] };
  const divisions: DivisionDryRun[] = [];
  const all: Array<Data & { id: string }> = [];
  v.divisions.forEach((m, i) => {
    const r = simulateDivision(m, draft, i, seed);
    divisions.push(r.report);
    const multi = draftUsesDivisionNodes(draft);
    for (const x of r.matches) {
      if (x.isBye === true) continue;
      // 일정은 결과 전(대기) 경기로 배정한다: 대진 연결(sourceMatch)과 단계 순서는 그대로
      all.push({ ...x, status: 'pending', winnerId: null, sets: [], ...(multi ? { divisionId: draft.divisions[i].key } : {}) } as Data & { id: string });
    }
  });
  const problems: DryRunProblem[] = [];
  let schedule: ScheduleDryRun | null = null;
  const s = draft.schedule;
  if (s && s.tables > 0) {
    const doc = draftToTournamentDoc(draft, { now: 0 });
    const courts = Array.from({ length: s.tables }, (_, i) => ({ id: `T${i + 1}`, name: `${i + 1}` }));
    const cfg = scheduleConfigOf(doc, courts, { stored: draftScheduleConfig(s), ...(draft.tournament.date ? { fallbackDate: draft.tournament.date } : {}) });
    const sched = toSchedMatches(all, doc as TournamentLike, cfg);
    const plan = planSchedule(sched, cfg);
    const reasons: Record<string, number> = {};
    for (const u of plan.unscheduled) reasons[u.reason.code] = (reasons[u.reason.code] ?? 0) + 1;
    schedule = {
      totalMatches: sched.length, scheduled: plan.assignments.length, unscheduled: plan.unscheduled.length, days: cfg.days.length, tables: s.tables,
      daysUsed: plan.metrics.daysUsed, lastEnd: plan.metrics.lastEnd, reasons,
    };
    if (plan.unscheduled.length > 0) problems.push({ code: 'schedule_unscheduled', params: { count: plan.unscheduled.length } });
  } else {
    problems.push({ code: 'schedule_skipped' });
  }
  const ok = divisions.every(d => d.problems.every(p => !FATAL.has(p.code))) && !problems.some(p => FATAL.has(p.code));
  return { seed, ok, divisions, schedule, problems };
}
