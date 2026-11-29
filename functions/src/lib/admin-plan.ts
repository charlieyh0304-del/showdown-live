/**
 * 관리자 결과·일정 조작의 계획(쓰기 내용) — 순수 함수 (M0i). 챗봇 도구(handlers/admin-ops.ts)와
 * 확인 미리보기(chatbot-confirm.ts)가 같은 계획을 쓴다. 판정은 shared/rules/adminOps(관리자 화면과 같은 함수).
 */
import { manualScheduleIssues, planCorrectionUpdate, planOutcomeUpdate, type CorrectionSet, type OutcomeKind } from "../shared/rules/adminOps";
import { isObject, toList } from "../shared/rules/competitionRules";
import { setsText } from "./admin-preview";

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** 경기 기록(scoreHistory)에 남기는 관리자 조작 한 줄 (관리자 화면과 같은 모양, actionPlayer 'admin') */
export function historyEntry(actionType: string, label: string, before: unknown, after: unknown): Data {
  const sum = (sets: unknown, k: "player1Score" | "player2Score") =>
    toList<unknown>(sets).filter(isObject).reduce((s, x) => s + (Number(x[k]) || 0), 0);
  return {
    time: new Date().toISOString(), scoringPlayer: "", actionPlayer: "admin", actionType, actionLabel: `${label} (챗봇)`,
    points: 0, set: 0, server: "", serveNumber: 0,
    scoreBefore: { player1: sum(before, "player1Score"), player2: sum(before, "player2Score") },
    scoreAfter: { player1: sum(after, "player1Score"), player2: sum(after, "player2Score") },
  };
}

/** 경기 참가자 ID: 이름(winnerName)도 받는다 */
export function sideIdByName(m: Data, idOrName: unknown): string {
  const v = str(idOrName);
  if (!v) return "";
  const ids = [str(m.player1Id) || str(m.team1Id), str(m.player2Id) || str(m.team2Id)];
  if (ids.includes(v)) return v;
  if (v === str(m.player1Name) || v === str(m.team1Name)) return ids[0];
  if (v === str(m.player2Name) || v === str(m.team2Name)) return ids[1];
  return v;
}

export function parseSets(raw: unknown): CorrectionSet[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 9) return null;
  const out: CorrectionSet[] = [];
  for (const s of raw) {
    if (!isObject(s)) return null;
    const a = Number(s.player1Score);
    const b = Number(s.player2Score);
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0 || a > 99 || b > 99) return null;
    const set: CorrectionSet = { player1Score: a, player2Score: b };
    if (s.decidedWinner === 1 || s.decidedWinner === 2) set.decidedWinner = s.decidedWinner;
    out.push(set);
  }
  return out;
}

/**
 * 결과 입력·정정 (관리자 '점수 수정' 창 = record_match_result). 세트별·경기 승자를 그 경기의 유효 규칙으로 다시 판정한다.
 * 결과가 정해지지 않는 점수(세트 승수 부족·동점)는 저장하지 않는다. 경기를 완료로 바꾸고 기록을 남긴다.
 */
export function planMatchResult(m: Data, tournament: Data | null, input: Data): { updates: Data } | { error: string; code: string } {
  const sets = parseSets(input.sets);
  if (!sets) return { error: "sets는 [{player1Score, player2Score}] 목록입니다(0~99 정수, 최대 9세트).", code: "invalid_sets" };
  const reason = str(input.reason);
  if (!reason) return { error: "정정·입력 사유(reason)가 필요합니다.", code: "reason_required" };
  if (m.status === "in_progress") return { error: "진행 중인 경기는 심판 화면에서 점수를 기록합니다. 끝난 뒤 정정하세요.", code: "in_progress" };
  const r = planCorrectionUpdate(m, sets, tournament);
  if (!r.winnerId) return { error: `세트 점수(${setsText(sets)})로는 이 경기 규칙상 승자가 정해지지 않습니다.`, code: "no_winner" };
  const label = m.status === "completed" ? `점수 수정: ${reason}` : `결과 입력: ${reason}`;
  return {
    updates: {
      sets: r.sets, winnerId: r.winnerId, dnpForfeit: r.dnpForfeit, status: "completed",
      scoreHistory: [...toList<unknown>(m.scoreHistory), historyEntry("correction", label, m.sets, r.sets)],
      updatedAt: Date.now(),
    },
  };
}

/** 부전승·기권·실격·쌍방 불참 (관리자 부전승 창 = record_match_outcome) */
export function planMatchOutcome(m: Data, tournament: Data | null, input: Data): { updates: Data } | { error: string; code: string } {
  const kind = str(input.kind) as OutcomeKind;
  if (!["forfeit", "retired", "disqualified", "double_forfeit"].includes(kind)) return { error: "kind는 forfeit(부전승), retired(경기 포기), disqualified(실격), double_forfeit(쌍방 불참) 중 하나입니다.", code: "invalid_kind" };
  const winnerId = sideIdByName(m, input.winnerId ?? input.winnerName);
  const plan = planOutcomeUpdate(m, tournament, { kind, winnerId, reason: str(input.reason) });
  if ("error" in plan) return plan;
  const label = { forfeit: "부전승", retired: "경기 포기", disqualified: "실격", double_forfeit: "쌍방 불참" }[kind];
  return {
    updates: {
      ...plan.updates,
      scoreHistory: [...toList<unknown>(m.scoreHistory), historyEntry(kind === "retired" ? "retired" : "walkover", `${label}: ${str(input.reason)}`, [], [])],
      updatedAt: Date.now(),
    },
  };
}

export function durationOf(input: Data): number {
  const n = Number(input.matchDurationMinutes);
  return Number.isFinite(n) && n > 0 && n <= 600 ? n : 30;
}

/** 바꿀 값과 지금 값을 합친 목표 일정 */
export function rescheduleTarget(m: Data, input: Data, courts: Record<string, Data>): { scheduledDate: string | null; scheduledTime: string | null; courtId: string | null; courtName: string | null } | { error: string; code: string } {
  const date = input.date === undefined ? str(m.scheduledDate) : str(input.date);
  const time = input.time === undefined ? str(m.scheduledTime) : str(input.time);
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: "date는 YYYY-MM-DD입니다.", code: "invalid_date" };
  if (time && !/^\d{1,2}:\d{2}$/.test(time)) return { error: "time은 HH:MM입니다.", code: "invalid_time" };
  let courtId = str(m.courtId);
  let courtName = str(m.courtName);
  if (input.courtId !== undefined || input.courtName !== undefined) {
    const cid = str(input.courtId);
    const cname = str(input.courtName);
    const hit = Object.entries(courts).find(([id, c]) => (cid && id === cid) || (!cid && cname && str(c?.name) === cname));
    if ((cid || cname) && !hit) return { error: `코트 ${cid || cname}를 찾을 수 없습니다.`, code: "court_not_found" };
    courtId = hit ? hit[0] : "";
    courtName = hit ? str(hit[1]?.name) : "";
  }
  return { scheduledDate: date || null, scheduledTime: time || null, courtId: courtId || null, courtName: courtName || null };
}

export function scheduleIssueText(i: ReturnType<typeof manualScheduleIssues>[number]): string {
  switch (i.kind) {
    case "rest": return `휴식 부족: ${i.participantId}의 다른 경기(${i.label})와 사이가 ${Math.max(0, i.restMinutes)}분입니다(대회 규칙 최소 ${i.minRest}분).`;
    case "court_busy": return `코트 겹침: 같은 코트에 경기(${i.label})가 같은 시간대에 있습니다.`;
    case "not_pending": return `이미 ${i.status === "completed" ? "끝난" : "시작한"} 경기입니다.`;
    case "same_time": return `같은 시각 겹침: ${i.participantId} (${i.label})`;
  }
}
