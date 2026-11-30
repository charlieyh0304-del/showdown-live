/**
 * 스케줄 관련 핸들러: generate_round_robin, shift_schedule, move_matches_to_court
 */
import { db, asString, asNumber, asBoolean } from "../db-helpers";
import {
  parseTimeToMinutes,
  shiftTime as shiftTimePure,
} from "../lib/schedule-time";
import { allocateSchedule, type ScheduleCourt, type RawMatch } from "../lib/schedule-allocation";
import { teamMemberMap } from "../shared/rules/scheduling";
import { divisionScope } from "../lib/division-scope";
import { divisionIdOfMatch, hasDivisionNodes } from "../shared/rules/divisions";

export async function generateRoundRobin(input: Record<string, unknown>): Promise<string> {
  const tid = asString(input.tournamentId);

  // 부(M1d): 부가 있는 대회는 그 부의 참가자끼리, 경기에 divisionId를 적는다
  const rawTour = ((await db.ref(`tournaments/${tid}`).once("value")).val() ?? {}) as Record<string, unknown>;
  const scope = divisionScope(rawTour, input.divisionId);
  const stamp = scope.multi ? { divisionId: scope.did } : {};

  // 중복 생성 방지 (그 부의 경기만 본다)
  const existingMatchSnap = await db.ref(`matches/${tid}`).once("value");
  if (existingMatchSnap.exists()) {
    const existingMatches = scope.matchesOf(Object.values(existingMatchSnap.val() as Record<string, Record<string, unknown>>));
    const groupId = input.groupId as string | undefined;
    const groupMatches = groupId
      ? existingMatches.filter(m => m.groupId === groupId)
      : existingMatches;
    if (groupMatches.length > 0) {
      return JSON.stringify({ error: `이미 ${groupMatches.length}경기가 존재합니다. 중복 생성 방지. 기존 경기를 삭제 후 재생성하거나 다른 groupId를 지정하세요.` });
    }
  }

  // 대회 타입 자동 감지
  // 랜덤팀 리그도 팀전이다 (경기 type은 team). 부가 있으면 부 종류.
  const isTeamTour = scope.tour.type === "team" || scope.tour.type === "randomTeamLeague";

  const now = Date.now();
  const matches: Record<string, unknown>[] = [];

  if (isTeamTour) {
    let teamIds = input.teamIds as string[] | undefined;
    if (!teamIds || teamIds.length === 0) {
      const teamSnap = await db.ref(`teams/${tid}`).once("value");
      if (!teamSnap.exists()) return JSON.stringify({ error: "팀이 없습니다." });
      teamIds = scope.entrantsOf(Object.keys(teamSnap.val()).map(id => ({ id }))).map(x => x.id);
      if (teamIds.length === 0) return JSON.stringify({ error: "이 부에 팀이 없습니다." });
    }

    const teamSnap = await db.ref(`teams/${tid}`).once("value");
    const teamData = teamSnap.exists() ? teamSnap.val() as Record<string, { name: string; memberIds?: string[]; memberNames?: string[]; coachName?: string }> : {};

    for (let i = 0; i < teamIds.length; i++) {
      for (let j = i + 1; j < teamIds.length; j++) {
        const t1 = teamData[teamIds[i]] || { name: teamIds[i] };
        const t2 = teamData[teamIds[j]] || { name: teamIds[j] };
        matches.push({
          tournamentId: tid,
          type: "team",
          status: "pending",
          round: matches.length + 1,
          team1Id: teamIds[i],
          team2Id: teamIds[j],
          team1Name: t1.name,
          team2Name: t2.name,
          team1: { memberIds: t1.memberIds || [], memberNames: t1.memberNames || [], coachName: t1.coachName || "" },
          team2: { memberIds: t2.memberIds || [], memberNames: t2.memberNames || [], coachName: t2.coachName || "" },
          player1Coach: t1.coachName || "",
          player2Coach: t2.coachName || "",
          sets: [{ player1Score: 0, player2Score: 0, winnerId: null }],
          currentSet: 0,
          player1Timeouts: 0,
          player2Timeouts: 0,
          winnerId: null,
          createdAt: now + matches.length,
          ...(input.groupId ? { groupId: input.groupId } : {}),
          ...stamp,
        });
      }
    }
  } else {
    let playerIds = input.playerIds as string[] | undefined;
    if (!playerIds || playerIds.length === 0) {
      const snap = await db.ref(`tournamentPlayers/${tid}`).once("value");
      if (!snap.exists()) return JSON.stringify({ error: "선수가 없습니다." });
      playerIds = scope.entrantsOf(Object.keys(snap.val()).map(id => ({ id }))).map(x => x.id);
      if (playerIds.length === 0) return JSON.stringify({ error: "이 부에 선수가 없습니다." });
    }

    const playerSnap = await db.ref(`tournamentPlayers/${tid}`).once("value");
    const playerData = playerSnap.exists() ? playerSnap.val() : {};
    const nameMap = new Map<string, string>();
    for (const [id, v] of Object.entries(playerData)) {
      nameMap.set(id, (v as { name: string }).name);
    }

    for (let i = 0; i < playerIds.length; i++) {
      for (let j = i + 1; j < playerIds.length; j++) {
        matches.push({
          tournamentId: tid,
          type: "individual",
          status: "pending",
          round: matches.length + 1,
          player1Id: playerIds[i],
          player2Id: playerIds[j],
          player1Name: nameMap.get(playerIds[i]) || playerIds[i],
          player2Name: nameMap.get(playerIds[j]) || playerIds[j],
          sets: [{ player1Score: 0, player2Score: 0, winnerId: null }],
          currentSet: 0,
          player1Timeouts: 0,
          player2Timeouts: 0,
          winnerId: null,
          createdAt: now + matches.length,
          ...(input.groupId ? { groupId: input.groupId } : {}),
          ...stamp,
        });
      }
    }
  }

  const bulk: Record<string, unknown> = {};
  for (const m of matches) {
    const key = db.ref(`matches/${tid}`).push().key!;
    bulk[`matches/${tid}/${key}`] = m;
  }
  await db.ref().update(bulk);

  return JSON.stringify({ success: true, count: matches.length, type: isTeamTour ? "team" : "individual", message: `${matches.length}경기 ${isTeamTour ? "팀" : "개인"}전 라운드로빈 생성 완료` });
}

export async function shiftSchedule(input: Record<string, unknown>): Promise<string> {
  const tid = asString(input.tournamentId);
  const shift = asNumber(input.shiftMinutes);
  const matchIds = input.matchIds as string[] | undefined;
  const courtId = input.courtId as string | undefined;

  const matchesSnap = await db.ref(`matches/${tid}`).once("value");
  if (!matchesSnap.exists()) return JSON.stringify({ error: "경기가 없습니다." });

  const shiftTime = shiftTimePure;

  const shiftBulk: Record<string, unknown> = {};
  let count = 0;
  const allMatches = matchesSnap.val() as Record<string, Record<string, unknown>>;
  for (const [mid, match] of Object.entries(allMatches)) {
    if (!match.scheduledTime) continue;
    if (matchIds && matchIds.length > 0 && !matchIds.includes(mid)) continue;
    if (courtId && match.courtId !== courtId) continue;

    const result = shiftTime(asString(match.scheduledTime), match.scheduledDate as string | undefined, shift);
    shiftBulk[`matches/${tid}/${mid}/scheduledTime`] = result.time;
    if (result.date) shiftBulk[`matches/${tid}/${mid}/scheduledDate`] = result.date;
    count++;
  }

  const schedSnap = await db.ref(`schedule/${tid}`).once("value");
  if (schedSnap.exists()) {
    for (const [sid, slot] of Object.entries(schedSnap.val() as Record<string, Record<string, unknown>>)) {
      if (!slot.scheduledTime) continue;
      const matchId = asString(slot.matchId);
      if (matchIds && matchIds.length > 0 && !matchIds.includes(matchId)) continue;
      if (courtId && slot.courtId !== courtId) continue;

      const result = shiftTime(asString(slot.scheduledTime), slot.scheduledDate as string | undefined, shift);
      shiftBulk[`schedule/${tid}/${sid}/scheduledTime`] = result.time;
      if (result.date) shiftBulk[`schedule/${tid}/${sid}/scheduledDate`] = result.date;
    }
  }
  if (Object.keys(shiftBulk).length > 0) await db.ref().update(shiftBulk);

  return JSON.stringify({ success: true, count, message: `${count}경기 ${shift > 0 ? `${shift}분 뒤로` : `${-shift}분 앞으로`} 이동` });
}

export async function generateSchedule(input: Record<string, unknown>): Promise<string> {
  const tid = asString(input.tournamentId);
  const startTime = asString(input.startTime, "09:00");
  const endTime = asString(input.endTime, "19:00");
  // 경기 시간(= 같은 코트 다음 경기까지 간격). 선수 휴식은 이 시간이 끝난 뒤부터 잰다.
  const interval = asNumber(input.intervalMinutes, 30);
  // 최소 휴식(앞 경기 종료 → 다음 경기 시작). 없으면 경기 스테이지의 대회 규칙(schedule.minRestMinutes, 기본 30분)
  const minRestOverride = typeof input.minRestMinutes === "number" && Number.isFinite(input.minRestMinutes) && input.minRestMinutes >= 0
    ? input.minRestMinutes : null;
  const scheduleDate = asString(input.scheduleDate, new Date().toISOString().split("T")[0]);
  const inputScheduleDates = (input.scheduleDates as string[]) || [];
  const nextDayStart = asString(input.nextDayStartTime, startTime);

  const breakStartStr = input.breakStart as string | undefined;
  const breakEndStr = input.breakEnd as string | undefined;
  const stageFilter = input.stageFilter as string | undefined;
  const onlyUnassigned = asBoolean(input.onlyUnassigned);

  const toMin = parseTimeToMinutes;

  const dayStart = toMin(startTime);
  const dayEnd = toMin(endTime);
  const nextDayStartMin = toMin(nextDayStart);
  const breakStart = breakStartStr ? toMin(breakStartStr) : -1;
  const breakEnd = breakEndStr ? toMin(breakEndStr) : -1;
  if (breakStart >= 0 && breakEnd >= 0 && breakStart >= breakEnd) {
    return JSON.stringify({ error: `휴식 시작(${breakStartStr})이 종료(${breakEndStr})보다 같거나 늦습니다.` });
  }
  if (dayStart >= dayEnd) {
    return JSON.stringify({ error: `시작 시간(${startTime})이 종료 시간(${endTime})보다 같거나 늦습니다.` });
  }

  const schedTourSnap = await db.ref(`tournaments/${tid}`).once("value");
  const schedTourData = schedTourSnap.exists() ? schedTourSnap.val() as Record<string, unknown> : {};
  const scheduleDates: string[] = Array.isArray(schedTourData.scheduleDates)
    ? schedTourData.scheduleDates as string[]
    : inputScheduleDates;

  let effectiveStartDate = scheduleDate;
  if (scheduleDates.length > 0) {
    const validDate = scheduleDates.find(d => d >= scheduleDate);
    if (validDate) effectiveStartDate = validDate;
  }

  const matchesSnap = await db.ref(`matches/${tid}`).once("value");
  if (!matchesSnap.exists()) return JSON.stringify({ error: "경기가 없습니다." });
  const courtsSnap = await db.ref("courts").once("value");
  if (!courtsSnap.exists()) return JSON.stringify({ error: "코트가 없습니다." });

  const allMatchList: RawMatch[] = Object.entries(matchesSnap.val())
    .map(([id, v]) => ({ id, ...(v as Record<string, unknown>) }));
  let matchList = allMatchList;

  if (onlyUnassigned) {
    matchList = matchList.filter((m) =>
      (m.status === "pending" || m.status === "in_progress") && !m.scheduledDate);
  } else {
    matchList = matchList.filter((m) => m.status === "pending" || m.status === "in_progress");
  }

  if (stageFilter) {
    matchList = matchList.filter((m) => m.stageId === stageFilter);
  }
  // 부(M1d): divisionId를 주면 그 부의 경기만 배정한다. 다른 부의 일정은 고정 점유로 보고 코트·선수 겹침을 피한다.
  const divisionFilter = asString(input.divisionId);
  if (divisionFilter && hasDivisionNodes(schedTourData)) {
    matchList = matchList.filter((m) => divisionIdOfMatch(schedTourData, m as { divisionId?: unknown; stageId?: unknown }) === divisionFilter);
  }

  if (matchList.length === 0) return JSON.stringify({ error: "배정할 경기가 없습니다." });

  const courts: ScheduleCourt[] = Object.entries(courtsSnap.val())
    .map(([id, v]) => ({ id, name: (v as { name: string }).name }));

  const teamsSnap = await db.ref(`teams/${tid}`).once("value");
  const members = teamMemberMap(teamsSnap.exists() ? teamsSnap.val() as Record<string, unknown> : {});
  const { slots, skippedCount } = allocateSchedule(matchList, courts, {
    dayStart,
    dayEnd,
    nextDayStartMin,
    breakStart,
    breakEnd,
    matchDuration: interval,
    scheduleDates,
    effectiveStartDate,
    // 부 하나만 배정하면 다른 부가 이미 쓰는 코트 시간을 피한다
    respectFixedCourts: !!divisionFilter,
  }, schedTourData, { minRestOverride, allMatches: allMatchList, members });
  const restLabel = minRestOverride !== null ? `${minRestOverride}분` : "대회 규칙(단계별)";

  const scheduleBulk: Record<string, unknown> = {};
  for (const slot of slots) {
    const mid = asString(slot.matchId);
    scheduleBulk[`matches/${tid}/${mid}/scheduledTime`] = slot.scheduledTime;
    scheduleBulk[`matches/${tid}/${mid}/scheduledDate`] = slot.scheduledDate;
    scheduleBulk[`matches/${tid}/${mid}/courtId`] = slot.courtId;
    scheduleBulk[`matches/${tid}/${mid}/courtName`] = slot.courtName;
  }

  // 부만 배정할 때는 다른 부의 일정 슬롯을 남긴다 (이번에 다시 배정한 경기의 옛 슬롯만 지운다)
  const keepOthers = onlyUnassigned || !!divisionFilter;
  if (!keepOthers) {
    scheduleBulk[`schedule/${tid}`] = null;
  }
  await db.ref().update(scheduleBulk);

  const slotBulk: Record<string, unknown> = {};
  if (keepOthers) {
    const reassigned = new Set(slots.map(s => asString(s.matchId)));
    const existingSnap = await db.ref(`schedule/${tid}`).once("value");
    if (existingSnap.exists()) {
      existingSnap.forEach((child) => {
        const v = child.val() as Record<string, unknown>;
        slotBulk[`schedule/${tid}/${child.key}`] = reassigned.has(asString(v?.matchId)) ? null : v;
      });
    }
  }
  for (const slot of slots) {
    const key = db.ref(`schedule/${tid}`).push().key!;
    slotBulk[`schedule/${tid}/${key}`] = slot;
  }
  await db.ref().update(slotBulk);

  const dates = [...new Set(slots.map((s) => asString(s.scheduledDate)))].sort();
  const summary = dates.map((d) => {
    const daySlots = slots.filter((s) => s.scheduledDate === d);
    const times = daySlots.map((s) => asString(s.scheduledTime)).sort();
    return `${d}: ${daySlots.length}경기 (${times[0]}~${times[times.length - 1]})`;
  }).join(", ");

  const scheduleDetail = slots.map(s => `${s.scheduledDate} ${s.scheduledTime} [${s.courtName}] ${s.label}`).join("\n");

  return JSON.stringify({
    success: true,
    count: slots.length,
    skipped: skippedCount,
    dates: dates.length,
    summary,
    scheduleDetail,
    settings: { interval, minRest: restLabel, restMeasuredFrom: "앞 경기 종료", breakTime: breakStartStr ? `${breakStartStr}-${breakEndStr}` : "없음", endTime },
    message: `${slots.length}경기 스케줄 생성 완료 (${dates.length}일, 최소 휴식 ${restLabel}(앞 경기 종료→다음 경기 시작), 경기 시간 ${interval}분${breakStartStr ? `, 점심 ${breakStartStr}-${breakEndStr}` : ""})`,
  });
}

export async function moveMatchesToCourt(input: Record<string, unknown>): Promise<string> {
  const tid = asString(input.tournamentId);
  const fromCourtId = asString(input.fromCourtId);
  const toCourtId = asString(input.toCourtId);
  const toCourtName = asString(input.toCourtName);

  const matchesSnap = await db.ref(`matches/${tid}`).once("value");
  if (!matchesSnap.exists()) return JSON.stringify({ error: "경기가 없습니다." });

  let count = 0;
  for (const [mid, match] of Object.entries(matchesSnap.val() as Record<string, Record<string, unknown>>)) {
    if (match.courtId === fromCourtId) {
      await db.ref(`matches/${tid}/${mid}`).update({ courtId: toCourtId, courtName: toCourtName });
      count++;
    }
  }

  return JSON.stringify({ success: true, count, message: `${count}경기 코트 이동 완료` });
}
