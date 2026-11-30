/**
 * 일정 엔진 챗봇 도구 (M1e): swap_matches, pin_match, recompute_schedule, explain_schedule, set_schedule_config.
 * 계획은 lib/schedule-ops.ts(확인 미리보기와 같은 함수), 쓰기는 경기 필드 + 일정표를 한 번의 다중 경로 update로.
 * 관리자 일정 탭의 '맞바꾸기 · 고정 · 남은 경기 다시 계산 · 일정 설정 저장'과 같다.
 */
import { db, asString } from "../db-helpers";
import { explainSchedule, loadScheduleData, planDelay, planPin, planSwap, scheduleConfigUpdate, writeFor, type ChangePlan, type ScheduleData } from "../lib/schedule-ops";
import { readPath, todayLocal } from "./schedule";

const fail = (error: string, code?: string) => JSON.stringify({ error, ...(code ? { code } : {}) });

async function commit(p: ChangePlan, d: ScheduleData): Promise<number> {
  const updates = writeFor(d, p.cfg, p.ms, p.changes);
  if (Object.keys(updates).length > 0) await db.ref().update(updates);
  return p.changes.length;
}

/** 두 경기의 날짜·시간·테이블을 맞바꾼다. 같은 선수가 같은 시간에 두 경기면 막는다, 휴식 부족 등은 경고(확인 후). */
export async function swapMatches(input: Record<string, unknown>): Promise<string> {
  const tid = asString(input.tournamentId);
  const d = await loadScheduleData(tid, readPath);
  const p = planSwap(d, input, todayLocal());
  if ("error" in p) return fail(p.error, "not_found");
  if (p.errors.length > 0) return fail(`맞바꾸면 같은 시간 겹침이 생깁니다: ${p.errors.join(" ")}`, "same_time");
  await commit(p, d);
  return JSON.stringify({ success: true, message: "두 경기의 일정을 맞바꿨습니다.", ...(p.warnings.length ? { warnings: p.warnings } : {}) });
}

/** 경기 고정/해제: 고정한 경기는 자동 배정·지연 재조정이 옮기지 않는다 */
export async function pinMatch(input: Record<string, unknown>): Promise<string> {
  const tid = asString(input.tournamentId);
  const d = await loadScheduleData(tid, readPath);
  const p = planPin(d, input, todayLocal());
  if ("error" in p) return fail(p.error, "not_found");
  const n = await commit(p, d);
  return JSON.stringify({ success: true, count: n, message: `${n}경기를 ${input.pinned === false ? "고정 해제" : "고정"}했습니다.` });
}

/** 지연 재조정: 실제 시작·종료 기록으로 남은 경기를 다시 놓는다 (시작한 경기·고정 경기는 그대로) */
export async function recomputeSchedule(input: Record<string, unknown>): Promise<string> {
  const tid = asString(input.tournamentId);
  const d = await loadScheduleData(tid, readPath);
  const p = planDelay(d, input, todayLocal(), Date.now());
  if ("error" in p) return fail(p.error);
  if (p.changes.length === 0) return JSON.stringify({ success: true, count: 0, delays: p.delays, message: p.delays.length ? `지연(${p.delays.join(", ")})이 있지만 옮길 경기가 없습니다.` : "지연이 없어 바꿀 경기가 없습니다." });
  const n = await commit(p, d);
  return JSON.stringify({ success: true, count: n, delays: p.delays, notes: p.notes, ...(p.warnings.length ? { warnings: p.warnings } : {}), message: `남은 경기 ${n}개를 실제 진행에 맞춰 다시 놓았습니다(시작한 경기·고정 경기는 그대로).` });
}

/** 일정 설명 (읽기 전용) */
export async function explainScheduleTool(input: Record<string, unknown>): Promise<string> {
  const tid = asString(input.tournamentId);
  const d = await loadScheduleData(tid, readPath);
  return JSON.stringify(explainSchedule(d, input, todayLocal(), Date.now()));
}

/** 일정 설정 저장 (관리자 일정 탭 '일정 설정 저장') */
export async function setScheduleConfig(input: Record<string, unknown>): Promise<string> {
  const tid = asString(input.tournamentId);
  const d = await loadScheduleData(tid, readPath);
  if (!d.tour.name) return fail("대회를 찾을 수 없습니다.", "not_found");
  const r = scheduleConfigUpdate(d, input);
  if ("error" in r) return fail(r.error, "invalid");
  await db.ref().update(r.updates);
  return JSON.stringify({ success: true, message: r.summary });
}
