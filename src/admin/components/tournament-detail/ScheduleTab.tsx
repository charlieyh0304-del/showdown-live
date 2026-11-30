import { useState, useMemo, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { calculateMatchCount, countPlayableMatches } from '@shared/utils/tournament';
import { showWarning } from '@shared/utils/toast';
import { showConfirm } from '@shared/utils/confirm';
import { CLEARED_SCHEDULE_FIELDS, buildManualScheduleUpdate, combineWriteResults, notifyWriteOutcome, scheduleKeepMatchIds, type WriteResult } from '@shared/utils/dataWrites';
import type { Match, MatchStatus, MatchUpdate, ScheduleSlot, Team, Tournament } from '@shared/types';
import { resolveCompetitionRules, type TournamentLike } from '@shared/rules/competitionRules';
import { allocateMatches, teamMemberMap, toAllocMatch, toFixedMatches } from '@shared/rules/scheduling';
import { findDivision, hasDivisionNodes, matchDivisionName, matchesOfDivision } from '@shared/rules/divisions';
import { firstSameTimeConflict, manualScheduleIssues } from '@shared/rules/adminOps';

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
  pending: '\u23F3',
  in_progress: '\u25B6',
  completed: '\u2713',
};

const STATUS_COLORS: Record<MatchStatus, string> = {
  pending: 'bg-gray-600 text-white',
  in_progress: 'bg-orange-500 text-black',
  completed: 'bg-green-600 text-white',
};

export interface ScheduleTabProps {
  /** 대회 규칙(단계별 최소 휴식)과 예상 경기 수 계산에 쓴다 */
  tournament: Pick<Tournament, 'stages' | 'qualifyingConfig' | 'finalsConfig' | 'rankingMatchConfig'> & TournamentLike;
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
}

export default function ScheduleTab({ tournament, matches: allMatches, courts: allCourts, referees, schedule: allSchedule, setScheduleBulk, updateMatch, updateMatchesBulk, updateScheduleSlot, participantCount, teams = [], divisionId = null }: ScheduleTabProps) {
  const { t } = useTranslation();
  // 부(M1d): 코트·일정은 모든 부가 함께 쓴다. 범위 '이 부만'이면 그 부의 경기만 보고 배정하며, 다른 부의 일정은 고정 점유(코트·선수)로 남긴다.
  const multi = !!divisionId && hasDivisionNodes(tournament);
  const division = multi ? findDivision(tournament, divisionId) : null;
  const [range, setRange] = useState<'all' | 'division'>('all');
  const divisionOnly = multi && range === 'division' && !!division;
  const matches = useMemo(() => (divisionOnly ? matchesOfDivision(tournament, allMatches, divisionId!) : allMatches), [divisionOnly, tournament, allMatches, divisionId]);
  const scopeIds = useMemo(() => new Set(matches.map(m => m.id)), [matches]);
  const schedule = useMemo(() => (divisionOnly ? allSchedule.filter(s => scopeIds.has(s.matchId)) : allSchedule), [divisionOnly, allSchedule, scopeIds]);
  const otherMatchIds = useMemo(() => allMatches.filter(m => !scopeIds.has(m.id)).map(m => m.id), [allMatches, scopeIds]);
  const members = useMemo(() => teamMemberMap(teams as Array<{ id: string; memberIds?: unknown; roster?: unknown }>), [teams]);
  // 대회에 배정된 경기장만 필터 (경기 또는 스케줄에서 사용된 courtId)
  const courts = useMemo(() => {
    const usedCourtIds = new Set<string>();
    for (const m of allMatches) { if (m.courtId) usedCourtIds.add(m.courtId); }
    for (const s of allSchedule) { if (s.courtId) usedCourtIds.add(s.courtId); }
    if (usedCourtIds.size === 0) return allCourts; // 아직 배정 전이면 전체 표시
    return allCourts.filter(c => usedCourtIds.has(c.id));
  }, [allCourts, allMatches, allSchedule]);
  const [startTime, setStartTime] = useState('09:00');
  const [interval, setInterval_] = useState(30);
  const [endTime, setEndTime] = useState('19:00');
  /** 이번 배정에만 쓰는 최소 휴식(분). '' = 대회 규칙(단계별 schedule.minRestMinutes) */
  const [restOverride, setRestOverride] = useState<string>('');
  const rulesRest = resolveCompetitionRules(tournament).schedule.minRestMinutes;
  const [nextDayStartTime, setNextDayStartTime] = useState('09:00');
  const [generating, setGenerating] = useState(false);
  const [scheduleDate, setScheduleDate] = useState(new Date().toISOString().split('T')[0]);
  const [onlyUnassigned, setOnlyUnassigned] = useState(false);
  const [breakStart, setBreakStart] = useState('');
  const [breakEnd, setBreakEnd] = useState('');
  const [shiftMinutes, setShiftMinutes] = useState(30);
  const [shiftCourtId, setShiftCourtId] = useState('');
  const [moveFromCourt, setMoveFromCourt] = useState('');
  const [moveToCourt, setMoveToCourt] = useState('');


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
        const court = courts.find(c => c.id === value);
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
      // 비운 필드는 null로 보내 Firebase에서 삭제한다
      const matchData = buildManualScheduleUpdate(edit);
      // 매치 + 스케줄 슬롯을 동시에 업데이트
      const match = matches.find(m => m.id === matchId);
      const existingSlot = schedule.find(s => s.matchId === matchId);
      const label = match?.type === 'individual'
        ? `${match.player1Name ?? ''} vs ${match.player2Name ?? ''}`
        : `${match?.team1Name ?? ''} vs ${match?.team2Name ?? ''}`;
      const [matchResult] = await Promise.all([
        updateMatch(matchId, matchData),
        updateScheduleSlot({
          matchId,
          courtId: edit.courtId || existingSlot?.courtId || '',
          courtName: edit.courtName || existingSlot?.courtName || '',
          scheduledTime: edit.scheduledTime || existingSlot?.scheduledTime || '',
          scheduledDate: edit.scheduledDate || existingSlot?.scheduledDate || '',
          label: existingSlot?.label || label,
          status: existingSlot?.status || match?.status || 'pending',
        }),
      ]);
      // 실패 시 편집 내용을 유지해 다시 저장할 수 있게 한다
      if (notifyWriteOutcome(combineWriteResults([matchResult]), t) !== 'failed') {
        setManualEdits(prev => { const next = { ...prev }; delete next[matchId]; return next; });
      }
    } finally {
      setSavingMatchId(null);
    }
  }, [manualEdits, matches, schedule, updateMatch, updateScheduleSlot, checkPlayerTimeConflict, scheduleIssuesFor, t]);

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

  const generateSchedule = useCallback(async () => {
    if (courts.length === 0 || matches.length === 0) return;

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

    // 스케줄 중복 검증 (이미 스케줄이 배정된 경기 존재 여부)
    if (!onlyUnassigned) {
      const alreadyScheduled = matches.filter(m => m.scheduledDate && (m.status === 'pending' || m.status === 'in_progress'));
      if (alreadyScheduled.length > 0) {
        const confirmed = await showConfirm({ message: t('admin.tournamentDetail.scheduleTab.overwriteConfirm', {
          count: alreadyScheduled.length,
          defaultValue: `이미 스케줄이 배정된 경기가 ${alreadyScheduled.length}건 있습니다.\n기존 스케줄을 덮어쓰시겠습니까?`,
        }) });
        if (!confirmed) return;
      }
    }

    setGenerating(true);
    try {
      const targetMatches = onlyUnassigned
        ? matches.filter(m => (m.status === 'pending' || m.status === 'in_progress') && !m.scheduledDate)
        : matches.filter(m => m.status === 'pending' || m.status === 'in_progress');
      const newSlots: Omit<ScheduleSlot, 'id'>[] = [];

      // 배정은 서버 generate_schedule과 같은 shared/rules/scheduling.ts를 쓴다:
      // 휴식 = 앞 경기 종료(시작 + 경기 시간) → 다음 경기 시작, 최소값 = 경기 스테이지의 대회 규칙(schedule.minRestMinutes) 또는 이번 지정값.
      // 단체전은 팀원 전원, 대진 경기는 원천 경기(sourceMatch1/2) 종료 + 휴식 이후.
      const toMin = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
      const asRaw = (m: Match) => m as unknown as Record<string, unknown> & { id: string };
      const targetIds = new Set(targetMatches.map(m => m.id));
      const allocation = allocateMatches(
        targetMatches.map(m => toAllocMatch(asRaw(m), tournament, restOverride === '' ? null : Number(restOverride), members)),
        courts.map(c => ({ id: c.id, name: c.name })),
        {
          dayStart: toMin(startTime),
          dayEnd: toMin(endTime),
          nextDayStartMin: toMin(nextDayStartTime),
          breakStart: breakStart ? toMin(breakStart) : -1,
          breakEnd: breakEnd ? toMin(breakEnd) : -1,
          matchDuration: interval,
          scheduleDates: [],
          effectiveStartDate: scheduleDate,
          // 한 부만 배정하면 다른 부가 이미 쓰는 코트 시간을 피한다
          respectFixedCourts: divisionOnly,
        },
        toFixedMatches(allMatches.map(asRaw), targetIds, members),
      );
      const byId = new Map(matches.map(m => [m.id, m]));

      let refereeIndex = 0;
      const batchUpdates: Array<{ matchId: string; data: Partial<Match> }> = [];
      for (const slot of allocation.slots) {
        const match = byId.get(slot.matchId);
        if (!match) continue;
        const label = match.type === 'individual'
          ? `${match.player1Name ?? ''} vs ${match.player2Name ?? ''}`
          : `${match.team1Name ?? ''} vs ${match.team2Name ?? ''}`;
        newSlots.push({
          matchId: match.id,
          courtId: slot.courtId,
          courtName: slot.courtName,
          scheduledTime: slot.scheduledTime,
          scheduledDate: slot.scheduledDate,
          label,
          status: match.status,
        });
        const matchUpdate: Partial<Match> = {
          scheduledTime: slot.scheduledTime,
          scheduledDate: slot.scheduledDate,
          courtId: slot.courtId,
          courtName: slot.courtName,
        };
        if (!match.refereeId && referees.length > 0) {
          const ref = referees[refereeIndex % referees.length];
          matchUpdate.refereeId = ref.id;
          matchUpdate.refereeName = ref.name;
          refereeIndex++;
        }
        batchUpdates.push({ matchId: match.id, data: matchUpdate });
      }

      // 배치 업데이트: 모든 매치를 한번에 저장
      await updateMatchesBulk(batchUpdates);

      // 슬롯은 matchId 기준으로 저장되므로 재생성해도 누적되지 않는다.
      // - 미배정만 배정: 기존 경기의 기존 슬롯은 모두 유지
      // - 전체 재배정: 이번에 다시 배정하지 않은 완료 경기의 슬롯만 유지
      await setScheduleBulk(newSlots, [...scheduleKeepMatchIds(matches, onlyUnassigned), ...(divisionOnly ? otherMatchIds : [])]);
    } finally {
      setGenerating(false);
    }
  }, [matches, courts, referees, tournament, startTime, interval, endTime, restOverride, nextDayStartTime, scheduleDate, onlyUnassigned, setScheduleBulk, updateMatchesBulk, expectedMatchCount.total, t, breakStart, breakEnd, allMatches, members, divisionOnly, otherMatchIds]);

  // Group schedule by date, then by time
  const dates = useMemo(() => {
    const dateSet = [...new Set(schedule.map(s => s.scheduledDate || ''))].sort();
    return dateSet;
  }, [schedule]);

  const hasMultipleDates = dates.length > 1 || (dates.length === 1 && dates[0] !== '');

  const timeSlotsByDate = useMemo(() => {
    return dates.map(date => {
      const dateSlots = schedule.filter(s => (s.scheduledDate || '') === date);
      const times = [...new Set(dateSlots.map(s => s.scheduledTime))].sort();
      const rows = times.map(time => ({
        time,
        slots: courts.map(court => dateSlots.find(s => s.scheduledTime === time && s.courtId === court.id) ?? null),
      }));
      return { date, rows };
    });
  }, [schedule, courts, dates]);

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
        <div className="flex gap-4 flex-wrap">
          <div>
            <label className="block text-sm text-gray-300 mb-1">{t('admin.tournamentDetail.scheduleTab.dateLabel')}</label>
            <div className="flex items-center gap-2">
              <select
                className="input"
                value={scheduleDate.split('-')[0] || ''}
                onChange={e => { const [, m, d] = scheduleDate.split('-'); setScheduleDate(`${e.target.value}-${m || '01'}-${d || '01'}`); }}
                aria-label={t('admin.tournamentDetail.scheduleTab.dateLabel')}
              >
                {[...Array(5)].map((_, i) => { const y = new Date().getFullYear() + i - 1; return <option key={y} value={y}>{y}</option>; })}
              </select>
              <select
                className="input"
                value={parseInt(scheduleDate.split('-')[1] || '1', 10).toString()}
                onChange={e => { const [y, , d] = scheduleDate.split('-'); setScheduleDate(`${y}-${e.target.value.padStart(2, '0')}-${d || '01'}`); }}
                aria-label={t('admin.tournamentDetail.scheduleTab.dateLabel')}
              >
                {[...Array(12)].map((_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
              </select>
              <select
                className="input"
                value={parseInt(scheduleDate.split('-')[2] || '1', 10).toString()}
                onChange={e => { const [y, m] = scheduleDate.split('-'); setScheduleDate(`${y}-${m}-${e.target.value.padStart(2, '0')}`); }}
                aria-label={t('admin.tournamentDetail.scheduleTab.dateLabel')}
              >
                {[...Array(31)].map((_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
              </select>
              <button type="button" className="btn px-3 py-2 text-sm" onClick={() => setScheduleDate(new Date().toISOString().split('T')[0])} aria-label={t('admin.tournamentDetail.scheduleTab.todayButton')}>{t('admin.tournamentDetail.scheduleTab.todayButton')}</button>
            </div>
          </div>
          <div>
            <label htmlFor="start-time" className="block text-sm text-gray-300 mb-1">{t('admin.tournamentDetail.scheduleTab.startTimeLabel')}</label>
            <div className="flex items-center gap-1">
              <select
                className="input"
                value={startTime.split(':')[0]}
                onChange={e => setStartTime(`${e.target.value}:${startTime.split(':')[1]}`)}
                aria-label={t('admin.tournamentDetail.scheduleTab.startTimeLabel')}
              >
                {[...Array(24)].map((_, i) => <option key={i} value={i.toString().padStart(2, '0')}>{i}:00</option>)}
              </select>
              <select
                className="input"
                value={startTime.split(':')[1]}
                onChange={e => setStartTime(`${startTime.split(':')[0]}:${e.target.value}`)}
                aria-label={t('admin.tournamentDetail.scheduleTab.startTimeLabel')}
              >
                {[0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map(m => <option key={m} value={m.toString().padStart(2, '0')}>{m}</option>)}
              </select>
            </div>
          </div>
          <div>
            <label htmlFor="interval" className="block text-sm text-gray-300 mb-1">{t('admin.tournamentDetail.scheduleTab.intervalLabel')}</label>
            <div className="flex items-center gap-1">
              <select
                id="interval"
                className="input"
                value={interval}
                onChange={e => setInterval_(Number(e.target.value))}
                aria-label={t('admin.tournamentDetail.scheduleTab.intervalLabel')}
              >
                {[10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 70, 80, 90, 100, 110, 120].map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            </div>
          </div>
        </div>
        <div className="flex gap-4 flex-wrap">
          <div>
            <label htmlFor="end-time" className="block text-sm text-gray-300 mb-1">{t('admin.tournamentDetail.scheduleTab.endTimeLabel')}</label>
            <div className="flex items-center gap-1">
              <select
                className="input"
                value={endTime.split(':')[0]}
                onChange={e => setEndTime(`${e.target.value}:${endTime.split(':')[1]}`)}
                aria-label={t('admin.tournamentDetail.scheduleTab.endTimeLabel')}
              >
                {[...Array(24)].map((_, i) => <option key={i} value={i.toString().padStart(2, '0')}>{i}:00</option>)}
              </select>
              <select
                className="input"
                value={endTime.split(':')[1]}
                onChange={e => setEndTime(`${endTime.split(':')[0]}:${e.target.value}`)}
                aria-label={t('admin.tournamentDetail.scheduleTab.endTimeLabel')}
              >
                {[0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map(m => <option key={m} value={m.toString().padStart(2, '0')}>{m}</option>)}
              </select>
            </div>
          </div>
          <div>
            <label htmlFor="rest-interval" className="block text-sm text-gray-300 mb-1">{t('admin.tournamentDetail.scheduleTab.restIntervalLabel')}</label>
            <div className="flex items-center gap-1">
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
            </div>
            <p id="rest-interval-help" className="text-xs text-gray-400 mt-1 max-w-xs">{t('admin.tournamentDetail.scheduleTab.restIntervalHelp')}</p>
          </div>
          <div>
            <label htmlFor="next-day-start" className="block text-sm text-gray-300 mb-1">{t('admin.tournamentDetail.scheduleTab.nextDayStartLabel')}</label>
            <div className="flex items-center gap-1">
              <select
                className="input"
                value={nextDayStartTime.split(':')[0]}
                onChange={e => setNextDayStartTime(`${e.target.value}:${nextDayStartTime.split(':')[1]}`)}
                aria-label={t('admin.tournamentDetail.scheduleTab.nextDayStartLabel')}
              >
                {[...Array(24)].map((_, i) => <option key={i} value={i.toString().padStart(2, '0')}>{i}:00</option>)}
              </select>
              <select
                className="input"
                value={nextDayStartTime.split(':')[1]}
                onChange={e => setNextDayStartTime(`${nextDayStartTime.split(':')[0]}:${e.target.value}`)}
                aria-label={t('admin.tournamentDetail.scheduleTab.nextDayStartLabel')}
              >
                {[0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map(m => <option key={m} value={m.toString().padStart(2, '0')}>{m}</option>)}
              </select>
            </div>
          </div>
        </div>
        {/* 점심시간 / 휴식시간 */}
        <div className="flex gap-4 flex-wrap">
          <div>
            <label className="block text-sm text-gray-300 mb-1">{t('admin.tournamentDetail.scheduleTab.breakStartLabel')}</label>
            <input type="time" className="input" value={breakStart} onChange={e => setBreakStart(e.target.value)} aria-label={t('admin.tournamentDetail.scheduleTab.breakStartAriaLabel')} />
          </div>
          <div>
            <label className="block text-sm text-gray-300 mb-1">{t('admin.tournamentDetail.scheduleTab.breakEndLabel')}</label>
            <input type="time" className="input" value={breakEnd} onChange={e => setBreakEnd(e.target.value)} aria-label={t('admin.tournamentDetail.scheduleTab.breakEndAriaLabel')} />
          </div>
          {breakStart && breakEnd && (
            <div className="flex items-end">
              <span className="text-xs text-yellow-400 bg-yellow-900/30 rounded px-2 py-1">{t('admin.tournamentDetail.scheduleTab.breakPeriod', { start: breakStart, end: breakEnd })}</span>
            </div>
          )}
        </div>

        <label className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer">
          <input
            type="checkbox"
            checked={onlyUnassigned}
            onChange={e => setOnlyUnassigned(e.target.checked)}
            aria-label={t('admin.tournamentDetail.scheduleTab.onlyUnassigned')}
          />
          {t('admin.tournamentDetail.scheduleTab.onlyUnassigned')}
        </label>
        <button
          className="btn btn-accent"
          onClick={generateSchedule}
          disabled={generating || courts.length === 0 || matches.length === 0}
          aria-label={t('admin.tournamentDetail.scheduleTab.generateButton')}
        >
          {generating ? t('admin.tournamentDetail.scheduleTab.generating') : t('admin.tournamentDetail.scheduleTab.generateButton')}
        </button>
        {courts.length === 0 && <p className="text-gray-400 text-center">{t('admin.tournamentDetail.scheduleTab.noCourts')}</p>}
      </div>

      {/* 일괄 이동 / 코트 이동 */}
      <div className="card space-y-4">
        <h2 className="text-lg font-bold text-center">{t('admin.tournamentDetail.scheduleTab.scheduleAdjustTitle')}</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {/* 시간 일괄 이동 */}
          <div className="space-y-2 p-3 bg-gray-800 rounded-lg">
            <h3 className="text-sm font-bold text-gray-300">{t('admin.tournamentDetail.scheduleTab.timeShiftTitle')}</h3>
            <div className="flex gap-2 items-end">
              <div className="flex-1">
                <label className="block text-xs text-gray-400 mb-1">{t('admin.tournamentDetail.scheduleTab.shiftMinutesLabel')}</label>
                <input type="number" className="input w-full" value={shiftMinutes} onChange={e => setShiftMinutes(Number(e.target.value))} aria-label={t('admin.tournamentDetail.scheduleTab.shiftMinutesAriaLabel')} />
              </div>
              <div className="flex-1">
                <label className="block text-xs text-gray-400 mb-1">{t('admin.tournamentDetail.scheduleTab.courtFilterLabel')}</label>
                <select className="input w-full" value={shiftCourtId} onChange={e => setShiftCourtId(e.target.value)} aria-label={t('admin.tournamentDetail.scheduleTab.courtFilterAriaLabel')}>
                  <option value="">{t('admin.tournamentDetail.scheduleTab.allCourts')}</option>
                  {courts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
            </div>
            <div className="flex gap-2">
              <button className="btn btn-secondary flex-1 text-sm" style={{ minHeight: '44px' }}
                onClick={async () => {
                  const target = matches.filter(m => m.scheduledTime && (!shiftCourtId || m.courtId === shiftCourtId));
                  if (target.length === 0) return;
                  if (!await showConfirm({ message: t('admin.tournamentDetail.scheduleTab.shiftConfirm', { count: target.length, minutes: shiftMinutes }) })) return;
                  const shiftResults: WriteResult[] = [];
                  for (const m of target) {
                    const [h, min] = (m.scheduledTime || '00:00').split(':').map(Number);
                    let total = h * 60 + min + shiftMinutes;
                    let ds = 0;
                    while (total < 0) { total += 1440; ds--; }
                    while (total >= 1440) { total -= 1440; ds++; }
                    const newTime = `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
                    const newDate = ds !== 0 && m.scheduledDate ? (() => { const d = new Date(m.scheduledDate!); d.setDate(d.getDate() + ds); return d.toISOString().split('T')[0]; })() : m.scheduledDate;
                    shiftResults.push(await updateMatch(m.id, { scheduledTime: newTime, ...(newDate ? { scheduledDate: newDate } : {}) }));
                  }
                  notifyWriteOutcome(combineWriteResults(shiftResults), t, shiftMinutes > 0
                    ? t('admin.tournamentDetail.scheduleTab.shiftCompleteForward', { count: target.length, minutes: shiftMinutes })
                    : t('admin.tournamentDetail.scheduleTab.shiftCompleteBackward', { count: target.length, minutes: -shiftMinutes }));
                }}
                aria-label={t('admin.tournamentDetail.scheduleTab.shiftAriaLabel', { minutes: shiftMinutes })}
              >
                {shiftMinutes > 0
                  ? t('admin.tournamentDetail.scheduleTab.shiftForward', { minutes: shiftMinutes })
                  : t('admin.tournamentDetail.scheduleTab.shiftBackward', { minutes: -shiftMinutes })}
              </button>
            </div>
          </div>

          {/* 코트 이동 */}
          <div className="space-y-2 p-3 bg-gray-800 rounded-lg">
            <h3 className="text-sm font-bold text-gray-300">{t('admin.tournamentDetail.scheduleTab.courtMoveTitle')}</h3>
            <div className="flex gap-2">
              <div className="flex-1">
                <label className="block text-xs text-gray-400 mb-1">{t('admin.tournamentDetail.scheduleTab.fromCourtLabel')}</label>
                <select className="input w-full" value={moveFromCourt} onChange={e => setMoveFromCourt(e.target.value)} aria-label={t('admin.tournamentDetail.scheduleTab.fromCourtAriaLabel')}>
                  <option value="">{t('admin.tournamentDetail.scheduleTab.selectOption')}</option>
                  {courts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <div className="flex-1">
                <label className="block text-xs text-gray-400 mb-1">{t('admin.tournamentDetail.scheduleTab.toCourtLabel')}</label>
                <select className="input w-full" value={moveToCourt} onChange={e => setMoveToCourt(e.target.value)} aria-label={t('admin.tournamentDetail.scheduleTab.toCourtAriaLabel')}>
                  <option value="">{t('admin.tournamentDetail.scheduleTab.selectOption')}</option>
                  {courts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
            </div>
            <button className="btn btn-secondary w-full text-sm" style={{ minHeight: '44px' }}
              disabled={!moveFromCourt || !moveToCourt || moveFromCourt === moveToCourt}
              onClick={async () => {
                const target = matches.filter(m => m.courtId === moveFromCourt);
                if (target.length === 0) { showWarning(t('admin.tournamentDetail.scheduleTab.noMatchesToMove')); return; }
                const toName = courts.find(c => c.id === moveToCourt)?.name || '';
                if (!await showConfirm({ message: t('admin.tournamentDetail.scheduleTab.courtMoveConfirm', { count: target.length, court: toName }) })) return;
                const moveResults: WriteResult[] = [];
                for (const m of target) {
                  moveResults.push(await updateMatch(m.id, { courtId: moveToCourt, courtName: toName }));
                }
                notifyWriteOutcome(combineWriteResults(moveResults), t, t('admin.tournamentDetail.scheduleTab.courtMoveComplete', { count: target.length }));
                setMoveFromCourt(''); setMoveToCourt('');
              }}
              aria-label={t('admin.tournamentDetail.scheduleTab.courtMoveAriaLabel')}
            >
              {t('admin.tournamentDetail.scheduleTab.courtMoveButton')}
            </button>
          </div>
        </div>
      </div>

      {timeSlotsByDate.length > 0 && timeSlotsByDate.some(d => d.rows.length > 0) && (
        <div className="card overflow-x-auto">
          <h2 className="text-xl font-bold mb-4 text-center">{t('admin.tournamentDetail.scheduleTab.scheduleGridTitle')}</h2>
          {timeSlotsByDate.map(({ date, rows }) => {
            if (rows.length === 0) return null;
            return (
              <div key={date || 'no-date'} className="mb-6">
                {hasMultipleDates && (
                  <h3 className="text-lg font-bold text-yellow-400 mb-2">
                    {date || t('admin.tournamentDetail.scheduleTab.dateUnspecified')}
                  </h3>
                )}
                <table className="w-full border-collapse mb-4" aria-label={t('admin.tournamentDetail.scheduleTab.scheduleGridTitle') + (date ? ` - ${date}` : '')}>
                  <thead>
                    <tr>
                      {hasMultipleDates && <th scope="col" className="border border-gray-600 p-3 text-left bg-gray-800">{t('admin.tournamentDetail.scheduleTab.dateColumnHeader')}</th>}
                      <th scope="col" className="border border-gray-600 p-3 text-left bg-gray-800">{t('admin.tournamentDetail.scheduleTab.timeColumnHeader')}</th>
                      {courts.map(c => (
                        <th scope="col" key={c.id} className="border border-gray-600 p-3 text-center bg-gray-800">{c.name}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map(row => (
                      <tr key={row.time}>
                        {hasMultipleDates && <td className="border border-gray-600 p-3 text-sm text-gray-400">{date || '-'}</td>}
                        <td className="border border-gray-600 p-3 font-semibold text-cyan-400">{row.time}</td>
                        {row.slots.map((slot, i) => (
                          <td key={i} className="border border-gray-600 p-3 text-center">
                            {slot ? (
                              <div>
                                <p className="font-semibold text-sm">{slot.label}</p>
                                <span className={`inline-block mt-1 px-2 py-0.5 rounded text-xs font-bold ${STATUS_COLORS[slot.status]}`}>
                                  {STATUS_ICONS[slot.status]} {t(STATUS_LABEL_KEYS[slot.status])}
                                </span>
                              </div>
                            ) : (
                              <span className="text-gray-400">-</span>
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          })}
        </div>
      )}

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
                        {courts.map(c => (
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
