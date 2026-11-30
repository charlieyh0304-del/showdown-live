// 자동 생성 사본: 원본은 src/shared/rules/. 직접 고치지 말고 node scripts/sync-shared-rules.mjs를 실행하세요.
/**
 * 관리자 결과·대진·일정 조작의 순수 로직 (M0i: 챗봇 동등성).
 *
 * 관리자 화면(StatusTab, AdvancementConflictsPanel, FinalsSection, BracketTab, ScheduleTab, TieDecisionPanel)과
 * 챗봇 도구(functions/src/handlers/admin-ops.ts)가 같은 함수를 쓴다. 화면과 챗봇이 같은 경기에 같은 값을 쓰도록
 * 판정(승자·세트)과 쓰기 내용(표시 필드)을 여기 한곳에서 만든다.
 *
 * 순수 모듈. functions/src/shared/rules/adminOps.ts는 이 파일의 사본이다.
 */
import {
  isObject, isTeamType, matchWinnerByRules, resolveCompetitionRules, resolveMatchScoring, setWinnerOf, tiebreakDecisionKey, toList,
  type MatchScoringLike, type TiebreakDecision, type TournamentLike,
} from './competitionRules';
import {
  buildDisqualificationSets, buildRetirementSets, buildWalkoverSets, disqualificationMatchFlags, retirementMatchFlags,
  type SetScoreLike, type WalkoverSet,
} from './walkover';
import { parseMinutes, scheduleParticipantIds, type TeamMembersLookup } from './scheduling';

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** 결과를 정할 경기 (선수/팀 ID + 점수 규칙 조회 필드) */
export interface AdminMatchLike extends MatchScoringLike {
  player1Id?: unknown;
  player2Id?: unknown;
  team1Id?: unknown;
  team2Id?: unknown;
  sets?: unknown;
}

export interface CorrectionSet extends SetScoreLike {
  winnerId?: string | null;
}

function sideIdOf(m: AdminMatchLike, side: 1 | 2): string | null {
  const v = side === 1 ? (str(m.player1Id) || str(m.team1Id)) : (str(m.player2Id) || str(m.team2Id));
  return v || null;
}

/**
 * 점수 정정 결과: 세트별 승자와 경기 승자를 그 경기의 유효 규칙(라운드·스테이지·팀 목표 점수·듀스 캡)으로 다시 판정한다.
 * 세트 승수가 이겨야 하는 세트 수에 못 미치거나 같으면 승자 없음(null).
 * 골든골 세트(decidedWinner)의 점수를 고쳐 다른 쪽이 앞서게 되면 decidedWinner를 지우고 앞선 쪽을 승자로 본다
 * (심판이 골든 포인트를 반대쪽에 넣은 경우). 점수를 고치지 않았거나 동점이면 decidedWinner를 그대로 둔다
 * (골만 인정하는 골든골은 골 넣은 쪽이 점수로 뒤지거나 같을 수 있다). original은 정정 전 세트.
 */
export function correctionResult<S extends CorrectionSet>(
  match: AdminMatchLike,
  sets: readonly S[],
  tournament: TournamentLike | null | undefined,
  original?: readonly CorrectionSet[],
): { sets: S[]; winner: 1 | 2 | null; winnerId: string | null } {
  const rules = resolveMatchScoring(match, tournament);
  const id1 = sideIdOf(match, 1);
  const id2 = sideIdOf(match, 2);
  const out = sets.map((raw, i) => {
    let s: S = raw;
    const before = original?.[i];
    const edited = !before || before.player1Score !== raw.player1Score || before.player2Score !== raw.player2Score;
    const p1 = Number(raw.player1Score) || 0;
    const p2 = Number(raw.player2Score) || 0;
    const leader = p1 > p2 ? 1 : p2 > p1 ? 2 : null;
    if ((raw.decidedWinner === 1 || raw.decidedWinner === 2) && edited && leader && leader !== raw.decidedWinner) {
      s = { ...raw };
      delete s.decidedWinner;
    }
    const w = setWinnerOf(s, rules);
    return { ...s, winnerId: w === 1 ? id1 : w === 2 ? id2 : null };
  });
  const winner = matchWinnerByRules(out, rules);
  return { sets: out, winner, winnerId: winner === 1 ? id1 : winner === 2 ? id2 : null };
}

/**
 * 점수 정정/입력 쓰기 (관리자 정정 창 = 챗봇 record_match_result).
 * 관리자가 고친 결과이므로 불참(DNP) 자동 부전패 표시를 지운다(불참을 풀어도 되돌리지 않게).
 */
export function planCorrectionUpdate<S extends CorrectionSet>(
  match: AdminMatchLike,
  sets: readonly S[],
  tournament: TournamentLike | null | undefined,
): { sets: S[]; winnerId: string | null; winner: 1 | 2 | null; dnpForfeit: null } {
  const original = toList<unknown>(match.sets).filter(isObject) as CorrectionSet[];
  const r = correctionResult(match, sets, tournament, original);
  return { sets: r.sets, winnerId: r.winnerId, winner: r.winner, dnpForfeit: null };
}

/** 관리자 부전승 창의 결과 종류 (+ 챗봇 전용 쌍방 불참) */
export type OutcomeKind = 'forfeit' | 'retired' | 'disqualified' | 'double_forfeit';

/** 선택한 결과 종류로 기록할 세트 (부전승·기권·실격) */
export function outcomeSets(
  match: AdminMatchLike,
  tournament: TournamentLike | null | undefined,
  kind: Exclude<OutcomeKind, 'double_forfeit'>,
  winnerId: string,
): WalkoverSet[] {
  const p1Id = sideIdOf(match, 1) || 'player1';
  const p2Id = sideIdOf(match, 2) || 'player2';
  const isP1Winner = winnerId === p1Id;
  const scoring = resolveMatchScoring(match, tournament);
  const rules = resolveCompetitionRules(tournament, match.stageId);
  if (kind === 'retired') {
    const sets = toList<unknown>(match.sets).filter(isObject) as SetScoreLike[];
    return buildRetirementSets(sets, isP1Winner ? 2 : 1, scoring, rules, winnerId, isP1Winner ? p2Id : p1Id);
  }
  // 실격: 얻은 점수를 지우고 모든 세트 목표 점수:0 (부전승 점수 설정과 상관없이)
  if (kind === 'disqualified') return buildDisqualificationSets(scoring, isP1Winner ? 1 : 2, winnerId);
  // 부전승 = 대회 규칙의 부전승 점수 × 이겨야 하는 세트 수 (기본 11:0, 3세트제 → 2세트, 팀 31:0)
  return buildWalkoverSets(scoring, rules.walkover, isP1Winner ? 1 : 2, winnerId);
}

export type OutcomeUpdatePlan = { updates: Data } | { error: string; code: string };

/**
 * 부전승·기권·실격·쌍방 불참 결과 쓰기 (관리자 부전승 창 = 챗봇 record_match_outcome). scoreHistory는 호출부가 붙인다.
 * - 기권: 대회 규칙의 처리 방식(retirement.mode). '규정 불이행 패처럼'이면 부전승으로도 표시해 부전승 규칙으로 집계한다.
 * - 실격: 부전승으로 집계하고 실격 표시를 남긴다.
 * - 쌍방 불참: 승자 없음, 둘 다 부전패 승점(standingsPoints.doubleForfeit).
 */
export function planOutcomeUpdate(
  match: AdminMatchLike,
  tournament: TournamentLike | null | undefined,
  input: { kind: OutcomeKind; winnerId?: string | null; reason: string },
): OutcomeUpdatePlan {
  const reason = input.reason.trim();
  if (!reason) return { error: '사유가 필요합니다.', code: 'reason_required' };
  if (input.kind === 'double_forfeit') {
    return {
      updates: {
        status: 'completed', winnerId: null, walkover: true, walkoverReason: reason, doubleForfeit: true, dnpForfeit: null,
        retired: null, retiredReason: null, disqualified: null, disqualifiedReason: null, sets: null,
      },
    };
  }
  const w = str(input.winnerId);
  const s1 = sideIdOf(match, 1);
  const s2 = sideIdOf(match, 2);
  if (!w || (w !== s1 && w !== s2)) return { error: '승자는 경기 참가자 중 하나여야 합니다.', code: 'invalid_winner' };
  const flags = input.kind === 'retired'
    ? retirementMatchFlags(resolveCompetitionRules(tournament, match.stageId), reason)
    : input.kind === 'disqualified'
      ? disqualificationMatchFlags(reason)
      : { walkover: true as const, walkoverReason: reason, retired: null, retiredReason: null, disqualified: null, disqualifiedReason: null };
  return {
    updates: {
      status: 'completed',
      winnerId: w,
      ...flags,
      // 관리자가 직접 기록한 결과: 불참(DNP) 자동 부전패 표시를 지워 불참을 풀어도 되돌리지 않게 한다
      dnpForfeit: null, doubleForfeit: null,
      sets: outcomeSets(match, tournament, input.kind, w),
    },
  };
}

/** advancementConflicts/{tid}/{downstreamMatchId}/player{N} 기록 (functions/src/lib/advancement.ts ConflictRecord) */
export interface ConflictLike {
  downstreamMatchId: string;
  side: 1 | 2;
  sourceMatchId: string;
  outcome: string;
  expectedId: string;
  expectedName: string;
}

/**
 * 진출 충돌 '반영' 쓰기: 하위 경기 자리를 원래 와야 할 참가자로 바꾼다(대기 경기만).
 * 팀전이면 team{N}*도 함께 바꾸고 명단(roster)을 넣는다(빈 자리로 바꾸거나 명단이 없으면 지운다).
 */
export function conflictApplyUpdate(
  c: ConflictLike,
  match: { type?: unknown; status?: unknown; team1Id?: unknown; team2Id?: unknown },
  roster: Data | null,
  undecidedLabel: string,
): { updates: Data } | { error: string; code: string } {
  if (match.status !== 'pending') return { error: '하위 경기가 이미 시작했거나 끝나 바꿀 수 없습니다.', code: 'downstream_started' };
  const n = c.side;
  const name = c.expectedId ? c.expectedName : undecidedLabel;
  const source = c.expectedId ? { matchId: c.sourceMatchId, outcome: c.outcome, id: c.expectedId, name: c.expectedName, prevName: undecidedLabel } : null;
  const data: Data = { [`player${n}Id`]: c.expectedId, [`player${n}Name`]: name, [`player${n}Source`]: source };
  if (isTeamType(match.type) || match.team1Id !== undefined || match.team2Id !== undefined) {
    Object.assign(data, { [`team${n}Id`]: c.expectedId, [`team${n}Name`]: name, [`team${n}`]: roster });
  }
  return { updates: data };
}

interface TeamLike { id?: unknown; name?: unknown; memberIds?: unknown; memberNames?: unknown; coachName?: unknown }

/** 서버 fillPatch와 같은 모양의 명단 객체 (undefined 필드 없이) */
function rosterValue(team: TeamLike, id: string, name: string): Data {
  return {
    id: str(team.id) || id,
    name: str(team.name) || name,
    memberIds: toList<string>(team.memberIds),
    memberNames: toList<string>(team.memberNames),
    coachName: str(team.coachName),
  };
}

/**
 * 진출할 팀의 명단 객체 (서버 fillPatch처럼 team{N}을 함께 써야 심판·관전 화면이 선수 명단을 잃지 않는다).
 * 원 경기에서 그 팀이 있던 쪽의 team{N} → 팀 목록 순으로 찾는다.
 */
export function conflictRoster(
  c: Pick<ConflictLike, 'expectedId' | 'expectedName'>,
  source: { team1Id?: unknown; team2Id?: unknown; team1?: unknown; team2?: unknown } | null | undefined,
  teams: readonly TeamLike[],
): Data | null {
  if (!c.expectedId) return null;
  if (source) {
    const side = source.team1Id === c.expectedId ? source.team1 : source.team2Id === c.expectedId ? source.team2 : undefined;
    if (isObject(side)) return rosterValue(side, c.expectedId, c.expectedName);
  }
  const team = teams.find(tm => tm.id === c.expectedId);
  return team ? rosterValue(team, c.expectedId, c.expectedName) : null;
}

/** BYE 경기의 실제 선수 자리 */
export function byeRealSide(m: { player1Id?: unknown; team1Id?: unknown }): 'player1' | 'player2' {
  return (str(m.player1Id) || str(m.team1Id)) === 'BYE' ? 'player2' : 'player1';
}

/**
 * 기존 본선 대진 자리 하나 바꾸기 (관리자 본선 배치 = 챗봇 set_bracket_slot).
 * 팀전 본선 골격은 team{N}*와 player{N}*를 함께 갖는다: 둘 다 바꿔야 옛 값이 표시/진출되지 않는다.
 * BYE 경기에 실제 선수를 넣으면 바로 부전승 완료(규칙의 BYE 세트), 비우면 다시 대기로.
 */
export function bracketSlotUpdate(
  m: { player1Id?: unknown; team1Id?: unknown; isBye?: unknown; bye?: unknown },
  slot: 'player1' | 'player2',
  newId: string,
  name: string,
  isTeam: boolean,
  byeSets: (winnerSide: 1 | 2, winnerId: string) => unknown[],
  emptySet: () => unknown,
): Data {
  const isBye = m.isBye === true || m.bye === true;
  const sideData = (s: 'player1' | 'player2'): Data => {
    const n = s === 'player1' ? 1 : 2;
    const out: Data = { [`player${n}Id`]: newId, [`player${n}Name`]: name };
    if (isTeam) Object.assign(out, { [`team${n}Id`]: newId, [`team${n}Name`]: name });
    return out;
  };
  if (!isBye) return sideData(slot);
  const real = byeRealSide(m);
  return {
    ...sideData(real),
    status: newId ? 'completed' : 'pending',
    winnerId: newId || null,
    isBye: true,
    bye: null,
    walkover: newId ? true : null,
    walkoverReason: newId ? 'bye' : null,
    sets: newId ? byeSets(real === 'player1' ? 1 : 2, newId) : [emptySet()],
  };
}

/** 관리자 동률 결정 기록 (rules/tiebreakDecisions/{key}) */
export function tieDecisionRecord(
  tie: { ids: readonly string[]; scope: string },
  order: readonly string[],
  now: number,
  decidedBy: string,
  note?: string | null,
): { key: string; value: TiebreakDecision } | { error: string; code: string } {
  const set = new Set(tie.ids);
  if (order.length !== tie.ids.length || order.some(id => !set.has(id)) || new Set(order).size !== order.length) {
    return { error: '순서는 동률인 참가자 전원을 한 번씩 담아야 합니다.', code: 'order_mismatch' };
  }
  return {
    key: tiebreakDecisionKey(tie.scope, tie.ids),
    value: { ids: [...order], scope: tie.scope, decidedAt: now, decidedBy, ...(note ? { note } : {}) },
  };
}

/** 조 편성에서 참가자 한 명을 다른 조로 옮긴다 (관리자 조 편집 = 챗봇 move_group_member) */
export function moveGroupMember<G extends { id: string; playerIds?: string[]; teamIds?: string[] }>(
  groups: readonly G[],
  participantId: string,
  toGroupId: string,
): G[] | null {
  const from = groups.find(g => (g.playerIds ?? []).includes(participantId) || (g.teamIds ?? []).includes(participantId));
  if (!groups.some(g => g.id === toGroupId)) return null;
  if (from?.id === toGroupId) return [...groups];
  const useTeams = !!from && (from.teamIds ?? []).includes(participantId);
  return groups.map(g => {
    if (from && g.id === from.id) {
      return useTeams ? { ...g, teamIds: (g.teamIds ?? []).filter(id => id !== participantId) } : { ...g, playerIds: (g.playerIds ?? []).filter(id => id !== participantId) };
    }
    if (g.id === toGroupId) {
      return useTeams ? { ...g, teamIds: [...(g.teamIds ?? []), participantId] } : { ...g, playerIds: [...(g.playerIds ?? []), participantId] };
    }
    return g;
  });
}

export type ScheduleIssue =
  | { kind: 'same_time'; matchId: string; participantId: string; label: string }
  | { kind: 'rest'; matchId: string; participantId: string; label: string; restMinutes: number; minRest: number }
  | { kind: 'court_busy'; matchId: string; label: string }
  | { kind: 'not_pending'; status: string };

const labelOf = (m: Data): string => `${str(m.player1Name) || str(m.team1Name) || '?'} vs ${str(m.player2Name) || str(m.team2Name) || '?'}`;

/**
 * ID 필드가 아예 없는 옛 경기에서만 이름으로 같은 참가자를 찾는다(옛 관리자 화면 호환).
 * 빈 ID('')·BYE 자리(대진 뼈대의 '미정', '?')는 참가자가 아니므로 이름을 비교하지 않는다.
 */
function legacyNameKeys(m: Data): string[] {
  const out: string[] = [];
  for (const [idKey, nameKey] of [['player1Id', 'player1Name'], ['player2Id', 'player2Name'], ['team1Id', 'team1Name'], ['team2Id', 'team2Name']] as const) {
    if (m[idKey] !== undefined && m[idKey] !== null) continue;
    const name = str(m[nameKey]).trim();
    if (name) out.push(name);
  }
  return out;
}

/**
 * 경기 하나를 옮길 때의 문제 (관리자 일정 수동 편집 = 챗봇 reschedule_match).
 * - same_time: 같은 선수(팀·팀원)가 같은 날 같은 시각에 다른 경기 (관리자 화면은 막는다)
 * - rest: 앞뒤 경기와의 휴식이 대회 규칙(schedule.minRestMinutes, 다음 경기 스테이지)보다 짧다 (경기 시간 matchDuration 기준)
 * - court_busy: 같은 코트·같은 날 경기 시간이 겹친다
 * - not_pending: 이미 시작/끝난 경기
 * 끝난 경기는 같은 시각 비교에서 뺀다(관리자 화면과 같다).
 */
export function manualScheduleIssues(
  matchId: string,
  target: { date: string; time: string; courtId?: string | null },
  matches: ReadonlyArray<Data & { id: string }>,
  tournament: TournamentLike | null | undefined,
  matchDuration: number,
  /** 팀 ID → 팀원 ID (부를 넘어 같은 선수를 한 사람으로, scheduling.teamMemberMap) */
  members?: TeamMembersLookup,
): ScheduleIssue[] {
  const out: ScheduleIssue[] = [];
  const cur = matches.find(m => m.id === matchId);
  if (!cur) return out;
  if (str(cur.status) && cur.status !== 'pending') out.push({ kind: 'not_pending', status: str(cur.status) });
  if (!target.date || !/^\d{1,2}:\d{2}$/.test(target.time)) return out;
  const start = parseMinutes(target.time);
  const dur = Math.max(1, matchDuration);
  const ids = new Set([...scheduleParticipantIds(cur, members), ...legacyNameKeys(cur)]);
  const restRule = (m: Data) => resolveCompetitionRules(tournament, { stageId: m.stageId, divisionId: m.divisionId }).schedule.minRestMinutes;
  for (const o of matches) {
    if (o.id === matchId) continue;
    const date = str(o.scheduledDate);
    const time = str(o.scheduledTime);
    if (date !== target.date || !/^\d{1,2}:\d{2}$/.test(time)) continue;
    const oStart = parseMinutes(time);
    const oIds = [...scheduleParticipantIds(o, members), ...legacyNameKeys(o)];
    const shared = oIds.find(id => ids.has(id));
    if (shared && oStart === start && o.status !== 'completed') {
      out.push({ kind: 'same_time', matchId: o.id, participantId: shared, label: labelOf(o) });
    } else if (shared) {
      // 앞 경기 종료 → 다음 경기 시작 사이 휴식 (다음 경기 스테이지 규칙)
      const later = oStart < start ? cur : o;
      const rest = Math.max(oStart, start) - (Math.min(oStart, start) + dur);
      const minRest = restRule(later);
      if (rest < minRest) out.push({ kind: 'rest', matchId: o.id, participantId: shared, label: labelOf(o), restMinutes: rest, minRest });
    }
    if (target.courtId && str(o.courtId) === target.courtId && Math.abs(oStart - start) < dur) {
      out.push({ kind: 'court_busy', matchId: o.id, label: labelOf(o) });
    }
  }
  return out;
}

/** 관리자 화면과 같은 '같은 시각 선수 겹침' 한 건 (없으면 null) */
export function firstSameTimeConflict(issues: readonly ScheduleIssue[]): Extract<ScheduleIssue, { kind: 'same_time' }> | null {
  return (issues.find(i => i.kind === 'same_time') as Extract<ScheduleIssue, { kind: 'same_time' }> | undefined) ?? null;
}

/**
 * 경기 하나의 수동 일정 쓰기 (관리자 일정 수동 편집 = 챗봇 reschedule_match).
 * 비운 필드는 null로 보내 Firebase에서 지운다(undefined는 무시되어 옛 값이 남는다).
 */
export function manualScheduleWrite(edit: { scheduledDate?: string | null; scheduledTime?: string | null; courtId?: string | null; courtName?: string | null }): {
  scheduledDate: string | null; scheduledTime: string | null; courtId: string | null; courtName: string | null;
} {
  return {
    scheduledDate: edit.scheduledDate || null,
    scheduledTime: edit.scheduledTime || null,
    courtId: edit.courtId || null,
    courtName: edit.courtName || null,
  };
}
