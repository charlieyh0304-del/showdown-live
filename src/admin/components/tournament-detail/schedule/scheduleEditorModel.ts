/**
 * 관리자 일정 편집 모델 (M1e). 화면(ScheduleTab · ScheduleGridEditor · ScheduleSettingsPanel)이 쓰는 순수 함수.
 * 배정·검증·지연 계산은 shared/rules/scheduleEngine.ts(서버 generate_schedule·챗봇과 같은 함수)에 있다.
 */
import type { Match, Team } from '@shared/types';
import type { TournamentLike } from '@shared/rules/competitionRules';
import { teamMemberMap } from '@shared/rules/scheduling';
import {
  breaksText, hhmm, invertChanges, parseBreaksText, placedScheduleDays, scheduleConfigOf, scheduleWritePaths, toSchedMatches,
  type ScheduleChange, type ScheduleConfig, type ScheduleIssue, type ScheduleReason, type SchedMatch, type StoredScheduleConfig,
} from '@shared/rules/scheduleEngine';
import { monotonicUpdatedAt, scheduleSlotKey } from '@shared/utils/dataWrites';

export interface DayDraft {
  date: string;
  start: string;
  end: string;
  /** '12:00-13:00 점심, 18:00-18:30' */
  breaks: string;
  /** 그날 쓰는 테이블 (비면 모두) */
  courtIds: string[];
}

export interface ConfigDraft {
  days: DayDraft[];
  individualMinutes: number;
  teamMinutes: number;
  bufferMinutes: number;
  featuredCourtId: string;
  finalsSimultaneous: boolean;
  finalsLast: boolean;
  keepGroupOnCourt: boolean;
  maxDayMinutes: number;
}

export function draftFromConfig(cfg: ScheduleConfig): ConfigDraft {
  return {
    days: cfg.days.map(d => ({ date: d.date, start: hhmm(d.start), end: hhmm(d.end), breaks: breaksText(d.breaks), courtIds: [...d.courtIds] })),
    individualMinutes: cfg.defaultMinutes.individual,
    teamMinutes: cfg.defaultMinutes.team,
    bufferMinutes: cfg.bufferMinutes,
    featuredCourtId: cfg.featuredCourtId,
    finalsSimultaneous: cfg.finalsSimultaneous,
    finalsLast: cfg.finalsLast,
    keepGroupOnCourt: cfg.keepGroupOnCourt,
    maxDayMinutes: cfg.maxDayMinutes,
  };
}

/** 화면 초안 → 저장 모양 (테이블별 가용 시간 courtWindows는 저장된 값을 그대로 둔다) */
export function storedFromDraft(d: ConfigDraft, prev?: StoredScheduleConfig | null): StoredScheduleConfig {
  const prevDays = new Map((prev?.days ?? []).map(x => [x.date, x]));
  return {
    ...(prev ?? {}),
    days: d.days.filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x.date)).map(x => ({
      date: x.date, start: x.start, end: x.end,
      breaks: parseBreaksText(x.breaks).map(b => ({ start: hhmm(b.start), end: hhmm(b.end), ...(b.label ? { label: b.label } : {}) })),
      courtIds: [...x.courtIds],
      courtWindows: prevDays.get(x.date)?.courtWindows ?? {},
    })),
    defaultMinutes: { individual: d.individualMinutes, team: d.teamMinutes },
    bufferMinutes: d.bufferMinutes,
    featuredCourtId: d.featuredCourtId,
    finalsSimultaneous: d.finalsSimultaneous,
    finalsLast: d.finalsLast,
    keepGroupOnCourt: d.keepGroupOnCourt,
    maxDayMinutes: d.maxDayMinutes,
  };
}

export type DraftIssue = { day: number; code: 'date' | 'time' | 'order' | 'breaks' | 'duplicate' };

/** 초안 검사: 날짜 형식, 시각 형식, 마감 > 시작, 휴식 형식, 같은 날짜 두 번 */
export function draftIssues(d: ConfigDraft): DraftIssue[] {
  const out: DraftIssue[] = [];
  const seen = new Set<string>();
  d.days.forEach((x, i) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(x.date)) out.push({ day: i, code: 'date' });
    else if (seen.has(x.date)) out.push({ day: i, code: 'duplicate' });
    seen.add(x.date);
    if (!/^\d{1,2}:\d{2}$/.test(x.start) || !/^\d{1,2}:\d{2}$/.test(x.end)) out.push({ day: i, code: 'time' });
    else if (x.end <= x.start && x.end.padStart(5, '0') <= x.start.padStart(5, '0')) out.push({ day: i, code: 'order' });
    const parts = x.breaks.split(/[,;\n]/).map(s => s.trim()).filter(Boolean);
    if (parts.length !== parseBreaksText(x.breaks).length) out.push({ day: i, code: 'breaks' });
  });
  return out;
}

/**
 * 저장된 일정 설정이 없을 때: 이미 경기가 배정된 날짜도 초안에 넣는다 (그 경기들이 '일정 시간 밖'으로 잘못 보이지 않게).
 * 그날 시작·마감은 09:00~19:00, 경기가 그 밖에 있으면 경기 시각까지 넓힌다.
 */
export function withPlacedDates(d: ConfigDraft, matches: ReadonlyArray<Pick<Match, 'scheduledDate' | 'scheduledTime'>>): ConfigDraft {
  // 서버 configFromInput과 같은 함수 (shared/rules/scheduleEngine placedScheduleDays)
  const extra: DayDraft[] = placedScheduleDays(matches, new Set(d.days.map(x => x.date))).map(x => ({ ...x, breaks: '', courtIds: [] }));
  if (extra.length === 0) return d;
  return { ...d, days: [...d.days, ...extra].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)) };
}

/** 다음 날짜 하나 더 (마지막 날짜 + 1일, 시각·테이블은 마지막 날과 같게) */
export function addDraftDay(d: ConfigDraft, fallbackDate: string): ConfigDraft {
  const last = d.days[d.days.length - 1];
  const date = last && /^\d{4}-\d{2}-\d{2}$/.test(last.date)
    ? new Date(Date.UTC(+last.date.slice(0, 4), +last.date.slice(5, 7) - 1, +last.date.slice(8, 10) + 1)).toISOString().slice(0, 10)
    : fallbackDate;
  return { ...d, days: [...d.days, { date, start: last?.start ?? '09:00', end: last?.end ?? '19:00', breaks: last?.breaks ?? '', courtIds: [...(last?.courtIds ?? [])] }] };
}

export interface EngineView { cfg: ScheduleConfig; ms: SchedMatch[] }

/** 화면 데이터 → 엔진 설정·경기 */
export function engineView(
  tournament: TournamentLike & { scheduleConfig?: unknown },
  matches: readonly Match[],
  courts: ReadonlyArray<{ id: string; name: string }>,
  teams: ReadonlyArray<Pick<Team, 'id' | 'memberIds' | 'roster'>>,
  stored: StoredScheduleConfig | null,
  restOverride: number | null,
  fallbackDate: string,
): EngineView {
  const cfg = scheduleConfigOf(tournament as Record<string, unknown>, courts, { ...(stored ? { stored } : {}), restOverride, fallbackDate });
  const members = teamMemberMap(teams as Array<{ id: string; memberIds?: unknown; roster?: unknown }>);
  const ms = toSchedMatches(matches as unknown as Array<Record<string, unknown> & { id: string }>, tournament, cfg, members);
  return { cfg, ms };
}

/** 바뀐 자리 → 루트 다중 경로 쓰기 (경기 필드 + 일정표, updatedAt은 저장된 값보다 크게: DB 규칙) */
export function changesToPaths(
  tid: string,
  changes: readonly ScheduleChange[],
  matches: readonly Match[],
  courts: ReadonlyArray<{ id: string; name: string }>,
  slots: ReadonlyArray<{ id: string; matchId: string }>,
  ms: readonly SchedMatch[],
  now: number,
): Record<string, unknown> {
  const byId = new Map(matches.map(m => [m.id, m]));
  const slotKey = new Map<string, string>();
  for (const s of slots) if (!slotKey.has(s.matchId)) slotKey.set(s.matchId, s.id);
  const label = new Map(ms.map(m => [m.id, m.label]));
  return scheduleWritePaths(tid, changes, {
    courtName: id => courts.find(c => c.id === id)?.name ?? '',
    label: id => label.get(id) ?? '',
    status: id => byId.get(id)?.status ?? 'pending',
    slotKeyOf: id => slotKey.get(id) ?? scheduleSlotKey(id),
    updatedAt: id => monotonicUpdatedAt(now, byId.get(id)?.updatedAt),
  });
}

// ===== 되돌리기 =====

export interface UndoEntry {
  /** 화면에 보이는 설명 ('김 vs 이 옮기기') */
  label: string;
  changes: ScheduleChange[];
  /** 고정을 바꾼 경기의 이전 값 */
  prevPinned: Record<string, boolean>;
}

export const UNDO_LIMIT = 20;

export function pushUndo(stack: readonly UndoEntry[], entry: UndoEntry): UndoEntry[] {
  return [...stack, entry].slice(-UNDO_LIMIT);
}

/** 마지막 변경을 되돌리는 변경 */
export function undoChanges(entry: UndoEntry): ScheduleChange[] {
  return invertChanges(entry.changes, new Map(Object.entries(entry.prevPinned)));
}

export function prevPinnedOf(ms: readonly SchedMatch[], changes: readonly ScheduleChange[]): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const c of changes) if (c.pinned !== undefined) out[c.matchId] = !!ms.find(m => m.id === c.matchId)?.pinned;
  return out;
}

// ===== 문장 (i18n 키 + 값) =====

export type I18nText = { key: string; params: Record<string, string | number> };

export function issueI18n(i: ScheduleIssue, labelOf: (id: string) => string, courtName: (id: string) => string): I18nText {
  return {
    key: `admin.scheduleEngine.issue.${i.kind}`,
    params: {
      match: labelOf(i.matchId), other: i.otherMatchId ? labelOf(i.otherMatchId) : '', who: i.participantId ?? '',
      minutes: Math.max(0, i.minutes ?? 0), required: i.required ?? 0, date: i.date ?? '', court: i.courtId ? courtName(i.courtId) : '',
    },
  };
}

export function reasonI18n(r: ScheduleReason): I18nText {
  const params: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(r)) if (k !== 'code' && (typeof v === 'string' || typeof v === 'number')) params[k] = v;
  return { key: `admin.scheduleEngine.reason.${r.code}`, params };
}

/** 경기 줄임 이름: 조·라운드 + 선수 (화면 읽기 '1번 테이블 10:00 A조 1경기 김OO 대 이OO') */
export function matchShortLabel(m: Pick<SchedMatch, 'label'>, groupName: string, roundText: string, vsWord: string): string {
  return [groupName, roundText, m.label.replace(/ vs /g, ` ${vsWord} `)].filter(Boolean).join(' ');
}
