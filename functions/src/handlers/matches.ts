/**
 * Match CRUD 핸들러
 */
import { db } from "../db-helpers";
import { defaultMatchType, planMatchUpdate } from "../lib/match-update";
import { allStagesOf, divisionNode, divisionOfStageId, divisionView, hasDivisionNodes, primaryDivisionId } from "../shared/rules/divisions";

export async function addMatch(input: Record<string, unknown>): Promise<string> {
  if (!input.tournamentId || typeof input.tournamentId !== "string") {
    return JSON.stringify({ error: "tournamentId가 필요합니다." });
  }
  const tCheckSnap = await db.ref(`tournaments/${input.tournamentId}`).once("value");
  if (!tCheckSnap.exists()) {
    return JSON.stringify({ error: "해당 대회를 찾을 수 없습니다." });
  }
  // Fix 3: Orphaned match prevention — verify stageId exists in tournament.stages[]
  // 부(M1d): 모든 부의 단계에서 찾는다
  const rawTour = (tCheckSnap.val() ?? {}) as Record<string, unknown>;
  if (input.stageId && typeof input.stageId === "string") {
    const found = allStagesOf(rawTour).some((s) => s && s.id === input.stageId);
    if (!found) {
      return JSON.stringify({ error: `해당 스테이지(${input.stageId})가 대회에 존재하지 않습니다.` });
    }
  }
  const hasP1 = input.player1Id || input.team1Id;
  const hasP2 = input.player2Id || input.team2Id;
  if (!hasP1 || !hasP2) {
    return JSON.stringify({ error: "player1Id/player2Id (또는 team1Id/team2Id)가 모두 필요합니다." });
  }
  const now = Date.now();
  // 부: 지정한 부 → 단계의 부 → 첫 부. 경기 type 기본값은 부 종류를 따른다.
  const multi = hasDivisionNodes(rawTour);
  const wanted = typeof input.divisionId === "string" && divisionNode(rawTour, input.divisionId) ? input.divisionId : "";
  const did = multi ? (wanted || divisionOfStageId(rawTour, input.stageId) || primaryDivisionId(rawTour)) : "";
  const tData = (did ? divisionView(rawTour, did) : rawTour) as Record<string, unknown> | null;
  // 경기 type 기본값 = 대회 type (단체·랜덤팀 대회면 team): 규칙(31점 등)과 순위 집계가 맞게
  const matchType = defaultMatchType(tData?.type, input.matchType, !!(input.team1Id || input.team2Id));
  const newRef = db.ref(`matches/${input.tournamentId}`).push();
  await newRef.set({
    tournamentId: input.tournamentId,
    type: matchType,
    status: "pending",
    round: input.round || 1,
    player1Id: input.player1Id || input.team1Id || "",
    player2Id: input.player2Id || input.team2Id || "",
    player1Name: input.player1Name || input.team1Name || "",
    player2Name: input.player2Name || input.team2Name || "",
    ...(matchType === "team" ? {
      team1Id: input.team1Id || input.player1Id, team2Id: input.team2Id || input.player2Id,
      team1Name: input.team1Name || input.player1Name, team2Name: input.team2Name || input.player2Name,
    } : {}),
    sets: [{ player1Score: 0, player2Score: 0, winnerId: null }],
    currentSet: 0,
    player1Timeouts: 0,
    player2Timeouts: 0,
    winnerId: null,
    createdAt: now,
    ...(input.groupId ? { groupId: input.groupId } : {}),
    ...(input.stageId ? { stageId: input.stageId } : {}),
    ...(did ? { divisionId: did } : {}),
  });
  return JSON.stringify({ success: true, matchId: newRef.key, message: `${input.player1Name} vs ${input.player2Name} 경기 추가` });
}

export async function updateMatch(input: Record<string, unknown>): Promise<string> {
  const { tournamentId, matchId, ...fields } = input;
  if (!tournamentId || !matchId) {
    return JSON.stringify({ error: "tournamentId와 matchId가 필요합니다." });
  }
  const matchCheckSnap = await db.ref(`matches/${tournamentId}/${matchId}`).once("value");
  if (!matchCheckSnap.exists()) {
    return JSON.stringify({ error: "해당 경기를 찾을 수 없습니다." });
  }
  // 승자 검증(참가자·세트 점수와 일치)과 부전승(표시 + 규칙의 부전승 세트)은 lib/match-update
  const tourSnap = await db.ref(`tournaments/${tournamentId}`).once("value");
  const plan = planMatchUpdate(matchCheckSnap.val() as Record<string, unknown>, tourSnap.exists() ? tourSnap.val() as Record<string, unknown> : null, fields);
  if ("error" in plan) return JSON.stringify({ error: plan.error });
  const updates: Record<string, unknown> = { ...plan.updates, updatedAt: Date.now() };
  delete updates.tournamentId;
  delete updates.matchId;
  await db.ref(`matches/${tournamentId}/${matchId}`).update(updates);
  return JSON.stringify({ success: true, message: "경기 수정 완료" });
}

export async function deleteMatch(tid: string, mid: string): Promise<string> {
  await db.ref(`matches/${tid}/${mid}`).remove();
  return JSON.stringify({ success: true, message: "경기 삭제 완료" });
}
