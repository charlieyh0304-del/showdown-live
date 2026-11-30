// 자동 생성 사본: 원본은 src/shared/rules/. 직접 고치지 말고 node scripts/sync-shared-rules.mjs를 실행하세요.
/**
 * 흐름 단계의 경기 생성 (M1a). 관리자 화면("다음 단계 만들기")과 서버 진출 트리거가 같은 함수를 쓴다.
 *
 * - 조(round_robin): 풀린 참가자로 원형(circle) 방식 풀리그. 경기에 stageId·groupId를 적는다.
 * - 토너먼트(knockout): 1라운드 자리 순서 그대로(임의 대진 가능), 빈 자리는 BYE = 부전승(규칙의 부전승 점수, 기본 11:0).
 *   다음 라운드는 sourceMatch1/2 링크(진출 트리거가 채움), 경기마다 matchKey(R1-M1 ...)를 적어 다음 단계가 승자/패자를 참조한다.
 *   rounds가 있으면 앞 라운드만 만든다(2위 결정전). 3/4위전은 '{stageId}_3rd' (기존 본선과 같은 규약).
 * - 같은 목적지(조/토너먼트)는 한 번만 만든다: 이미 경기가 있거나 생성 표시(flowGenerated)가 있으면 건너뛴다.
 *
 * 순수 모듈. functions/src/shared/rules/flowGenerate.ts는 이 파일의 사본이다.
 */
import { isTeamType, resolveCompetitionRules, resolveMatchScoring, type TournamentLike } from './competitionRules';
import type { MatchLike } from './standings';
import { buildByeSets, BYE_WALKOVER_REASON } from './walkover';
import {
  carriedMatchesFor,
  createFlowContext,
  stageBeyondRange,
  destinationsOf,
  generatedOf,
  knockoutMatchKeys,
  resolveFlowStage,
  stageMatchesOf,
  type DestinationResolution,
  type FlowContext,
  type FlowStage,
  type FlowTournamentLike,
  type ResolvedEntrant,
  type StageResolution,
} from './progression';

type Data = Record<string, unknown>;

export interface FlowGenDeps {
  makeKey: () => string;
  now: number;
  /** 이월(carryOver: matches) 판단용: 단계 목록과 기존 경기 (planReadyFlowGenerations가 채운다) */
  stages?: FlowStage[];
  matches?: ReadonlyArray<MatchLike>;
  /** 팀전: 팀 구성원 정보(경기에 복사) */
  teams?: Record<string, { memberIds?: string[]; memberNames?: string[]; coachName?: string }>;
  labels?: { undecided: string; bye: string };
}

export interface FlowGenerationPlan {
  stageId: string;
  destinationKey: string;
  destinationName: string;
  matches: Array<{ key: string; match: Data }>;
  /** 사람이 읽는 요약 (예: "상위 그룹 1조: 4명, 6경기") */
  summary: string;
}

const DEFAULT_LABELS = { undecided: '미정', bye: '부전승' };

export function roundNameFor(participants: number): string {
  return participants === 2 ? '결승' : `${participants}강`;
}

const emptySet = () => ({ player1Score: 0, player2Score: 0, player1Faults: 0, player2Faults: 0, player1Violations: 0, player2Violations: 0, winnerId: null });

/** 원형 방식 풀리그 대진: 라운드마다 모두 한 번씩(홀수면 한 명 쉼) */
export function circleRoundRobin<T>(items: readonly T[]): Array<{ round: number; a: T; b: T }> {
  const list: Array<T | null> = [...items];
  if (list.length < 2) return [];
  if (list.length % 2 === 1) list.push(null);
  const n = list.length;
  const out: Array<{ round: number; a: T; b: T }> = [];
  const arr = [...list];
  for (let r = 0; r < n - 1; r++) {
    for (let i = 0; i < n / 2; i++) {
      const a = arr[i];
      const b = arr[n - 1 - i];
      if (a !== null && b !== null) out.push(r % 2 === 0 ? { round: r + 1, a, b } : { round: r + 1, a: b, b: a });
    }
    arr.splice(1, 0, arr.pop()!);
  }
  return out;
}

function matchBase(tid: string, tour: TournamentLike, stage: FlowStage, deps: FlowGenDeps, order: { n: number }): Data {
  const isTeam = isTeamType(tour.type);
  const labels = deps.labels ?? DEFAULT_LABELS;
  return {
    tournamentId: tid,
    type: isTeam ? 'team' : 'individual',
    status: 'pending',
    stageId: stage.id,
    player1Id: '', player2Id: '', player1Name: labels.undecided, player2Name: labels.undecided,
    ...(isTeam ? { team1Id: '', team2Id: '', team1Name: labels.undecided, team2Name: labels.undecided } : {}),
    sets: [emptySet()], currentSet: 0, player1Timeouts: 0, player2Timeouts: 0, winnerId: null,
    createdAt: deps.now + order.n++,
    // 부(M1d): 부 보기(divisionView)로 만들면 그 부, 흐름에 적힌 부가 있으면 그것
    ...(stage.flow?.divisionId || typeof tour.activeDivisionId === 'string' ? { divisionId: stage.flow?.divisionId || tour.activeDivisionId } : {}),
  };
}

function sideFields(tour: TournamentLike, deps: FlowGenDeps, n: 1 | 2, id: string, name: string): Data {
  const out: Data = { [`player${n}Id`]: id, [`player${n}Name`]: name };
  if (isTeamType(tour.type)) {
    out[`team${n}Id`] = id;
    out[`team${n}Name`] = name;
    const t = id ? deps.teams?.[id] : undefined;
    if (t) out[`team${n}`] = { memberIds: t.memberIds || [], memberNames: t.memberNames || [], coachName: t.coachName || '' };
  }
  return out;
}

/** 목적지 하나(조/토너먼트)의 경기. ready가 아니면 빈 목록. */
export function planDestinationMatches(
  tid: string,
  tour: TournamentLike,
  stage: FlowStage,
  dest: DestinationResolution,
  deps: FlowGenDeps,
): FlowGenerationPlan {
  const plan: FlowGenerationPlan = { stageId: stage.id, destinationKey: dest.key, destinationName: dest.name, matches: [], summary: '' };
  if (!dest.ready || !stage.flow) return plan;
  const order = { n: 0 };
  const labels = deps.labels ?? DEFAULT_LABELS;
  const entrants: Array<ResolvedEntrant | null> = dest.slots.map(s => (s.state.state === 'resolved' ? s.state.entrant : null));

  if (stage.flow.generator === 'round_robin') {
    const people = entrants.filter((e): e is ResolvedEntrant => !!e);
    const legs = Math.max(1, stage.flow.groups?.find(g => g.id === dest.groupId)?.legs ?? stage.flow.legs ?? 1);
    // 이월(경기까지): 앞 단계에서 이미 만난 두 사람은 다시 경기하지 않는다
    const met = new Set<string>();
    if (stage.flow.carryOver === 'matches' && deps.stages && deps.matches) {
      for (const m of carriedMatchesFor(deps.stages, stage, deps.matches, new Set(people.map(p => p.id)))) {
        const a = String(m.player1Id || m.team1Id || '');
        const b = String(m.player2Id || m.team2Id || '');
        met.add([a, b].sort().join('|'));
      }
    }
    const base = circleRoundRobin(people);
    const perLeg = base.length > 0 ? Math.max(...base.map(x => x.round)) : 0;
    let skipped = 0;
    for (let leg = 1; leg <= legs; leg++) {
      for (const { round, a, b } of base) {
        if (met.has([a.id, b.id].sort().join('|'))) { skipped++; continue; }
        // 두 번째 경기는 자리를 바꾼다 (홈·원정처럼 서브 순서가 바뀐다)
        const [x, y] = leg % 2 === 0 ? [b, a] : [a, b];
        const m = matchBase(tid, tour, stage, deps, order);
        Object.assign(m, { round: round + (leg - 1) * perLeg, groupId: dest.groupId, ...(legs > 1 ? { leg } : {}) }, sideFields(tour, deps, 1, x.id, x.name), sideFields(tour, deps, 2, y.id, y.name));
        plan.matches.push({ key: deps.makeKey(), match: m });
      }
    }
    plan.summary = `${dest.name}: ${people.length}명, ${plan.matches.length}경기${legs > 1 ? ` (${legs}회전)` : ''}${skipped > 0 ? ` (이월 ${skipped / legs}경기)` : ''}`;
    return plan;
  }

  // 토너먼트
  const size = entrants.length;
  const keys = knockoutMatchKeys(size, stage.flow.rounds, stage.flow.thirdPlace);
  const rules = resolveCompetitionRules(tour, stage.id);
  const byKey = new Map<string, string>();
  let byes = 0;
  for (const k of keys) {
    const m = matchBase(tid, tour, stage, deps, order);
    const label = k.thirdPlace ? '3/4위 결정전' : roundNameFor(k.participants);
    Object.assign(m, { round: k.round, bracketPosition: k.index, roundLabel: label, bracketRound: k.thirdPlace ? '3/4위' : label, matchKey: k.key });
    if (k.thirdPlace) {
      m.stageId = `${stage.id}_3rd`;
      const semis = keys.filter(x => x.participants === 4 && !x.thirdPlace);
      Object.assign(m, { sourceMatch1: byKey.get(semis[0].key), sourceMatch2: byKey.get(semis[1].key), sourceType: 'loser' });
    } else if (k.round === 1) {
      const a = entrants[2 * k.index] ?? null;
      const b = entrants[2 * k.index + 1] ?? null;
      if (a) Object.assign(m, sideFields(tour, deps, 1, a.id, a.name));
      if (b) Object.assign(m, sideFields(tour, deps, 2, b.id, b.name));
      if (!a || !b) {
        byes++;
        if (!a) Object.assign(m, sideFields(tour, deps, 1, '', labels.bye));
        if (!b) Object.assign(m, sideFields(tour, deps, 2, '', labels.bye));
        m.isBye = true;
        m.status = 'completed';
        const real = a || b;
        if (real) {
          m.winnerId = real.id;
          m.walkover = true;
          m.walkoverReason = BYE_WALKOVER_REASON;
          m.sets = buildByeSets(resolveMatchScoring(m, tour), rules, a ? 1 : 2, real.id);
        } else {
          m.sets = [];
        }
      }
    } else {
      const prev = keys.filter(x => x.round === k.round - 1 && !x.thirdPlace);
      Object.assign(m, { sourceMatch1: byKey.get(prev[2 * k.index].key), sourceMatch2: byKey.get(prev[2 * k.index + 1].key), sourceType: 'winner' });
    }
    const key = deps.makeKey();
    byKey.set(k.key, key);
    plan.matches.push({ key, match: m });
  }
  const real = entrants.filter(Boolean).length;
  plan.summary = `${dest.name}: ${real}명 ${roundNameFor(size)}${byes > 0 ? ` (부전승 ${byes})` : ''}, ${plan.matches.length - byes}경기`;
  return plan;
}

export interface ReadyGenerations {
  plans: FlowGenerationPlan[];
  resolutions: StageResolution[];
}

/** 목적지에 이미 경기가 있는가 (조: stageId+groupId, 토너먼트: stageId) */
export function destinationHasMatches(stage: FlowStage, destKey: string, matches: ReadonlyArray<MatchLike>): boolean {
  const ms = stageMatchesOf(stage, matches);
  if (stage.flow?.generator === 'knockout') return ms.length > 0;
  const gid = destKey.startsWith('g:') ? destKey.slice(2) : destKey;
  return ms.some(m => m.groupId === gid);
}

/**
 * 지금 만들 수 있는 모든 목적지의 경기 계획 (stageId를 주면 그 단계만).
 * 이미 만든 목적지(경기 있음 또는 생성 표시)와 아직 풀리지 않은 목적지는 건너뛴다.
 */
export function planReadyFlowGenerations(
  tid: string,
  tour: FlowTournamentLike,
  matches: ReadonlyArray<MatchLike>,
  deps: FlowGenDeps,
  opts: { stageId?: string; ctx?: FlowContext } = {},
): ReadyGenerations {
  const ctx = opts.ctx ?? createFlowContext(tour, matches);
  const generated = generatedOf(tour);
  const plans: FlowGenerationPlan[] = [];
  const resolutions: StageResolution[] = [];
  const upTo = resolveCompetitionRules(tour).finalRanking.rankingUpTo;
  const genDeps: FlowGenDeps = { ...deps, stages: ctx.stages, matches };
  for (const stage of ctx.stages) {
    if (!stage.flow || (opts.stageId && stage.id !== opts.stageId)) continue;
    if (destinationsOf(stage).length === 0) continue;
    // 순위 산출 범위 밖 순위 결정 단계는 경기를 만들지 않는다 (범위 밖 처리 정책으로 순위)
    if (stageBeyondRange(stage.flow, upTo)) continue;
    const res = resolveFlowStage(ctx, stage.id);
    resolutions.push(res);
    for (const dest of res.destinations) {
      if (!dest.ready) continue;
      if (generated[stage.id]?.[dest.key]) continue;
      if (destinationHasMatches(stage, dest.key, matches)) continue;
      const plan = planDestinationMatches(tid, tour, stage, dest, genDeps);
      if (plan.matches.length > 0) plans.push(plan);
    }
  }
  return { plans, resolutions };
}

/** 생성 표시 경로 (tournaments/{tid}/ 기준) */
export function flowGeneratedPath(stageId: string, destKey: string): string {
  return `flowGenerated/${stageId}/${destKey}`;
}
