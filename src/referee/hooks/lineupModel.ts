/**
 * 심판 화면 팀전 출전 명단(라인업) 단계의 순수 로직 (M0h).
 *
 * 흐름: 출전 순서(team_order) → 동전 던지기(toss) → 서브/리시브 선택(choice) …
 * - 두 팀이 라인업을 미리 냈으면 team_order 단계는 그 명단을 보여 주고 확인만 받는다(심판이 고칠 수는 있다).
 * - 내지 않았으면 심판이 명단에서 순서를 정한다(이전 동작). 어느 쪽이든 대회 규칙으로 검사한다.
 * - 동전 던지기 승자를 고르는 순간 두 팀 명단을 경기에 공개한다(revealPatch). 승자는 상대 순서를 보고 고른다(IBSA).
 */
import {
  buildLineup,
  type CompositionIssue,
  type RosterEntry,
  type TeamLineup,
} from '@shared/rules/teamComposition';
import { findStage, type TournamentLike } from '@shared/rules/competitionRules';
import { divisionNode } from '@shared/rules/divisions';

export interface OrderState { ids: string[]; names: string[] }

/** 라인업 단계의 처음 순서: 낸 라인업이 있으면 그 순서, 없으면 명단 앞에서 코트 위 인원만큼 */
export function initialOrder(lineup: TeamLineup | null, roster: ReadonlyArray<RosterEntry>, playersOnCourt: number): OrderState {
  if (lineup && lineup.order.length > 0) return { ids: [...lineup.order], names: [...lineup.names] };
  const first = roster.slice(0, playersOnCourt);
  return { ids: first.map(r => r.playerId), names: first.map(r => r.name) };
}

/**
 * 출전 순서의 출발점. 동전 던지기에서 이미 공개했으면 공개된 사본이 기준이다(고칠 수 없다):
 * 새로 고침·다른 기기에서 열어도 공개된 순서로 경기를 시작한다. 공개 전이면 initialOrder.
 */
export function startingOrder(
  revealed: TeamLineup | null,
  lineup: TeamLineup | null,
  roster: ReadonlyArray<RosterEntry>,
  playersOnCourt: number,
): OrderState {
  if (revealed && revealed.order.length > 0) return { ids: [...revealed.order], names: [...revealed.names] };
  return initialOrder(lineup, roster, playersOnCourt);
}

/**
 * 검사할 교체 선수: 낸 라인업에 적은 교체 선수만 (코트 위로 옮긴 선수는 뺀다).
 * 라인업을 내지 않아 명단에서 자동으로 채운 벤치는 인원 검사(tooManySubstitutes)에 넣지 않는다:
 * 명단이 규칙 인원보다 많은 옛 팀도 심판석에서 막히지 않게.
 */
export function declaredSubstitutes(lineup: TeamLineup | null, order: ReadonlyArray<string>): string[] {
  return lineup ? lineup.substituteIds.filter(id => !order.includes(id)) : [];
}

/** 대회(또는 그 경기의 스테이지) 규칙에 단체전 명단·교체 규칙(teamComposition)을 직접 정했는가 */
export function hasExplicitTeamComposition(tournament: TournamentLike | null | undefined, stageId?: unknown): boolean {
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!tournament) return false;
  if (isObj(tournament.rules) && isObj(tournament.rules.teamComposition)) return true;
  // 부 보기(M1d): 부 규칙 층에 정했는가
  const node = divisionNode(tournament, tournament.activeDivisionId);
  if (node && isObj(node.rules) && isObj(node.rules.teamComposition)) return true;
  const stage = findStage(tournament, stageId);
  return !!stage && isObj(stage.rules) && isObj(stage.rules.teamComposition);
}

/** 기본값(IBSA)만 쓰는 대회에서 경고로 낮추는 구성 오류: 혼성·정확한 구성·교체 선수 인원 */
const SOFT_DEFAULT_CODES = new Set(['mixedGenderRequired', 'compositionMismatch', 'tooManySubstitutes']);

/**
 * 단체전 규칙을 직접 정하지 않은 대회(M0h 이전 대회, 무작위 팀 리그 등)는 기본 IBSA 구성 규칙을 강제하지 않는다:
 * 구성 오류를 경고로 낮춰 심판이 확인하고 진행할 수 있게 한다(이전에는 검사하지 않던 경기가 심판석에서 막히지 않게).
 * 인원·명단·중복 같은 구조 오류는 그대로 오류다.
 */
export function softenDefaultRuleIssues(issues: ReadonlyArray<CompositionIssue>, explicitRules: boolean): CompositionIssue[] {
  if (explicitRules) return [...issues];
  return issues.map(i => (i.severity === 'error' && SOFT_DEFAULT_CODES.has(i.code) ? { ...i, severity: 'warning' as const } : i));
}

/** 교체 선수: 낸 라인업의 교체 선수(코트 위로 옮긴 선수는 뺀다), 없으면 명단에서 코트 위가 아닌 선수 */
export function substitutesFor(lineup: TeamLineup | null, roster: ReadonlyArray<RosterEntry>, order: ReadonlyArray<string>): string[] {
  if (lineup && lineup.substituteIds.length > 0) return lineup.substituteIds.filter(id => !order.includes(id));
  return roster.map(r => r.playerId).filter(id => !order.includes(id));
}

/** 명단에서 코트 위로 올릴 수 있는 선수 (지금 코트 위가 아닌 선수) */
export function benchOf(roster: ReadonlyArray<RosterEntry>, order: ReadonlyArray<string>): RosterEntry[] {
  return roster.filter(r => !order.includes(r.playerId));
}

/** 코트 위 선수 한 명을 명단의 다른 선수로 바꾼다 (경기 전 순서 편집) */
export function replaceInOrder(order: OrderState, index: number, player: RosterEntry): OrderState {
  if (index < 0 || index >= order.ids.length) return order;
  const ids = [...order.ids];
  const names = [...order.names];
  ids[index] = player.playerId;
  names[index] = player.name;
  return { ids, names };
}

/**
 * 동전 던지기에서 공개할 값 (경기에 쓴다). 낸 라인업이 있어도 심판이 확정한 순서를 기준으로 한다
 * (심판이 현장에서 고친 경우). 주장·제출 정보는 낸 라인업에서 옮긴다.
 */
export function revealPatch(
  sides: { team1: { order: OrderState; lineup: TeamLineup | null; roster: ReadonlyArray<RosterEntry> }; team2: { order: OrderState; lineup: TeamLineup | null; roster: ReadonlyArray<RosterEntry> } },
  now: number,
): { team1Lineup: TeamLineup; team2Lineup: TeamLineup; lineupRevealedAt: number } {
  const one = (s: typeof sides.team1): TeamLineup => {
    const subs = substitutesFor(s.lineup, s.roster, s.order.ids);
    const captain = s.lineup?.captainId && (s.order.ids.includes(s.lineup.captainId) || subs.includes(s.lineup.captainId)) ? s.lineup.captainId : undefined;
    const built = buildLineup({ order: s.order.ids, captainId: captain, substituteIds: subs }, s.roster, {
      now: s.lineup?.submittedAt || now,
      submittedBy: s.lineup?.submittedBy || 'referee',
      submittedByName: s.lineup?.submittedByName,
    });
    // 명단에 없는 이름(옛 경기 데이터)은 심판 화면의 이름을 쓴다
    return { ...built, names: s.order.ids.map((id, i) => s.roster.find(r => r.playerId === id)?.name || s.order.names[i] || id) };
  };
  return { team1Lineup: one(sides.team1), team2Lineup: one(sides.team2), lineupRevealedAt: now };
}
