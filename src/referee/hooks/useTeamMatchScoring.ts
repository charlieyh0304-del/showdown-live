import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { formatTime } from '@shared/utils/locale';
import { useMatch, useMatchLineups, useTeams, useTournament, useTournamentLocalPlayers } from '@shared/hooks/useFirebase';
import {
  createEmptySet,
  createScoreHistoryEntry,
  getPenaltyAction,
  computePenaltyCounts,
} from '@shared/utils/scoring';
import {
  DEFAULT_TEAM_SCORING,
  isTimeDecidedSet,
  resolveCompetitionRules,
  resolveMatchScoring,
  setWinnerByRules,
  setWinsByRules,
} from '@shared/rules/competitionRules';
import {
  advanceServeTurn,
  nextRotationToken,
  playersOnCourtOf,
  revertServeTurn,
  serveRotationOf,
  servesPerTurnOf,
  shouldChangeSidesMidSet,
} from '@shared/rules/serve';
import { firstServerOfSet, setEndOutcome, undoSetTransition, type SetEndOutcome } from './teamScoringModel';
import { applyGoldenPoint, clockFrom, matchDecidedBy, startClock, stripTimeDecision } from '@shared/rules/timeLimit';
import { useMatchClock } from './useMatchClock';
import { clockAutoPauseReason, finishedSetSets, nextSetClockPatch, planGoldenCoinToss, planTimeExpiry, scoringBlockedByClock, undoneSetClockPatch } from './timeLimitModel';
import { serverNow } from '@shared/utils/serverTime';
import type { ScoreActionType, ScoreHistoryEntry, SubstitutionRecord } from '@shared/types';
import {
  revealedLineupOf,
  rosterOf,
  validateLineup,
  type CompositionIssue,
  type LineupSide,
} from '@shared/rules/teamComposition';
import { retirementMatchFlags } from '@shared/rules/walkover';
import { divisionIdOfMatch, divisionView, hasDivisionNodes } from '@shared/rules/divisions';
import { declaredSubstitutes, hasExplicitTeamComposition, revealPatch, softenDefaultRuleIssues, startingOrder, type OrderState } from './lineupModel';
import {
  eligibleSubstitutes,
  planSubstitution,
  shouldOfferRetirement,
  substitutionBlock,
  substitutionReasonsFor,
  substitutionsUsed,
  type SubstitutionContext,
  type SubstitutionReason,
} from './substitutionModel';
import { useCountdownTimer, playWarningBeep } from './useCountdownTimer';
import { retirementSetsFor, walkoverSetsFor } from '@shared/utils/competition';
import { useDoubleClickGuard } from './useDoubleClickGuard';
import { useNavigationGuard } from '@shared/hooks/useNavigationGuard';
import { useWhistle } from '@shared/hooks/useWhistle';
import { autoBackupDebounced, autoBackupToLocal } from '@shared/utils/backup';
import { useTimerAlerts } from './useTimerAlerts';
import { useTimerSync } from './useTimerSync';
import { useActiveMatchRecovery } from './useActiveMatchRecovery';
import { showConfirm, showPrompt } from '@shared/utils/confirm';

export function useTeamMatchScoring(
  tournamentId: string | undefined,
  matchId: string | undefined,
) {
  const { t } = useTranslation();
  const { match, loading: matchLoading, updateMatch } = useMatch(tournamentId ?? null, matchId ?? null);
  const { tournament } = useTournament(tournamentId ?? null);
  // 서버 진출·순위와 같은 규칙 해석기(경기 → 라운드/순위결정전 → 스테이지 → 대회 규칙 → teamMatchSettings → 31점)를 쓴다.
  // 세트 수(setsToWin > 1이면 다음 세트 진행), 서브 수, 사이드 체인지 점수, 코트 위 선수 수, 서브 순서도 여기서 읽는다.
  const rules = useMemo(
    () => (match ? resolveMatchScoring({ ...match, type: 'team' }, tournament) : DEFAULT_TEAM_SCORING),
    [match, tournament],
  );
  // 단체전 운영 규칙 (M0h): 명단·혼성·교체. 스테이지 규칙까지 반영한다.
  // 부(M1d): 경기의 부 보기로 읽는다 → 단계가 없는 부 경기도 부 규칙 층(명단·혼성·기권)을 따른다
  const ruleTour = useMemo(() => (tournament && match && hasDivisionNodes(tournament) ? divisionView(tournament, divisionIdOfMatch(tournament, match)) : tournament), [tournament, match]);
  const compRules = useMemo(() => resolveCompetitionRules(ruleTour, match?.stageId).teamComposition, [ruleTour, match?.stageId]);
  // 단체전 규칙을 직접 정하지 않은 대회(옛 대회 등)는 구성 오류를 경고로 낮춘다 (lineupModel.softenDefaultRuleIssues)
  const compRulesExplicit = useMemo(() => hasExplicitTeamComposition(ruleTour, match?.stageId), [ruleTour, match?.stageId]);
  const { teams } = useTeams(tournamentId ?? null);
  const { players: tournamentPlayers } = useTournamentLocalPlayers(tournamentId ?? null);
  // 비공개 출전 명단: 동전 던지기 전에만 읽는다 (공개 뒤에는 경기의 사본이 기준)
  const lineupsVisible = match?.status === 'pending' && !match?.lineupRevealedAt;
  const { lineups: secretLineups, loading: lineupsLoading } = useMatchLineups(lineupsVisible ? (tournamentId ?? null) : null, lineupsVisible ? (matchId ?? null) : null);
  // 명단: 대회의 팀 노드(최신) → 경기에 복사된 팀 순서로 찾고, 옛 팀은 선수 정보로 성별·등급을 채운다
  const roster1 = useMemo(() => rosterOf(teams.find(tm => tm.id === match?.team1Id) ?? match?.team1, tournamentPlayers), [teams, match?.team1Id, match?.team1, tournamentPlayers]);
  const roster2 = useMemo(() => rosterOf(teams.find(tm => tm.id === match?.team2Id) ?? match?.team2, tournamentPlayers), [teams, match?.team2Id, match?.team2, tournamentPlayers]);
  const rosterOfSide = useCallback((n: 1 | 2) => (n === 1 ? roster1 : roster2), [roster1, roster2]);
  const maxServes = servesPerTurnOf(rules, 'team');
  const playersOnCourt = playersOnCourtOf(rules);
  const serveRotation = useMemo(() => serveRotationOf(rules), [rules]);
  const { canAct, startProcessing, done } = useDoubleClickGuard();
  const { shortWhistle, longWhistle, goalWhistle, initAudio } = useWhistle();
  const [announcement, setAnnouncement] = useState('');
  const [lastAction, setLastAction] = useState('');
  const [scoreFlash, setScoreFlash] = useState(0);
  const [pendingSideChange, setPendingSideChange] = useState(false);
  const [sideChangeDismissed, setSideChangeDismissed] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showWarmup, setShowWarmup] = useState(false);
  const [showSubstitution, setShowSubstitution] = useState(false);
  const [expandedSection, setExpandedSection] = useState<string | null>(null);
  const toggleSection = (key: string) => setExpandedSection(prev => prev === key ? null : key);
  const [foulClassify, setFoulClassify] = useState<{ player: 1 | 2 } | null>(null);
  const [subTeam, setSubTeam] = useState<1 | 2 | null>(null);
  const [subOutIndex, setSubOutIndex] = useState<number | null>(null);
  const [subInIndex, setSubInIndex] = useState<number | null>(null);
  const [subReason, setSubReason] = useState<SubstitutionReason | ''>('');
  /** 교체 대화상자 안의 오류 (role=alert로 읽힌다) */
  const [subError, setSubError] = useState('');
  /** 출전 순서 확정 시 오류 요약 (초점을 받는다) */
  const [lineupErrors, setLineupErrors] = useState<{ side: LineupSide; issue: CompositionIssue }[]>([]);

  const [team1Order, setTeam1Order] = useState<{ ids: string[]; names: string[] }>({ ids: [], names: [] });
  const [team2Order, setTeam2Order] = useState<{ ids: string[]; names: string[] }>({ ids: [], names: [] });

  const [coinTossStep, setCoinTossStep] = useState<'team_order' | 'toss' | 'choice' | 'court_change' | 'warmup_ask'>('team_order');
  const [tossWinner, setTossWinner] = useState<'team1' | 'team2' | null>(null);
  const [courtChangeByLoser, setCourtChangeByLoser] = useState(false);
  const [pendingChoice, setPendingChoice] = useState<'serve' | 'receive' | null>(null);

  const team1Name = match?.team1Name ?? t('referee.home.team1Default');
  const team2Name = match?.team2Name ?? t('referee.home.team2Default');

  /** updateMatch 실패 시 화면 + aria-live 알림 (전맹 심판 지원) */
  const notifyUpdateFailed = useCallback(() => {
    const msg = t('referee.scoring.conflictError');
    setLastAction(`⚠️ ${msg}`);
    setAnnouncement(msg);
  }, [t]);

  // 동전 던지기에서 공개된 명단 (공개 뒤에는 이것이 기준이고 고칠 수 없다)
  const revealed1 = useMemo(() => revealedLineupOf(match, 'team1'), [match]);
  const revealed2 = useMemo(() => revealedLineupOf(match, 'team2'), [match]);
  const lineupRevealed = !!match?.lineupRevealedAt;

  // 출전 순서 초기값: 미리 낸 라인업이 있으면 그 순서, 없으면 명단 앞에서 코트 위 인원만큼 (라인업을 다 읽은 뒤 한 번)
  useEffect(() => {
    if (match?.status !== 'pending' || lineupsLoading || lineupRevealed) return;
    if (team1Order.ids.length === 0 && roster1.length > 0) setTeam1Order(startingOrder(null, secretLineups.team1, roster1, playersOnCourt));
    if (team2Order.ids.length === 0 && roster2.length > 0) setTeam2Order(startingOrder(null, secretLineups.team2, roster2, playersOnCourt));
  }, [match?.status, lineupsLoading, lineupRevealed, secretLineups, roster1, roster2, playersOnCourt, team1Order.ids.length, team2Order.ids.length]);

  // 공개 뒤(새로 고침·기기 고장·다른 심판 기기): 공개된 순서로 고정하고, 순서 단계를 건너뛰어 동전 던지기 결과 입력으로 간다
  useEffect(() => {
    if (match?.status !== 'pending' || !lineupRevealed) return;
    const sync = (cur: OrderState, next: OrderState): OrderState => cur.ids.join(',') === next.ids.join(',') ? cur : next;
    if (revealed1) setTeam1Order(cur => sync(cur, startingOrder(revealed1, null, roster1, playersOnCourt)));
    if (revealed2) setTeam2Order(cur => sync(cur, startingOrder(revealed2, null, roster2, playersOnCourt)));
    setCoinTossStep(step => (step === 'team_order' ? 'toss' : step));
  }, [match?.status, lineupRevealed, revealed1, revealed2, roster1, roster2, playersOnCourt]);

  /** 출전 순서 검사 (대회 규칙의 인원·혼성·구성) */
  const lineupIssuesFor = useCallback((side: LineupSide): CompositionIssue[] => {
    const order = side === 'team1' ? team1Order : team2Order;
    const roster = side === 'team1' ? roster1 : roster2;
    if (roster.length === 0) return []; // 명단이 없는 옛 경기: 검사할 수 없다
    const lineup = secretLineups[side];
    // 교체 선수 인원은 낸 라인업에 적은 선수만 검사한다 (자동으로 채운 벤치는 빼서 큰 옛 명단이 막히지 않게)
    const issues = validateLineup({ order: order.ids, captainId: lineup?.captainId, substituteIds: declaredSubstitutes(lineup, order.ids) }, roster, compRules, playersOnCourt);
    return softenDefaultRuleIssues(issues, compRulesExplicit);
  }, [team1Order, team2Order, roster1, roster2, secretLineups, compRules, compRulesExplicit, playersOnCourt]);

  /**
   * 출전 순서 확정: 오류가 있으면 확정하지 않고 오류 목록을 돌려준다(화면이 오류 요약에 초점을 옮긴다).
   * 경고(성별·등급을 몰라 검사 못 함)만 있으면 확인을 받는다.
   */
  const confirmTeamOrder = useCallback(async (): Promise<boolean> => {
    const all = (['team1', 'team2'] as const).flatMap(side => lineupIssuesFor(side).map(issue => ({ side, issue })));
    const errors = all.filter(x => x.issue.severity === 'error');
    setLineupErrors(errors);
    if (errors.length > 0) {
      const msg = t('referee.lineup.errorsAnnounce', { count: errors.length });
      setAnnouncement(msg);
      return false;
    }
    const warnings = all.filter(x => x.issue.severity === 'warning');
    if (warnings.length > 0) {
      const text = warnings.map(w => `${w.side === 'team1' ? team1Name : team2Name}: ${t(`common.teamComposition.issues.${w.issue.code}`, w.issue.params ?? {})}`).join('\n');
      if (!await showConfirm({ message: `${t('referee.lineup.warningsConfirm')}\n${text}` })) return false;
    }
    setCoinTossStep('toss');
    return true;
  }, [lineupIssuesFor, t, team1Name, team2Name]);

  /**
   * 동전 던지기 승자 결정: 두 팀 출전 명단을 경기에 공개한다(관중 화면에도 보인다). 승자는 상대 순서를 보고 서브/리시브를 고른다.
   * 이미 공개했으면 다시 쓰지 않는다.
   */
  const handleTossWinner = useCallback(async (winner: 'team1' | 'team2') => {
    if (!match) return;
    initAudio();
    if (!match.lineupRevealedAt && (team1Order.ids.length > 0 || team2Order.ids.length > 0)) {
      const patch = revealPatch({
        team1: { order: team1Order, lineup: secretLineups.team1, roster: roster1 },
        team2: { order: team2Order, lineup: secretLineups.team2, roster: roster2 },
      }, Date.now());
      const ok = await updateMatch(patch);
      if (!ok) { notifyUpdateFailed(); return; }
      const msg = t('referee.lineup.revealed', {
        team1: team1Name, order1: patch.team1Lineup.names.join(', '),
        team2: team2Name, order2: patch.team2Lineup.names.join(', '),
      });
      setAnnouncement(msg);
      setLastAction(msg);
    }
    setTossWinner(winner);
    setCoinTossStep('choice');
  }, [match, initAudio, team1Order, team2Order, secretLineups, roster1, roster2, updateMatch, notifyUpdateFailed, t, team1Name, team2Name]);

  const showSideChange = !!(match?.sideChangeStartTime) && !sideChangeDismissed;

  const sideChangeTimer = useCountdownTimer(() => {
    if (match) updateMatch({ sideChangeStartTime: null });
    longWhistle();
  });
  const warmupTimer = useCountdownTimer(() => { setShowWarmup(false); longWhistle(); });
  const timeoutTimer = useCountdownTimer(() => {
    if (match) updateMatch({ activeTimeout: null });
    longWhistle();
  });

  useNavigationGuard(match?.status === 'in_progress');

  // 워밍업 경고 (팀전 전용: 90초 중 60초/30초 시점)
  useEffect(() => {
    if (warmupTimer.isRunning) {
      if (warmupTimer.seconds === 60 || warmupTimer.seconds === 30) {
        playWarningBeep();
        setLastAction(`⚠️ 30${t('common.time.seconds')}`);
        setAnnouncement(`30${t('common.time.seconds')}`);
      }
    }
  }, [warmupTimer.seconds, warmupTimer.isRunning]);

  // 15초 경고 (타임아웃 + 사이드체인지) — shared hook
  useTimerAlerts({
    timeoutTimer, sideChangeTimer,
    activeTimeout: match?.activeTimeout,
    sideChangeStartTime: match?.sideChangeStartTime,
    setLastAction, setAnnouncement,
  });

  // 사이드체인지 + 타임아웃 타이머 Firebase 동기화 — shared hook
  useTimerSync({
    sideChangeTimer, timeoutTimer,
    sideChangeStartTime: match?.sideChangeStartTime,
    sideChangeDismissed,
    activeTimeout: match?.activeTimeout,
    updateMatch,
    setSideChangeDismissed,
  });

  // 경기 시계 (시간 제한 경기, M0f): 사이드 체인지·타임아웃·워밍업 동안 자동으로 멈춘다
  const onExpireRef = useRef<() => void>(() => {});
  const handleClockExpire = useCallback(() => onExpireRef.current(), []);
  const matchClock = useMatchClock({
    match, rules,
    autoPause: clockAutoPauseReason({
      activeTimeout: match?.activeTimeout,
      warmup: showWarmup && warmupTimer.isRunning,
      sideChange: pendingSideChange || !!match?.sideChangeStartTime,
    }),
    updateMatch, setLastAction, setAnnouncement,
    onExpire: handleClockExpire,
  });
  const goldenPhase = matchClock.goldenPhase;

  // 세션 복구용 localStorage — shared hook
  useActiveMatchRecovery(match?.status, tournamentId, matchId);



  const handleStartMatch = useCallback(async (tossWinnerVal: 'team1' | 'team2', choice: 'serve' | 'receive') => {
    if (!match) return;

    const firstServe = choice === 'serve'
      ? (tossWinnerVal === 'team1' ? 'player1' : 'player2')
      : (tossWinnerVal === 'team1' ? 'player2' : 'player1');

    const t1n = match.team1Name ?? t('referee.home.team1Default');
    const t2n = match.team2Name ?? t('referee.home.team2Default');
    const servingTeamName = firstServe === 'player1' ? t1n : t2n;
    const tossWinnerName = tossWinnerVal === 'team1' ? t1n : t2n;

    const now = new Date();
    const timeStr = formatTime(now);
    const initialHistory: ScoreHistoryEntry[] = [
      {
        time: timeStr,
        scoringPlayer: tossWinnerName,
        actionPlayer: tossWinnerName,
        actionType: 'coin_toss' as ScoreActionType,
        actionLabel: (() => {
          const loserN = tossWinnerVal === 'team1' ? t2n : t1n;
          const courtLabel = t('referee.scoring.coinTossLoserCourtChange', {
            loser: loserN,
            decision: courtChangeByLoser ? t('referee.scoring.courtChangeYes') : t('referee.scoring.courtChangeNo'),
          });
          return `${t('referee.scoring.coinTossWinner', { winner: tossWinnerName, choice: choice === 'serve' ? t('referee.scoring.serveChoice') : t('referee.scoring.receiveChoice') })} / ${courtLabel}`;
        })(),
        points: 0,
        set: 1,
        server: servingTeamName,
        serveNumber: 1,
        scoreBefore: { player1: 0, player2: 0 },
        scoreAfter: { player1: 0, player2: 0 },
        serverSide: firstServe,
      },
      {
        time: timeStr,
        scoringPlayer: servingTeamName,
        actionPlayer: servingTeamName,
        actionType: 'match_start' as ScoreActionType,
        actionLabel: t('referee.scoring.firstServe', { name: servingTeamName }),
        points: 0,
        set: 1,
        server: servingTeamName,
        serveNumber: 1,
        scoreBefore: { player1: 0, player2: 0 },
        scoreAfter: { player1: 0, player2: 0 },
        serverSide: firstServe,
      },
    ];

    const t1 = match.team1;
    const t2 = match.team2;
    // 공개된 명단이 있으면 그 순서로 시작한다 (공개된 순서와 경기 순서가 달라지지 않게)
    const rev1 = revealedLineupOf(match, 'team1');
    const rev2 = revealedLineupOf(match, 'team2');
    const o1 = rev1 ? { ids: rev1.order, names: rev1.names } : team1Order;
    const o2 = rev2 ? { ids: rev2.order, names: rev2.names } : team2Order;
    const t1Order = o1.ids.length > 0 ? o1.ids : (t1?.memberIds || []).slice(0, playersOnCourt);
    const t2Order = o2.ids.length > 0 ? o2.ids : (t2?.memberIds || []).slice(0, playersOnCourt);
    const t1Names = o1.ids.length > 0 ? o1.names : (t1?.memberNames || []).slice(0, playersOnCourt);
    const t2Names = o2.ids.length > 0 ? o2.names : (t2?.memberNames || []).slice(0, playersOnCourt);

    const startNow = new Date();
    const actualTime = `${String(startNow.getHours()).padStart(2, '0')}:${String(startNow.getMinutes()).padStart(2, '0')}`;

    const ok = await updateMatch({
      status: 'in_progress',
      sets: [createEmptySet()],
      currentSet: 0,
      player1Timeouts: 0,
      player2Timeouts: 0,
      currentServe: firstServe,
      serveCount: 0,
      serveSelected: true,
      scoreHistory: initialHistory,
      warmupUsed: false,
      coinTossWinner: tossWinnerVal,
      coinTossChoice: choice,
      courtChangeByLoser,
      team1PlayerOrder: t1Order,
      team2PlayerOrder: t2Order,
      // 코트 위 선수 = 서브 순서 (교체는 이 목록의 자리를 바꾼다, M0h)
      team1ActivePlayerIds: t1Order,
      team1ActivePlayerNames: t1Names,
      team2ActivePlayerIds: t2Order,
      team2ActivePlayerNames: t2Names,
      team1CurrentPlayerIndex: 0,
      team2CurrentPlayerIndex: 0,
      actualStartTime: actualTime,
      matchStartedAt: Date.now(),
    });
    if (!ok) {
      throw new Error(t('referee.scoring.conflictError'));
    }
    longWhistle();
  }, [match, updateMatch, courtChangeByLoser, t, longWhistle, team1Order, team2Order, playersOnCourt]);

  const handleWarmup = useCallback(() => {
    if (!match || match.warmupUsed) return;
    const timeStr = formatTime();
    const warmupEntry: ScoreHistoryEntry = {
      time: timeStr,
      scoringPlayer: '',
      actionPlayer: '',
      actionType: 'warmup_start' as ScoreActionType,
      actionLabel: `${t('referee.scoring.warmupStart')} (90${t('common.time.seconds')})`,
      points: 0,
      set: 1,
      server: '',
      serveNumber: 0,
      scoreBefore: { player1: 0, player2: 0 },
      scoreAfter: { player1: 0, player2: 0 },
    };
    updateMatch({
      warmupUsed: true,
      scoreHistory: [...(match.scoreHistory || []), warmupEntry],
    });
    warmupTimer.start(90);
    setShowWarmup(true);
    longWhistle();
  }, [match, updateMatch, warmupTimer, longWhistle]);

  const handleWalkover = useCallback(async (winnerTeam: 1 | 2) => {
    if (!match) return;
    const t1Name = match.team1Name ?? t('referee.home.team1Default');
    const t2Name = match.team2Name ?? t('referee.home.team2Default');
    const winnerName = winnerTeam === 1 ? t1Name : t2Name;
    const loserName = winnerTeam === 1 ? t2Name : t1Name;

    if (!await showConfirm({ message: `${loserName} → ${winnerName} ${t('common.scoreActions.walkover')}?` })) return;

    const reason = await showPrompt({ message: t('common.scoreActions.walkover'), placeholder: t('common.scoreActions.walkoverReasonPlaceholder') }) || t('common.scoreActions.walkover');

    const winnerId = winnerTeam === 1 ? (match.team1Id ?? 'team1') : (match.team2Id ?? 'team2');

    const historyEntry = createScoreHistoryEntry({
      scoringPlayer: winnerName,
      actionPlayer: loserName,
      actionType: 'walkover',
      actionLabel: `${t('common.scoreActions.walkover')} (${reason})`,
      points: 0,
      set: (match.currentSet ?? 0) + 1,
      server: (match.currentServe ?? 'player1') === 'player1' ? t1Name : t2Name,
      serveNumber: (match.serveCount ?? 0) + 1,
      scoreBefore: { player1: match.sets?.[match.currentSet ?? 0]?.player1Score ?? 0, player2: match.sets?.[match.currentSet ?? 0]?.player2Score ?? 0 },
      scoreAfter: { player1: match.sets?.[match.currentSet ?? 0]?.player1Score ?? 0, player2: match.sets?.[match.currentSet ?? 0]?.player2Score ?? 0 },
    });

    const prevHistory = match.scoreHistory ?? [];

    // 부전승 점수: 대회 규칙의 팀 목표 점수 : 0 (기본 31:0)
    const walkoverSets = walkoverSetsFor({ ...match, type: 'team' }, tournament, winnerTeam, winnerId);

    const updateData: Record<string, unknown> = {
      status: 'completed',
      winnerId,
      walkover: true,
      walkoverReason: reason,
      sets: walkoverSets,
      currentSet: 0,
      scoreHistory: [historyEntry, ...prevHistory],
    };

    const okWo = await updateMatch(updateData);
    if (!okWo) { notifyUpdateFailed(); return; }

    setLastAction(`${t('common.scoreActions.walkover')}: ${winnerName} (${reason})`);
    setAnnouncement(`${loserName} ${reason}. ${winnerName} ${t('common.scoreActions.walkover')}`);
  }, [match, updateMatch, tournament, t]);

  const handleIBSAScore = useCallback(async (
    actingTeam: 1 | 2,
    actionType: ScoreActionType,
    points: number,
    toOpponent: boolean,
    label: string,
  ) => {
    if (!canAct()) return;
    if (!match?.sets || match.currentSet === undefined) return;
    if (match.status !== 'in_progress') return;
    if (match.activeTimeout) return;

    // 골든골 동전 던지기 전에는 점수를 넣지 않는다 (서브를 먼저 정한다)
    if (goldenPhase === 'coin_toss') {
      const msg = t('common.matchClock.goldenNeedToss');
      setLastAction(`⚠️ ${msg}`);
      setAnnouncement(msg);
      return;
    }
    const golden = goldenPhase === 'playing';
    // 시간이 끝나 세트(경기)가 정해졌으면(골든골 아님) 더 넣지 않는다
    if (!golden && scoringBlockedByClock(match.clock)) return;

    startProcessing();
    try {

    const ci = match.currentSet ?? 0;
    const sets = [...match.sets.map(s => ({ ...s }))];
    const cs = { ...sets[ci] };
    // 이미 끝난 세트에는 점수를 넣지 않는다 (골든골 중에는 골든 포인트만 세트를 끝낸다)
    if (cs.winnerId || (!golden && setWinnerByRules(cs.player1Score, cs.player2Score, rules))) return;

    const scoreBefore = { player1: cs.player1Score, player2: cs.player2Score };
    const scoringTeam = toOpponent ? (actingTeam === 1 ? 2 : 1) : actingTeam;

    // 골든골: 점수는 기록하고, 끝내는 점수(next_point = 다음 1점, goal_only = 다음 골)면 세트에 골든골 표시
    let goldenDecisive = false;
    if (golden) {
      const gp = applyGoldenPoint(sets, ci, { actionType, scorer: scoringTeam, points, toOpponent }, matchClock.cfg, rules);
      Object.assign(cs, gp.sets[ci]);
      goldenDecisive = gp.decisive;
    } else if (scoringTeam === 1) cs.player1Score += points;
    else cs.player2Score += points;
    sets[ci] = cs;

    // 시간 제한 경기에서 시계를 시작하지 않고 첫 점수를 넣으면 시계를 시작한다
    const rawClock = clockFrom(match.clock);
    const clockPatch: Record<string, unknown> = matchClock.enabled && rawClock && !rawClock.started && !rawClock.expired
      ? { clock: startClock(rawClock, { autoPause: null, inProgress: true }, serverNow()) }
      : {};

    const scoreAfter = { player1: cs.player1Score, player2: cs.player2Score };

    const t1Name = match.team1Name ?? t('referee.home.team1Default');
    const t2Name = match.team2Name ?? t('referee.home.team2Default');
    const currentServe = match.currentServe ?? 'player1';
    const serveCount = match.serveCount ?? 0;
    const serverName = currentServe === 'player1' ? t1Name : t2Name;
    const serveNumber = serveCount + 1;

    const historyEntry = createScoreHistoryEntry({
      scoringPlayer: scoringTeam === 1 ? t1Name : t2Name,
      actionPlayer: actingTeam === 1 ? t1Name : t2Name,
      actionType, actionLabel: label, points,
      set: ci + 1,
      server: serverName, serveNumber,
      scoreBefore, scoreAfter,
      serverSide: currentServe,
    });

    const prevHistory: ScoreHistoryEntry[] = match.scoreHistory ?? [];
    let newHistory = [historyEntry, ...prevHistory];

    const { currentServe: nextServe, serveCount: nextCount, turnChanged } = advanceServeTurn(currentServe, serveCount, maxServes);

    let rotationUpdate: Record<string, unknown> = {};
    if (turnChanged) {
      // 서브 순서(규칙 serveRotation, 기본 A1,B1,A2,B2…): A = 이 세트에 먼저 서브한 팀
      const setFirst = firstServerOfSet(match, ci);
      const keyOf = (side: 'player1' | 'player2') => (side === 'player1' ? 'team1' : 'team2');
      const finishedIdx = (match[`${keyOf(currentServe)}CurrentPlayerIndex`] as number | undefined) ?? 0;
      const nextTok = nextRotationToken(serveRotation, { team: currentServe === setFirst ? 'A' : 'B', player: finishedIdx + 1 });
      const nextKey = keyOf(nextServe);
      const order = (match[`${nextKey}PlayerOrder`] as string[] | undefined) ?? [];
      const activeCount = Math.min(playersOnCourt, order.length);
      const nextIdx = activeCount > 0 ? (nextTok.player - 1) % activeCount : 0;
      const indexKey = `${nextKey}CurrentPlayerIndex` as 'team1CurrentPlayerIndex' | 'team2CurrentPlayerIndex';
      const rotTeamName = currentServe === 'player1' ? t1Name : t2Name;

      const rotationEntry: ScoreHistoryEntry = {
        time: formatTime(),
        scoringPlayer: '',
        actionPlayer: rotTeamName,
        actionType: 'player_rotation' as ScoreActionType,
        actionLabel: `${t('common.matchHistory.playerRotation')} (${rotTeamName})`,
        points: 0,
        set: ci + 1,
        server: nextServe === 'player1' ? t1Name : t2Name,
        serveNumber: 1,
        scoreBefore: scoreAfter,
        scoreAfter: scoreAfter,
        serverSide: nextServe,
      };
      newHistory = [rotationEntry, ...newHistory];
      rotationUpdate = { [indexKey]: nextIdx };
    }

    const tName = scoringTeam === 1 ? t1Name : t2Name;
    const actorName = actingTeam === 1 ? t1Name : t2Name;
    const nextServerName = nextServe === 'player1' ? t1Name : t2Name;
    setScoreFlash(f => f + 1);

    if (actionType === 'goal') goalWhistle();
    else shortWhistle();

    const serverScore = currentServe === 'player1' ? scoreAfter.player1 : scoreAfter.player2;
    const receiverScore = currentServe === 'player1' ? scoreAfter.player2 : scoreAfter.player1;

    const actionDesc = toOpponent
      ? `${actorName} ${label.split(' ').slice(1).join(' ')} → ${tName} +${points}${t('common.units.point')}`
      : `${tName} ${t('common.scoreActions.goal')}! +${points}${t('common.units.point')}`;
    setLastAction(`${actionDesc} | ${t('common.matchHistory.score')} ${serverScore} : ${receiverScore}`);

    setAnnouncement(
      `${tName} ${points}${t('common.units.point')}. ${t('common.matchHistory.score')} ${serverScore} : ${receiverScore}. ${nextServerName} ${t('common.matchHistory.serve')} ${nextCount + 1}/${maxServes}`
    );

    sets[ci] = cs;
    // 골든골 중 끝내지 않는 점수(goal_only의 반칙)는 세트를 끝내지 않는다
    // 시간이 끝난 뒤 끝까지 한 세트(finish_set)면 세트 승수가 앞선 쪽이 이기고, 같으면 다음 세트가 골든골
    const setEnd = golden && !goldenDecisive ? null : setEndOutcome(match, finishedSetSets(match.clock, sets, ci, rules), ci, rules, {
      sideIds: [match.team1Id ?? 'team1', match.team2Id ?? 'team2'],
      serverName: side => (side === 'player1' ? t1Name : t2Name),
      time: formatTime(),
      sideChangeLabel: t('common.matchHistory.sideChange'),
    });
    if (goldenDecisive) {
      const gName = scoringTeam === 1 ? t1Name : t2Name;
      const gMsg = t('common.matchClock.goldenWin', { name: gName, p1: cs.player1Score, p2: cs.player2Score });
      setLastAction(`🏆 ${gMsg}`);
      setAnnouncement(gMsg);
    }
    if (setEnd?.kind === 'completed') {
      const ok1 = await updateMatch({
        sets: setEnd.sets, status: 'completed', winnerId: setEnd.winnerId,
        decidedBy: matchDecidedBy(setEnd.sets), goldenGoalActive: null,
        currentServe: nextServe, serveCount: nextCount,
        scoreHistory: newHistory,
        ...rotationUpdate,
        ...clockPatch,
      });
      if (!ok1) { notifyUpdateFailed(); return; }
      setTimeout(() => longWhistle(), 500);
      if (tournamentId) autoBackupToLocal(tournamentId);
      return;
    }
    if (setEnd?.kind === 'next_set') {
      // 경기가 아직 안 끝났다(setsToWin > 1): 다음 세트. 코트를 바꾸고 이전 세트 첫 서브의 반대 팀이 첫 서브(IBSA).
      const okSet = await updateMatch({
        sets: setEnd.sets, currentSet: setEnd.currentSet,
        currentServe: setEnd.currentServe, serveCount: setEnd.serveCount,
        sideChangeUsed: setEnd.sideChangeUsed,
        player1Timeouts: 0, player2Timeouts: 0, activeTimeout: null,
        scoreHistory: [setEnd.setStartEntry, ...newHistory],
        ...rotationUpdate,
        ...clockPatch,
        // 시간 제한: per_set이면 새 세트의 새 시계, per_match면 이어서 (세트 사이에는 멈춤)
        ...nextSetClockPatch(clockPatch.clock ?? match.clock, setEnd.currentSet, serverNow()),
      });
      if (!okSet) { notifyUpdateFailed(); return; }
      const setWinnerName = setEnd.setWinner === 1 ? t1Name : t2Name;
      const nextFirstName = setEnd.currentServe === 'player1' ? t1Name : t2Name;
      const setMsg = `${setWinnerName} ${t('common.matchHistory.setLabel', { num: ci + 1 })} ${scoreAfter.player1} : ${scoreAfter.player2}. ${t('common.units.set')} ${setEnd.wins.player1} : ${setEnd.wins.player2}. ${t('common.matchHistory.sideChange')}. ${nextFirstName} ${t('common.matchHistory.serve')}`;
      setLastAction(setMsg);
      setAnnouncement(setMsg);
      setTimeout(() => longWhistle(), 500);
      setPendingSideChange(true);
      if (tournamentId) autoBackupDebounced(tournamentId);
      return;
    }

    // 사이드 체인지: 결정 세트(단판 포함)에서 규칙의 사이드 체인지 점수(기본 ceil(목표/2), 31점 → 16)에 닿으면
    if (!golden && shouldChangeSidesMidSet(cs, sets.slice(0, ci), rules, match.sideChangeUsed ?? false)) {
      const ok2 = await updateMatch({
        sets, currentServe: nextServe, serveCount: nextCount,
        sideChangeUsed: true, scoreHistory: newHistory,
        ...rotationUpdate,
        ...clockPatch,
      });
      if (!ok2) { notifyUpdateFailed(); return; }
      setPendingSideChange(true);
      return;
    }

    const ok3 = await updateMatch({
      sets, currentServe: nextServe, serveCount: nextCount,
      scoreHistory: newHistory,
      ...rotationUpdate,
      ...clockPatch,
    });
    if (!ok3) { notifyUpdateFailed(); return; }
    if (tournamentId) autoBackupDebounced(tournamentId);

    } finally { done(); }
  }, [match, rules, maxServes, playersOnCourt, serveRotation, updateMatch, canAct, startProcessing, done, tournamentId, goalWhistle, shortWhistle, longWhistle, notifyUpdateFailed, goldenPhase, matchClock.cfg, matchClock.enabled, t]);

  /** 세트 종료 결과를 쓴다 (시간 만료용: 경기 완료 또는 다음 세트) */
  const writeSetEnd = useCallback(async (setEnd: SetEndOutcome, extra: Record<string, unknown>, history: ScoreHistoryEntry[]) => {
    if (setEnd.kind === 'completed') {
      return updateMatch({
        ...extra, sets: setEnd.sets, status: 'completed', winnerId: setEnd.winnerId,
        decidedBy: matchDecidedBy(setEnd.sets), goldenGoalActive: null, scoreHistory: history,
      });
    }
    return updateMatch({
      ...extra,
      sets: setEnd.sets, currentSet: setEnd.currentSet,
      currentServe: setEnd.currentServe, serveCount: setEnd.serveCount,
      sideChangeUsed: setEnd.sideChangeUsed,
      player1Timeouts: 0, player2Timeouts: 0, activeTimeout: null,
      scoreHistory: [setEnd.setStartEntry, ...history],
      ...nextSetClockPatch(extra.clock, setEnd.currentSet, serverNow()),
    });
  }, [updateMatch]);

  // 시간 만료 (M0f): 앞선 쪽이 세트(경기)를 가져가거나, 동점이면 골든골 동전 던지기
  const handleTimeExpiry = useCallback(async () => {
    if (!match || match.status !== 'in_progress') return;
    const t1n = match.team1Name ?? t('referee.home.team1Default');
    const t2n = match.team2Name ?? t('referee.home.team2Default');
    const sideIds: [string, string] = [match.team1Id ?? 'team1', match.team2Id ?? 'team2'];
    const plan = planTimeExpiry(match, rules, matchClock.cfg, serverNow(), {
      sideIds,
      time: formatTime(),
      label: t('common.matchClock.expired'),
      serverName: (match.currentServe ?? 'player1') === 'player1' ? t1n : t2n,
    });
    if (!plan) return;
    longWhistle();
    if (plan.kind === 'golden_goal' || plan.kind === 'finish_set') {
      const ok = await updateMatch(plan.update);
      if (!ok) { notifyUpdateFailed(); return; }
      const msg = t(plan.kind === 'finish_set' ? 'common.matchClock.expiredFinishSet' : 'common.matchClock.expiredTie');
      setLastAction(`⏱️ ${msg}`);
      setAnnouncement(msg);
      return;
    }
    const ci = match.currentSet ?? 0;
    const history = [plan.entry, ...(match.scoreHistory ?? [])];
    const setEnd = setEndOutcome({ ...match, scoreHistory: history }, plan.sets, ci, rules, {
      sideIds,
      serverName: side => (side === 'player1' ? t1n : t2n),
      time: formatTime(),
      sideChangeLabel: t('common.matchHistory.sideChange'),
    });
    const ok = setEnd ? await writeSetEnd(setEnd, { clock: plan.clock }, history) : await updateMatch({ sets: plan.sets, clock: plan.clock, scoreHistory: history });
    if (!ok) { notifyUpdateFailed(); return; }
    const cs = plan.sets[ci];
    const wins = setWinsByRules(plan.sets, rules);
    const winnerSide = plan.matchWinner ?? plan.setWinner;
    const winnerName = winnerSide === 1 ? t1n : winnerSide === 2 ? t2n : '';
    const base = plan.matchWinner
      ? t('common.matchClock.expiredMatchWin', { name: winnerName, p1: cs.player1Score, p2: cs.player2Score, s1: wins.player1, s2: wins.player2 })
      : t('common.matchClock.expiredSetWin', { name: winnerName, num: ci + 1, p1: cs.player1Score, p2: cs.player2Score });
    const msg = plan.goldenNextSet ? `${base} ${t('common.matchClock.goldenNextSet')}` : base;
    setLastAction(`⏱️ ${msg}`);
    setAnnouncement(msg);
    if (setEnd?.kind === 'next_set') setPendingSideChange(true);
    if (tournamentId) autoBackupToLocal(tournamentId);
  }, [match, rules, matchClock.cfg, updateMatch, writeSetEnd, longWhistle, notifyUpdateFailed, tournamentId, t]);
  useEffect(() => { onExpireRef.current = () => { void handleTimeExpiry(); }; }, [handleTimeExpiry]);

  // 골든골 서브 결정 (동전 던지기 결과)
  const handleGoldenCoinToss = useCallback(async (server: 'player1' | 'player2') => {
    if (!match) return;
    const t1n = match.team1Name ?? t('referee.home.team1Default');
    const t2n = match.team2Name ?? t('referee.home.team2Default');
    const name = server === 'player1' ? t1n : t2n;
    const label = t('common.matchClock.goldenServe', { name, rule: t(`common.matchClock.goldenRule.${matchClock.cfg.goldenGoalMode}`) });
    const update = planGoldenCoinToss(match, server, { time: formatTime(), label, serverName: name });
    if (!update) return;
    const ok = await updateMatch(update);
    if (!ok) { notifyUpdateFailed(); return; }
    shortWhistle();
    setLastAction(`⏱️ ${label}`);
    setAnnouncement(label);
  }, [match, matchClock.cfg.goldenGoalMode, updateMatch, notifyUpdateFailed, shortWhistle, t]);

  const handleUndo = useCallback(async () => {
    if (!match) return;
    const history: ScoreHistoryEntry[] = match.scoreHistory ?? [];
    if (history.length === 0) return;

    const ci = match.currentSet ?? 0;
    // 시간 만료 기록, 시간 제한으로 끝난 세트의 전환은 되돌리지 않는다 (점수 정정은 관리자 화면)
    const prevSetTimed = ci > 0 && history[0]?.actionType === 'side_change' && isTimeDecidedSet(match.sets?.[ci - 1]);
    if (history[0]?.actionType === 'time_expired' || prevSetTimed) {
      const msgB = t('common.matchClock.undoBlocked');
      setLastAction(`⚠️ ${msgB}`);
      setAnnouncement(msgB);
      return;
    }
    // 세트 전환 직후라면 새 세트를 지우고 이전 세트의 마지막 득점을 되돌린다
    const transition = undoSetTransition(match.sets ?? [], ci, history);
    if (transition) {
      // per_set: 앞 세트 시계를 세트가 끝날 때의 흐른 시간으로 되살린다 (새 시계로 바뀌어 시간을 다시 받지 않게)
      await updateMatch({ ...transition.update, ...undoneSetClockPatch(match.clock, ci - 1) });
      const t1n = match.team1Name ?? t('referee.home.team1Default');
      const t2n = match.team2Name ?? t('referee.home.team2Default');
      const msgT = `${t1n} ${transition.score.player1}, ${t2n} ${transition.score.player2}. ${transition.update.currentServe === 'player1' ? t1n : t2n} ${t('common.matchHistory.serve')}`;
      setPendingSideChange(false);
      setAnnouncement(msgT);
      setLastAction(`↩️ ${msgT}`);
      return;
    }

    const lastEntry = history[0];
    const sets = [...(match.sets ?? []).map(s => ({ ...s }))];
    // 골든 포인트를 되돌리면 골든골 표시도 지운다
    const cs = stripTimeDecision({ ...sets[ci] });
    cs.player1Score = lastEntry.scoreBefore.player1;
    cs.player2Score = lastEntry.scoreBefore.player2;
    cs.winnerId = null;
    sets[ci] = cs;

    const { currentServe, serveCount } = revertServeTurn(match.currentServe ?? 'player1', match.serveCount ?? 0, maxServes);

    // 골든골 서브 결정을 되돌리면 다시 동전 던지기
    const undoClock = clockFrom(match.clock);
    const clockUndo = lastEntry.actionType === 'coin_toss' && undoClock?.goldenGoal === 'playing'
      ? { clock: { ...undoClock, goldenGoal: 'coin_toss' as const } } : {};

    await updateMatch({ sets, currentServe, serveCount, scoreHistory: history.slice(1), ...clockUndo });
    const t1Name = match.team1Name ?? t('referee.home.team1Default');
    const t2Name = match.team2Name ?? t('referee.home.team2Default');
    const serverName = currentServe === 'player1' ? t1Name : t2Name;
    const msg = `${t1Name} ${cs.player1Score}, ${t2Name} ${cs.player2Score}. ${serverName} ${t('common.matchHistory.serve')}`;
    setAnnouncement(msg);
    setLastAction(`↩️ ${msg}`);
  }, [match, updateMatch, maxServes, t]);

  const handleChangeServe = useCallback(async () => {
    if (!match || match.status !== 'in_progress') return;
    await updateMatch({
      currentServe: (match.currentServe ?? 'player1') === 'player1' ? 'player2' : 'player1',
      serveCount: 0,
    });
  }, [match, updateMatch]);

  const handleServeMiss = useCallback(() => {
    if (!match) return;
    const servingTeam = match.currentServe === 'player1' ? 1 : 2;
    const t1Name = match.team1Name ?? t('referee.home.team1Default');
    const t2Name = match.team2Name ?? t('referee.home.team2Default');
    const sName = servingTeam === 1 ? t1Name : t2Name;
    handleIBSAScore(servingTeam as 1 | 2, 'serve_miss', 1, true, `${sName} ${t('common.scoreActions.serveMiss')}`);
  }, [match, handleIBSAScore, t]);

  const handleDeadBall = useCallback(async (team: 1 | 2) => {
    if (!match?.sets || match.currentSet === undefined) return;
    if (match.status !== 'in_progress') return;
    if (match.activeTimeout) return;

    const currentSetData = match.sets?.[match.currentSet ?? 0];
    const t1Name = match.team1Name ?? t('referee.home.team1Default');
    const t2Name = match.team2Name ?? t('referee.home.team2Default');
    const currentServe = match.currentServe ?? 'player1';
    const serveCount = match.serveCount ?? 0;
    const serverTeamName = currentServe === 'player1' ? t1Name : t2Name;
    const actionTeamName = team === 1 ? t1Name : t2Name;
    const scoreBefore = { player1: currentSetData?.player1Score ?? 0, player2: currentSetData?.player2Score ?? 0 };

    const historyEntry = createScoreHistoryEntry({
      scoringPlayer: '',
      actionPlayer: actionTeamName,
      actionType: 'dead_ball',
      actionLabel: t('common.matchHistory.deadBall', { server: actionTeamName }),
      points: 0,
      set: (match.currentSet ?? 0) + 1,
      server: serverTeamName,
      serveNumber: serveCount + 1,
      scoreBefore,
      scoreAfter: scoreBefore,
      serverSide: currentServe,
    });

    const prevHistory: ScoreHistoryEntry[] = match.scoreHistory ?? [];
    await updateMatch({
      scoreHistory: [historyEntry, ...prevHistory],
    });

    shortWhistle();
    setLastAction(t('common.matchHistory.deadBall', { server: actionTeamName }));
    setAnnouncement(t('common.matchHistory.deadBall', { server: actionTeamName }));
  }, [match, updateMatch, shortWhistle, t]);

  const handleTimeout = useCallback(async (team: 1 | 2, type: 'player' | 'medical' | 'referee' = 'player') => {
    if (!match || match.status !== 'in_progress') return;
    if (type === 'player') {
      const usedTimeouts = team === 1 ? (match.player1Timeouts ?? 0) : (match.player2Timeouts ?? 0);
      if (usedTimeouts >= 1) return;
    }
    if (type === 'medical') {
      const tName = team === 1 ? (match.team1Name ?? t('referee.home.team1Default')) : (match.team2Name ?? t('referee.home.team2Default'));
      const medUsed = (match.scoreHistory || []).filter(h => h.actionType === 'timeout_medical' && h.actionPlayer === tName).length;
      if (medUsed >= 1) return;
    }
    const teamId = team === 1 ? (match.team1Id ?? 'team1') : (match.team2Id ?? 'team2');
    const tName = team === 1 ? (match.team1Name ?? t('referee.home.team1Default')) : (match.team2Name ?? t('referee.home.team2Default'));
    const currentSetData = match.sets?.[match.currentSet ?? 0];
    const actionType = type === 'player' ? 'timeout_player' : type === 'medical' ? 'timeout_medical' : 'timeout_referee';
    const actionLabel = type === 'player' ? t('referee.scoring.timeoutTitle.player') : type === 'medical' ? t('referee.scoring.timeoutTitle.medical') : t('referee.scoring.timeoutTitle.referee');
    const timeoutEntry: ScoreHistoryEntry = {
      time: formatTime(),
      set: (match.currentSet ?? 0) + 1,
      scoringPlayer: '',
      actionPlayer: type === 'referee' ? '' : tName,
      actionType: actionType as ScoreActionType,
      actionLabel,
      points: 0,
      scoreBefore: { player1: currentSetData?.player1Score ?? 0, player2: currentSetData?.player2Score ?? 0 },
      scoreAfter: { player1: currentSetData?.player1Score ?? 0, player2: currentSetData?.player2Score ?? 0 },
      server: match.currentServe === 'player1' ? (match.team1Name ?? '') : (match.team2Name ?? ''),
      serveNumber: (match.serveCount ?? 0) + 1,
    };
    const prevHistory = match.scoreHistory ?? [];
    const duration = type === 'player' ? 60 : type === 'medical' ? 300 : 0;
    const up: Record<string, unknown> = {
      activeTimeout: { playerId: teamId, startTime: Date.now(), type },
      scoreHistory: [timeoutEntry, ...prevHistory],
    };
    if (type === 'player') {
      if (team === 1) up.player1Timeouts = (match.player1Timeouts ?? 0) + 1;
      else up.player2Timeouts = (match.player2Timeouts ?? 0) + 1;
    }
    await updateMatch(up);
    if (duration > 0) timeoutTimer.start(duration);
    longWhistle();
  }, [match, updateMatch, timeoutTimer, longWhistle, t]);

  const handlePenalty = useCallback(async (
    actingTeam: 1 | 2,
    penaltyType: 'penalty_table_pushing' | 'penalty_electronic' | 'penalty_talking',
  ) => {
    if (!canAct()) return;
    if (!match?.sets || match.currentSet === undefined) return;
    if (match.status !== 'in_progress') return;
    if (match.activeTimeout) return;

    const t1Name = match.team1Name ?? t('referee.home.team1Default');
    const t2Name = match.team2Name ?? t('referee.home.team2Default');
    const actorName = actingTeam === 1 ? t1Name : t2Name;

    const penaltyLabels: Record<string, string> = {
      penalty_table_pushing: t('common.scoreActions.penaltyTablePushing'),
      penalty_electronic: t('common.scoreActions.penaltyElectronic'),
      penalty_talking: t('common.scoreActions.penaltyTalking'),
    };
    const penaltyLabel = penaltyLabels[penaltyType];

    const prevHistory: ScoreHistoryEntry[] = match.scoreHistory ?? [];
    const totalPenaltyCount = prevHistory.filter(
      h => h.actionType === penaltyType && h.actionPlayer === actorName
    ).length;
    const { isWarning, points: penaltyPoints } = getPenaltyAction(penaltyType, totalPenaltyCount);

    if (isWarning) {
      startProcessing();
      try {
      const currentSetData = match.sets?.[match.currentSet ?? 0];
      const scoreBefore = { player1: currentSetData?.player1Score ?? 0, player2: currentSetData?.player2Score ?? 0 };
      const warningEntry: ScoreHistoryEntry = {
        time: formatTime(),
        set: (match.currentSet ?? 0) + 1,
        scoringPlayer: '',
        actionPlayer: actorName,
        actionType: penaltyType as ScoreActionType,
        actionLabel: penaltyLabel,
        points: 0,
        penaltyWarning: true,
        scoreBefore,
        scoreAfter: scoreBefore,
        server: match.currentServe === 'player1' ? t1Name : t2Name,
        serveNumber: (match.serveCount ?? 0) + 1,
        serverSide: match.currentServe ?? 'player1',
      };
      await updateMatch({ scoreHistory: [warningEntry, ...prevHistory] });
      shortWhistle();
      setLastAction(`⚠️ ${t('common.matchHistory.warning', { player: actorName, action: penaltyLabel })}`);
      setAnnouncement(t('common.matchHistory.warning', { player: actorName, action: penaltyLabel }));
      } finally { done(); }
    } else {
      const label = `${actorName} ${penaltyLabel}`;
      handleIBSAScore(actingTeam, penaltyType, penaltyPoints, true, label);
    }
  }, [match, canAct, startProcessing, done, handleIBSAScore, updateMatch, shortWhistle, t]);

  const handleQuickFoul = useCallback(async (actingTeam: 1 | 2) => {
    const t1n = match?.team1Name ?? t('referee.home.team1Default');
    const t2n = match?.team2Name ?? t('referee.home.team2Default');
    const actorName = actingTeam === 1 ? t1n : t2n;
    await handleIBSAScore(actingTeam, 'foul', 1, true, `${actorName} ${t('common.scoreActions.foul')}`);
    setFoulClassify({ player: actingTeam });
  }, [match, handleIBSAScore, t]);

  const handleClassifyFoul = useCallback(async (type: ScoreActionType, label: string) => {
    if (!match?.scoreHistory || match.scoreHistory.length === 0) return;
    const updatedHistory = [...match.scoreHistory];
    const last = { ...updatedHistory[0] };
    if (last.actionType === 'foul') {
      last.actionType = type;
      last.actionLabel = `${last.actionPlayer} ${label}`;
      updatedHistory[0] = last;
      await updateMatch({ scoreHistory: updatedHistory });
    }
    setFoulClassify(null);
  }, [match, updateMatch]);

  // ===== 선수 교체 (M0h: 횟수·사유·혼성·자리 승계·재투입 금지) =====

  /** 지금 코트 위 선수 (서브 순서). 코트 위 목록 → 경기의 서브 순서 → 경기에 복사된 팀 멤버 앞에서 코트 위 인원만큼 */
  const getTeamActivePlayers = useCallback((teamNum: 1 | 2) => {
    if (!match) return { ids: [] as string[], names: [] as string[] };
    const roster = rosterOfSide(teamNum);
    const order = teamNum === 1 ? match.team1PlayerOrder : match.team2PlayerOrder;
    const activeIds = teamNum === 1 ? match.team1ActivePlayerIds : match.team2ActivePlayerIds;
    const activeNames = teamNum === 1 ? match.team1ActivePlayerNames : match.team2ActivePlayerNames;
    const team = teamNum === 1 ? match.team1 : match.team2;
    // 코트 위 목록을 먼저 본다: 옛 경기는 교체 때 이 목록만 바꿨다(새 경기는 서브 순서와 같게 쓴다)
    const source = activeIds && activeIds.length > 0 ? activeIds : order && order.length > 0 ? order : (team?.memberIds ?? []);
    const ids = source.slice(0, playersOnCourt);
    const nameOf = (id: string): string => {
      const fromRoster = roster.find(r => r.playerId === id)?.name;
      if (fromRoster) return fromRoster;
      const ai = activeIds?.indexOf(id) ?? -1;
      if (ai >= 0 && activeNames?.[ai]) return activeNames[ai];
      const mi = (team?.memberIds ?? []).indexOf(id);
      return (mi >= 0 && team?.memberNames?.[mi]) || id;
    };
    return { ids, names: ids.map(nameOf) };
  }, [match, rosterOfSide, playersOnCourt]);

  /** 교체 판단에 쓰는 문맥 (규칙, 명단, 코트 위, 공개된 라인업의 교체 선수, 교체 기록) */
  const substitutionContext = useCallback((teamNum: 1 | 2): SubstitutionContext => {
    const roster = rosterOfSide(teamNum);
    const active = getTeamActivePlayers(teamNum);
    const lineup = teamNum === 1 ? match?.team1Lineup : match?.team2Lineup;
    const records = ((teamNum === 1 ? match?.team1Substitutions : match?.team2Substitutions) ?? []) as SubstitutionRecord[];
    // 명단을 못 읽은 옛 경기: 경기에 복사된 팀 멤버를 명단으로 본다
    const team = teamNum === 1 ? match?.team1 : match?.team2;
    return {
      rules: compRules,
      roster: roster.length > 0 ? roster : rosterOf(team),
      order: active.ids,
      lineupSubstitutes: lineup?.substituteIds && lineup.substituteIds.length > 0 ? lineup.substituteIds : null,
      records,
      legacyUsed: teamNum === 1 ? !!match?.team1SubUsed : !!match?.team2SubUsed,
      softComposition: !compRulesExplicit,
    };
  }, [match, rosterOfSide, getTeamActivePlayers, compRules, compRulesExplicit]);

  const getTeamReservePlayers = useCallback((teamNum: 1 | 2) => {
    const eligible = eligibleSubstitutes(substitutionContext(teamNum));
    return { ids: eligible.map(p => p.playerId), names: eligible.map(p => p.name) };
  }, [substitutionContext]);

  const hasReserves = useCallback((teamNum: 1 | 2) => {
    return getTeamReservePlayers(teamNum).ids.length > 0;
  }, [getTeamReservePlayers]);

  /** 교체할 수 없는 이유 (null = 가능) */
  const getSubstitutionBlock = useCallback((teamNum: 1 | 2) => substitutionBlock(substitutionContext(teamNum)), [substitutionContext]);
  /** 교체할 수 없을 때 부상이면 경기 포기를 제안하는가 */
  const canOfferInjuryRetirement = useCallback((teamNum: 1 | 2, slot?: number | null) => shouldOfferRetirement(substitutionContext(teamNum), slot), [substitutionContext]);
  const getSubstitutionsLeft = useCallback((teamNum: 1 | 2) => {
    const ctx = substitutionContext(teamNum);
    return Math.max(0, compRules.substitutionsPerMatch - substitutionsUsed(ctx.records, ctx.legacyUsed));
  }, [substitutionContext, compRules.substitutionsPerMatch]);

  const openSubstitution = useCallback((teamNum: 1 | 2) => {
    setSubTeam(teamNum);
    setSubOutIndex(null);
    setSubInIndex(null);
    setSubReason('');
    setSubError('');
    setShowSubstitution(true);
    const block = substitutionBlock(substitutionContext(teamNum));
    if (block) {
      const msg = t(`referee.substitution.blocked.${block}`);
      setSubError(msg);
      setAnnouncement(msg);
    }
  }, [substitutionContext, t]);

  const closeSubstitution = useCallback(() => {
    setShowSubstitution(false);
    setSubTeam(null);
    setSubOutIndex(null);
    setSubInIndex(null);
    setSubReason('');
    setSubError('');
  }, []);

  const handleSubstitution = useCallback(async () => {
    if (!match || subTeam === null) return;
    if (match.status !== 'in_progress') return;
    const fail = (msg: string) => { setSubError(msg); setAnnouncement(msg); };
    if (subOutIndex === null || subInIndex === null) { fail(t('referee.substitution.selectBoth')); return; }

    const ctx = substitutionContext(subTeam);
    const reserves = eligibleSubstitutes(ctx);
    const inId = reserves[subInIndex]?.playerId;
    const indexKey = subTeam === 1 ? 'team1CurrentPlayerIndex' : 'team2CurrentPlayerIndex';
    const plan = planSubstitution(ctx, {
      slot: subOutIndex,
      inId: inId ?? '',
      reason: subReason,
      set: (match.currentSet ?? 0) + 1,
      time: Date.now(),
      currentIndex: (match[indexKey] as number | undefined) ?? 0,
    });
    if (!plan.ok) {
      const detail = plan.issues.map(i => t(`common.teamComposition.issues.${i.code}`, i.params ?? {})).join(' ');
      const blocked = plan.code === 'limitReached' || plan.code === 'noSubstitute' || plan.code === 'notAllowed';
      fail(`${t(blocked ? `referee.substitution.blocked.${plan.code}` : `referee.substitution.errors.${plan.code}`)}${detail ? ` ${detail}` : ''}`);
      return;
    }
    if (plan.warnings.length > 0) {
      const text = plan.warnings.map(i => t(`common.teamComposition.issues.${i.code}`, i.params ?? {})).join('\n');
      if (!await showConfirm({ message: `${t('referee.lineup.warningsConfirm')}\n${text}` })) return;
    }

    const { outName, inName } = plan.record;
    const t1Name = match.team1Name ?? t('referee.home.team1Default');
    const t2Name = match.team2Name ?? t('referee.home.team2Default');
    const currentServeVal = match.currentServe ?? 'player1';
    const serveCountVal = match.serveCount ?? 0;
    const serverNameVal = currentServeVal === 'player1' ? t1Name : t2Name;
    const cs = match.sets?.[match.currentSet ?? 0];
    const scoreBefore = { player1: cs?.player1Score ?? 0, player2: cs?.player2Score ?? 0 };
    const reasonLabel = t(`referee.substitution.reasons.${plan.record.reason}`);

    const historyEntry = createScoreHistoryEntry({
      scoringPlayer: subTeam === 1 ? t1Name : t2Name,
      actionPlayer: subTeam === 1 ? t1Name : t2Name,
      actionType: 'substitution',
      actionLabel: `${t('common.matchHistory.substitution')}: ${outName} → ${inName} (${reasonLabel})`,
      points: 0,
      set: (match.currentSet ?? 0) + 1,
      server: serverNameVal,
      serveNumber: serveCountVal + 1,
      scoreBefore,
      scoreAfter: scoreBefore,
    });

    const records = [...ctx.records, plan.record];
    const used = substitutionsUsed(records);
    const k = subTeam === 1 ? 'team1' : 'team2';
    const update: Record<string, unknown> = {
      scoreHistory: [historyEntry, ...(match.scoreHistory ?? [])],
      [`${k}Substitutions`]: records,
      // 옛 화면 호환: 교체를 다 쓰면 true
      [`${k}SubUsed`]: used >= compRules.substitutionsPerMatch,
      // 교체 선수는 서브 순서의 자리를 이어받는다 (규칙 substituteKeepsSlot)
      [`${k}PlayerOrder`]: plan.order,
      [`${k}ActivePlayerIds`]: plan.order,
      [`${k}ActivePlayerNames`]: plan.names,
      [indexKey]: plan.currentIndex,
    };

    const ok = await updateMatch(update);
    if (!ok) { notifyUpdateFailed(); return; }

    const teamLabel = subTeam === 1 ? t1Name : t2Name;
    const msg = t('referee.substitution.done', { team: teamLabel, out: outName, in: inName, reason: reasonLabel, slot: plan.record.slot + 1 });
    setLastAction(`🔄 ${msg}`);
    setAnnouncement(msg);
    closeSubstitution();
  }, [match, subTeam, subOutIndex, subInIndex, subReason, substitutionContext, compRules.substitutionsPerMatch, updateMatch, notifyUpdateFailed, closeSubstitution, t]);

  /**
   * 교체할 수 없는 부상: 대회 규칙의 경기 포기(retirement.mode)로 기록한다 (확인을 받는다).
   * 기권한 팀 = injuredTeam, 승자 = 상대 팀.
   */
  const handleInjuryRetirement = useCallback(async (injuredTeam: 1 | 2) => {
    if (!match || match.status !== 'in_progress') return;
    const t1n = match.team1Name ?? t('referee.home.team1Default');
    const t2n = match.team2Name ?? t('referee.home.team2Default');
    const retiringName = injuredTeam === 1 ? t1n : t2n;
    const winnerName = injuredTeam === 1 ? t2n : t1n;
    if (!await showConfirm({ message: t('referee.substitution.retireConfirm', { team: retiringName, winner: winnerName }), destructive: true })) return;
    const winnerId = injuredTeam === 1 ? (match.team2Id ?? 'team2') : (match.team1Id ?? 'team1');
    const retiringId = injuredTeam === 1 ? (match.team1Id ?? 'team1') : (match.team2Id ?? 'team2');
    const reason = t('referee.substitution.retireReason');
    const sets = retirementSetsFor({ ...match, type: 'team' }, tournament, injuredTeam, winnerId, retiringId);
    const flags = retirementMatchFlags(resolveCompetitionRules(ruleTour, match.stageId), reason);
    const cs = match.sets?.[match.currentSet ?? 0];
    const score = { player1: cs?.player1Score ?? 0, player2: cs?.player2Score ?? 0 };
    const entry = createScoreHistoryEntry({
      scoringPlayer: winnerName,
      actionPlayer: retiringName,
      actionType: 'retired',
      actionLabel: `${t('referee.substitution.retireLabel')}: ${retiringName} (${reason})`,
      points: 0,
      set: (match.currentSet ?? 0) + 1,
      server: (match.currentServe ?? 'player1') === 'player1' ? t1n : t2n,
      serveNumber: (match.serveCount ?? 0) + 1,
      scoreBefore: score,
      scoreAfter: score,
    });
    const ok = await updateMatch({
      status: 'completed',
      winnerId,
      ...flags,
      sets,
      activeTimeout: null,
      goldenGoalActive: null,
      scoreHistory: [entry, ...(match.scoreHistory ?? [])],
    });
    if (!ok) { notifyUpdateFailed(); return; }
    const msg = t('referee.substitution.retired', { team: retiringName, winner: winnerName });
    setLastAction(msg);
    setAnnouncement(msg);
    closeSubstitution();
    longWhistle();
    if (tournamentId) autoBackupToLocal(tournamentId);
  }, [match, tournament, ruleTour, updateMatch, notifyUpdateFailed, closeSubstitution, longWhistle, tournamentId, t]);

  useEffect(() => {
    if (match?.status !== 'in_progress') return;
    const handler = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.code === 'ArrowLeft') { e.preventDefault(); handleIBSAScore(1, 'goal', 2, false, `${team1Name} ${t('common.scoreActions.goal')}`); }
      if (e.code === 'ArrowRight') { e.preventDefault(); handleIBSAScore(2, 'goal', 2, false, `${team2Name} ${t('common.scoreActions.goal')}`); }
      if (e.code === 'KeyZ') { e.preventDefault(); handleUndo(); }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [match?.status, handleIBSAScore, handleUndo, team1Name, team2Name, t]);

  // Derived values for in_progress view
  const sets = Array.isArray(match?.sets) && match!.sets!.length > 0 ? match!.sets! : [createEmptySet()];
  const currentSetIndex = match?.currentSet ?? 0;
  const currentSet = sets[currentSetIndex] ?? createEmptySet();
  const setWins = setWinsByRules(sets, rules);
  const currentServe = match?.currentServe ?? 'player1';
  const serveCountVal = match?.serveCount ?? 0;
  const serverName = currentServe === 'player1' ? team1Name : team2Name;
  const history: ScoreHistoryEntry[] = match?.scoreHistory ?? [];

  const t1TimeoutsUsed = match?.player1Timeouts ?? 0;
  const t2TimeoutsUsed = match?.player2Timeouts ?? 0;

  const p1PenaltyCounts = computePenaltyCounts(history, team1Name);
  const p2PenaltyCounts = computePenaltyCounts(history, team2Name);
  const p1Warnings = p1PenaltyCounts.warnings;
  const p2Warnings = p2PenaltyCounts.warnings;
  const p1Penalties = p1PenaltyCounts.penalties;
  const p2Penalties = p2PenaltyCounts.penalties;

  // 골든골 동전 던지기 중에는 점수를 넣지 않는다. 골든골 진행 중에는 반칙도 점수다(next_point는 끝내고, goal_only는 점수만).
  const scoringDisabled = !!match?.activeTimeout || showSideChange || pendingSideChange || goldenPhase === 'coin_toss';
  const nonGoalDisabled = scoringDisabled;

  return {
    // data
    match, matchLoading, tournament, updateMatch,
    team1Name, team2Name,
    // state + setters
    announcement, lastAction, setLastAction,
    scoreFlash,
    pendingSideChange, setPendingSideChange,
    sideChangeDismissed, setSideChangeDismissed,
    showHistory, setShowHistory,
    showWarmup, setShowWarmup,
    showSubstitution, setShowSubstitution,
    expandedSection, toggleSection,
    foulClassify, setFoulClassify,
    subTeam, setSubTeam,
    subOutIndex, setSubOutIndex,
    subInIndex, setSubInIndex,
    subReason, setSubReason, subError,
    team1Order, setTeam1Order,
    team2Order, setTeam2Order,
    coinTossStep, setCoinTossStep,
    tossWinner, setTossWinner,
    setCourtChangeByLoser,
    pendingChoice, setPendingChoice,
    // timers & audio
    sideChangeTimer, warmupTimer, timeoutTimer,
    shortWhistle, longWhistle, goalWhistle, initAudio,
    // 경기 시계·골든골 (M0f)
    matchClock, goldenPhase, handleGoldenCoinToss,
    // handlers
    handleStartMatch, handleWarmup, handleWalkover,
    handleIBSAScore, handleUndo, handleChangeServe,
    handleServeMiss, handleDeadBall, handleTimeout,
    handlePenalty, handleQuickFoul, handleClassifyFoul,
    handleSubstitution, openSubstitution, closeSubstitution, handleInjuryRetirement,
    getTeamActivePlayers, getTeamReservePlayers, hasReserves,
    getSubstitutionBlock, canOfferInjuryRetirement, getSubstitutionsLeft,
    substitutionReasons: substitutionReasonsFor(compRules),
    // 출전 명단 (M0h)
    roster1, roster2, compRules, secretLineups, lineupsLoading,
    lineupIssuesFor, lineupErrors, confirmTeamOrder, handleTossWinner,
    // 경기 규칙 (resolveMatchScoring)
    rules,
    // derived
    sets, currentSet, currentSetIndex, setWins, currentServe, serveCountVal, serverName, maxServes,
    history,
    t1TimeoutsUsed, t2TimeoutsUsed,
    p1Warnings, p2Warnings, p1Penalties, p2Penalties,
    showSideChange, scoringDisabled, nonGoalDisabled,
  };
}
