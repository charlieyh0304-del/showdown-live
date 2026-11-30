// 자동 생성 사본: 원본은 src/shared/rules/. 직접 고치지 말고 node scripts/sync-shared-rules.mjs를 실행하세요.
/**
 * 일정 엔진 (M1e, docs/05 §3, docs/06 §1 소유자 요구).
 *
 * 연맹 일정은 불규칙하다: 날짜마다 시작·마감·점심이 다르고, 테이블마다 쓰는 시간이 다르고, 단계·라운드마다 칸 길이가 다르다
 * (25/30/40/50/60분), 여러 부를 같은 테이블에 섞고, 결승과 3·4위전을 동시에 치르고, '예선 끝나고 5분 뒤 16강'.
 * 그래서 일정은 관리자가 표(날짜 × 테이블 × 시간칸)에서 직접 고칠 수 있어야 하고, 자동 배정은 도우미다.
 * 충돌 검사는 자동·수동 모두 같은 검증기(validateSchedule)로 한다: 자동 배정은 위반하지 않고, 수동 배치는 경고 후 확인.
 *
 * - 시간은 '절대 분'(1970-01-01부터의 날짜 수 × 1440 + 그날 0시부터 분)으로 비교한다: 날짜를 넘는 휴식·순서도 같은 식.
 * - 휴식: 앞 경기 *종료* → 다음 경기 *시작* (최소값 = 뒤 경기의 대회 → 부 → 단계 규칙 schedule.minRestMinutes).
 * - 칸 길이: 경기 expectedMinutes → 규칙 schedule(lateRoundFrom 이후 lateRoundMinutes, 개인/단체 matchMinutes) → 일정 설정 기본값.
 * - 테이블 버퍼(bufferMinutes): 같은 테이블 다음 경기까지 비우는 시간 (선수 휴식과 별개).
 * - 선행: 대진 원천 경기(sourceMatch1/2) 종료 + 휴식, 흐름 단계의 원천 단계 마지막 경기 종료 + stageGapMinutes.
 * - 같은 사람: 선수/팀 ID + 팀원 ID(팀 명단) — 여러 부에 나가는 선수, 단체전 팀 전원.
 * - 고정: 시작했거나 끝난 경기, 고정(schedulePinned) 경기, 이번에 다시 배정하지 않는 경기.
 * - 결정적: 같은 입력이면 같은 결과 (난수 없음, 정렬 기준이 모두 정해져 있다).
 *
 * 순수 모듈 (Firebase 의존 없음). functions/src/shared/rules/scheduleEngine.ts는 사본이다(scripts/sync-shared-rules.mjs).
 */
import { isObject, matchKindOf, matchRoundSize, matchTypeTargetOf, resolveCompetitionRules, toList, type TournamentLike } from './competitionRules';
import { allStagesOf, divisionIdOfMatch, divisionOfStageId, hasDivisionNodes } from './divisions';
import { addDaysYmd, formatMinutes, matchScheduleLabel, parseMinutes, scheduleParticipantIds, scheduleSourceIds, type TeamMembersLookup } from './scheduling';

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const TIME_RE = /^\d{1,2}:\d{2}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ===================== 시간 =====================

/** YYYY-MM-DD → 1970-01-01부터의 날짜 수 */
export function dayNumber(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return Math.round(Date.UTC(y || 1970, (m || 1) - 1, d || 1) / 86400000);
}

export function dateOfDayNumber(n: number): string {
  return new Date(n * 86400000).toISOString().slice(0, 10);
}

/** 날짜 + 분 → 절대 분 */
export function absMinutes(date: string, t: number): number {
  return dayNumber(date) * 1440 + t;
}

export function fromAbs(abs: number): { date: string; t: number } {
  const n = Math.floor(abs / 1440);
  return { date: dateOfDayNumber(n), t: abs - n * 1440 };
}

/** 'HH:MM' (24시 이후는 다음 날로 넘기지 않고 그대로 26:00처럼 쓰지 않도록 0~23시만) */
export function hhmm(t: number): string {
  return formatMinutes(Math.max(0, Math.round(t)));
}

/** 밀리초 시각 → 대회 시간대의 날짜·분 (기본 Asia/Seoul). Intl이 시간대를 모르면 UTC+9로 계산한다. */
export function localDateTime(ms: number, timeZone = 'Asia/Seoul'): { date: string; t: number } {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(ms));
    const get = (k: string) => parts.find(p => p.type === k)?.value ?? '';
    const date = `${get('year')}-${get('month')}-${get('day')}`;
    const t = (Number(get('hour')) % 24) * 60 + Number(get('minute'));
    if (DATE_RE.test(date) && Number.isFinite(t)) return { date, t };
  } catch {
    // 아래 고정 오프셋으로
  }
  const d = new Date(ms + 9 * 3600000);
  return { date: d.toISOString().slice(0, 10), t: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

export function localAbs(ms: number, timeZone?: string): number {
  const { date, t } = localDateTime(ms, timeZone);
  return absMinutes(date, t);
}

const ceilTo = (t: number, g: number) => Math.ceil(t / g) * g;

// ===================== 설정 =====================

export interface ScheduleBreak { start: number; end: number; label?: string }
export interface CourtWindow { start: number; end: number }

export interface ScheduleDay {
  date: string;
  start: number;
  end: number;
  breaks: ScheduleBreak[];
  /** 이 날 쓰는 테이블 (비면 모든 테이블) */
  courtIds: string[];
  /** 테이블별 가용 시간 (없는 테이블은 하루 전체) */
  courtWindows: Record<string, CourtWindow>;
}

export interface EngineCourt { id: string; name: string }

export interface ScheduleConfig {
  days: ScheduleDay[];
  /** 테이블 (표·배정 순서) */
  courts: EngineCourt[];
  /** 칸 길이 기본값(분) — 규칙(schedule.matchMinutes…)이 없을 때 */
  defaultMinutes: { individual: number; team: number };
  /** 같은 테이블 다음 경기까지 비우는 시간(분) */
  bufferMinutes: number;
  /** 시작 시각 단위(분, 기본 5) */
  granularity: number;
  /** 결승을 놓을 테이블 (중계 테이블). '' = 없음 */
  featuredCourtId: string;
  /** 결승과 3·4위전을 같은 시각에 */
  finalsSimultaneous: boolean;
  /** 결승·3·4위전은 그날 다른 경기가 모두 시작한 뒤에 */
  finalsLast: boolean;
  /** 같은 조는 같은 테이블에 (같은 시각 후보일 때) */
  keepGroupOnCourt: boolean;
  /** 하루 최대 진행 시간(분, IBSA 11시간 = 660). 0 = 검사 안 함 */
  maxDayMinutes: number;
  /** 같은 시각에 치를 경기 묶음 (경기 ID) */
  simultaneous: string[][];
  timeZone: string;
  /** 이번 배정에만 쓰는 최소 휴식(분). null = 규칙 */
  restOverride: number | null;
}

/** DB에 저장하는 모양 (tournaments/{tid}/scheduleConfig). 시각은 'HH:MM' */
export interface StoredScheduleConfig {
  days?: Array<{ date: string; start: string; end: string; breaks?: Array<{ start: string; end: string; label?: string }>; courtIds?: string[]; courtWindows?: Record<string, { start: string; end: string }> }>;
  defaultMinutes?: { individual?: number; team?: number };
  bufferMinutes?: number;
  granularity?: number;
  featuredCourtId?: string;
  finalsSimultaneous?: boolean;
  finalsLast?: boolean;
  keepGroupOnCourt?: boolean;
  maxDayMinutes?: number;
  simultaneous?: string[][];
  timeZone?: string;
}

export const DEFAULT_DAY_START = 9 * 60;
export const DEFAULT_DAY_END = 19 * 60;

function parseTime(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.min(1440, Math.round(v)));
  const s = str(v);
  return TIME_RE.test(s) ? Math.min(1440, parseMinutes(s)) : fallback;
}

/** '12:00-13:00, 18:00-18:30' → 휴식 목록 (잘못된 조각은 버린다) */
export function parseBreaksText(text: string): ScheduleBreak[] {
  const out: ScheduleBreak[] = [];
  for (const part of text.split(/[,;\n]/)) {
    const m = /^\s*(\d{1,2}:\d{2})\s*[-~]\s*(\d{1,2}:\d{2})\s*(.*)$/.exec(part);
    if (!m) continue;
    const start = parseMinutes(m[1]);
    const end = parseMinutes(m[2]);
    if (end > start) out.push({ start, end, ...(m[3].trim() ? { label: m[3].trim() } : {}) });
  }
  return out.sort((a, b) => a.start - b.start);
}

export function breaksText(breaks: readonly ScheduleBreak[]): string {
  return breaks.map(b => `${hhmm(b.start)}-${hhmm(b.end)}${b.label ? ` ${b.label}` : ''}`).join(', ');
}

/** 대회 날짜(scheduleDates, date~endDate) → 기본 날짜 목록 */
export function defaultScheduleDates(t: Data | null | undefined): string[] {
  const dates = toList<unknown>(t?.scheduleDates).map(str).filter(d => DATE_RE.test(d));
  if (dates.length > 0) return [...new Set(dates)].sort();
  const start = str(t?.date);
  if (!DATE_RE.test(start)) return [];
  const end = DATE_RE.test(str(t?.endDate)) ? str(t?.endDate) : start;
  const out: string[] = [];
  for (let d = start; d <= end && out.length < 31; d = addDaysYmd(d, 1)) out.push(d);
  return out;
}

/**
 * 저장된 설정 + 테이블 목록 → 엔진 설정. 날짜가 없으면 대회 날짜(없으면 fallbackDate) 하루 09:00~19:00.
 */
export function scheduleConfigOf(
  tournament: Data | null | undefined,
  courts: readonly EngineCourt[],
  opts: { stored?: unknown; fallbackDate?: string; restOverride?: number | null } = {},
): ScheduleConfig {
  const raw = isObject(opts.stored) ? opts.stored : isObject(tournament?.scheduleConfig) ? tournament!.scheduleConfig as Data : {};
  const dm = isObject(raw.defaultMinutes) ? raw.defaultMinutes : {};
  const ind = num(dm.individual) && num(dm.individual)! > 0 ? Math.round(num(dm.individual)!) : 30;
  const team = num(dm.team) && num(dm.team)! > 0 ? Math.round(num(dm.team)!) : ind;
  const days: ScheduleDay[] = [];
  for (const d of toList<unknown>(raw.days)) {
    if (!isObject(d) || !DATE_RE.test(str(d.date))) continue;
    const start = parseTime(d.start, DEFAULT_DAY_START);
    const end = parseTime(d.end, DEFAULT_DAY_END);
    if (end <= start) continue;
    const breaks = toList<unknown>(d.breaks).filter(isObject)
      .map(b => ({ start: parseTime(b.start, -1), end: parseTime(b.end, -1), ...(str(b.label) ? { label: str(b.label) } : {}) }))
      .filter(b => b.start >= 0 && b.end > b.start)
      .sort((a, b) => a.start - b.start);
    const courtIds = toList<unknown>(d.courtIds).map(str).filter(Boolean);
    const courtWindows: Record<string, CourtWindow> = {};
    if (isObject(d.courtWindows)) {
      for (const [cid, w] of Object.entries(d.courtWindows)) {
        if (!isObject(w)) continue;
        const ws = parseTime(w.start, start);
        const we = parseTime(w.end, end);
        if (we > ws) courtWindows[cid] = { start: ws, end: we };
      }
    }
    days.push({ date: str(d.date), start, end, breaks, courtIds, courtWindows });
  }
  if (days.length === 0) {
    const dates = defaultScheduleDates(tournament);
    const list = dates.length > 0 ? dates : opts.fallbackDate && DATE_RE.test(opts.fallbackDate) ? [opts.fallbackDate] : [];
    for (const date of list) days.push({ date, start: DEFAULT_DAY_START, end: DEFAULT_DAY_END, breaks: [], courtIds: [], courtWindows: {} });
  }
  days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const uniqDays = days.filter((d, i) => i === 0 || d.date !== days[i - 1].date);
  const simultaneous = toList<unknown>(raw.simultaneous)
    .map(g => toList<unknown>(g).map(str).filter(Boolean))
    .filter(g => g.length > 1);
  const g = num(raw.granularity);
  return {
    days: uniqDays,
    courts: [...courts],
    defaultMinutes: { individual: ind, team },
    bufferMinutes: Math.max(0, Math.round(num(raw.bufferMinutes) ?? 0)),
    granularity: g && g >= 1 && g <= 60 ? Math.round(g) : 5,
    featuredCourtId: str(raw.featuredCourtId),
    finalsSimultaneous: raw.finalsSimultaneous === true,
    finalsLast: raw.finalsLast !== false,
    keepGroupOnCourt: raw.keepGroupOnCourt !== false,
    maxDayMinutes: Math.max(0, Math.round(num(raw.maxDayMinutes) ?? 0)),
    simultaneous,
    timeZone: str(raw.timeZone) || str(tournament?.timeZone) || 'Asia/Seoul',
    restOverride: typeof opts.restOverride === 'number' && Number.isFinite(opts.restOverride) && opts.restOverride >= 0 ? opts.restOverride : null,
  };
}

/** 엔진 설정 → 저장 모양 (Firebase는 undefined를 저장하지 못하므로 값이 있는 것만) */
export function storedScheduleConfig(cfg: ScheduleConfig): StoredScheduleConfig {
  return {
    days: cfg.days.map(d => ({
      date: d.date, start: hhmm(d.start), end: hhmm(d.end),
      breaks: d.breaks.map(b => ({ start: hhmm(b.start), end: hhmm(b.end), ...(b.label ? { label: b.label } : {}) })),
      courtIds: [...d.courtIds],
      courtWindows: Object.fromEntries(Object.entries(d.courtWindows).map(([k, w]) => [k, { start: hhmm(w.start), end: hhmm(w.end) }])),
    })),
    defaultMinutes: { ...cfg.defaultMinutes },
    bufferMinutes: cfg.bufferMinutes,
    granularity: cfg.granularity,
    featuredCourtId: cfg.featuredCourtId,
    finalsSimultaneous: cfg.finalsSimultaneous,
    finalsLast: cfg.finalsLast,
    keepGroupOnCourt: cfg.keepGroupOnCourt,
    maxDayMinutes: cfg.maxDayMinutes,
    simultaneous: cfg.simultaneous.map(g => [...g]),
    timeZone: cfg.timeZone,
  };
}

/** 그날 그 테이블을 쓸 수 있는 시간 (안 쓰면 null) */
export function courtWindowOf(day: ScheduleDay, courtId: string): CourtWindow | null {
  if (day.courtIds.length > 0 && !day.courtIds.includes(courtId)) return null;
  const w = day.courtWindows[courtId];
  const start = Math.max(day.start, w ? w.start : day.start);
  const end = Math.min(day.end, w ? w.end : day.end);
  return end > start ? { start, end } : null;
}

// ===================== 경기 =====================

export interface Placement { date: string; start: number; courtId: string }

export interface SchedMatch {
  id: string;
  label: string;
  status: string;
  type: 'individual' | 'team';
  participantIds: string[];
  sourceMatchIds: string[];
  stageId: string;
  divisionId: string;
  groupId: string;
  round: number;
  /** 칸 길이(분) */
  duration: number;
  /** 이 경기 전 최소 휴식(분) */
  minRestBefore: number;
  /** 원천 단계 마지막 경기 종료 → 이 경기 시작 최소 간격(분) */
  stageGap: number;
  /** 원천 단계 ID (흐름 참조 또는 예선 → 본선) */
  sourceStageIds: string[];
  finalKind: 'final' | 'third_place' | null;
  pinned: boolean;
  /** 시작했거나 끝난 경기 (옮기지 않는다) */
  started: boolean;
  placed: Placement | null;
  /** 실제 시작(절대 분, 심판 시작 기록) */
  actualStart: number | null;
  /** 실제 종료(절대 분, 끝난 경기) */
  actualEnd: number | null;
  /** 입력 순서 */
  index: number;
}

/** 단계 ID → 원천 단계 ID (흐름 참조의 stageId, 흐름이 없는 본선은 같은 부의 예선 단계) */
export function stageSourceMap(t: TournamentLike | null | undefined): Map<string, string[]> {
  const stages = allStagesOf(t as Data);
  const out = new Map<string, string[]>();
  const collect = (v: unknown, acc: Set<string>, depth: number) => {
    if (depth > 8) return;
    if (Array.isArray(v)) { for (const x of v) collect(x, acc, depth + 1); return; }
    if (!isObject(v)) return;
    for (const [k, x] of Object.entries(v)) {
      if (k === 'stageId' && typeof x === 'string' && x) acc.add(x);
      else collect(x, acc, depth + 1);
    }
  };
  for (const s of stages) {
    const id = str(s.id);
    if (!id) continue;
    const acc = new Set<string>();
    collect(s.flow, acc, 0);
    acc.delete(id);
    if (acc.size === 0 && !isObject(s.flow) && str(s.type) === 'finals') {
      const did = divisionOfStageId(t as Data, id);
      for (const q of stages) {
        if (str(q.type) === 'qualifying' && str(q.id) && divisionOfStageId(t as Data, str(q.id)) === did) acc.add(str(q.id));
      }
    }
    out.set(id, [...acc]);
  }
  return out;
}

/** 경기의 단계 ID가 단계 목록에 없으면(파생 ID '결승_3rd' 등) 가장 긴 앞부분 단계 */
function baseStageOf(stageId: string, known: ReadonlyMap<string, unknown>): string {
  if (!stageId || known.has(stageId)) return stageId;
  let best = '';
  for (const k of known.keys()) if (stageId.startsWith(`${k}_`) && k.length > best.length) best = k;
  return best || stageId;
}

/** 경기 한 칸 길이(분): 경기 expectedMinutes → 규칙(라운드 → 개인/단체) → 설정 기본값 */
export function matchDurationMinutes(m: Data, t: TournamentLike | null | undefined, cfg: Pick<ScheduleConfig, 'defaultMinutes'>): number {
  const own = num(m.expectedMinutes);
  if (own && own > 0) return Math.round(own);
  const r = resolveCompetitionRules(t, { stageId: m.stageId, divisionId: m.divisionId }).schedule;
  const kind = matchKindOf(m.type);
  const size = matchRoundSize(m as { roundLabel?: unknown; bracketRound?: unknown } as never) ?? (matchTypeTargetOf(m as never) ? 2 : null);
  if (r.lateRoundFrom > 0 && r.lateRoundMinutes > 0 && size !== null && size <= r.lateRoundFrom) return r.lateRoundMinutes;
  const k = kind === 'team' ? r.matchMinutesTeam : r.matchMinutesIndividual;
  if (k > 0) return k;
  return cfg.defaultMinutes[kind];
}

/** 원시 경기 → 엔진 경기 (BYE 경기·무효 경기는 뺀다: 치르지 않는다) */
export function toSchedMatches(
  raw: ReadonlyArray<Data & { id: string }>,
  t: TournamentLike | null | undefined,
  cfg: ScheduleConfig,
  members?: TeamMembersLookup,
): SchedMatch[] {
  const sources = stageSourceMap(t);
  const out: SchedMatch[] = [];
  raw.forEach((m, index) => {
    if (m.isBye === true || m.bye === true || m.voided === true) return;
    if (m.player1Id === 'BYE' || m.player2Id === 'BYE' || m.team1Id === 'BYE' || m.team2Id === 'BYE') return;
    const stageId = str(m.stageId);
    const base = baseStageOf(stageId, sources);
    const rules = resolveCompetitionRules(t, { stageId: m.stageId, divisionId: m.divisionId }).schedule;
    const status = str(m.status) || 'pending';
    const date = str(m.scheduledDate);
    const time = str(m.scheduledTime);
    const placed = DATE_RE.test(date) && TIME_RE.test(time) ? { date, start: parseMinutes(time), courtId: str(m.courtId) } : null;
    const startedMs = num(m.matchStartedAt);
    // 실제 종료는 completedAt만 쓴다. updatedAt은 끝난 뒤 점수 정정·심판 서명·일정 쓰기마다 바뀌어 종료 시각이 아니다
    // (없으면 occEnd가 (실제 또는 예정) 시작 + 칸 길이로 본다).
    const endMs = num(m.completedAt);
    let actualStart: number | null = startedMs ? localAbs(startedMs, cfg.timeZone) : null;
    if (actualStart === null && placed && TIME_RE.test(str(m.actualStartTime))) actualStart = absMinutes(placed.date, parseMinutes(str(m.actualStartTime)));
    const target = matchTypeTargetOf(m as never);
    out.push({
      id: m.id,
      label: matchScheduleLabel(m),
      status,
      type: matchKindOf(m.type),
      participantIds: scheduleParticipantIds(m, members),
      sourceMatchIds: scheduleSourceIds(m),
      stageId,
      divisionId: hasDivisionNodes(t as Data) ? divisionIdOfMatch(t as Data, m as { divisionId?: unknown; stageId?: unknown }) : '',
      groupId: str(m.groupId),
      round: num(m.round) ?? 0,
      duration: matchDurationMinutes(m, t, cfg),
      minRestBefore: cfg.restOverride ?? rules.minRestMinutes,
      stageGap: rules.stageGapMinutes,
      sourceStageIds: (sources.get(base) ?? []).filter(s => s !== base),
      finalKind: target === 'final' || target === 'third_place' ? target : null,
      pinned: m.schedulePinned === true,
      started: status !== 'pending' || actualStart !== null,
      placed,
      actualStart,
      actualEnd: status === 'completed' && endMs ? localAbs(endMs, cfg.timeZone) : null,
      index,
    });
  });
  return out;
}

const startAbs = (m: SchedMatch): number | null => (m.placed ? absMinutes(m.placed.date, m.placed.start) : null);
/** 점유 시작: 실제 시작이 있으면 그것 */
const occStart = (m: SchedMatch): number | null => m.actualStart ?? startAbs(m);
/** 종료 시각: 실제 종료 → (실제 또는 예정) 시작 + 칸 길이 */
const occEnd = (m: SchedMatch): number | null => {
  if (m.actualEnd !== null) return m.actualEnd;
  const s = occStart(m);
  return s === null ? null : s + m.duration;
};

// ===================== 설명 =====================

/** 배정 이유·배정 못 한 이유 (화면은 i18n 키 scheduleEngine.reason.{code}, 서버는 reasonText) */
export type ScheduleReason =
  | { code: 'earliest'; time: string }
  | { code: 'rest'; participantId: string; label: string; until: string; rest: number }
  | { code: 'source'; label: string; until: string; rest: number }
  | { code: 'stage'; stageId: string; until: string; gap: number }
  | { code: 'not_before'; until: string }
  | { code: 'court_busy'; court: string; until: string }
  | { code: 'break'; until: string; label: string }
  | { code: 'next_day'; date: string }
  | { code: 'featured_court'; court: string }
  | { code: 'group_court'; court: string }
  | { code: 'keep_court'; court: string }
  | { code: 'balance'; court: string }
  | { code: 'finals_last'; until: string }
  | { code: 'simultaneous'; labels: string }
  | { code: 'pinned' }
  | { code: 'kept' }
  | { code: 'started' }
  | { code: 'no_days' }
  | { code: 'no_courts' }
  | { code: 'too_long'; duration: number }
  | { code: 'source_unplaced'; label: string }
  | { code: 'successor'; label: string }
  | { code: 'no_time_left'; date: string; time: string }
  | { code: 'simultaneous_no_courts'; need: number };

/** 서버·챗봇용 한국어 문장 (화면은 i18n) */
export function reasonText(r: ScheduleReason): string {
  switch (r.code) {
    case 'earliest': return `가장 이른 빈 시간(${r.time})`;
    case 'rest': return `${r.participantId}의 앞 경기(${r.label}) 종료 후 휴식 ${r.rest}분 → ${r.until} 이후`;
    case 'source': return `선행 경기(${r.label}) 종료 + 휴식 ${r.rest}분 → ${r.until} 이후`;
    case 'stage': return `원천 단계(${r.stageId}) 마지막 경기 종료 + ${r.gap}분 → ${r.until} 이후`;
    case 'not_before': return `원래 시각(${r.until})보다 앞당기지 않음`;
    case 'court_busy': return `${r.court}이(가) ${r.until}까지 사용 중`;
    case 'break': return `휴식 시간${r.label ? `(${r.label})` : ''} → ${r.until} 이후`;
    case 'next_day': return `앞 날짜에 자리가 없어 ${r.date}`;
    case 'featured_court': return `결승 테이블(${r.court})`;
    case 'group_court': return `같은 조가 쓰던 ${r.court}`;
    case 'keep_court': return `원래 테이블(${r.court}) 유지`;
    case 'balance': return `가장 덜 쓴 ${r.court}`;
    case 'finals_last': return `결승은 그날 다른 경기 뒤(${r.until} 이후)`;
    case 'simultaneous': return `동시 진행: ${r.labels}`;
    case 'pinned': return '고정된 경기(그대로 둠)';
    case 'kept': return '이미 배정된 자리 유지';
    case 'started': return '이미 시작했거나 끝난 경기';
    case 'no_days': return '일정 날짜가 없습니다';
    case 'no_courts': return '쓸 수 있는 테이블이 없습니다';
    case 'too_long': return `칸 길이 ${r.duration}분이 하루 시간·휴식 사이보다 깁니다`;
    case 'source_unplaced': return `선행 경기(${r.label})가 배정되지 않았습니다`;
    case 'successor': return `이미 고정된 다음 경기(${r.label})보다 늦어집니다`;
    case 'no_time_left': return `마지막 날짜 안에 자리가 없습니다(가장 이른 가능 시각 ${r.date} ${r.time})`;
    case 'simultaneous_no_courts': return `동시 진행에 테이블 ${r.need}개가 필요합니다`;
  }
}

// ===================== 검증기 =====================

export type IssueKind =
  | 'participant_overlap' | 'court_overlap' | 'rest' | 'predecessor' | 'predecessor_unplaced' | 'stage_gap'
  | 'outside_day' | 'court_unavailable' | 'in_break' | 'simultaneous' | 'day_too_long' | 'no_court';

export interface ScheduleIssue {
  kind: IssueKind;
  /** error = 수동 배치도 막는다(같은 사람이 같은 시간에 두 곳), warning = 알리고 확인 */
  severity: 'error' | 'warning';
  matchId: string;
  otherMatchId?: string;
  participantId?: string;
  /** 휴식·간격(분) 실제 값 */
  minutes?: number;
  /** 필요한 값(분) */
  required?: number;
  date?: string;
  courtId?: string;
}

const overlaps = (a0: number, a1: number, b0: number, b1: number) => a0 < b1 && b0 < a1;

/**
 * 배치된 모든 경기의 충돌·경고 (자동 배정 결과와 수동 배치 모두 같은 검사).
 * 끝난 경기끼리는 겹침을 보지 않는다(이미 지난 일). 휴식·선행은 끝난 경기의 실제 종료로 본다.
 */
export function validateSchedule(ms: readonly SchedMatch[], cfg: ScheduleConfig): ScheduleIssue[] {
  const out: ScheduleIssue[] = [];
  const placed = ms.filter(m => m.placed).sort((a, b) => occStart(a)! - occStart(b)! || a.index - b.index);
  const byId = new Map(ms.map(m => [m.id, m]));
  const dayByDate = new Map(cfg.days.map(d => [d.date, d]));
  const courtIds = new Set(cfg.courts.map(c => c.id));
  // 세션·테이블·휴식 시간
  for (const m of placed) {
    if (m.status === 'completed') continue;
    const p = m.placed!;
    const day = dayByDate.get(p.date);
    const end = p.start + m.duration;
    if (!p.courtId) out.push({ kind: 'no_court', severity: 'warning', matchId: m.id, date: p.date });
    if (!day) {
      if (cfg.days.length > 0) out.push({ kind: 'outside_day', severity: 'warning', matchId: m.id, date: p.date });
    } else {
      if (p.start < day.start || end > day.end) out.push({ kind: 'outside_day', severity: 'warning', matchId: m.id, date: p.date });
      if (p.courtId && courtIds.has(p.courtId)) {
        const w = courtWindowOf(day, p.courtId);
        if (!w || p.start < w.start || end > w.end) out.push({ kind: 'court_unavailable', severity: 'warning', matchId: m.id, date: p.date, courtId: p.courtId });
      }
      if (day.breaks.some(b => overlaps(p.start, end, b.start, b.end))) out.push({ kind: 'in_break', severity: 'warning', matchId: m.id, date: p.date });
    }
  }
  // 쌍 검사: 시작 순으로 정렬해 겹칠 수 있는 범위만 본다
  const byParticipant = new Map<string, SchedMatch[]>();
  for (const m of placed) for (const pid of m.participantIds) {
    const list = byParticipant.get(pid) ?? [];
    list.push(m);
    byParticipant.set(pid, list);
  }
  const seenPair = new Set<string>();
  for (const [pid, list] of byParticipant) {
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        const key = `${a.id}|${b.id}`;
        if (seenPair.has(key)) continue;
        const aS = occStart(a)!, aE = occEnd(a)!, bS = occStart(b)!, bE = occEnd(b)!;
        if (bS - aE > 1440 * 2) break;
        if (a.status === 'completed' && b.status === 'completed') continue;
        if (overlaps(aS, aE, bS, bE)) {
          if (a.status === 'completed' || b.status === 'completed') continue;
          seenPair.add(key);
          out.push({ kind: 'participant_overlap', severity: 'error', matchId: b.id, otherMatchId: a.id, participantId: pid });
        } else {
          const [first, second] = aS <= bS ? [a, b] : [b, a];
          if (second.status === 'completed') continue;
          const rest = occStart(second)! - occEnd(first)!;
          if (rest < second.minRestBefore) {
            seenPair.add(key);
            out.push({ kind: 'rest', severity: 'warning', matchId: second.id, otherMatchId: first.id, participantId: pid, minutes: rest, required: second.minRestBefore });
          }
        }
      }
    }
  }
  // 같은 테이블 겹침 (테이블 버퍼 포함)
  const byCourt = new Map<string, SchedMatch[]>();
  for (const m of placed) {
    if (!m.placed!.courtId || m.status === 'completed') continue;
    const list = byCourt.get(m.placed!.courtId) ?? [];
    list.push(m);
    byCourt.set(m.placed!.courtId, list);
  }
  for (const list of byCourt.values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        if (occStart(b)! >= occEnd(a)! + cfg.bufferMinutes) break;
        out.push({ kind: 'court_overlap', severity: 'warning', matchId: b.id, otherMatchId: a.id, courtId: a.placed!.courtId });
      }
    }
  }
  // 선행 경기
  for (const m of placed) {
    if (m.status === 'completed') continue;
    for (const sid of m.sourceMatchIds) {
      const src = byId.get(sid);
      if (!src || (src.status === 'completed' && src.actualEnd === null && !src.placed)) continue;
      if (!src.placed && src.status !== 'completed') { out.push({ kind: 'predecessor_unplaced', severity: 'warning', matchId: m.id, otherMatchId: sid }); continue; }
      const end = occEnd(src);
      if (end === null) continue;
      const gap = occStart(m)! - end;
      if (gap < m.minRestBefore) {
        out.push({ kind: 'predecessor', severity: 'warning', matchId: m.id, otherMatchId: sid, minutes: gap, required: m.minRestBefore });
      }
    }
  }
  // 원천 단계 마지막 경기 + 간격
  const stageEnd = stageEndMap(ms);
  for (const m of placed) {
    if (m.status === 'completed' || m.sourceStageIds.length === 0) continue;
    let last = -Infinity;
    let lastStage = '';
    for (const s of m.sourceStageIds) {
      const e = stageEnd.get(s);
      if (e !== undefined && e > last) { last = e; lastStage = s; }
    }
    if (last === -Infinity) continue;
    const gap = occStart(m)! - last;
    if (gap < m.stageGap) out.push({ kind: 'stage_gap', severity: 'warning', matchId: m.id, minutes: gap, required: m.stageGap, otherMatchId: lastStage });
  }
  // 동시 진행 묶음
  for (const group of simultaneousGroups(ms, cfg)) {
    const members = group.map(id => byId.get(id)).filter((m): m is SchedMatch => !!m && !!m.placed);
    if (members.length < 2) continue;
    const s0 = startAbs(members[0]);
    for (const m of members.slice(1)) if (startAbs(m) !== s0) out.push({ kind: 'simultaneous', severity: 'warning', matchId: m.id, otherMatchId: members[0].id });
  }
  // 하루 최대 진행 시간 (IBSA 11시간)
  if (cfg.maxDayMinutes > 0) {
    const span = new Map<string, [number, number, string]>();
    for (const m of placed) {
      const p = m.placed!;
      const cur = span.get(p.date);
      const e = p.start + m.duration;
      if (!cur) span.set(p.date, [p.start, e, m.id]);
      else span.set(p.date, [Math.min(cur[0], p.start), Math.max(cur[1], e), e > cur[1] ? m.id : cur[2]]);
    }
    for (const [date, [s, e, mid]] of span) {
      if (e - s > cfg.maxDayMinutes) out.push({ kind: 'day_too_long', severity: 'warning', matchId: mid, date, minutes: e - s, required: cfg.maxDayMinutes });
    }
  }
  return out;
}

/** 단계별 마지막 경기 종료(절대 분): 배정·진행·끝난 경기 */
function stageEndMap(ms: readonly SchedMatch[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of ms) {
    const e = occEnd(m);
    if (e === null || !m.stageId) continue;
    for (const sid of [m.stageId, m.stageId.replace(/_[^_]*$/, '')]) {
      if (!sid) continue;
      if ((out.get(sid) ?? -Infinity) < e) out.set(sid, e);
    }
  }
  return out;
}

/** 이 경기에 걸린 문제 */
export function issuesOfMatch(issues: readonly ScheduleIssue[], matchId: string): ScheduleIssue[] {
  return issues.filter(i => i.matchId === matchId || i.otherMatchId === matchId);
}

const issueKey = (i: ScheduleIssue) => `${i.kind}|${[i.matchId, i.otherMatchId ?? ''].sort().join('|')}|${i.participantId ?? ''}|${i.date ?? ''}`;

/**
 * 옮긴 뒤 새로 생긴 문제 (옮긴 경기에 걸린 것만). 수동 배치 확인창·챗봇 미리보기가 쓴다.
 * 옮기기 전에도 있던 문제라도 다시 알린다: error(같은 사람 같은 시간)는 두 경기의 상대 위치가 바뀌었으면
 * (relativeChanged, 없으면 항상), warning은 분(휴식·간격)이 더 나빠졌으면. 관계없는 이동은 옛 경고를 다시 띄우지 않는다.
 */
export function newIssuesAfter(
  before: readonly ScheduleIssue[], after: readonly ScheduleIssue[], movedIds: ReadonlySet<string>,
  relativeChanged?: (matchId: string, otherMatchId: string | undefined) => boolean,
): ScheduleIssue[] {
  const old = new Map<string, ScheduleIssue>();
  for (const i of before) {
    const k = issueKey(i);
    const prev = old.get(k);
    if (!prev || (i.minutes ?? Infinity) < (prev.minutes ?? Infinity)) old.set(k, i);
  }
  return after.filter(i => {
    if (!(movedIds.has(i.matchId) || (!!i.otherMatchId && movedIds.has(i.otherMatchId)))) return false;
    const prev = old.get(issueKey(i));
    if (!prev) return true;
    if (i.severity === 'error') return relativeChanged ? relativeChanged(i.matchId, i.otherMatchId) : true;
    return i.minutes !== undefined && prev.minutes !== undefined && i.minutes < prev.minutes;
  });
}

/** 동시 진행 묶음: 설정의 묶음 + (finalsSimultaneous) 같은 부·같은 본선의 결승과 3·4위전 */
export function simultaneousGroups(ms: readonly SchedMatch[], cfg: ScheduleConfig): string[][] {
  const ids = new Set(ms.map(m => m.id));
  const groups = cfg.simultaneous.map(g => g.filter(id => ids.has(id))).filter(g => g.length > 1);
  if (cfg.finalsSimultaneous) {
    const used = new Set(groups.flat());
    const byKey = new Map<string, { final?: string; third?: string }>();
    for (const m of ms) {
      if (!m.finalKind || used.has(m.id)) continue;
      const key = `${m.divisionId}|${m.stageId.replace(/_3rd$/, '')}`;
      const e = byKey.get(key) ?? {};
      if (m.finalKind === 'final' && !e.final) e.final = m.id;
      if (m.finalKind === 'third_place' && !e.third) e.third = m.id;
      byKey.set(key, e);
    }
    for (const e of byKey.values()) if (e.final && e.third) groups.push([e.final, e.third]);
  }
  return groups;
}

// ===================== 자동 배정 =====================

export interface PlanOptions {
  /** 이번에 배정할 경기 (없으면: 시작 안 했고 고정 안 된 모든 경기) */
  targetIds?: ReadonlySet<string>;
  /** 이 시각(절대 분) 전에는 놓지 않는다 (지연 재조정: 지금) */
  notBefore?: number;
  /** 경기별 최소 시작(절대 분): 원래 시각보다 앞당기지 않을 때 */
  notBeforeById?: ReadonlyMap<string, number>;
  /** 경기별 선호 테이블 (원래 테이블 유지) */
  preferCourtById?: ReadonlyMap<string, string>;
  /** 처리 순서 (없으면 단계 → 선행 깊이 → 라운드 → 조 → 입력 순) */
  order?: readonly string[];
  /** 같은 테이블에서 원래 순서를 지킨다 (지연 재조정) */
  keepCourtOrder?: boolean;
}

export interface Assignment {
  matchId: string;
  date: string;
  start: number;
  end: number;
  courtId: string;
  courtName: string;
}

export interface PlanResult {
  assignments: Assignment[];
  unscheduled: Array<{ matchId: string; label: string; reason: ScheduleReason }>;
  explanations: Record<string, ScheduleReason[]>;
  /** 배정 뒤 전체 검증 (자동 배정 경기의 error는 0이어야 한다) */
  issues: ScheduleIssue[];
  metrics: { placed: number; daysUsed: number; firstStart: string; lastEnd: string; idleMinutes: number; minRest: number | null; perCourtMinutes: Record<string, number> };
}

interface Interval { s: number; e: number; id: string; rest: number }

/**
 * 자동 배정 (리스트 스케줄러 + 빈 시간 메우기, docs/05 §3.3).
 * 경기마다 모든 날짜·테이블에서 지킬 조건(H1~H9)을 모두 지키는 가장 이른 시작을 찾고, 같은 시각이면
 * 결승 테이블 → 같은 조 테이블 → 원래 테이블 → 덜 쓴 테이블 → 테이블 순서로 고른다. 설정 날짜를 넘기지 않는다(못 놓으면 이유와 함께 보고).
 */
export function planSchedule(all: readonly SchedMatch[], cfg: ScheduleConfig, opts: PlanOptions = {}): PlanResult {
  const g = cfg.granularity;
  const byId = new Map(all.map(m => [m.id, m]));
  const isTarget = (m: SchedMatch) => !m.started && !m.pinned && (opts.targetIds ? opts.targetIds.has(m.id) : true);
  const targets = all.filter(isTarget);
  const fixed = all.filter(m => !isTarget(m) && m.placed);
  const courtName = new Map(cfg.courts.map(c => [c.id, c.name]));
  const courtIdx = new Map(cfg.courts.map((c, i) => [c.id, i]));

  // 점유 (테이블: [시작, 종료 + 버퍼), 사람: [시작, 종료) + 그 경기 앞 휴식)
  const courtBusy = new Map<string, Interval[]>();
  const personBusy = new Map<string, Interval[]>();
  const endOf = new Map<string, number>();
  const startOf = new Map<string, number>();
  const used = new Map<string, number>();
  const groupCourt = new Map<string, string>();
  const insert = (list: Interval[], iv: Interval) => {
    let i = list.length;
    while (i > 0 && list[i - 1].s > iv.s) i--;
    list.splice(i, 0, iv);
  };
  const occupy = (m: SchedMatch, s: number, e: number, courtId: string) => {
    startOf.set(m.id, s);
    endOf.set(m.id, e);
    if (courtId) {
      const list = courtBusy.get(courtId) ?? [];
      courtBusy.set(courtId, list);
      insert(list, { s, e: e + cfg.bufferMinutes, id: m.id, rest: 0 });
      used.set(courtId, (used.get(courtId) ?? 0) + (e - s));
      if (m.groupId && !groupCourt.has(`${m.stageId}|${m.groupId}`)) groupCourt.set(`${m.stageId}|${m.groupId}`, courtId);
    }
    for (const pid of m.participantIds) {
      const list = personBusy.get(pid) ?? [];
      personBusy.set(pid, list);
      insert(list, { s, e, id: m.id, rest: m.minRestBefore });
    }
  };
  for (const m of fixed) {
    const s = occStart(m)!;
    let e = occEnd(m)!;
    // 진행 중인데 예정 종료가 지났으면 지금까지는 쓰고 있다 (지연 재조정)
    if (m.status === 'in_progress' && opts.notBefore !== undefined) e = Math.max(e, opts.notBefore);
    // 끝난 경기도 그 테이블 시간을 차지한다 (진행 중 다시 배정할 때 끝난 경기 자리에 겹쳐 놓지 않게)
    occupy(m, s, e, m.placed!.courtId);
  }
  // 끝난 경기(일정 없이 끝난 경기 포함)의 종료는 선행·휴식 기준
  for (const m of all) if (!endOf.has(m.id) && m.actualEnd !== null) endOf.set(m.id, m.actualEnd);

  // 처리 순서
  const stageOrder = new Map<string, number>();
  for (const m of all) if (!stageOrder.has(m.stageId)) stageOrder.set(m.stageId, stageOrder.size);
  const depth = new Map<string, number>();
  const depthOf = (m: SchedMatch, guard = 0): number => {
    const k = depth.get(m.id);
    if (k !== undefined) return k;
    if (guard > 64) return 0;
    let d = 0;
    for (const sid of m.sourceMatchIds) { const s = byId.get(sid); if (s) d = Math.max(d, depthOf(s, guard + 1) + 1); }
    depth.set(m.id, d);
    return d;
  };
  const sDepth = new Map<string, number>();
  const stageDepth = (sid: string, guard = 0): number => {
    const k = sDepth.get(sid);
    if (k !== undefined) return k;
    if (guard > 32) return 0;
    const m = all.find(x => x.stageId === sid);
    let d = 0;
    for (const src of m?.sourceStageIds ?? []) d = Math.max(d, stageDepth(src, guard + 1) + 1);
    sDepth.set(sid, d);
    return d;
  };
  const groupIndex = new Map<string, number>();
  for (const m of all) { const k = `${m.stageId}|${m.groupId}`; if (!groupIndex.has(k)) groupIndex.set(k, groupIndex.size); }
  const orderPos = opts.order ? new Map(opts.order.map((id, i) => [id, i])) : null;
  const sorted = [...targets].sort((a, b) => {
    if (orderPos) return (orderPos.get(a.id) ?? 1e9) - (orderPos.get(b.id) ?? 1e9) || a.index - b.index;
    const fa = cfg.finalsLast && a.finalKind ? 1 : 0;
    const fb = cfg.finalsLast && b.finalKind ? 1 : 0;
    return fa - fb
      || stageDepth(a.stageId) - stageDepth(b.stageId)
      || depthOf(a) - depthOf(b)
      || a.round - b.round
      || groupIndex.get(`${a.stageId}|${a.groupId}`)! - groupIndex.get(`${b.stageId}|${b.groupId}`)!
      || a.index - b.index;
  });

  const assignments: Assignment[] = [];
  const unscheduled: PlanResult['unscheduled'] = [];
  const explanations: Record<string, ScheduleReason[]> = {};
  for (const m of all) {
    if (!isTarget(m) && m.placed) explanations[m.id] = [m.started ? { code: 'started' } : m.pinned ? { code: 'pinned' } : { code: 'kept' }];
  }
  const days = cfg.days;
  const lastStartOnCourt = new Map<string, number>();
  const finalsAfter = new Map<string, number>();

  /** 준비 시각 (사람 휴식은 후보마다 따로 본다): 선행 경기·원천 단계·지정 최소 시각 */
  const readyOf = (m: SchedMatch): { at: number; why: ScheduleReason | null; blocked?: ScheduleReason } => {
    let at = -Infinity;
    let why: ScheduleReason | null = null;
    const bump = (t: number, r: ScheduleReason) => { if (t > at) { at = t; why = r; } };
    for (const sid of m.sourceMatchIds) {
      const src = byId.get(sid);
      if (!src) continue;
      const e = endOf.get(sid);
      if (e === undefined) {
        if (src.status !== 'completed') return { at, why, blocked: { code: 'source_unplaced', label: src.label } };
        continue;
      }
      bump(e + m.minRestBefore, { code: 'source', label: src.label, until: hhmm(fromAbs(e + m.minRestBefore).t), rest: m.minRestBefore });
    }
    if (m.sourceStageIds.length > 0) {
      for (const sid of m.sourceStageIds) {
        let last = -Infinity;
        for (const x of all) if ((x.stageId === sid || x.stageId.startsWith(`${sid}_`)) && endOf.has(x.id)) last = Math.max(last, endOf.get(x.id)!);
        if (last > -Infinity) bump(last + m.stageGap, { code: 'stage', stageId: sid, until: hhmm(fromAbs(last + m.stageGap).t), gap: m.stageGap });
      }
    }
    if (opts.notBefore !== undefined) bump(opts.notBefore, { code: 'not_before', until: hhmm(fromAbs(opts.notBefore).t) });
    const nb = opts.notBeforeById?.get(m.id);
    if (nb !== undefined) bump(nb, { code: 'not_before', until: hhmm(fromAbs(nb).t) });
    if (opts.keepCourtOrder) {
      const pref = opts.preferCourtById?.get(m.id);
      const last = pref ? lastStartOnCourt.get(pref) : undefined;
      if (last !== undefined) bump(last, { code: 'keep_court', court: courtName.get(pref!) ?? pref! });
    }
    return { at, why };
  };

  /** 이 테이블에서 from 이후 가장 이른 시작 (없으면 null). pushes: 밀린 이유 */
  const earliestOnCourt = (m: SchedMatch, courtId: string, from: number, pushes: ScheduleReason[], finalsAfterDate?: ReadonlyMap<string, number>): number | null => {
    const dur = m.duration;
    for (const day of days) {
      const base = dayNumber(day.date) * 1440;
      if (base + day.end <= from) continue;
      const w = courtWindowOf(day, courtId);
      if (!w) continue;
      let t = ceilTo(Math.max(w.start, from - base), g);
      const fa = finalsAfterDate?.get(day.date);
      if (fa !== undefined && m.finalKind && t < fa - base) { t = ceilTo(fa - base, g); pushes.push({ code: 'finals_last', until: hhmm(fa - base) }); }
      for (let guard = 0; guard < 2000; guard++) {
        if (t + dur > w.end) break;
        const br = day.breaks.find(b => overlaps(t, t + dur, b.start, b.end));
        if (br) { t = ceilTo(br.end, g); pushes.push({ code: 'break', until: hhmm(br.end), label: br.label ?? '' }); continue; }
        const s = base + t;
        const cb = (courtBusy.get(courtId) ?? []).find(iv => overlaps(s, s + dur + cfg.bufferMinutes, iv.s, iv.e));
        if (cb) { t = ceilTo(cb.e - base, g); pushes.push({ code: 'court_busy', court: courtName.get(courtId) ?? courtId, until: hhmm(fromAbs(cb.e).t) }); continue; }
        let personHit: { next: number; r: ScheduleReason } | null = null;
        for (const pid of m.participantIds) {
          for (const iv of personBusy.get(pid) ?? []) {
            // 앞 경기면 끝 + 내 휴식, 뒤 경기면 내 끝 + 그 경기 휴식이 그 시작 이하
            if (s < iv.e + m.minRestBefore && iv.s < s + dur + iv.rest) {
              const next = iv.e + m.minRestBefore;
              if (!personHit || next > personHit.next) personHit = { next, r: { code: 'rest', participantId: pid, label: byId.get(iv.id)?.label ?? iv.id, until: hhmm(fromAbs(next).t), rest: m.minRestBefore } };
            }
          }
        }
        if (personHit) { t = ceilTo(personHit.next - base, g); pushes.push(personHit.r); continue; }
        return s;
      }
      if (pushes.length === 0 || pushes[pushes.length - 1].code !== 'next_day') pushes.push({ code: 'next_day', date: day.date });
    }
    return null;
  };

  /** 고정된 다음 경기(선행 관계)를 늦추지 않는가 */
  const successorLimit = (m: SchedMatch): { limit: number; label: string } | null => {
    let limit = Infinity;
    let label = '';
    for (const x of all) {
      if (!x.sourceMatchIds.includes(m.id) || isTarget(x)) continue;
      const s = startOf.get(x.id);
      if (s !== undefined && s - x.minRestBefore < limit) { limit = s - x.minRestBefore; label = x.label; }
    }
    return limit === Infinity ? null : { limit, label };
  };

  const chooseCourt = (m: SchedMatch, cands: Array<{ courtId: string; s: number }>, exclude: ReadonlySet<string>): { courtId: string; s: number; why: ScheduleReason | null } | null => {
    const ok = cands.filter(c => !exclude.has(c.courtId));
    if (ok.length === 0) return null;
    const minS = Math.min(...ok.map(c => c.s));
    const sameDay = (c: { s: number }) => Math.floor(c.s / 1440) === Math.floor(minS / 1440);
    if (m.finalKind === 'final' && cfg.featuredCourtId) {
      const f = ok.find(c => c.courtId === cfg.featuredCourtId);
      if (f && sameDay(f)) return { ...f, why: { code: 'featured_court', court: courtName.get(f.courtId) ?? f.courtId } };
    }
    const ties = ok.filter(c => c.s === minS);
    const pref = opts.preferCourtById?.get(m.id);
    if (pref) {
      const p = ok.find(c => c.courtId === pref);
      if (p && (p.s === minS || (opts.keepCourtOrder && sameDay(p) && p.s - minS < m.duration))) return { ...p, why: { code: 'keep_court', court: courtName.get(pref) ?? pref } };
    }
    if (cfg.keepGroupOnCourt && m.groupId) {
      const gc = groupCourt.get(`${m.stageId}|${m.groupId}`);
      const hit = gc ? ties.find(c => c.courtId === gc) : undefined;
      if (hit) return { ...hit, why: { code: 'group_court', court: courtName.get(hit.courtId) ?? hit.courtId } };
    }
    // 결승 테이블은 결승을 위해 아껴 둔다(같은 시각 다른 테이블이 있으면)
    const nonFeatured = ties.filter(c => c.courtId !== cfg.featuredCourtId);
    const pool = !m.finalKind && nonFeatured.length > 0 ? nonFeatured : ties;
    const best = [...pool].sort((a, b) => (used.get(a.courtId) ?? 0) - (used.get(b.courtId) ?? 0) || (courtIdx.get(a.courtId) ?? 0) - (courtIdx.get(b.courtId) ?? 0))[0];
    const balanced = pool.length > 1 && (used.get(best.courtId) ?? 0) < Math.max(...pool.map(c => used.get(c.courtId) ?? 0));
    return { ...best, why: balanced ? { code: 'balance', court: courtName.get(best.courtId) ?? best.courtId } : null };
  };

  const fail = (m: SchedMatch, reason: ScheduleReason) => { unscheduled.push({ matchId: m.id, label: m.label, reason }); };
  const place = (m: SchedMatch, courtId: string, s: number, reasons: ScheduleReason[]) => {
    const e = s + m.duration;
    occupy(m, s, e, courtId);
    lastStartOnCourt.set(opts.preferCourtById?.get(m.id) ?? courtId, s);
    const { date, t } = fromAbs(s);
    assignments.push({ matchId: m.id, date, start: t, end: t + m.duration, courtId, courtName: courtName.get(courtId) ?? courtId });
    explanations[m.id] = reasons;
  };

  const simGroups = simultaneousGroups(all, cfg);
  const simOf = new Map<string, string[]>();
  for (const gr of simGroups) for (const id of gr) simOf.set(id, gr);
  const done = new Set<string>();

  const tooLong = (m: SchedMatch) => days.every(day => cfg.courts.every(c => {
    const w = courtWindowOf(day, c.id);
    if (!w) return true;
    // 휴식 사이 가장 긴 구간
    let longest = 0;
    let cur = w.start;
    for (const b of day.breaks) { if (b.end <= w.start || b.start >= w.end) continue; longest = Math.max(longest, b.start - cur); cur = Math.max(cur, b.end); }
    longest = Math.max(longest, w.end - cur);
    return longest < m.duration;
  }));

  for (const m of sorted) {
    if (done.has(m.id)) continue;
    if (days.length === 0) { fail(m, { code: 'no_days' }); done.add(m.id); continue; }
    if (cfg.courts.length === 0) { fail(m, { code: 'no_courts' }); done.add(m.id); continue; }
    if (cfg.finalsLast && m.finalKind && finalsAfter.size === 0) {
      // 결승 차례: 그날 결승이 아닌 경기의 마지막 시작
      for (const x of all) {
        if (x.finalKind) continue;
        const s = startOf.get(x.id);
        if (s === undefined) continue;
        const d = fromAbs(s).date;
        finalsAfter.set(d, Math.max(finalsAfter.get(d) ?? -Infinity, s));
      }
    }
    const group = simOf.get(m.id);
    if (group) {
      const members = group.map(id => byId.get(id)!).filter(Boolean);
      const free = members.filter(x => isTarget(x) && !done.has(x.id));
      for (const x of free) done.add(x.id);
      const anchor = members.find(x => !isTarget(x) && startOf.has(x.id));
      const placedCourts = new Set(members.filter(x => !isTarget(x) && x.placed).map(x => x.placed!.courtId));
      let at = -Infinity;
      for (const x of free) {
        const r = readyOf(x);
        if (r.blocked) { for (const y of free) fail(y, r.blocked); at = NaN; break; }
        at = Math.max(at, r.at);
      }
      if (Number.isNaN(at)) continue;
      if (anchor) at = Math.max(at, startOf.get(anchor.id)!);
      const need = free.length + placedCourts.size;
      if (need > cfg.courts.length) { for (const x of free) fail(x, { code: 'simultaneous_no_courts', need }); continue; }
      let placedAll = false;
      for (let iter = 0; iter < 400 && !placedAll; iter++) {
        // 각 경기의 가장 이른 시작 중 가장 늦은 것 = 모두 가능할 수 있는 첫 시각
        let S = at;
        const perMember: Array<Array<{ courtId: string; s: number }>> = [];
        let impossible = false;
        for (const x of free) {
          const cands: Array<{ courtId: string; s: number }> = [];
          for (const c of cfg.courts) {
            const s = earliestOnCourt(x, c.id, at, [], cfg.finalsLast ? finalsAfter : undefined);
            if (s !== null) cands.push({ courtId: c.id, s });
          }
          if (cands.length === 0) { impossible = true; break; }
          S = Math.max(S, Math.min(...cands.map(c => c.s)));
          perMember.push(cands);
        }
        if (impossible) break;
        if (anchor && S !== startOf.get(anchor.id)) break;
        // S에 모두 서로 다른 테이블로
        const taken = new Set(placedCourts);
        const picks: Array<{ courtId: string; s: number; why: ScheduleReason | null }> = [];
        for (const x of free) {
          const exact = cfg.courts
            .map(c => ({ courtId: c.id, s: earliestOnCourt(x, c.id, S, [], cfg.finalsLast ? finalsAfter : undefined) ?? -1 }))
            .filter(c => c.s === S);
          const pick = chooseCourt(x, exact, taken);
          if (!pick) break;
          taken.add(pick.courtId);
          picks.push(pick);
        }
        if (picks.length === free.length) {
          const labels = members.map(x => x.label).join(' / ');
          free.forEach((x, i) => {
            const why = readyOf(x).why;
            const pw = picks[i].why;
            place(x, picks[i].courtId, picks[i].s, [why ?? { code: 'earliest', time: hhmm(fromAbs(picks[i].s).t) }, { code: 'simultaneous', labels }, ...(pw ? [pw] : [])]);
          });
          placedAll = true;
        } else {
          at = S + g;
        }
      }
      if (!placedAll) for (const x of free) if (!assignments.some(a => a.matchId === x.id) && !unscheduled.some(u => u.matchId === x.id)) fail(x, { code: 'no_time_left', date: days[days.length - 1].date, time: hhmm(days[days.length - 1].end) });
      continue;
    }
    done.add(m.id);
    const ready = readyOf(m);
    if (ready.blocked) { fail(m, ready.blocked); continue; }
    if (tooLong(m)) { fail(m, { code: 'too_long', duration: m.duration }); continue; }
    const cands: Array<{ courtId: string; s: number; pushes: ScheduleReason[] }> = [];
    for (const c of cfg.courts) {
      const pushes: ScheduleReason[] = [];
      const s = earliestOnCourt(m, c.id, ready.at, pushes, cfg.finalsLast ? finalsAfter : undefined);
      if (s !== null) cands.push({ courtId: c.id, s, pushes });
    }
    const succ = successorLimit(m);
    const okCands = succ ? cands.filter(c => c.s + m.duration <= succ.limit) : cands;
    if (okCands.length === 0) {
      if (succ && cands.length > 0) { fail(m, { code: 'successor', label: succ.label }); continue; }
      const last = days[days.length - 1];
      const r = ready.at > -Infinity ? fromAbs(ready.at) : { date: last.date, t: last.end };
      fail(m, { code: 'no_time_left', date: r.date, time: hhmm(r.t) });
      continue;
    }
    const pick = chooseCourt(m, okCands, new Set())!;
    const pushes = okCands.find(c => c.courtId === pick.courtId)!.pushes;
    const reasons: ScheduleReason[] = [];
    if (ready.why) reasons.push(ready.why);
    // 마지막 밀린 이유 (같은 이유 반복은 하나만)
    const lastPush = [...pushes].reverse().find(p => p.code !== 'next_day');
    if (lastPush) reasons.push(lastPush);
    if (pushes.some(p => p.code === 'next_day')) {
      const nd = pushes.filter(p => p.code === 'next_day').pop() as { code: 'next_day'; date: string };
      if (nd.date !== fromAbs(pick.s).date) reasons.push({ code: 'next_day', date: fromAbs(pick.s).date });
    }
    if (reasons.length === 0) reasons.push({ code: 'earliest', time: hhmm(fromAbs(pick.s).t) });
    if (pick.why) reasons.push(pick.why);
    place(m, pick.courtId, pick.s, reasons);
  }

  const result: SchedMatch[] = all.map(m => {
    const a = assignments.find(x => x.matchId === m.id);
    // 못 놓은 경기: 새로 배정할 때는 자리를 비운다(옛 자리는 새 배정과 겹칠 수 있다), 지연 재조정(order)은 옛 자리를 둔다
    return a ? { ...m, placed: { date: a.date, start: a.start, courtId: a.courtId } } : isTarget(m) && unscheduled.some(u => u.matchId === m.id) ? { ...m, placed: opts.order ? m.placed : null } : m;
  });
  return { assignments, unscheduled, explanations, issues: validateSchedule(result, cfg), metrics: planMetrics(result, cfg) };
}

function planMetrics(ms: readonly SchedMatch[], cfg: ScheduleConfig): PlanResult['metrics'] {
  const placed = ms.filter(m => m.placed && m.status !== 'completed');
  const perCourtMinutes: Record<string, number> = {};
  let first = Infinity, last = -Infinity;
  const dates = new Set<string>();
  for (const m of placed) {
    const s = startAbs(m)!;
    first = Math.min(first, s);
    last = Math.max(last, s + m.duration);
    dates.add(m.placed!.date);
    if (m.placed!.courtId) perCourtMinutes[m.placed!.courtId] = (perCourtMinutes[m.placed!.courtId] ?? 0) + m.duration;
  }
  // 사람별 최소 휴식, 테이블 빈 시간
  let minRest: number | null = null;
  const byP = new Map<string, SchedMatch[]>();
  for (const m of placed) for (const p of m.participantIds) { const l = byP.get(p) ?? []; l.push(m); byP.set(p, l); }
  for (const l of byP.values()) {
    l.sort((a, b) => startAbs(a)! - startAbs(b)!);
    for (let i = 1; i < l.length; i++) {
      const r = startAbs(l[i])! - (startAbs(l[i - 1])! + l[i - 1].duration);
      if (r < 1440 && (minRest === null || r < minRest)) minRest = r;
    }
  }
  let idle = 0;
  const byC = new Map<string, SchedMatch[]>();
  for (const m of placed) if (m.placed!.courtId) { const l = byC.get(m.placed!.courtId) ?? []; l.push(m); byC.set(m.placed!.courtId, l); }
  for (const l of byC.values()) {
    l.sort((a, b) => startAbs(a)! - startAbs(b)!);
    for (let i = 1; i < l.length; i++) {
      if (l[i].placed!.date !== l[i - 1].placed!.date) continue;
      idle += Math.max(0, startAbs(l[i])! - (startAbs(l[i - 1])! + l[i - 1].duration + cfg.bufferMinutes));
    }
  }
  const fa = first === Infinity ? null : fromAbs(first);
  const la = last === -Infinity ? null : fromAbs(last);
  return {
    placed: placed.length, daysUsed: dates.size,
    firstStart: fa ? `${fa.date} ${hhmm(fa.t)}` : '', lastEnd: la ? `${la.date} ${hhmm(la.t)}` : '',
    idleMinutes: idle, minRest, perCourtMinutes,
  };
}

/** 배정 결과를 엔진 경기에 반영 (다음 검증·표에 쓴다) */
export function applyAssignments(ms: readonly SchedMatch[], assignments: readonly Assignment[]): SchedMatch[] {
  const by = new Map(assignments.map(a => [a.matchId, a]));
  return ms.map(m => { const a = by.get(m.id); return a ? { ...m, placed: { date: a.date, start: a.start, courtId: a.courtId } } : m; });
}

// ===================== 수동 편집 =====================

export interface ScheduleChange {
  matchId: string;
  from: Placement | null;
  to: Placement | null;
  /** 고정 표시 바꾸기 (undefined = 그대로) */
  pinned?: boolean;
}

export function applyChanges(ms: readonly SchedMatch[], changes: readonly ScheduleChange[]): SchedMatch[] {
  const by = new Map(changes.map(c => [c.matchId, c]));
  return ms.map(m => {
    const c = by.get(m.id);
    if (!c) return m;
    return { ...m, placed: c.to ? { ...c.to } : null, ...(c.pinned !== undefined ? { pinned: c.pinned } : {}) };
  });
}

/** 수동 편집 결과 판정: 새로 생긴 error(막음)·warning(확인) */
export function checkChanges(ms: readonly SchedMatch[], cfg: ScheduleConfig, changes: readonly ScheduleChange[]): { errors: ScheduleIssue[]; warnings: ScheduleIssue[]; startedIds: string[] } {
  const moved = new Set(changes.filter(c => !samePlacement(c.from, c.to)).map(c => c.matchId));
  const before = validateSchedule(ms, cfg);
  const afterMs = applyChanges(ms, changes);
  const after = validateSchedule(afterMs, cfg);
  const byId = new Map(ms.map(m => [m.id, m]));
  const afterById = new Map(afterMs.map(m => [m.id, m]));
  // 시작 시각이 얼마나 옮겨졌나 (null = 자리가 생기거나 없어짐)
  const delta = (id: string): number | null => {
    const a = byId.get(id), b = afterById.get(id);
    const s0 = a ? startAbs(a) : null, s1 = b ? startAbs(b) : null;
    return s0 === null || s1 === null ? null : s1 - s0;
  };
  const relativeChanged = (a: string, b: string | undefined) => {
    if (!b) return true;
    const da = delta(a), db = delta(b);
    return da === null || db === null || da !== db;
  };
  const fresh = newIssuesAfter(before, after, moved, relativeChanged);
  return {
    errors: fresh.filter(i => i.severity === 'error'),
    warnings: fresh.filter(i => i.severity === 'warning'),
    startedIds: [...moved].filter(id => byId.get(id)?.started),
  };
}

export function samePlacement(a: Placement | null, b: Placement | null): boolean {
  if (!a || !b) return a === b;
  return a.date === b.date && a.start === b.start && a.courtId === b.courtId;
}

/** 경기 하나 옮기기 */
export function moveChange(ms: readonly SchedMatch[], matchId: string, to: Placement | null, pin?: boolean): ScheduleChange[] {
  const m = ms.find(x => x.id === matchId);
  if (!m) return [];
  return [{ matchId, from: m.placed ? { ...m.placed } : null, to: to ? { ...to } : null, ...(pin !== undefined ? { pinned: pin } : {}) }];
}

/** 두 경기 자리 맞바꾸기 */
export function swapChanges(ms: readonly SchedMatch[], aId: string, bId: string): ScheduleChange[] {
  const a = ms.find(x => x.id === aId);
  const b = ms.find(x => x.id === bId);
  if (!a || !b || aId === bId) return [];
  return [
    { matchId: a.id, from: a.placed ? { ...a.placed } : null, to: b.placed ? { ...b.placed } : null },
    { matchId: b.id, from: b.placed ? { ...b.placed } : null, to: a.placed ? { ...a.placed } : null },
  ];
}

/** 되돌리기: 바꾼 것의 반대 */
export function invertChanges(changes: readonly ScheduleChange[], prevPinned?: ReadonlyMap<string, boolean>): ScheduleChange[] {
  return changes.map(c => ({ matchId: c.matchId, from: c.to, to: c.from, ...(c.pinned !== undefined ? { pinned: prevPinned?.get(c.matchId) ?? !c.pinned } : {}) }));
}

export interface BulkShiftFilter {
  minutes: number;
  date?: string;
  courtId?: string;
  /** 이 시각(분) 이후 시작하는 경기만 */
  fromTime?: number;
  matchIds?: readonly string[];
  divisionId?: string;
}

/**
 * 일괄 이동 (예: 2번 테이블 14:00 이후 경기를 20분 뒤로). 시작했거나 끝난 경기는 옮기지 않는다.
 * 자정을 넘으면 날짜를 바꾼다.
 */
export function planBulkShift(ms: readonly SchedMatch[], f: BulkShiftFilter): { changes: ScheduleChange[]; skippedStarted: number } {
  const ids = f.matchIds && f.matchIds.length > 0 ? new Set(f.matchIds) : null;
  const changes: ScheduleChange[] = [];
  let skippedStarted = 0;
  for (const m of ms) {
    const p = m.placed;
    if (!p) continue;
    if (ids && !ids.has(m.id)) continue;
    if (f.date && p.date !== f.date) continue;
    if (f.courtId && p.courtId !== f.courtId) continue;
    if (f.fromTime !== undefined && p.start < f.fromTime) continue;
    if (f.divisionId && m.divisionId && m.divisionId !== f.divisionId) continue;
    if (m.started) { skippedStarted++; continue; }
    const abs = absMinutes(p.date, p.start) + Math.round(f.minutes);
    const { date, t } = fromAbs(abs);
    changes.push({ matchId: m.id, from: { ...p }, to: { date, start: t, courtId: p.courtId } });
  }
  return { changes, skippedStarted };
}

// ===================== 지연 =====================

export interface DelayProjection {
  /** 경기별 예상 시작(절대 분)과 지연(분) */
  matches: Record<string, { projected: number; delay: number }>;
  courts: Array<{ courtId: string; courtName: string; delay: number; currentMatchId: string | null; nextMatchId: string | null }>;
  maxDelay: number;
}

/**
 * 실제 진행(심판 시작 기록, 끝난 시각)으로 남은 경기의 예상 시작을 계산한다.
 * 예상 시작 = max(예정, 테이블이 비는 시각(앞 경기 실제/예상 종료 + 버퍼), 선수 앞 경기 예상 종료 + 휴식, 지금(아직 시작 안 했으면)).
 */
export function projectDelays(ms: readonly SchedMatch[], cfg: ScheduleConfig, now: number): DelayProjection {
  const placed = ms.filter(m => m.placed).sort((a, b) => startAbs(a)! - startAbs(b)! || a.index - b.index);
  const courtFree = new Map<string, number>();
  const personFree = new Map<string, number>();
  const out: DelayProjection['matches'] = {};
  const current = new Map<string, string>();
  const next = new Map<string, string>();
  const courtDelay = new Map<string, number>();
  const today = fromAbs(now).date;
  for (const m of placed) {
    const planned = startAbs(m)!;
    const cid = m.placed!.courtId;
    // 앞 날짜에 남은(치르지 않은) 경기는 오늘 테이블 지연으로 보지 않는다 (수천 분 지연·오늘 경기 밀기 방지)
    const earlierDay = m.placed!.date < today;
    if (earlierDay && m.status === 'pending' && m.actualStart === null) continue;
    let projected: number;
    let end: number;
    if (m.status === 'completed') {
      projected = m.actualStart ?? planned;
      end = m.actualEnd ?? projected + m.duration;
    } else if (m.status === 'in_progress' || m.actualStart !== null) {
      projected = m.actualStart ?? planned;
      end = earlierDay ? projected + m.duration : Math.max(projected + m.duration, now);
      if (cid) current.set(cid, m.id);
    } else {
      projected = planned;
      if (cid) projected = Math.max(projected, courtFree.get(cid) ?? -Infinity);
      for (const p of m.participantIds) projected = Math.max(projected, (personFree.get(p) ?? -Infinity) + m.minRestBefore);
      if (planned < now) projected = Math.max(projected, now);
      end = projected + m.duration;
      if (cid && !next.has(cid)) next.set(cid, m.id);
      if (cid && !courtDelay.has(cid)) courtDelay.set(cid, Math.max(0, projected - planned));
    }
    out[m.id] = { projected, delay: Math.max(0, projected - planned) };
    if (cid) courtFree.set(cid, Math.max(courtFree.get(cid) ?? -Infinity, end + cfg.bufferMinutes));
    for (const p of m.participantIds) personFree.set(p, Math.max(personFree.get(p) ?? -Infinity, end));
  }
  const courts = cfg.courts.map(c => ({ courtId: c.id, courtName: c.name, delay: courtDelay.get(c.id) ?? 0, currentMatchId: current.get(c.id) ?? null, nextMatchId: next.get(c.id) ?? null }));
  const maxDelay = Math.max(0, ...Object.entries(out).filter(([id]) => !ms.find(x => x.id === id)?.started).map(([, v]) => v.delay));
  return { matches: out, courts, maxDelay };
}

/**
 * 화면 읽기 알림(aria-live)용 지연 단계: 5분 미만 0, 10분 미만 5, 그 위로 10분 단위 내림.
 * 지연은 진행이 늦어지는 동안 1분마다 1씩 늘어나므로, 알림 문장은 이 단계가 바뀔 때만 바뀌게 한다(정확한 분은 알림 밖 목록에).
 */
export function delayAnnounceStep(minutes: number): number {
  if (minutes < 5) return 0;
  if (minutes < 10) return 5;
  return Math.floor(minutes / 10) * 10;
}

/**
 * 자동 배정의 '지금 이후' 하한: 대회가 진행 중(오늘이 설정 첫 날~마지막 날 사이)이면 지금(시작 단위 올림),
 * 아니면 없음(시작 전 대회는 첫날 처음부터, 끝난 대회는 기록 입력용으로 제한 없음). 관리자 탭·서버 generate_schedule이 같이 쓴다.
 */
export function generateNotBefore(cfg: Pick<ScheduleConfig, 'days' | 'granularity'>, now: number): number | undefined {
  if (cfg.days.length === 0) return undefined;
  const today = fromAbs(now).date;
  if (today < cfg.days[0].date || today > cfg.days[cfg.days.length - 1].date) return undefined;
  return ceilTo(now, cfg.granularity);
}

/**
 * 저장된 일정 날짜가 없을 때 기본 날짜에 더할 '이미 배정된 경기의 날짜' (그 경기들이 '일정 시간 밖'으로 잘못 보이지 않게).
 * 그날 시작·마감은 09:00~19:00, 경기가 그 밖에 있으면 경기 시각까지 넓힌다. 관리자 탭(초안)·서버(configFromInput)가 같이 쓴다.
 */
export function placedScheduleDays(
  matches: ReadonlyArray<{ scheduledDate?: unknown; scheduledTime?: unknown }>,
  have: ReadonlySet<string>,
): Array<{ date: string; start: string; end: string }> {
  const byDate = new Map<string, number[]>();
  for (const m of matches) {
    const date = str(m.scheduledDate);
    const time = str(m.scheduledTime);
    if (!DATE_RE.test(date) || have.has(date) || !TIME_RE.test(time)) continue;
    byDate.set(date, [...(byDate.get(date) ?? []), parseMinutes(time)]);
  }
  return [...byDate.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([date, ts]) => ({
    date, start: hhmm(Math.min(DEFAULT_DAY_START, ...ts)), end: hhmm(Math.max(DEFAULT_DAY_END, ...ts.map(x => Math.min(1439, x + 60)))),
  }));
}

/**
 * '남은 경기 다시 계산': 시작 안 한·고정 안 한 경기만, 원래 순서와 테이블을 지키며 지금 이후로 다시 놓는다.
 * 원래 시각보다 앞당기지 않는다. 이미 시작했거나 끝난 경기는 절대 옮기지 않는다.
 */
export function planRecompute(ms: readonly SchedMatch[], cfg: ScheduleConfig, now: number): { plan: PlanResult; changes: ScheduleChange[] } {
  const nowAt = ceilTo(now, cfg.granularity);
  const targets = ms.filter(m => m.placed && !m.started && !m.pinned);
  const order = [...targets].sort((a, b) => startAbs(a)! - startAbs(b)! || a.index - b.index).map(m => m.id);
  const notBeforeById = new Map(targets.map(m => [m.id, startAbs(m)!]));
  const preferCourtById = new Map(targets.map(m => [m.id, m.placed!.courtId]));
  const plan = planSchedule(ms, cfg, { targetIds: new Set(order), notBefore: nowAt, notBeforeById, preferCourtById, order, keepCourtOrder: true });
  const byId = new Map(ms.map(m => [m.id, m]));
  const changes: ScheduleChange[] = [];
  for (const a of plan.assignments) {
    const m = byId.get(a.matchId)!;
    const to = { date: a.date, start: a.start, courtId: a.courtId };
    if (!samePlacement(m.placed, to)) changes.push({ matchId: m.id, from: m.placed ? { ...m.placed } : null, to });
  }
  return { plan, changes };
}

// ===================== 보기 =====================

export interface DayRow { matchId: string; courtId: string; courtName: string; start: number; end: number; label: string; status: string; groupId: string; stageId: string; round: number }

/** 그날 경기 (테이블 순 → 시각 순, 또는 시각 순 → 테이블 순) */
export function dayRows(ms: readonly SchedMatch[], cfg: ScheduleConfig, date: string, by: 'court' | 'time' = 'court'): DayRow[] {
  const idx = new Map(cfg.courts.map((c, i) => [c.id, i]));
  const name = new Map(cfg.courts.map(c => [c.id, c.name]));
  const rows = ms.filter(m => m.placed?.date === date).map(m => ({
    matchId: m.id, courtId: m.placed!.courtId, courtName: name.get(m.placed!.courtId) ?? '', start: m.placed!.start, end: m.placed!.start + m.duration,
    label: m.label, status: m.status, groupId: m.groupId, stageId: m.stageId, round: m.round,
  }));
  const ci = (r: DayRow) => idx.get(r.courtId) ?? 999;
  return rows.sort((a, b) => (by === 'court' ? ci(a) - ci(b) || a.start - b.start : a.start - b.start || ci(a) - ci(b)) || (a.matchId < b.matchId ? -1 : 1));
}

/** 배치된 경기가 있는 날짜 + 설정 날짜 */
export function scheduleDatesOf(ms: readonly SchedMatch[], cfg: ScheduleConfig): string[] {
  return [...new Set([...cfg.days.map(d => d.date), ...ms.filter(m => m.placed).map(m => m.placed!.date)])].sort();
}

export interface GridCell { courtId: string; matchIds: string[]; /** 앞 칸에서 이어지는 경기 */ continuing: string[] }
export interface GridRow { time: number; cells: GridCell[]; inBreak: boolean }

/**
 * 날짜 × 테이블 × 시간칸 표: 시간칸 = 그날 시작부터 기본 칸 길이 간격 + 경기 시작 시각(불규칙한 칸도 보이게).
 */
export function buildGrid(ms: readonly SchedMatch[], cfg: ScheduleConfig, date: string): GridRow[] {
  const day = cfg.days.find(d => d.date === date);
  const onDay = ms.filter(m => m.placed?.date === date);
  const times = new Set<number>(onDay.map(m => m.placed!.start));
  if (day) {
    const step = Math.max(5, cfg.defaultMinutes.individual);
    for (let t = day.start; t + Math.min(step, 5) <= day.end; t += step) {
      const br = day.breaks.find(b => t >= b.start && t < b.end);
      if (br) { times.add(br.start); t = br.end - step; continue; }
      times.add(t);
    }
    for (const b of day.breaks) times.add(b.end);
  }
  const sortedTimes = [...times].filter(t => !day || t < day.end || onDay.some(m => m.placed!.start === t)).sort((a, b) => a - b);
  return sortedTimes.map((time, i) => {
    const nextT = sortedTimes[i + 1] ?? time + 1;
    return {
      time,
      inBreak: !!day?.breaks.some(b => time >= b.start && time < b.end),
      cells: cfg.courts.map(c => ({
        courtId: c.id,
        matchIds: onDay.filter(m => m.placed!.courtId === c.id && m.placed!.start === time).map(m => m.id),
        continuing: onDay.filter(m => m.placed!.courtId === c.id && m.placed!.start < time && m.placed!.start + m.duration > time && nextT > time).map(m => m.id),
      })),
    };
  });
}

/** 테이블마다 지금 경기와 다음 경기 (심판·관전 '다음 경기') */
export function nextOnCourts(ms: readonly SchedMatch[], cfg: ScheduleConfig, now: number): Array<{ courtId: string; courtName: string; currentId: string | null; nextId: string | null; nextProjected: number | null; delay: number }> {
  const proj = projectDelays(ms, cfg, now);
  return proj.courts.map(c => ({
    courtId: c.courtId, courtName: c.courtName, currentId: c.currentMatchId,
    nextId: c.nextMatchId, nextProjected: c.nextMatchId ? proj.matches[c.nextMatchId]?.projected ?? null : null, delay: c.delay,
  }));
}

// ===================== 쓰기 =====================

/**
 * 바뀐 자리 → 다중 경로 쓰기 (경기 필드 + 일정표 schedule/{tid}). 한 번의 update로 보내 일정이 반만 바뀌지 않게 한다.
 * slotKeyOf: 그 경기의 기존 일정표 키(없으면 새 키). updatedAt: 클라이언트 쓰기 규칙(updatedAt 증가)용 값.
 */
export function scheduleWritePaths(
  tid: string,
  changes: readonly ScheduleChange[],
  ctx: { courtName: (courtId: string) => string; label: (matchId: string) => string; status: (matchId: string) => string; slotKeyOf: (matchId: string) => string; updatedAt?: (matchId: string) => number },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const c of changes) {
    const base = `matches/${tid}/${c.matchId}`;
    const key = ctx.slotKeyOf(c.matchId);
    // 자리가 실제로 바뀔 때만 일정 필드를 쓴다. from·to가 둘 다 null(고정만 바꾸기, 날짜+시각이 없는 경기)이면
    // 일부만 있는 값(테이블만, 시각만)을 지우지 않는다. 자리 비우기는 from이 있을 때만(to = null) 지운다.
    if (!samePlacement(c.from, c.to)) {
      const to = c.to;
      out[`${base}/scheduledDate`] = to ? to.date : null;
      out[`${base}/scheduledTime`] = to ? hhmm(to.start) : null;
      out[`${base}/courtId`] = to && to.courtId ? to.courtId : null;
      out[`${base}/courtName`] = to && to.courtId ? ctx.courtName(to.courtId) || null : null;
      out[`schedule/${tid}/${key}`] = to ? {
        matchId: c.matchId, courtId: to.courtId, courtName: to.courtId ? ctx.courtName(to.courtId) : '', scheduledDate: to.date,
        scheduledTime: hhmm(to.start), label: ctx.label(c.matchId), status: ctx.status(c.matchId) || 'pending',
      } : null;
    }
    if (c.pinned !== undefined) out[`${base}/schedulePinned`] = c.pinned ? true : null;
    if (ctx.updatedAt) out[`${base}/updatedAt`] = ctx.updatedAt(c.matchId);
  }
  return out;
}

/** 배정 결과 → 바뀐 자리 목록 (못 놓은 경기의 옛 자리는 비운다) */
export function planChanges(ms: readonly SchedMatch[], plan: Pick<PlanResult, 'assignments' | 'unscheduled'>): ScheduleChange[] {
  const byId = new Map(ms.map(m => [m.id, m]));
  const out: ScheduleChange[] = plan.assignments.map(a => {
    const m = byId.get(a.matchId);
    return { matchId: a.matchId, from: m?.placed ? { ...m.placed } : null, to: { date: a.date, start: a.start, courtId: a.courtId } };
  });
  for (const u of plan.unscheduled) {
    const m = byId.get(u.matchId);
    if (m?.placed) out.push({ matchId: m.id, from: { ...m.placed }, to: null });
  }
  return out.filter(c => !samePlacement(c.from, c.to));
}

/** 바뀐 자리 중 원래 자리가 있던 것 (덮어쓰기 확인용) */
export function movedExisting(changes: readonly ScheduleChange[]): ScheduleChange[] {
  return changes.filter(c => c.from && !samePlacement(c.from, c.to));
}

/** 서버·챗봇용 검증 문장 */
export function issueText(i: ScheduleIssue, label: (id: string) => string): string {
  const me = label(i.matchId);
  const other = i.otherMatchId ? label(i.otherMatchId) : '';
  switch (i.kind) {
    case 'participant_overlap': return `같은 시간 겹침: ${i.participantId}이(가) ${me}와(과) ${other}에 동시에 나갑니다.`;
    case 'court_overlap': return `테이블 겹침: ${me}와(과) ${other}이(가) 같은 테이블 같은 시간입니다.`;
    case 'rest': return `휴식 부족: ${i.participantId}이(가) ${other} 끝나고 ${Math.max(0, i.minutes ?? 0)}분 뒤 ${me}(최소 ${i.required}분).`;
    case 'predecessor': return `선행 경기 미완료: ${me}이(가) 선행 경기 ${other} 종료 후 ${Math.max(0, i.minutes ?? 0)}분에 시작합니다(최소 ${i.required}분).`;
    case 'predecessor_unplaced': return `선행 경기 ${other}이(가) 아직 배정되지 않았습니다(${me}).`;
    case 'stage_gap': return `단계 간격 부족: ${me}이(가) 원천 단계(${other}) 마지막 경기 종료 후 ${Math.max(0, i.minutes ?? 0)}분에 시작합니다(최소 ${i.required}분).`;
    case 'outside_day': return `일정 시간 밖: ${me} (${i.date}).`;
    case 'court_unavailable': return `그 시간에 쓰지 않는 테이블: ${me}.`;
    case 'in_break': return `휴식 시간과 겹침: ${me}.`;
    case 'simultaneous': return `동시 진행 경기와 시각이 다릅니다: ${me} / ${other}.`;
    case 'day_too_long': return `${i.date} 하루 진행이 ${i.minutes}분으로 최대 ${i.required}분을 넘습니다.`;
    case 'no_court': return `테이블이 정해지지 않았습니다: ${me}.`;
  }
}
