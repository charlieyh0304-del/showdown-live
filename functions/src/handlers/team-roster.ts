/**
 * 팀전 운영 챗봇 도구 (M0h): set_team_roster(팀 명단·관계자), submit_lineup(출전 명단 사전 제출).
 *
 * 출전 명단은 비공개 경로 lineups/{tid}/{mid}/{team1|team2}에 쓴다(DB 규칙: 관리자·심판만 읽음).
 * 동전 던지기에서 심판이 공개하기 전까지 상대 팀·관중에게 보이지 않는다. 이 도구는 결과에 상대 팀 명단을 담지 않는다.
 */
import { db, asString } from "../db-helpers";
import { resolveCompetitionRules, resolveMatchScoring } from "../shared/rules/competitionRules";
import { divisionsOfParticipant, hasDivisionNodes } from "../shared/rules/divisions";
import { playersOnCourtOf } from "../shared/rules/serve";
import { cleanRosterEntry, lineupPath, rosterOf, type LineupSide } from "../shared/rules/teamComposition";
import { issueMessages, knownPlayersFrom, planLineupSubmit, planTeamRosterUpdate, type RosterPlayerInput, type StaffInput } from "../lib/team-ops";

export async function setTeamRoster(input: Record<string, unknown>): Promise<string> {
  const tid = asString(input.tournamentId);
  const teamId = asString(input.teamId);
  if (!tid || !teamId) return JSON.stringify({ error: "tournamentId와 teamId가 필요합니다." });
  const [teamSnap, tourSnap, playersSnap] = await Promise.all([
    db.ref(`teams/${tid}/${teamId}`).once("value"),
    db.ref(`tournaments/${tid}`).once("value"),
    db.ref(`tournamentPlayers/${tid}`).once("value"),
  ]);
  if (!teamSnap.exists()) return JSON.stringify({ error: `팀을 찾을 수 없습니다: ${teamId}` });
  const team = teamSnap.val() as Record<string, unknown>;
  // 부(M1d): 팀이 나가는 부의 규칙 층(명단 인원·혼성)을 읽는다 (부가 없거나 어느 부에도 없으면 대회 규칙)
  const tourVal = tourSnap.val();
  const teamDivision = divisionsOfParticipant(tourVal, teamId)[0]?.id;
  const rules = resolveCompetitionRules(tourVal, teamDivision && hasDivisionNodes(tourVal) ? { divisionId: teamDivision } : undefined).teamComposition;
  const players = Array.isArray(input.players) ? (input.players as RosterPlayerInput[]) : undefined;
  const staff = Array.isArray(input.staff) ? (input.staff as StaffInput[]) : undefined;
  if (!players && !staff) return JSON.stringify({ error: "players 또는 staff 중 하나는 있어야 합니다." });
  // 이미 대회에 있는 선수(다른 팀·개인 등록)는 ID·이름으로 찾아 다시 쓴다: 중복 선수 노드를 만들지 않는다
  const known = knownPlayersFrom(playersSnap.val());
  const plan = planTeamRosterUpdate(team, { players, staff }, rules, () => db.ref(`tournamentPlayers/${tid}`).push().key!, known);
  if (plan.ambiguous.length > 0) {
    const candidates = plan.ambiguous.map(name => ({ name, playerIds: known.filter(k => k.name === name).map(k => k.playerId) }));
    return JSON.stringify({ error: `이름이 같은 대회 선수가 여러 명이라 고를 수 없습니다: ${plan.ambiguous.join(", ")}. 해당 선수는 playerId로 지정해 다시 요청하세요. 아무것도 저장하지 않았습니다.`, ambiguous: candidates });
  }
  const now = Date.now();
  const bulk: Record<string, unknown> = {};
  for (const p of plan.newPlayers) {
    const e = cleanRosterEntry(p);
    bulk[`tournamentPlayers/${tid}/${e.playerId}`] = { name: e.name, gender: e.gender ?? "", class: e.visualClass ?? "", club: e.affiliation ?? "", createdAt: now };
  }
  const w = plan.write;
  for (const [k, v] of Object.entries({ roster: w.roster, staff: w.staff, memberIds: w.memberIds, memberNames: w.memberNames, coachName: w.coachName, coachId: w.coachId })) {
    bulk[`teams/${tid}/${teamId}/${k}`] = v;
  }
  await db.ref().update(bulk);
  const issues = issueMessages(plan.issues);
  return JSON.stringify({
    success: true,
    message: `팀 "${asString(team.name)}" 명단 저장: 선수 ${w.roster.length}명, 관계자 ${w.staff.length}명`,
    newPlayers: plan.newPlayers.length,
    ...(issues.length > 0 ? { ruleIssues: issues, note: "저장했지만 대회 규칙과 다른 항목이 있습니다. 경기 전에 맞춰야 합니다." } : {}),
  });
}

export async function submitLineup(input: Record<string, unknown>): Promise<string> {
  const tid = asString(input.tournamentId);
  const mid = asString(input.matchId);
  if (!tid || !mid) return JSON.stringify({ error: "tournamentId와 matchId가 필요합니다." });
  const [matchSnap, tourSnap] = await Promise.all([db.ref(`matches/${tid}/${mid}`).once("value"), db.ref(`tournaments/${tid}`).once("value")]);
  if (!matchSnap.exists()) return JSON.stringify({ error: `경기를 찾을 수 없습니다: ${mid}` });
  const match = matchSnap.val() as Record<string, unknown>;
  if (match.type !== "team") return JSON.stringify({ error: "단체전 경기에만 출전 명단을 낼 수 있습니다." });
  const teamId = asString(input.teamId);
  const sideIn = asString(input.side);
  const side: LineupSide | null = sideIn === "team1" || sideIn === "team2" ? sideIn
    : teamId && teamId === match.team1Id ? "team1" : teamId && teamId === match.team2Id ? "team2" : null;
  if (!side) return JSON.stringify({ error: "side(team1/team2) 또는 이 경기의 teamId를 주세요." });
  if (input.clear === true) {
    // 관리자 출전 명단 창의 '삭제'와 같다: 공개(동전 던지기) 전 비공개 명단만 지운다
    if (match.lineupRevealedAt) return JSON.stringify({ error: "동전 던지기에서 이미 공개된 명단은 바꿀 수 없습니다." });
    await db.ref(lineupPath(tid, mid, side)).remove();
    return JSON.stringify({ success: true, message: `${asString(side === "team1" ? match.team1Name : match.team2Name, side)} 출전 명단을 지웠습니다.` });
  }
  const sideTeamId = asString(side === "team1" ? match.team1Id : match.team2Id);
  const teamSnap = sideTeamId ? await db.ref(`teams/${tid}/${sideTeamId}`).once("value") : null;
  const roster = rosterOf((teamSnap?.val() as Record<string, unknown> | null) ?? (match[side] as Record<string, unknown> | undefined));
  const tournament = tourSnap.val();
  const rules = resolveCompetitionRules(tournament, { stageId: match.stageId, divisionId: match.divisionId }).teamComposition;
  const n = playersOnCourtOf(resolveMatchScoring({ ...match, type: "team" }, tournament));
  const plan = planLineupSubmit(match, roster, {
    order: Array.isArray(input.order) ? input.order : [],
    captain: input.captain,
    substitutes: Array.isArray(input.substitutes) ? input.substitutes : [],
  }, rules, n, Date.now());
  const teamName = asString(side === "team1" ? match.team1Name : match.team2Name, side);
  if (!plan.ok) {
    if (plan.error === "revealed") return JSON.stringify({ error: "동전 던지기에서 이미 공개된 명단은 바꿀 수 없습니다." });
    if (plan.error === "notPending") return JSON.stringify({ error: "시작했거나 끝난 경기에는 출전 명단을 낼 수 없습니다." });
    return JSON.stringify({ error: `${teamName} 출전 명단이 대회 규칙에 맞지 않아 저장하지 않았습니다.`, issues: issueMessages(plan.issues), roster: roster.map(r => r.name) });
  }
  await db.ref(lineupPath(tid, mid, side)).set(JSON.parse(JSON.stringify(plan.lineup)));
  const warnings = issueMessages(plan.warnings);
  return JSON.stringify({
    success: true,
    message: `${teamName} 출전 명단 제출(비공개, 동전 던지기에서 공개): ${plan.lineup.names.map((nm, i) => `${i + 1}. ${nm}`).join(", ")}`,
    ...(warnings.length > 0 ? { warnings } : {}),
  });
}
