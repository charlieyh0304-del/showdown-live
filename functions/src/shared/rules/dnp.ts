// 자동 생성 사본: 원본은 src/shared/rules/. 직접 고치지 말고 node scripts/sync-shared-rules.mjs를 실행하세요.
/**
 * 불참(DNP) 선수의 경기 처리 (M1c).
 *
 * tournament.dnp[id] = true인 선수(팀)는 최종 순위에서 빠진다(finalRanking.applyAdminPlaces). 이 모듈은 그 선수의
 * 남은 경기를 대회 규칙(rules.dnp.groupPolicy, 경기의 단계 규칙)에 따라 기록하는 쓰기 목록을 만든다.
 * - 조 경기 + forfeit(기본, IBSA 가이드라인): 조에 남기고 아직 하지 않은 경기를 모두 부전패로 기록한다
 *   (상대 부전승 = 부전승 점수 × 이겨야 하는 세트 수, 승점 walkoverWin / forfeitLoss).
 *   두 선수 모두 불참이면 쌍방 불참(승자 없음, 둘 다 doubleForfeit 승점).
 * - 조 경기 + remove: 조에서 빼고 그 선수의 조 경기를 모두 무효로 한다(끝난 경기 포함). 무효 경기는 순위·통계·참가자 목록에서
 *   빠지고(standings.normalizeResult/participantsOf), 조 완료 판단을 막지 않도록 완료 상태로 둔다(원래 상태를 기억한다).
 * - 토너먼트 경기: 항상 부전패(상대 부전승). 진출 트리거가 승자를 다음 경기로 보낸다.
 * - 이미 끝났거나 진행 중인 경기(remove 정책 제외)는 건드리지 않는다. 진행 중 경기는 심판·관리자가 기권으로 처리한다.
 * 불참을 풀면(clear) 이 모듈이 기록한 표시(dnpForfeit, voidedReason 'dnp')가 있는 경기만 되돌린다. 부전패는 기록한 그대로일 때만
 * (walkoverReason 'dnp', 같은 승자) 되돌린다: 관리자가 그 뒤 고친 결과(부전승·기권·점수 수정)는 건드리지 않는다.
 *
 * 순수 모듈. functions/src/shared/rules/dnp.ts는 이 파일의 사본이다.
 */
import { resolveCompetitionRules, resolveMatchScoring, type TournamentLike } from './competitionRules';
import { dnpIdsOf } from './finalRanking';
import { sideOf, type MatchLike } from './standings';
import { buildWalkoverSets, isByeMatch, isRealParticipantId } from './walkover';

/** DNP로 기록한 부전승의 walkoverReason */
export const DNP_REASON = 'dnp';

export interface DnpMatchLike extends MatchLike {
  id?: unknown;
  /** 경기의 부 (M1d): 부 규칙 층(불참 처리·부전승 점수)을 읽는다 */
  divisionId?: unknown;
  dnpForfeit?: unknown;
  voidedReason?: unknown;
  voidedFromStatus?: unknown;
}

export interface DnpMatchUpdate {
  matchId: string;
  /** 경기 필드 쓰기 (null = 삭제) */
  data: Record<string, unknown>;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function forfeitData(m: DnpMatchLike, tournament: (TournamentLike & { dnp?: unknown }) | null | undefined, winnerSide: 1 | 2, winnerId: string): Record<string, unknown> {
  const rules = resolveCompetitionRules(tournament, { stageId: m.stageId, divisionId: m.divisionId });
  return {
    status: 'completed', winnerId, walkover: true, walkoverReason: DNP_REASON, dnpForfeit: true, doubleForfeit: null,
    sets: buildWalkoverSets(resolveMatchScoring(m, tournament), rules.walkover, winnerSide, winnerId),
  };
}

/**
 * 경기가 아직 이 모듈이 기록한 불참 부전패 그대로인가 (관리자가 고친 결과는 건드리지 않는다).
 * winnerId: 그 부전패의 승자(쌍방 불참이면 null).
 */
function isUntouchedDnpForfeit(m: DnpMatchLike, winnerId: string): boolean {
  if (m.dnpForfeit !== true || m.walkoverReason !== DNP_REASON || m.status !== 'completed') return false;
  if (m.doubleForfeit === true) return m.winnerId === null || m.winnerId === undefined;
  return m.winnerId === winnerId;
}

function doubleForfeitData(): Record<string, unknown> {
  return { status: 'completed', winnerId: null, walkover: true, walkoverReason: DNP_REASON, dnpForfeit: true, doubleForfeit: true, sets: null };
}

/**
 * 선수(팀) 하나를 불참으로 표시하거나(on) 풀 때(off) 경기에 쓸 내용.
 * 불참 집합은 tournament.dnp에 이 변경을 반영한 것이다(쌍방 불참 판단).
 */
export function dnpMatchUpdates(
  tournament: (TournamentLike & { dnp?: unknown }) | null | undefined,
  matches: ReadonlyArray<DnpMatchLike>,
  participantId: string,
  on: boolean,
): DnpMatchUpdate[] {
  const dnp = dnpIdsOf(tournament);
  if (on) dnp.add(participantId);
  else dnp.delete(participantId);
  const out: DnpMatchUpdate[] = [];
  for (const m of matches) {
    const id = str(m.id);
    if (!id || isByeMatch(m)) continue;
    const s1 = sideOf(m, 1).id;
    const s2 = sideOf(m, 2).id;
    const mine: 1 | 2 | null = s1 === participantId ? 1 : s2 === participantId ? 2 : null;
    if (!mine) continue;
    const oppId = mine === 1 ? s2 : s1;
    const oppSide: 1 | 2 = mine === 1 ? 2 : 1;
    const isGroup = !!str(m.groupId);
    const policy = resolveCompetitionRules(tournament, { stageId: m.stageId, divisionId: m.divisionId }).dnp.groupPolicy;

    if (on) {
      if (isGroup && policy === 'remove') {
        if (m.voided === true) continue;
        out.push({ matchId: id, data: { voided: true, voidedReason: DNP_REASON, voidedFromStatus: str(m.status) || 'pending', status: 'completed' } });
        continue;
      }
      // 부전패: 아직 하지 않은 경기만 (상대가 정해진 경우)
      if (m.status === 'completed' || m.status === 'in_progress' || m.voided === true) {
        // 이미 기록한 부전패의 상대도 불참이 되면 쌍방 불참으로 바꾼다
        if (m.doubleForfeit !== true && isUntouchedDnpForfeit(m, participantId) && isRealParticipantId(oppId) && dnp.has(oppId)) out.push({ matchId: id, data: doubleForfeitData() });
        continue;
      }
      if (!isRealParticipantId(oppId)) continue;
      out.push({ matchId: id, data: dnp.has(oppId) ? doubleForfeitData() : forfeitData(m, tournament, oppSide, oppId) });
      continue;
    }

    // 풀기: 이 모듈이 기록한 것만 되돌린다
    if (m.voided === true && m.voidedReason === DNP_REASON) {
      if (isRealParticipantId(oppId) && dnp.has(oppId) && isGroup && policy === 'remove') continue; // 상대가 여전히 불참으로 빠져 있다
      out.push({ matchId: id, data: { voided: null, voidedReason: null, voidedFromStatus: null, status: str(m.voidedFromStatus) || 'pending' } });
      continue;
    }
    if (isUntouchedDnpForfeit(m, oppId)) {
      if (isRealParticipantId(oppId) && dnp.has(oppId)) {
        // 상대는 여전히 불참: 이 선수의 부전승으로
        out.push({ matchId: id, data: forfeitData(m, tournament, mine, participantId) });
      } else {
        out.push({ matchId: id, data: { status: 'pending', winnerId: null, walkover: null, walkoverReason: null, dnpForfeit: null, doubleForfeit: null, sets: null } });
      }
    }
  }
  return out;
}
