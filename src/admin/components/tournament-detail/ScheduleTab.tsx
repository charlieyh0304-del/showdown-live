import { useState, useMemo, useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { calculateMatchCount, countPlayableMatches } from '@shared/utils/tournament';
import { showWarning } from '@shared/utils/toast';
import { showConfirm } from '@shared/utils/confirm';
import { CLEARED_SCHEDULE_FIELDS, buildManualScheduleUpdate, combineWriteResults, monotonicUpdatedAt, notifyWriteOutcome, scheduleSlotKey, type WriteResult } from '@shared/utils/dataWrites';
import type { Match, MatchStatus, MatchUpdate, ScheduleSlot, Team, Tournament } from '@shared/types';
import { resolveCompetitionRules, type TournamentLike } from '@shared/rules/competitionRules';
import { teamMemberMap } from '@shared/rules/scheduling';
import {
  checkChanges, generateNotBefore, localAbs, localDateTime, movedExisting, placedScheduleDays, planBulkShift, planChanges, planSchedule, validateSchedule,
  type ScheduleChange, type ScheduleReason, type StoredScheduleConfig,
} from '@shared/rules/scheduleEngine';
import { findDivision, hasDivisionNodes, matchDivisionName, matchesOfDivision } from '@shared/rules/divisions';
import { firstSameTimeConflict, manualScheduleIssues } from '@shared/rules/adminOps';
import { flowGroupLabel } from '@shared/utils/flowText';
import ScheduleSettingsPanel from './schedule/ScheduleSettingsPanel';
import ScheduleGridEditor from './schedule/ScheduleGridEditor';
import {
  changesToPaths, draftFromConfig, draftIssues, engineView, issueI18n, prevPinnedOf, pushUndo, reasonI18n, storedFromDraft, undoChanges,
  withPlacedDates, type ConfigDraft, type UndoEntry,
} from './schedule/scheduleEditorModel';

// Firebase can return arrays as objects with numeric keys; ensure we always get an array
function toArray<T>(val: T[] | Record<string, T> | undefined | null): T[] {
  if (!val) return [];
  if (Array.isArray(val)) return val;
  if (typeof val === 'object') return Object.values(val);
  return [];
}

const STATUS_LABEL_KEYS: Record<MatchStatus, string> = {
  pending: 'common.matchStatus.pending',
  in_progress: 'common.matchStatus.inProgress',
  completed: 'common.matchStatus.completed',
};

const STATUS_ICONS: Record<MatchStatus, string> = {
  pending: '⏳',
  in_progress: '▶',
  completed: '✓',
};

const STATUS_COLORS: Record<MatchStatus, string> = {
  pending: 'bg-gray-600 text-white',
  in_progress: 'bg-orange-500 text-black',
  completed: 'bg-green-600 text-white',
};

const KE = 'admin.scheduleEngine';

export interface ScheduleTabProps {
  /** 대회 규칙(단계별 최소 휴식·칸 길이)과 예상 경기 수 계산, 저장된 일정 설정(scheduleConfig)에 쓴다 */
  tournament: Pick<Tournament, 'stages' | 'qualifyingConfig' | 'finalsConfig' | 'rankingMatchConfig'> & TournamentLike & { id?: string; scheduleConfig?: StoredScheduleConfig; date?: string };
  matches: Match[];
  courts: { id: string; name: string }[];
  referees: { id: string; name: string }[];
  schedule: ScheduleSlot[];
  /** keepMatchIds: 새 슬롯에 없어도 기존 슬롯을 유지할 경기 ID */
  setScheduleBulk: (slots: Omit<ScheduleSlot, 'id'>[], keepMatchIds?: Iterable<string>) => Promise<void>;
  updateMatch: (matchId: string, data: MatchUpdate) => Promise<WriteResult>;
  updateMatchesBulk: (updates: Array<{ matchId: string; data: MatchUpdate }>) => Promise<void>;
  updateScheduleSlot: (slot: Omit<ScheduleSlot, 'id'>) => Promise<void>;
  participantCount: number;
  /** 팀 명단: 개인 부와 단체 부에 함께 나가는 선수를 한 사람으로 보고 휴식·겹침을 검사한다 (M1d) */
  teams?: ReadonlyArray<Pick<Team, 'id' | 'memberIds' | 'roster'>>;
  /** 부가 있는 대회에서 고른 부 (배정·보기 범위를 '이 부만'으로 좁힐 수 있다) */
  divisionId?: string | null;
  /** 대회 ID (일정 쓰기 경로) */
  tournamentId: string;
  /** 루트 다중 경로 쓰기 (경기 필드 + 일정표를 한 번에, M1e). 성공하면 true */
  writePaths: (updates: Record<string, unknown>) => Promise<boolean>;
  /** 일정 설정 저장 (tournaments/{tid}/scheduleConfig) */
  saveScheduleConfig?: (cfg: StoredScheduleConfig) => Promise<unknown>;
}

export default function ScheduleTab({ tournament, matches: allMatches, courts: allCourts, referees, schedule: allSchedule, setScheduleBulk, updateMatch, participantCount, teams = [], divisionId = null, tournamentId, writePaths, saveScheduleConfig }: ScheduleTabProps) {
  const { t } = useTranslation();
  // 부(M1d): 코트·일정은 모든 부가 함께 쓴다. 범위 '이 부만'이면 그 부의 경기만 보고 배정하며, 다른 부의 일정은 고정 점유(코트·선수)로 남긴다.
  const multi = !!divisionId && hasDivisionNodes(tournament);
  const division = multi ? findDivision(tournament, divisionId) : null;
  const [range, setRange] = useState<'all' | 'division'>('all');
  const divisionOnly = multi && range === 'division' && !!division;
  const matches = useMemo(() => (divisionOnly ? matchesOfDivision(tournament, allMatches, divisionId!) : allMatches), [divisionOnly, tournament, allMatches, divisionId]);
  const scopeIds = useMemo(() => new Set(matches.map(m => m.id)), [matches]);
  const otherMatchIds = useMemo(() => allMatches.filter(m => !scopeIds.has(m.id)).map(m => m.id), [allMatches, scopeIds]);
  const members = useMemo(() => teamMemberMap(teams as Array<{ id: string; memberIds?: unknown; roster?: unknown }>), [teams]);
  // 일괄 이동·코트 이동 고르기: 경기·일정에서 쓰는 테이블 (아직 배정 전이면 전체)
  const courts = useMemo(() => {
    const usedCourtIds = new Set<string>();
    for (const m of allMatches) { if (m.courtId) usedCourtIds.add(m.courtId); }
    for (const s of allSchedule) { if (s.courtId) usedCourtIds.add(s.courtId); }
    if (usedCourtIds.size === 0) return allCourts;
    return allCourts.filter(c => usedCourtIds.has(c.id));
  }, [allCourts, allMatches, allSchedule]);

  // ===== 일정 설정 (M1e): 날짜·시작·마감·휴식·테이블·기본 칸 길이 =====
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  const todayLocal = localDateTime(nowMs).date;
  const savedConfig = tournament.scheduleConfig ?? null;
  const initialDraft = useMemo(
    () => {
      if (savedConfig?.days?.length) return draftFromConfig(engineView(tournament, [], allCourts, [], savedConfig, null, todayLocal).cfg);
      // 저장된 날짜가 없으면: 대회 날짜(없으면, 배정된 경기도 없을 때만 오늘) + 배정된 경기의 날짜 (서버 configFromInput과 같은 규칙)
      const anyPlaced = placedScheduleDays(allMatches, new Set()).length > 0;
      return withPlacedDates(draftFromConfig(engineView(tournament, [], allCourts, [], savedConfig, null, anyPlaced ? '' : todayLocal).cfg), allMatches);
    },
    // 저장된 설정이 바뀌면(다른 관리자·챗봇) 초안을 다시 만든다
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(savedConfig), allCourts.length, savedConfig?.days?.length ? 0 : allMatches.length],
  );
  const [draftState, setDraft] = useState<{ base: ConfigDraft; draft: ConfigDraft }>({ base: initialDraft, draft: initialDraft });
  const draft = draftState.base === initialDraft ? draftState.draft : initialDraft;
  const updateDraft = (next: ConfigDraft) => setDraft({ base: initialDraft, draft: next });
  const [savingConfig, setSavingConfig] = useState(false);
  const interval = draft.individualMinutes;
  /** 이번 배정에만 쓰는 최소 휴식(분). '' = 대회 규칙(단계별 schedule.minRestMinutes) */
  const [restOverride, setRestOverride] = useState<string>('');
  const rulesRest = resolveCompetitionRules(tournament).schedule.minRestMinutes;
  const stored = useMemo(() => storedFromDraft(draft, savedConfig), [draft, savedConfig]);
  // 엔진 보기: 모든 부의 경기(같은 사람·같은 테이블은 부를 넘어 하나), 모든 테이블
  const view = useMemo(() => engineView(tournament, allMatches, allCourts, teams, stored, restOverride === '' ? null : Number(restOverride), todayLocal), [tournament, allMatches, allCourts, teams, stored, restOverride, todayLocal]);
  const issues = useMemo(() => validateSchedule(view.ms, view.cfg), [view]);
  const nowAbs = localAbs(nowMs, view.cfg.timeZone);
  const [generating, setGenerating] = useState(false);
  const [onlyUnassigned, setOnlyUnassigned] = useState(false);
  const [lastPlan, setLastPlan] = useState<{ explanations: Record<string, ScheduleReason[]>; unscheduled: Array<{ matchId: string; label: string; reason: ScheduleReason }>; count: number } | null>(null);
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [shiftMinutes, setShiftMinutes] = useState(30);
  const [shiftCourtId, setShiftCourtId] = useState('');
  const [shiftDate, setShiftDate] = useState('');
  const [shiftAfter, setShiftAfter] = useState('');
  const [moveFromCourt, setMoveFromCourt] = useState('');
  const [moveToCourt, setMoveToCourt] = useState('');

  const groupName = useCallback((m: { groupId: string }) => (m.groupId ? flowGroupLabel(tournament, m.groupId, t) ?? t(`${KE}.groupName`, { group: m.groupId }) : ''), [tournament, t]);
  const roundLabels = useMemo(() => new Map(allMatches.map(m => [m.id, m.roundLabel ?? ''])), [allMatches]);
  const roundText = useCallback((m: { id: string; round: number; groupId: string }) => roundLabels.get(m.id) || (m.groupId && m.round ? t(`${KE}.roundName`, { round: m.round }) : ''), [roundLabels, t]);

  /** 바뀐 자리 쓰기 (경기 필드 + 일정표 한 번에) + 되돌리기 기록 */
  const applyChanges = useCallback(async (changes: ScheduleChange[], label: string, extra: Record<string, unknown> = {}): Promise<boolean> => {
    if (changes.length === 0 && Object.keys(extra).length === 0) return true;
    const paths = { ...changesToPaths(tournamentId, changes, allMatches, allCourts, allSchedule, view.ms, Date.now()), ...extra };
    const ok = await writePaths(paths);
    if (ok && changes.length > 0) setUndoStack(s => pushUndo(s, { label, changes, prevPinned: prevPinnedOf(view.ms, changes) }));
    return ok;
  }, [tournamentId, allMatches, allCourts, allSchedule, view.ms, writePaths]);

  const handleUndo = useCallback(async () => {
    const last = undoStack[undoStack.length - 1];
    if (!last) return;
    const ok = await writePaths(changesToPaths(tournamentId, undoChanges(last), allMatches, allCourts, allSchedule, view.ms, Date.now()));
    if (ok) setUndoStack(s => s.slice(0, -1));
    else showWarning(t(`${KE}.grid.saveFailed`));
  }, [undoStack, writePaths, tournamentId, allMatches, allCourts, allSchedule, view.ms, t]);

  const handleSaveConfig = useCallback(async () => {
    if (!saveScheduleConfig || draftIssues(draft).length > 0) return;
    setSavingConfig(true);
    try {
      await saveScheduleConfig(stored);
    } finally {
      setSavingConfig(false);
    }
  }, [saveScheduleConfig, draft, stored]);

  // Manual schedule editing state
  const [manualEdits, setManualEdits] = useState<Record<string, { scheduledDate: string; scheduledTime: string; courtId: string; courtName: string }>>({});
  const [savingMatchId, setSavingMatchId] = useState<string | null>(null);
  const [resettingSchedule, setResettingSchedule] = useState(false);
  const [scheduleConflict, setScheduleConflict] = useState('');

  // 경기 하나를 옮길 때의 문제: 같은 시각 선수 겹침(막는다), 휴식 부족·코트 겹침(확인 후 저장).
  // 판정은 shared/rules/adminOps manualScheduleIssues (챗봇 reschedule_match와 같은 함수). 저장 안 한 다른 경기 편집도 반영한다.
  const scheduleIssuesFor = useCallback((matchId: string, edit: { scheduledDate: string; scheduledTime: string; courtId: string }) => {
    // 모든 부의 경기로 본다: 한 선수가 여러 부에 나가면 같은 사람이다
    const effective = allMatches.map(m => {
      const e = manualEdits[m.id];
      return { ...(m as unknown as Record<string, unknown>), id: m.id, scheduledDate: e?.scheduledDate || m.scheduledDate || '', scheduledTime: e?.scheduledTime || m.scheduledTime || '', courtId: e?.courtId || m.courtId || '' };
    });
    return manualScheduleIssues(matchId, { date: edit.scheduledDate, time: edit.scheduledTime, courtId: edit.courtId }, effective, tournament, interval, members);
  }, [allMatches, manualEdits, tournament, interval, members]);

  const checkPlayerTimeConflict = useCallback((matchId: string, date: string, time: string, courtId = ''): string | null => {
    if (!date || !time) return null;
    const same = firstSameTimeConflict(scheduleIssuesFor(matchId, { scheduledDate: date, scheduledTime: time, courtId }));
    return same ? `${same.participantId}: ${date} ${time} ${same.label}` : null;
  }, [scheduleIssuesFor]);

  const getManualEdit = (match: Match) => {
    if (manualEdits[match.id]) return manualEdits[match.id];
    return {
      scheduledDate: match.scheduledDate || '',
      scheduledTime: match.scheduledTime || '',
      courtId: match.courtId || '',
      courtName: match.courtName || '',
    };
  };

  const setManualEdit = (matchId: string, field: string, value: string) => {
    setManualEdits(prev => {
      const current = prev[matchId] || {
        scheduledDate: matches.find(m => m.id === matchId)?.scheduledDate || '',
        scheduledTime: matches.find(m => m.id === matchId)?.scheduledTime || '',
        courtId: matches.find(m => m.id === matchId)?.courtId || '',
        courtName: matches.find(m => m.id === matchId)?.courtName || '',
      };
      if (field === 'courtId') {
        const court = allCourts.find(c => c.id === value);
        return { ...prev, [matchId]: { ...current, courtId: value, courtName: court?.name || '' } };
      }
      return { ...prev, [matchId]: { ...current, [field]: value } };
    });
  };

  const handleSaveManualEdit = useCallback(async (matchId: string) => {
    const edit = manualEdits[matchId];
    if (!edit) return;
    // Check for player time conflict
    const conflict = checkPlayerTimeConflict(matchId, edit.scheduledDate, edit.scheduledTime, edit.courtId);
    if (conflict) {
      setScheduleConflict(conflict);
      setTimeout(() => setScheduleConflict(''), 5000);
      return;
    }
    // 휴식 부족(대회 규칙 최소 휴식)·코트 겹침은 알리고 확인을 받는다 (챗봇 reschedule_match 미리보기와 같은 판정)
    const warnings = scheduleIssuesFor(matchId, edit).filter(i => i.kind === 'rest' || i.kind === 'court_busy');
    if (warnings.length > 0) {
      const lines = warnings.map(i => i.kind === 'rest'
        ? t('admin.tournamentDetail.scheduleTab.restWarning', { name: i.participantId, match: i.label, rest: Math.max(0, i.restMinutes), min: i.minRest })
        : t('admin.tournamentDetail.scheduleTab.courtBusyWarning', { match: i.label }));
      if (!await showConfirm({ message: [...lines, t('admin.tournamentDetail.scheduleTab.saveAnyway')].join('\n') })) return;
    }
    setScheduleConflict('');
    setSavingMatchId(matchId);
    try {
      // 경기 필드 + 일정표를 한 번에 (비운 필드는 null로 지운다)
      const data = buildManualScheduleUpdate(edit);
      const m = view.ms.find(x => x.id === matchId);
      let ok: boolean;
      if (data.scheduledDate && data.scheduledTime) {
        // 날짜 + 시각이 모두 있으면 일정 엔진 쓰기 (되돌리기 기록 포함)
        const to = { date: data.scheduledDate, start: Number(data.scheduledTime.split(':')[0]) * 60 + Number(data.scheduledTime.split(':')[1]), courtId: data.courtId || '' };
        ok = await applyChanges([{ matchId, from: m?.placed ?? null, to }], t(`${KE}.grid.moveLabel`, { match: m?.label ?? matchId, date: data.scheduledDate, time: data.scheduledTime, court: data.courtName ?? '' }));
      } else {
        // 일부만(날짜만·테이블만·시각만): 필드마다 따로 쓴다 (비운 필드만 지우고 나머지는 둔다, 일정표 슬롯은 합친 값으로)
        const base = `matches/${tournamentId}/${matchId}`;
        const match = allMatches.find(x => x.id === matchId);
        const slot = allSchedule.find(s => s.matchId === matchId);
        const paths: Record<string, unknown> = { [`${base}/updatedAt`]: monotonicUpdatedAt(Date.now(), match?.updatedAt) };
        for (const [k, v] of Object.entries(data)) paths[`${base}/${k}`] = v ?? null;
        paths[`schedule/${tournamentId}/${slot?.id ?? scheduleSlotKey(matchId)}`] = {
          matchId,
          courtId: edit.courtId || slot?.courtId || '',
          courtName: edit.courtName || slot?.courtName || '',
          scheduledTime: edit.scheduledTime || slot?.scheduledTime || '',
          scheduledDate: edit.scheduledDate || slot?.scheduledDate || '',
          label: slot?.label || m?.label || '',
          status: slot?.status || match?.status || 'pending',
        };
        ok = await writePaths(paths);
      }
      // 실패 시 편집 내용을 유지해 다시 저장할 수 있게 한다
      if (notifyWriteOutcome(ok ? 'written' : 'failed', t) !== 'failed') {
        setManualEdits(prev => { const next = { ...prev }; delete next[matchId]; return next; });
      }
    } finally {
      setSavingMatchId(null);
    }
  }, [manualEdits, checkPlayerTimeConflict, scheduleIssuesFor, t, view.ms, applyChanges, tournamentId, allMatches, allSchedule, writePaths]);

  const handleResetSchedule = useCallback(async () => {
    if (!await showConfirm({ message: t('admin.tournamentDetail.scheduleTab.resetConfirm'), destructive: true })) return;
    setResettingSchedule(true);
    try {
      const results: WriteResult[] = [];
      for (const match of matches) {
        if (match.scheduledDate || match.scheduledTime) {
          // null = Firebase에서 필드 삭제 (undefined는 무시되어 값이 남는다)
          results.push(await updateMatch(match.id, CLEARED_SCHEDULE_FIELDS));
        }
      }
      // 범위가 '이 부만'이면 다른 부의 일정 슬롯은 남긴다
      await setScheduleBulk([], divisionOnly ? otherMatchIds : undefined);
      setManualEdits({});
      setUndoStack([]);
      notifyWriteOutcome(combineWriteResults(results), t);
    } finally {
      setResettingSchedule(false);
    }
  }, [matches, updateMatch, setScheduleBulk, t, divisionOnly, otherMatchIds]);

  const sortedMatches = useMemo(() => {
    return [...matches].sort((a, b) => {
      const dateA = a.scheduledDate || '';
      const dateB = b.scheduledDate || '';
      if (dateA !== dateB) return dateA.localeCompare(dateB);
      const timeA = a.scheduledTime || '';
      const timeB = b.scheduledTime || '';
      if (timeA !== timeB) return timeA.localeCompare(timeB);
      return (a.round || 0) - (b.round || 0);
    });
  }, [matches]);

  // 설정 기반 예상 경기 수 계산
  const expectedMatchCount = useMemo(() => {
    const stages = toArray(tournament.stages) as { type?: string }[];
    const hasGroupStage = stages.some(s => s.type === 'qualifying');
    const hasFinalsStage = stages.some(s => s.type === 'finals');
    const groupCount = tournament.qualifyingConfig?.groupCount || 1;
    const advanceCount = tournament.finalsConfig?.advanceCount || 0;
    const rankingMatch = tournament.rankingMatchConfig || {
      enabled: false, thirdPlace: false, fifthToEighth: false,
      fifthToEighthFormat: 'simple' as const, classificationGroups: false, classificationGroupSize: 4,
    };
    const finalsStartRound = tournament.finalsConfig?.startingRound;
    return calculateMatchCount(participantCount, hasGroupStage, groupCount, hasFinalsStage, advanceCount, rankingMatch, finalsStartRound);
  }, [tournament.stages, tournament.qualifyingConfig, tournament.finalsConfig, tournament.rankingMatchConfig, participantCount]);

  const labelOf = useCallback((id: string) => view.ms.find(m => m.id === id)?.label ?? id, [view.ms]);
  const courtNameOf = useCallback((id: string) => allCourts.find(c => c.id === id)?.name ?? id, [allCourts]);

  /**
   * 자동 배정 (일정 엔진 = 서버 generate_schedule·챗봇과 같은 shared/rules/scheduleEngine.ts):
   * 고정·시작한 경기는 그대로, 범위('이 부만')·미배정만으로 대상을 좁히고, 다른 경기의 자리는 고정 점유로 본다.
   * 지킬 조건(같은 테이블 한 경기, 같은 사람 겹침 금지, 종료→시작 휴식, 선행 경기·원천 단계, 휴식 시간·테이블 시간)은 어기지 않고,
   * 설정 날짜 안에 못 놓은 경기는 이유와 함께 알린다. 기존 자리를 옮기면 확인을 받는다.
   */
  const generateSchedule = useCallback(async () => {
    if (allCourts.length === 0 || matches.length === 0) return;
    if (draftIssues(draft).length > 0) { showWarning(t(`${KE}.settings.fixFirst`)); return; }

    // 경기 수 초과 검증
    // BYE(부전승) 경기는 치르지 않으므로 세지 않는다
    // 부가 있는 대회는 부마다 형식이 달라 대회 단위 예상 경기 수로 검사하지 않는다
    const maxAllowed = hasDivisionNodes(tournament) ? 0 : expectedMatchCount.total;
    const playableCount = countPlayableMatches(matches);
    if (maxAllowed > 0 && playableCount > maxAllowed) {
      showWarning(t('admin.tournamentDetail.scheduleTab.matchCountExceeded', {
        max: maxAllowed, current: playableCount,
      }));
      return;
    }

    const targetIds = new Set(view.ms.filter(m => scopeIds.has(m.id) && !m.started && !m.pinned && (!onlyUnassigned || !m.placed)).map(m => m.id));
    if (targetIds.size === 0) { showWarning(t(`${KE}.nothingToPlace`)); return; }
    // 대회 진행 중이면 지난 시각에 놓지 않는다 (서버 generate_schedule과 같은 generateNotBefore)
    const notBefore = generateNotBefore(view.cfg, localAbs(Date.now(), view.cfg.timeZone));
    const plan = planSchedule(view.ms, view.cfg, { targetIds, ...(notBefore !== undefined ? { notBefore } : {}) });
    const changes = planChanges(view.ms, plan);
    // 스케줄 덮어쓰기 확인 (이미 자리가 있는 경기를 옮길 때)
    const moved = movedExisting(changes);
    if (moved.length > 0) {
      const confirmed = await showConfirm({ message: t('admin.tournamentDetail.scheduleTab.overwriteConfirm', {
        count: moved.length,
        defaultValue: `이미 스케줄이 배정된 경기가 ${moved.length}건 있습니다.\n기존 스케줄을 덮어쓰시겠습니까?`,
      }) });
      if (!confirmed) return;
    }

    setGenerating(true);
    try {
      // 심판이 없는 경기에 차례로 심판 배정 (기존 동작)
      const extra: Record<string, unknown> = {};
      let refereeIndex = 0;
      for (const a of plan.assignments) {
        const match = allMatches.find(m => m.id === a.matchId);
        if (match && !match.refereeId && referees.length > 0) {
          const ref = referees[refereeIndex++ % referees.length];
          extra[`matches/${tournamentId}/${match.id}/refereeId`] = ref.id;
          extra[`matches/${tournamentId}/${match.id}/refereeName`] = ref.name;
        }
      }
      const ok = await applyChanges(changes, t(`${KE}.generateLabel`, { count: plan.assignments.length }), extra);
      notifyWriteOutcome(ok ? 'written' : 'failed', t);
      if (ok) setLastPlan({ explanations: plan.explanations, unscheduled: plan.unscheduled, count: plan.assignments.length });
    } finally {
      setGenerating(false);
    }
  }, [allCourts.length, matches, draft, tournament, expectedMatchCount.total, view, scopeIds, onlyUnassigned, t, allMatches, referees, tournamentId, applyChanges]);

  /** 일괄 이동: 날짜·테이블·시각 이후로 좁히고, 시작한 경기는 옮기지 않는다 (챗봇 shift_schedule과 같은 planBulkShift) */
  const handleBulkShift = useCallback(async () => {
    const after = /^\d{1,2}:\d{2}$/.test(shiftAfter) ? Number(shiftAfter.split(':')[0]) * 60 + Number(shiftAfter.split(':')[1]) : undefined;
    const r = planBulkShift(view.ms.filter(m => scopeIds.has(m.id)), { minutes: shiftMinutes, ...(shiftDate ? { date: shiftDate } : {}), ...(shiftCourtId ? { courtId: shiftCourtId } : {}), ...(after !== undefined ? { fromTime: after } : {}) });
    if (r.changes.length === 0) { showWarning(t('admin.tournamentDetail.scheduleTab.noMatchesToMove')); return; }
    const c = checkChanges(view.ms, view.cfg, r.changes);
    const issueLine = (i: Parameters<typeof issueI18n>[0]) => { const x = issueI18n(i, labelOf, courtNameOf); return t(x.key, x.params); };
    if (c.errors.length > 0) { showWarning([t(`${KE}.grid.blocked`), ...c.errors.slice(0, 5).map(issueLine)].join('\n')); return; }
    const lines = [
      t('admin.tournamentDetail.scheduleTab.shiftConfirm', { count: r.changes.length, minutes: shiftMinutes }),
      ...(r.skippedStarted ? [t(`${KE}.shiftSkippedStarted`, { count: r.skippedStarted })] : []),
      ...c.warnings.slice(0, 8).map(issueLine),
    ];
    if (!await showConfirm({ message: lines.join('\n') })) return;
    const ok = await applyChanges(r.changes, t(`${KE}.shiftLabel`, { count: r.changes.length, minutes: shiftMinutes }));
    notifyWriteOutcome(ok ? 'written' : 'failed', t, shiftMinutes > 0
      ? t('admin.tournamentDetail.scheduleTab.shiftCompleteForward', { count: r.changes.length, minutes: shiftMinutes })
      : t('admin.tournamentDetail.scheduleTab.shiftCompleteBackward', { count: r.changes.length, minutes: -shiftMinutes }));
  }, [view, scopeIds, shiftMinutes, shiftDate, shiftCourtId, shiftAfter, t, applyChanges, labelOf, courtNameOf]);

  const handleCourtMove = useCallback(async () => {
    const target = matches.filter(m => m.courtId === moveFromCourt);
    if (target.length === 0) { showWarning(t('admin.tournamentDetail.scheduleTab.noMatchesToMove')); return; }
    const toName = allCourts.find(c => c.id === moveToCourt)?.name || '';
    if (!await showConfirm({ message: t('admin.tournamentDetail.scheduleTab.courtMoveConfirm', { count: target.length, court: toName }) })) return;
    // 날짜 + 시각이 있는 경기는 일정 엔진 쓰기(되돌리기 포함), 나머지(테이블만 있는 경기·BYE·무효 경기·날짜 없는 옛 경기)는
    // 테이블 필드만 바꾼다 (챗봇 move_matches_to_court처럼 그 테이블의 모든 경기를 옮긴다)
    const placedById = new Map(view.ms.filter(m => m.placed).map(m => [m.id, m.placed!]));
    const changes: ScheduleChange[] = target.filter(m => placedById.has(m.id)).map(m => ({ matchId: m.id, from: placedById.get(m.id)!, to: { ...placedById.get(m.id)!, courtId: moveToCourt } }));
    const extra: Record<string, unknown> = {};
    const now = Date.now();
    for (const m of target) {
      if (placedById.has(m.id)) continue;
      extra[`matches/${tournamentId}/${m.id}/courtId`] = moveToCourt;
      extra[`matches/${tournamentId}/${m.id}/courtName`] = toName || null;
      extra[`matches/${tournamentId}/${m.id}/updatedAt`] = monotonicUpdatedAt(now, m.updatedAt);
      for (const s of allSchedule) if (s.matchId === m.id) { extra[`schedule/${tournamentId}/${s.id}/courtId`] = moveToCourt; extra[`schedule/${tournamentId}/${s.id}/courtName`] = toName; }
    }
    const ok = await applyChanges(changes, t('admin.tournamentDetail.scheduleTab.courtMoveComplete', { count: target.length }), extra);
    notifyWriteOutcome(ok ? 'written' : 'failed', t, t('admin.tournamentDetail.scheduleTab.courtMoveComplete', { count: target.length }));
    setMoveFromCourt(''); setMoveToCourt('');
  }, [matches, moveFromCourt, moveToCourt, allCourts, t, view.ms, applyChanges, tournamentId, allSchedule]);

  const scheduleDates = useMemo(() => [...new Set([...view.cfg.days.map(d => d.date), ...view.ms.filter(m => m.placed).map(m => m.placed!.date)])].sort(), [view]);

  return (
    <div className="space-y-6">
      <div className="card space-y-4">
        <h2 className="text-xl font-bold text-center">{t('admin.tournamentDetail.scheduleTab.title')}</h2>
        {multi && division && (
          <fieldset>
            <legend className="text-sm text-gray-300 mb-1">{t('admin.divisions.scheduleRange.legend')}</legend>
            <div className="flex flex-wrap gap-4">
              <label className="flex items-center gap-2">
                <input type="radio" name="schedule-division-range" value="all" checked={range === 'all'} onChange={() => setRange('all')} />
                {t('admin.divisions.scheduleRange.all')}
              </label>
              <label className="flex items-center gap-2">
                <input type="radio" name="schedule-division-range" value="division" checked={range === 'division'} onChange={() => setRange('division')} />
                {t('admin.divisions.scheduleRange.division', { name: division.name })}
              </label>
            </div>
            <p className="text-xs text-gray-400 mt-1">{t('admin.divisions.scheduleRange.hint')}</p>
          </fieldset>
        )}
        <ScheduleSettingsPanel draft={draft} onChange={updateDraft} courts={allCourts} fallbackDate={todayLocal}
          {...(saveScheduleConfig ? { onSave: handleSaveConfig } : {})} saving={savingConfig} />
        <div>
          <label htmlFor="rest-interval" className="block text-sm text-gray-300 mb-1">{t('admin.tournamentDetail.scheduleTab.restIntervalLabel')}</label>
          <select
            id="rest-interval"
            className="input"
            value={restOverride}
            onChange={e => setRestOverride(e.target.value)}
            aria-describedby="rest-interval-help"
          >
            <option value="">{t('admin.tournamentDetail.scheduleTab.restFromRules', { minutes: rulesRest })}</option>
            {[0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 70, 80, 90, 100, 110, 120, 150, 180, 210, 240].map(m => <option key={m} value={String(m)}>{m}</option>)}
          </select>
          <p id="rest-interval-help" className="text-xs text-gray-400 mt-1 max-w-xs">{t('admin.tournamentDetail.scheduleTab.restIntervalHelp')}</p>
        </div>

        <label className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer">
          <input
            type="checkbox"
            checked={onlyUnassigned}
            onChange={e => setOnlyUnassigned(e.target.checked)}
          />
          {t('admin.tournamentDetail.scheduleTab.onlyUnassigned')}
        </label>
        <p className="text-xs text-gray-400">{t(`${KE}.generateHelp`)}</p>
        <button
          className="btn btn-accent"
          onClick={generateSchedule}
          disabled={generating || allCourts.length === 0 || matches.length === 0}
        >
          {generating ? t('admin.tournamentDetail.scheduleTab.generating') : t('admin.tournamentDetail.scheduleTab.generateButton')}
        </button>
        {allCourts.length === 0 && <p className="text-gray-400 text-center">{t('admin.tournamentDetail.scheduleTab.noCourts')}</p>}
        {lastPlan && (
          <section aria-labelledby="schedule-plan-result" className="bg-gray-800 rounded-lg p-3 space-y-1" role="status" aria-live="polite">
            <h3 id="schedule-plan-result" className="font-bold">{t(`${KE}.result.title`, { count: lastPlan.count, unplaced: lastPlan.unscheduled.length })}</h3>
            {lastPlan.unscheduled.length > 0 && (
              <ul className="list-disc pl-5 text-sm text-yellow-200">
                {lastPlan.unscheduled.map(u => { const x = reasonI18n(u.reason); return <li key={u.matchId}>{u.label}: {t(x.key, x.params)}</li>; })}
              </ul>
            )}
            <p className="text-xs text-gray-400">{t(`${KE}.result.hint`)}</p>
          </section>
        )}
      </div>

      {/* 일괄 이동 / 코트 이동 */}
      <div className="card space-y-4">
        <h2 className="text-lg font-bold text-center">{t('admin.tournamentDetail.scheduleTab.scheduleAdjustTitle')}</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {/* 시간 일괄 이동 */}
          <div className="space-y-2 p-3 bg-gray-800 rounded-lg">
            <h3 className="text-sm font-bold text-gray-300">{t('admin.tournamentDetail.scheduleTab.timeShiftTitle')}</h3>
            <div className="grid grid-cols-2 gap-2 items-end">
              <div>
                <label htmlFor="shift-minutes" className="block text-xs text-gray-400 mb-1">{t('admin.tournamentDetail.scheduleTab.shiftMinutesLabel')}</label>
                <input id="shift-minutes" type="number" className="input w-full" value={shiftMinutes} onChange={e => setShiftMinutes(Number(e.target.value))} />
              </div>
              <div>
                <label htmlFor="shift-court" className="block text-xs text-gray-400 mb-1">{t('admin.tournamentDetail.scheduleTab.courtFilterLabel')}</label>
                <select id="shift-court" className="input w-full" value={shiftCourtId} onChange={e => setShiftCourtId(e.target.value)}>
                  <option value="">{t('admin.tournamentDetail.scheduleTab.allCourts')}</option>
                  {allCourts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <div>
                <label htmlFor="shift-date" className="block text-xs text-gray-400 mb-1">{t(`${KE}.shiftDate`)}</label>
                <select id="shift-date" className="input w-full" value={shiftDate} onChange={e => setShiftDate(e.target.value)}>
                  <option value="">{t(`${KE}.allDates`)}</option>
                  {scheduleDates.map(d => <option key={d} value={d}>{d}</option>)}
                </select>
              </div>
              <div>
                <label htmlFor="shift-after" className="block text-xs text-gray-400 mb-1">{t(`${KE}.shiftAfter`)}</label>
                <input id="shift-after" type="time" step={300} className="input w-full" value={shiftAfter} onChange={e => setShiftAfter(e.target.value)} />
              </div>
            </div>
            <button className="btn btn-secondary w-full text-sm" style={{ minHeight: '44px' }} onClick={() => { void handleBulkShift(); }} disabled={!shiftMinutes}>
              {shiftMinutes > 0
                ? t('admin.tournamentDetail.scheduleTab.shiftForward', { minutes: shiftMinutes })
                : t('admin.tournamentDetail.scheduleTab.shiftBackward', { minutes: -shiftMinutes })}
            </button>
          </div>

          {/* 코트 이동 */}
          <div className="space-y-2 p-3 bg-gray-800 rounded-lg">
            <h3 className="text-sm font-bold text-gray-300">{t('admin.tournamentDetail.scheduleTab.courtMoveTitle')}</h3>
            <div className="flex gap-2">
              <div className="flex-1">
                <label htmlFor="court-move-from" className="block text-xs text-gray-400 mb-1">{t('admin.tournamentDetail.scheduleTab.fromCourtLabel')}</label>
                <select id="court-move-from" className="input w-full" value={moveFromCourt} onChange={e => setMoveFromCourt(e.target.value)}>
                  <option value="">{t('admin.tournamentDetail.scheduleTab.selectOption')}</option>
                  {courts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <div className="flex-1">
                <label htmlFor="court-move-to" className="block text-xs text-gray-400 mb-1">{t('admin.tournamentDetail.scheduleTab.toCourtLabel')}</label>
                <select id="court-move-to" className="input w-full" value={moveToCourt} onChange={e => setMoveToCourt(e.target.value)}>
                  <option value="">{t('admin.tournamentDetail.scheduleTab.selectOption')}</option>
                  {allCourts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
            </div>
            <button className="btn btn-secondary w-full text-sm" style={{ minHeight: '44px' }}
              disabled={!moveFromCourt || !moveToCourt || moveFromCourt === moveToCourt}
              onClick={() => { void handleCourtMove(); }}
            >
              {t('admin.tournamentDetail.scheduleTab.courtMoveButton')}
            </button>
          </div>
        </div>
      </div>

      <ScheduleGridEditor
        cfg={view.cfg}
        ms={view.ms}
        issues={issues}
        now={nowAbs}
        explanations={lastPlan?.explanations}
        applyChanges={applyChanges}
        undoLabel={undoStack.length ? undoStack[undoStack.length - 1].label : null}
        onUndo={handleUndo}
        groupName={groupName}
        roundText={roundText}
      />

      {/* Manual schedule editing */}
      {matches.length > 0 && (
        <div className="card space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-3">
            <h2 className="text-xl font-bold text-center">{t('admin.tournamentDetail.scheduleTab.individualScheduleTitle')}</h2>
            <button
              className="btn bg-red-700 hover:bg-red-600 text-white"
              onClick={handleResetSchedule}
              disabled={resettingSchedule || matches.length === 0}
              aria-label={t('admin.tournamentDetail.scheduleTab.resetScheduleButton')}
            >
              {resettingSchedule ? t('admin.tournamentDetail.scheduleTab.resetting') : t('admin.tournamentDetail.scheduleTab.resetScheduleButton')}
            </button>
          </div>
          {scheduleConflict && (
            <div className="bg-red-900/50 border border-red-600 rounded-lg p-3 text-red-300 text-sm">
              {t('admin.tournamentDetail.scheduleTab.conflictWarning')}: {scheduleConflict}
            </div>
          )}
          <div className="space-y-3">
            {sortedMatches.map(match => {
              const edit = getManualEdit(match);
              const matchLabel = match.type === 'individual'
                ? `${match.player1Name ?? '?'} vs ${match.player2Name ?? '?'}`
                : `${match.team1Name ?? '?'} vs ${match.team2Name ?? '?'}`;
              const hasEdits = !!manualEdits[match.id];
              return (
                <div key={match.id} className="bg-gray-800 rounded-lg p-4 space-y-2">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-gray-400 text-xs">R{match.round}</span>
                      {matchDivisionName(tournament, match) && <span className="text-xs bg-indigo-900 px-2 py-0.5 rounded">{matchDivisionName(tournament, match)}</span>}
                      <span className="font-semibold text-sm">{matchLabel}</span>
                      <span className={`px-2 py-0.5 rounded text-xs font-bold ${STATUS_COLORS[match.status]}`}>
                        {STATUS_ICONS[match.status]} {t(STATUS_LABEL_KEYS[match.status])}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 text-xs text-gray-400">
                      {match.scheduledDate && <span>{match.scheduledDate}</span>}
                      {match.scheduledTime && <span>{match.scheduledTime}</span>}
                      {match.courtName && <span>/ {match.courtName}</span>}
                      {!match.scheduledDate && !match.scheduledTime && <span className="text-gray-400">{t('admin.tournamentDetail.scheduleTab.unassignedLabel')}</span>}
                    </div>
                  </div>
                  {match.status === 'completed' ? (
                    <p className="text-xs text-gray-500">{t('common.matchStatus.completed')} - {t('admin.tournamentDetail.scheduleTab.completedNoEdit')}</p>
                  ) : (
                  <div className="flex gap-3 flex-wrap items-end">
                    <div>
                      <label className="block text-xs text-gray-300 mb-1">{t('admin.tournamentDetail.scheduleTab.scheduleDateLabel')}</label>
                      {(() => {
                        const [y, mo, dy] = (edit.scheduledDate || '').split('-');
                        const curYear = new Date().getFullYear();
                        const setDate = (part: 'y' | 'm' | 'd', val: string) => {
                          const ny = part === 'y' ? val : (y || String(curYear));
                          const nm = part === 'm' ? val : (mo || '01');
                          const nd = part === 'd' ? val : (dy || '01');
                          setManualEdit(match.id, 'scheduledDate', `${ny}-${nm}-${nd}`);
                        };
                        return (
                          <div className="flex gap-1">
                            <select className="input text-sm" value={mo || ''} onChange={e => setDate('m', e.target.value)} aria-label={`${matchLabel} ${t('admin.tournamentDetail.scheduleTab.scheduleDateLabel')}`}>
                              <option value="">{t('common.date.month')}</option>
                              {Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0')).map(m => <option key={m} value={m}>{parseInt(m)}{t('common.date.monthUnit')}</option>)}
                            </select>
                            <select className="input text-sm" value={dy || ''} onChange={e => setDate('d', e.target.value)}>
                              <option value="">{t('common.date.day')}</option>
                              {Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, '0')).map(d => <option key={d} value={d}>{parseInt(d)}{t('common.date.dayUnit')}</option>)}
                            </select>
                          </div>
                        );
                      })()}
                    </div>
                    <div>
                      <label className="block text-xs text-gray-300 mb-1">{t('admin.tournamentDetail.scheduleTab.scheduleTimeLabel')}</label>
                      <div className="flex items-center gap-1">
                        <select
                          className="input text-sm"
                          value={(edit.scheduledTime || '09:00').split(':')[0]}
                          onChange={e => setManualEdit(match.id, 'scheduledTime', `${e.target.value}:${(edit.scheduledTime || '09:00').split(':')[1]}`)}
                          aria-label={`${matchLabel} ${t('admin.tournamentDetail.scheduleTab.scheduleTimeLabel')}`}
                        >
                          {[...Array(24)].map((_, i) => <option key={i} value={i.toString().padStart(2, '0')}>{i}:00</option>)}
                        </select>
                        <select
                          className="input text-sm"
                          value={(edit.scheduledTime || '09:00').split(':')[1]}
                          onChange={e => setManualEdit(match.id, 'scheduledTime', `${(edit.scheduledTime || '09:00').split(':')[0]}:${e.target.value}`)}
                          aria-label={`${matchLabel} ${t('admin.tournamentDetail.scheduleTab.scheduleTimeLabel')}`}
                        >
                          {[0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map(m => <option key={m} value={m.toString().padStart(2, '0')}>{m}</option>)}
                        </select>
                      </div>
                    </div>
                    <div>
                      <label className="block text-xs text-gray-300 mb-1">{t('admin.tournamentDetail.scheduleTab.courtLabel')}</label>
                      <select
                        className="input text-sm"
                        value={edit.courtId}
                        onChange={e => setManualEdit(match.id, 'courtId', e.target.value)}
                        aria-label={`${matchLabel} ${t('admin.tournamentDetail.scheduleTab.courtLabel')}`}
                      >
                        <option value="">{t('admin.tournamentDetail.bracketTab.refereeUnassigned')}</option>
                        {allCourts.map(c => (
                          <option key={c.id} value={c.id}>{c.name}</option>
                        ))}
                      </select>
                    </div>
                    <button
                      className="btn btn-accent text-sm px-4 py-2"
                      onClick={() => handleSaveManualEdit(match.id)}
                      disabled={!hasEdits || savingMatchId === match.id}
                      aria-label={`${matchLabel} ${t('common.save')}`}
                    >
                      {savingMatchId === match.id ? t('admin.tournamentDetail.scheduleTab.savingButton') : t('admin.tournamentDetail.scheduleTab.saveButton')}
                    </button>
                  </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
