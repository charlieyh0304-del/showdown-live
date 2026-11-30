/**
 * 일정 엔진 도구의 순수 계획 (M1e): DB에서 읽은 원시 데이터 → 엔진 → 바뀔 자리·다중 경로 쓰기·미리보기 문장.
 * 도구 실행(handlers/schedule.ts, handlers/schedule-engine.ts)과 확인 미리보기(chatbot-confirm.ts)가 같은 함수를 쓴다.
 * 관리자 일정 탭(src/admin/.../ScheduleTab.tsx)도 같은 shared/rules/scheduleEngine.ts를 쓴다.
 */
import {
  absMinutes, checkChanges, defaultScheduleDates, fromAbs, hhmm, issueText, localAbs, movedExisting, planBulkShift,
  generateNotBefore, placedScheduleDays, planChanges, planRecompute, planSchedule, projectDelays, reasonText, scheduleConfigOf, scheduleWritePaths, swapChanges, toSchedMatches,
  validateSchedule, issuesOfMatch, nextOnCourts, storedScheduleConfig, type PlanResult, type ScheduleChange, type ScheduleConfig, type SchedMatch, type StoredScheduleConfig,
} from "../shared/rules/scheduleEngine";
import { isObject, toList } from "../shared/rules/competitionRules";
import { divisionIdOfMatch, hasDivisionNodes } from "../shared/rules/divisions";
import { teamMemberMap } from "../shared/rules/scheduling";
import { filterRegistry, registryScopeOf } from "../shared/rules/testMode";

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const TIME_RE = /^\d{1,2}:\d{2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface ScheduleData {
  tid: string;
  tour: Data;
  matches: Record<string, Data>;
  courts: Record<string, Data>;
  teams: Record<string, Data>;
  schedule: Record<string, Data>;
}

export function asMap(v: unknown): Record<string, Data> {
  if (Array.isArray(v)) return Object.fromEntries(v.map((x, i) => [String(i), x]).filter(([, x]) => isObject(x))) as Record<string, Data>;
  return isObject(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => isObject(x))) as Record<string, Data> : {};
}

export async function loadScheduleData(tid: string, get: (path: string) => Promise<unknown>): Promise<ScheduleData> {
  const [tour, matches, courts, teams, schedule] = await Promise.all([get(`tournaments/${tid}`), get(`matches/${tid}`), get("courts"), get(`teams/${tid}`), get(`schedule/${tid}`)]);
  // 명부 범위(T1): 테스트 대회는 그 테스터의 코트만, 실제 대회는 테스트 코트를 쓰지 않는다
  return { tid, tour: isObject(tour) ? tour : {}, matches: asMap(matches), courts: filterRegistry(asMap(courts), registryScopeOf(isObject(tour) ? tour : null)), teams: asMap(teams), schedule: asMap(schedule) };
}

const pt = (v: unknown, fallback: string): string => (TIME_RE.test(str(v)) ? str(v) : fallback);

/**
 * 도구 입력 → 일정 설정. days를 주면 그것. 저장된 날짜(tournaments/{tid}/scheduleConfig.days)가 있으면 그것을 쓰고,
 * 옛 시각 입력(startTime·endTime·nextDayStartTime·breakStart/End)은 저장된 날짜 위에 덮어쓴다(날짜별 휴식·테이블·테이블 시간은 그대로).
 * 날짜 입력(scheduleDate·scheduleDates·dayCount)을 주면 그 날짜로 새로 만든다(저장된 날짜별 설정은 이번 배정에 쓰지 않는다 → notes).
 * 아무것도 없으면 대회 날짜(없으면, 배정된 경기도 없을 때만 오늘) + 이미 배정된 경기의 날짜 (관리자 일정 탭과 같은 placedScheduleDays).
 * notes: 저장된 설정을 바꿔 쓴 경우 그 사실(도구 결과·확인 미리보기에 그대로 전한다).
 */
export function configFromInput(d: ScheduleData, input: Data, today: string, notes: string[] = []): ScheduleConfig {
  const courts = Object.entries(d.courts).map(([id, c]) => ({ id, name: str(c.name) || id })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const saved = isObject(d.tour.scheduleConfig) ? d.tour.scheduleConfig as StoredScheduleConfig : {};
  const stored: StoredScheduleConfig = { ...saved };
  const timeKeys = ["startTime", "endTime", "nextDayStartTime", "breakStart", "breakEnd"].filter(k => input[k] !== undefined);
  const dateKeys = ["scheduleDate", "scheduleDates", "dayCount"].filter(k => input[k] !== undefined);
  const savedDays = toList<NonNullable<StoredScheduleConfig["days"]>[number]>(saved.days).filter(x => isObject(x) && DATE_RE.test(str(x.date)));
  const breakGiven = TIME_RE.test(str(input.breakStart)) && TIME_RE.test(str(input.breakEnd));
  if (Array.isArray(input.days)) {
    stored.days = input.days as StoredScheduleConfig["days"];
  } else if (savedDays.length > 0 && dateKeys.length === 0) {
    if (timeKeys.length > 0) {
      // 저장된 날짜 위에 주어진 시각만 바꾼다
      stored.days = savedDays.map((x, i) => ({
        ...x,
        ...(i === 0 && TIME_RE.test(str(input.startTime)) ? { start: str(input.startTime) } : {}),
        ...(i > 0 && (TIME_RE.test(str(input.nextDayStartTime)) || TIME_RE.test(str(input.startTime))) ? { start: pt(input.nextDayStartTime, str(input.startTime)) } : {}),
        ...(TIME_RE.test(str(input.endTime)) ? { end: str(input.endTime) } : {}),
        ...(breakGiven ? { breaks: [{ start: str(input.breakStart), end: str(input.breakEnd) }] } : {}),
      }));
      notes.push(`저장된 일정 설정(${savedDays.length}일)에 입력한 ${timeKeys.join("·")}만 바꿔 적용했습니다(날짜별 테이블·테이블 시간은 그대로${breakGiven ? ", 휴식은 입력한 것 하나로" : ""}). 저장된 설정 자체는 바꾸지 않았습니다.`);
    }
  } else if (timeKeys.length > 0 || dateKeys.length > 0) {
    const listed = toList<unknown>(input.scheduleDates).map(str).filter(x => DATE_RE.test(x));
    const tourDates = defaultScheduleDates(d.tour);
    const first = DATE_RE.test(str(input.scheduleDate)) ? str(input.scheduleDate) : (listed[0] ?? tourDates[0] ?? today);
    let dates: string[];
    if (listed.length > 0) dates = listed;
    else if (tourDates.includes(first)) dates = tourDates.filter(x => x >= first);
    else {
      // 날짜 목록이 없으면 시작 날짜부터 dayCount일(기본: 대회 기간 또는 3일). 설정 날짜를 넘기지는 않는다(H5: 못 놓으면 보고).
      const n = Math.max(1, Math.min(31, Number(input.dayCount) || Math.max(tourDates.length, 3)));
      dates = Array.from({ length: n }, (_, i) => fromAbs(absMinutes(first, 0) + i * 1440).date);
    }
    const start = pt(input.startTime, "09:00");
    const next = pt(input.nextDayStartTime, start);
    const end = pt(input.endTime, "19:00");
    const breaks = breakGiven ? [{ start: str(input.breakStart), end: str(input.breakEnd) }] : [];
    stored.days = dates.map((date, i) => ({ date, start: i === 0 ? start : next, end, breaks }));
    if (savedDays.length > 0) notes.push(`입력한 날짜(${dateKeys.join("·")})로 날짜를 새로 만들어, 저장된 일정 설정의 날짜별 휴식·테이블·테이블 시간은 이번 배정에 쓰지 않았습니다. 저장된 설정 자체는 바꾸지 않았습니다.`);
  } else {
    // 입력도 저장된 날짜도 없으면: 대회 날짜(없으면, 배정된 경기도 없을 때만 오늘) + 이미 배정된 경기의 날짜 (관리자 일정 탭 초안과 같다)
    const placed = Object.values(d.matches);
    const base = defaultScheduleDates(d.tour);
    const dates = base.length > 0 ? base : placedScheduleDays(placed, new Set()).length > 0 ? [] : [today];
    stored.days = [
      ...dates.map(date => ({ date, start: "09:00", end: "19:00" })),
      ...placedScheduleDays(placed, new Set(dates)),
    ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  }
  const interval = Number(input.intervalMinutes);
  if (Number.isFinite(interval) && interval > 0) stored.defaultMinutes = { individual: interval, team: Number(input.teamMinutes) > 0 ? Number(input.teamMinutes) : interval };
  for (const k of ["bufferMinutes", "maxDayMinutes", "granularity"] as const) if (typeof input[k] === "number") (stored as Data)[k] = input[k];
  for (const k of ["finalsSimultaneous", "finalsLast", "keepGroupOnCourt"] as const) if (typeof input[k] === "boolean") (stored as Data)[k] = input[k];
  if (typeof input.featuredCourtId === "string") stored.featuredCourtId = input.featuredCourtId;
  const rest = typeof input.minRestMinutes === "number" && Number.isFinite(input.minRestMinutes) && input.minRestMinutes >= 0 ? input.minRestMinutes : null;
  return scheduleConfigOf(d.tour, courts, { stored, restOverride: rest });
}

export function engineMatches(d: ScheduleData, cfg: ScheduleConfig): SchedMatch[] {
  const raw = Object.entries(d.matches).map(([id, m]) => ({ ...m, id }));
  return toSchedMatches(raw, d.tour, cfg, teamMemberMap(d.teams));
}

const labelFn = (ms: readonly SchedMatch[]) => { const by = new Map(ms.map(m => [m.id, m.label])); return (id: string) => by.get(id) ?? id; };

/** 바뀐 자리 → 다중 경로 쓰기 (경기 필드 + 일정표; 같은 경기의 중복 슬롯은 지운다) */
export function writeFor(d: ScheduleData, cfg: ScheduleConfig, ms: readonly SchedMatch[], changes: readonly ScheduleChange[]): Record<string, unknown> {
  const slotKeys = new Map<string, string[]>();
  for (const [k, s] of Object.entries(d.schedule)) {
    const mid = str(s.matchId);
    if (mid) slotKeys.set(mid, [...(slotKeys.get(mid) ?? []), k]);
  }
  const courtName = new Map(cfg.courts.map(c => [c.id, c.name]));
  const byId = new Map(ms.map(m => [m.id, m]));
  const out = scheduleWritePaths(d.tid, changes, {
    courtName: id => courtName.get(id) ?? "",
    label: labelFn(ms),
    status: id => byId.get(id)?.status ?? "pending",
    slotKeyOf: id => slotKeys.get(id)?.[0] ?? id.replace(/[.#$[\]/]/g, "_"),
  });
  for (const c of changes) for (const extra of (slotKeys.get(c.matchId) ?? []).slice(1)) out[`schedule/${d.tid}/${extra}`] = null;
  return out;
}

const placeText = (p: { date: string; start: number; courtId: string } | null, cfg: ScheduleConfig) =>
  p ? `${p.date} ${hhmm(p.start)} ${cfg.courts.find(c => c.id === p.courtId)?.name ?? (p.courtId || "테이블 없음")}` : "일정 없음";

export function changeLines(changes: readonly ScheduleChange[], cfg: ScheduleConfig, ms: readonly SchedMatch[], limit = 10): string[] {
  const label = labelFn(ms);
  const lines = changes.slice(0, limit).map(c => `${label(c.matchId)}: ${placeText(c.from, cfg)} → ${placeText(c.to, cfg)}`);
  if (changes.length > limit) lines.push(`… 외 ${changes.length - limit}경기`);
  return lines;
}

export interface GeneratePlan { cfg: ScheduleConfig; ms: SchedMatch[]; plan: PlanResult; changes: ScheduleChange[]; moved: ScheduleChange[]; notes: string[] }

/** 자동 배정 계획: 미배정만(onlyUnassigned) 또는 고정 안 한 아직 시작 안 한 경기 전부. stageFilter·divisionId로 좁힌다. */
export function planGenerate(d: ScheduleData, input: Data, today: string, nowMs: number = Date.now()): GeneratePlan | { error: string } {
  const notes: string[] = [];
  const cfg = configFromInput(d, input, today, notes);
  const ms = engineMatches(d, cfg);
  const stage = str(input.stageFilter);
  const did = str(input.divisionId);
  const divided = hasDivisionNodes(d.tour);
  const targets = ms.filter(m => {
    if (m.started || m.pinned) return false;
    if (input.onlyUnassigned === true && m.placed) return false;
    if (stage && m.stageId !== stage) return false;
    if (did && divided && divisionIdOfMatch(d.tour, d.matches[m.id] ?? {}) !== did) return false;
    return true;
  });
  if (targets.length === 0) return { error: "배정할 경기가 없습니다." };
  if (cfg.courts.length === 0) return { error: "코트가 없습니다." };
  if (cfg.days.length === 0) return { error: "일정 날짜가 없습니다. scheduleDate나 days를 주세요." };
  const targetIds = new Set(targets.map(m => m.id));
  // 이번 대상이 아닌 경기의 자리는 고정 점유로 둔다 (planSchedule은 targetIds 밖을 옮기지 않는다)
  // 대회 진행 중이면 지난 시각에 놓지 않는다 (관리자 일정 탭과 같은 generateNotBefore)
  const notBefore = generateNotBefore(cfg, nowAbs(input, cfg, nowMs));
  if (notBefore !== undefined) notes.push(`대회 진행 중이라 지금(${hhmm(fromAbs(notBefore).t)}) 이후로만 배정했습니다.`);
  const plan = planSchedule(ms, cfg, { targetIds, ...(notBefore !== undefined ? { notBefore } : {}) });
  const changes = planChanges(ms, plan);
  return { cfg, ms, plan, changes, moved: movedExisting(changes), notes };
}

export function generatePreview(g: GeneratePlan): string | null {
  const configNotes = g.notes.filter(n => n.includes("저장된 일정 설정"));
  if (g.moved.length === 0 && configNotes.length === 0) return null;
  const un = g.plan.unscheduled.length;
  const cleared = g.moved.filter(c => c.to === null).length;
  const parts: string[] = [];
  if (g.moved.length > 0) parts.push(`이미 일정이 있는 경기 ${g.moved.length}개의 일정을 새로 정합니다(덮어쓰기, 고정·시작한 경기는 그대로). ${changeLines(g.moved, g.cfg, g.ms, 5).join(" / ")}`);
  if (un) parts.push(`배정하지 못하는 경기 ${un}개가 있습니다${cleared ? `(그중 ${cleared}개는 기존 날짜·시간·테이블이 지워집니다)` : ""}.`);
  parts.push(...configNotes);
  return parts.join(" ");
}

export function planSummary(g: GeneratePlan, detailLimit = 40): Data {
  const label = labelFn(g.ms);
  const courtName = new Map(g.cfg.courts.map(c => [c.id, c.name]));
  return {
    count: g.plan.assignments.length,
    moved: g.moved.length,
    cleared: g.moved.filter(c => c.to === null).length,
    ...(g.notes.length ? { notes: g.notes } : {}),
    unscheduled: g.plan.unscheduled.map(u => ({ matchId: u.matchId, label: u.label, reason: reasonText(u.reason) })),
    metrics: g.plan.metrics,
    warnings: g.plan.issues.filter(i => g.plan.assignments.some(a => a.matchId === i.matchId)).slice(0, 20).map(i => issueText(i, label)),
    scheduleDetail: g.plan.assignments
      .slice().sort((a, b) => (a.date + hhmm(a.start)).localeCompare(b.date + hhmm(b.start)))
      .slice(0, detailLimit)
      .map(a => `${a.date} ${hhmm(a.start)} [${courtName.get(a.courtId) ?? a.courtId}] ${label(a.matchId)} — ${(g.plan.explanations[a.matchId] ?? []).map(reasonText).join(", ")}`)
      .join("\n"),
  };
}

/** 대상 시각 해석: HH:MM 또는 ISO. 없으면 now(ms) */
export function nowAbs(input: Data, cfg: ScheduleConfig, nowMs: number): number {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})$/.exec(str(input.now));
  if (m) return absMinutes(m[1], Number(m[2]) * 60 + Number(m[3]));
  return localAbs(nowMs, cfg.timeZone);
}

export interface ChangePlan { cfg: ScheduleConfig; ms: SchedMatch[]; changes: ScheduleChange[]; errors: string[]; warnings: string[]; notes: string[] }

function checked(d: ScheduleData, cfg: ScheduleConfig, ms: SchedMatch[], changes: ScheduleChange[], notes: string[] = []): ChangePlan {
  const c = checkChanges(ms, cfg, changes);
  const label = labelFn(ms);
  const started = c.startedIds.map(id => `이미 시작했거나 끝난 경기입니다: ${label(id)}`);
  return { cfg, ms, changes, errors: c.errors.map(i => issueText(i, label)), warnings: [...started, ...c.warnings.map(i => issueText(i, label))], notes };
}

/** 두 경기 자리 맞바꾸기 */
export function planSwap(d: ScheduleData, input: Data, today: string): ChangePlan | { error: string } {
  const cfg = configFromInput(d, {}, today);
  const ms = engineMatches(d, cfg);
  const a = str(input.matchId), b = str(input.otherMatchId);
  if (!ms.some(m => m.id === a) || !ms.some(m => m.id === b)) return { error: "경기를 찾을 수 없습니다." };
  if (a === b) return { error: "서로 다른 두 경기를 주세요." };
  return checked(d, cfg, ms, swapChanges(ms, a, b));
}

/** 경기 고정/해제 (자동 배정·지연 재조정이 옮기지 않는다) */
export function planPin(d: ScheduleData, input: Data, today: string): ChangePlan | { error: string } {
  const cfg = configFromInput(d, {}, today);
  const ms = engineMatches(d, cfg);
  const ids = [...toList<unknown>(input.matchIds).map(str), str(input.matchId)].filter(Boolean);
  if (ids.length === 0) return { error: "matchId 또는 matchIds를 주세요." };
  const pinned = input.pinned !== false;
  const changes: ScheduleChange[] = [];
  for (const id of ids) {
    const m = ms.find(x => x.id === id);
    if (!m) return { error: `경기 ${id}를 찾을 수 없습니다.` };
    changes.push({ matchId: id, from: m.placed, to: m.placed, pinned });
  }
  return { cfg, ms, changes, errors: [], warnings: [], notes: [] };
}

/** 일괄 이동 (날짜·테이블·시각 이후·부·경기 목록으로 좁힘). 시작한 경기는 옮기지 않는다. */
export function planShift(d: ScheduleData, input: Data, today: string): ChangePlan | { error: string } {
  const minutes = Number(input.shiftMinutes);
  if (!Number.isFinite(minutes) || minutes === 0) return { error: "shiftMinutes(0이 아닌 분)를 주세요." };
  const cfg = configFromInput(d, {}, today);
  const ms = engineMatches(d, cfg);
  const after = str(input.afterTime);
  const r = planBulkShift(ms, {
    minutes,
    ...(DATE_RE.test(str(input.date)) ? { date: str(input.date) } : {}),
    ...(str(input.courtId) ? { courtId: str(input.courtId) } : {}),
    ...(TIME_RE.test(after) ? { fromTime: Number(after.split(":")[0]) * 60 + Number(after.split(":")[1]) } : {}),
    ...(toList(input.matchIds).length ? { matchIds: toList<unknown>(input.matchIds).map(str) } : {}),
    ...(str(input.divisionId) && hasDivisionNodes(d.tour) ? { divisionId: str(input.divisionId) } : {}),
  });
  const notes = r.skippedStarted ? [`이미 시작했거나 끝난 경기 ${r.skippedStarted}개는 옮기지 않습니다.`] : [];
  return checked(d, cfg, ms, r.changes, notes);
}

/** 지연 재조정: 실제 진행으로 남은 경기를 다시 놓는다 (시작한 경기·고정 경기는 그대로, 원래 순서·테이블 유지) */
export function planDelay(d: ScheduleData, input: Data, today: string, nowMs: number): (ChangePlan & { plan: PlanResult; delays: string[] }) | { error: string } {
  const cfg = configFromInput(d, {}, today);
  const ms = engineMatches(d, cfg);
  const now = nowAbs(input, cfg, nowMs);
  const proj = projectDelays(ms, cfg, now);
  const delays = proj.courts.filter(c => c.delay > 0).map(c => `${c.courtName} ${c.delay}분 지연`);
  const { plan, changes } = planRecompute(ms, cfg, now);
  const label = labelFn(ms);
  const notes = plan.unscheduled.map(u => `${u.label}: ${reasonText(u.reason)} (원래 자리 유지)`);
  const base = checked(d, cfg, ms, changes, notes);
  // 이유: 바뀐 경기마다 엔진 설명
  base.notes.push(...changes.slice(0, 10).map(c => `${label(c.matchId)}: ${(plan.explanations[c.matchId] ?? []).map(reasonText).join(", ")}`));
  return { ...base, plan, delays };
}

export function changePreview(kind: string, p: ChangePlan): string {
  const lines = changeLines(p.changes.filter(c => c.from !== c.to), p.cfg, p.ms, 8);
  return `${kind}: ${lines.join(" / ") || "바뀌는 경기 없음"}.${p.warnings.length ? ` 경고: ${p.warnings.join(" ")}` : ""}${p.notes.length ? ` ${p.notes.slice(0, 3).join(" ")}` : ""}`;
}

/** 일정 설명 (읽기): 경기 하나면 그 자리의 이유·문제·가장 이른 가능 자리, 없으면 요약(문제·지연·테이블별 다음 경기) */
export function explainSchedule(d: ScheduleData, input: Data, today: string, nowMs: number): Data {
  const cfg = configFromInput(d, {}, today);
  const ms = engineMatches(d, cfg);
  const label = labelFn(ms);
  const issues = validateSchedule(ms, cfg);
  const now = nowAbs(input, cfg, nowMs);
  const mid = str(input.matchId);
  if (mid) {
    const m = ms.find(x => x.id === mid);
    if (!m) return { error: `경기 ${mid}를 찾을 수 없습니다.` };
    // 다른 경기는 그대로 두고 이 경기만 다시 놓아 보면 '가장 이른 가능 자리'와 그 이유가 나온다
    const probe = planSchedule(ms.map(x => (x.id === mid ? { ...x, pinned: false, started: false } : x)), cfg, { targetIds: new Set([mid]) });
    const a = probe.assignments[0];
    const proj = projectDelays(ms, cfg, now).matches[mid];
    return {
      match: m.label,
      placed: placeText(m.placed, cfg),
      pinned: m.pinned,
      durationMinutes: m.duration,
      minRestMinutes: m.minRestBefore,
      issues: issuesOfMatch(issues, mid).map(i => issueText(i, label)),
      earliestPossible: a ? `${placeText({ date: a.date, start: a.start, courtId: a.courtId }, cfg)} — ${(probe.explanations[mid] ?? []).map(reasonText).join(", ")}` : probe.unscheduled[0] ? reasonText(probe.unscheduled[0].reason) : "",
      ...(proj && proj.delay > 0 ? { projectedStart: `${fromAbs(proj.projected).date} ${hhmm(fromAbs(proj.projected).t)} (${proj.delay}분 지연 예상)` } : {}),
    };
  }
  const next = nextOnCourts(ms, cfg, now);
  return {
    days: cfg.days.map(x => `${x.date} ${hhmm(x.start)}~${hhmm(x.end)}${x.breaks.length ? ` (휴식 ${x.breaks.map(b => `${hhmm(b.start)}-${hhmm(b.end)}`).join(", ")})` : ""}`),
    placed: ms.filter(m => m.placed).length,
    unplaced: ms.filter(m => !m.placed && m.status !== "completed").map(m => m.label),
    errors: issues.filter(i => i.severity === "error").map(i => issueText(i, label)),
    warnings: issues.filter(i => i.severity === "warning").slice(0, 30).map(i => issueText(i, label)),
    tables: next.map(c => ({
      table: c.courtName,
      current: c.currentId ? label(c.currentId) : null,
      next: c.nextId ? `${label(c.nextId)}${c.nextProjected !== null ? ` ${hhmm(fromAbs(c.nextProjected).t)}` : ""}` : null,
      delayMinutes: c.delay,
    })),
  };
}

/** 일정 설정 저장 (tournaments/{tid}/scheduleConfig): 날짜·시작·마감·휴식·쓰는 테이블·테이블별 시간·기본 칸 길이·버퍼·결승 설정 */
export function scheduleConfigUpdate(d: ScheduleData, input: Data): { updates: Record<string, unknown>; summary: string } | { error: string } {
  if (input.days !== undefined && !Array.isArray(input.days)) return { error: "days는 [{date, start, end, breaks?, courtIds?, courtWindows?}] 목록입니다." };
  const toMin = (v: string) => Number(v.split(":")[0]) * 60 + Number(v.split(":")[1]);
  for (const day of toList<unknown>(input.days)) {
    if (!isObject(day) || !DATE_RE.test(str(day.date))) return { error: "days의 date는 YYYY-MM-DD입니다." };
    if (!TIME_RE.test(str(day.start)) || !TIME_RE.test(str(day.end))) return { error: `${str(day.date)}: start·end는 HH:MM입니다.` };
    if (toMin(str(day.end)) <= toMin(str(day.start))) return { error: `${str(day.date)}: 마감이 시작보다 늦어야 합니다.` };
    for (const b of toList<unknown>(day.breaks)) {
      if (!isObject(b) || !TIME_RE.test(str(b.start)) || !TIME_RE.test(str(b.end)) || toMin(str(b.end)) <= toMin(str(b.start))) return { error: `${str(day.date)}: 휴식은 {start:'HH:MM', end:'HH:MM'}이고 끝이 시작보다 늦어야 합니다.` };
    }
  }
  const courts = Object.entries(d.courts).map(([id, c]) => ({ id, name: str(c.name) || id }));
  const stored: Data = { ...(isObject(d.tour.scheduleConfig) ? d.tour.scheduleConfig : {}), ...pickConfig(input) };
  if (Array.isArray(input.days)) stored.days = input.days;
  const merged = scheduleConfigOf(d.tour, courts, { stored });
  return { updates: { [`tournaments/${d.tid}/scheduleConfig`]: storedScheduleConfig(merged) }, summary: `일정 설정 저장: ${merged.days.length}일, 기본 칸 ${merged.defaultMinutes.individual}분(단체 ${merged.defaultMinutes.team}분), 버퍼 ${merged.bufferMinutes}분` };
}

function pickConfig(input: Data): Data {
  const out: Data = {};
  if (isObject(input.defaultMinutes)) out.defaultMinutes = input.defaultMinutes;
  for (const k of ["bufferMinutes", "maxDayMinutes", "granularity", "featuredCourtId", "finalsSimultaneous", "finalsLast", "keepGroupOnCourt", "simultaneous", "timeZone"]) if (input[k] !== undefined) out[k] = input[k];
  return out;
}
