/**
 * 스케줄 관련 핸들러: generate_round_robin, generate_schedule, shift_schedule, move_matches_to_court
 */
import { db, asString, asNumber } from "../db-helpers";
import { divisionScope } from "../lib/division-scope";
import { loadScheduleData, planGenerate, planShift, planSummary, writeFor } from "../lib/schedule-ops";
import { localDateTime } from "../shared/rules/scheduleEngine";

/** DB 경로 읽기 (일정 엔진 계획용) */
export const readPath = async (path: string): Promise<unknown> => (await db.ref(path).once("value")).val();
/** 대회 시간대(기본 Asia/Seoul)의 오늘 — toISOString(UTC) 날짜를 쓰지 않는다 (docs/05 §3.7) */
export const todayLocal = (): string => localDateTime(Date.now()).date;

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

/** 일괄 시간 이동 (M1e): 날짜·코트·시각 이후·부·경기 목록으로 좁히고, 시작한 경기는 옮기지 않는다. 경기와 일정표를 한 번에 쓴다. */
export async function shiftSchedule(input: Record<string, unknown>): Promise<string> {
  const tid = asString(input.tournamentId);
  const d = await loadScheduleData(tid, readPath);
  if (Object.keys(d.matches).length === 0) return JSON.stringify({ error: "경기가 없습니다." });
  const p = planShift(d, input, todayLocal());
  if ("error" in p) return JSON.stringify({ error: p.error });
  if (p.errors.length > 0) return JSON.stringify({ error: `옮기면 같은 시간에 같은 선수가 두 경기에 나갑니다: ${p.errors.join(" ")}`, code: "same_time" });
  const updates = writeFor(d, p.cfg, p.ms, p.changes);
  if (Object.keys(updates).length > 0) await db.ref().update(updates);
  const shift = asNumber(input.shiftMinutes);
  return JSON.stringify({
    success: true, count: p.changes.length,
    message: `${p.changes.length}경기 ${shift > 0 ? `${shift}분 뒤로` : `${-shift}분 앞으로`} 이동`,
    ...(p.warnings.length ? { warnings: p.warnings } : {}), ...(p.notes.length ? { notes: p.notes } : {}),
  });
}

/**
 * 자동 일정 배정 (M1e 일정 엔진, shared/rules/scheduleEngine.ts = 관리자 일정 탭과 같은 함수).
 * 고정(schedulePinned)·시작한 경기는 옮기지 않고, 설정 날짜 밖으로 넘기지 않는다(못 놓은 경기는 이유와 함께 돌려준다).
 * 부 하나만(divisionId) 또는 단계 하나만(stageFilter) 배정하면 다른 경기의 자리를 고정 점유로 둔다.
 */
export async function generateSchedule(input: Record<string, unknown>): Promise<string> {
  const tid = asString(input.tournamentId);
  const d = await loadScheduleData(tid, readPath);
  if (Object.keys(d.matches).length === 0) return JSON.stringify({ error: "경기가 없습니다." });
  if (Object.keys(d.courts).length === 0) return JSON.stringify({ error: "코트가 없습니다." });
  const g = planGenerate(d, input, todayLocal());
  if ("error" in g) return JSON.stringify({ error: g.error });
  const updates = writeFor(d, g.cfg, g.ms, g.changes);
  if (Object.keys(updates).length > 0) await db.ref().update(updates);
  const summary = planSummary(g);
  const restLabel = g.cfg.restOverride !== null ? `${g.cfg.restOverride}분` : "대회 규칙(부·단계별)";
  return JSON.stringify({
    success: true,
    ...summary,
    dates: g.plan.metrics.daysUsed,
    settings: { days: g.cfg.days.map(x => x.date), defaultMinutes: g.cfg.defaultMinutes, minRest: restLabel, restMeasuredFrom: "앞 경기 종료", bufferMinutes: g.cfg.bufferMinutes },
    message: `${g.plan.assignments.length}경기 일정 배정 (${g.plan.metrics.daysUsed}일, ${g.plan.metrics.firstStart}~${g.plan.metrics.lastEnd}, 최소 휴식 ${restLabel}(앞 경기 종료→다음 경기 시작))${g.plan.unscheduled.length ? `, 배정 못 한 경기 ${g.plan.unscheduled.length}개(이유는 unscheduled)` : ""}`,
  });
}

export async function moveMatchesToCourt(input: Record<string, unknown>): Promise<string> {
  const tid = asString(input.tournamentId);
  const fromCourtId = asString(input.fromCourtId);
  const toCourtId = asString(input.toCourtId);
  const toCourtName = asString(input.toCourtName);

  const matchesSnap = await db.ref(`matches/${tid}`).once("value");
  if (!matchesSnap.exists()) return JSON.stringify({ error: "경기가 없습니다." });

  // 경기와 일정표를 한 번의 다중 경로 쓰기로 (중간에 실패해 반만 옮겨지지 않게, docs/05 §3.5). 시작한 경기도 옮긴다(테이블 이름 바꾸기와 같다).
  const bulk: Record<string, unknown> = {};
  const moved = new Set<string>();
  for (const [mid, match] of Object.entries(matchesSnap.val() as Record<string, Record<string, unknown>>)) {
    if (match.courtId === fromCourtId) {
      bulk[`matches/${tid}/${mid}/courtId`] = toCourtId;
      bulk[`matches/${tid}/${mid}/courtName`] = toCourtName;
      moved.add(mid);
    }
  }
  const sched = (await db.ref(`schedule/${tid}`).once("value")).val() as Record<string, Record<string, unknown>> | null;
  for (const [k, slot] of Object.entries(sched ?? {})) {
    if (moved.has(asString(slot?.matchId))) { bulk[`schedule/${tid}/${k}/courtId`] = toCourtId; bulk[`schedule/${tid}/${k}/courtName`] = toCourtName; }
  }
  if (Object.keys(bulk).length > 0) await db.ref().update(bulk);

  return JSON.stringify({ success: true, count: moved.size, message: `${moved.size}경기 코트 이동 완료` });
}
