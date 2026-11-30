import { useMemo, useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@shared/hooks/useAuth';
import { useMatches, useTournament } from '@shared/hooks/useFirebase';
import { flowGroupLabel } from '@shared/utils/flowText';
import { hasUndecidedParticipant } from '@shared/utils/bracketSkeleton';
import { divisionIdOfMatch, divisionView, hasDivisionNodes, matchDivisionName } from '@shared/rules/divisions';
import type { Match, MatchStatus } from '@shared/types';
import NextOnTables from '@shared/components/NextOnTables';

const STATUS_COLORS: Record<MatchStatus, string> = {
  in_progress: 'bg-green-700 text-green-100',
  pending: 'bg-yellow-700 text-yellow-100',
  completed: 'bg-gray-600 text-gray-200',
};

export default function RefereeHome() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { session } = useAuth();
  const tournamentId = session?.tournamentId ?? null;
  const { matches, loading } = useMatches(tournamentId);
  // 흐름 조 ID(기계가 만든 값)를 '상위 그룹 1조'처럼 읽을 수 있는 이름으로 바꾸는 데 쓴다
  const { tournament } = useTournament(tournamentId);

  const [viewMode, setViewMode] = useState<'active' | 'completed'>('active');
  const [showOnlyMine, setShowOnlyMine] = useState(true);
  const [recoveryMatch, setRecoveryMatch] = useState<{ tournamentId: string; matchId: string } | null>(null);

  const myRefereeId = session?.refereeId;

  // Check localStorage for an active match on mount (session recovery)
  useEffect(() => {
    try {
      const stored = localStorage.getItem('showdown_active_match');
      if (stored) {
        const parsed = JSON.parse(stored) as { tournamentId: string; matchId: string };
        if (parsed.tournamentId && parsed.matchId) {
          // eslint-disable-next-line react-hooks/set-state-in-effect
          setRecoveryMatch(parsed);
        }
      }
    } catch {
      // ignore parse errors
    }
  }, []);

  const STATUS_LABELS: Record<MatchStatus, string> = {
    in_progress: `\u25B6 ${t('common.matchStatus.inProgress')}`,
    pending: `\u23F3 ${t('common.matchStatus.pending')}`,
    completed: `\u2713 ${t('common.matchStatus.completed')}`,
  };

  function getMatchLabel(match: Match): string {
    if (match.type === 'team') {
      return `${match.team1Name ?? t('referee.home.team1Default')} vs ${match.team2Name ?? t('referee.home.team2Default')}`;
    }
    return `${match.player1Name ?? t('referee.home.player1Default')} vs ${match.player2Name ?? t('referee.home.player2Default')}`;
  }

  function getCurrentScore(match: Match): string | null {
    if (match.status !== 'in_progress' || !match.sets || match.currentSet === undefined) return null;
    const currentSetData = match.sets[match.currentSet];
    if (!currentSetData) return null;
    return `${currentSetData.player1Score} - ${currentSetData.player2Score}`;
  }

  // Filter: show only matches assigned to this referee (as main or assistant)
  const filteredMatches = useMemo(() =>
    showOnlyMine && myRefereeId
      ? matches.filter(m => m.refereeId === myRefereeId || m.assistantRefereeId === myRefereeId)
      : matches,
  [matches, showOnlyMine, myRefereeId]);

  // Active matches: pending or in_progress (sorted by date/time)
  const activeMatches = useMemo(() =>
    filteredMatches.filter(m => m.status === 'pending' || m.status === 'in_progress').sort((a, b) => {
      // in_progress first, then pending
      if (a.status !== b.status) return a.status === 'in_progress' ? -1 : 1;
      const dateA = a.scheduledDate || '';
      const dateB = b.scheduledDate || '';
      if (dateA !== dateB) return dateA.localeCompare(dateB);
      return (a.scheduledTime || '').localeCompare(b.scheduledTime || '');
    }),
  [filteredMatches]);

  // Completed matches (newest first)
  const completedMatches = useMemo(() =>
    filteredMatches.filter(m => m.status === 'completed').sort((a, b) => {
      const dateA = a.scheduledDate || '';
      const dateB = b.scheduledDate || '';
      if (dateA !== dateB) return dateB.localeCompare(dateA);
      return (b.scheduledTime || '').localeCompare(a.scheduledTime || '');
    }),
  [filteredMatches]);

  const currentList = viewMode === 'active' ? activeMatches : completedMatches;

  const handleMatchClick = (match: Match) => {
    if (match.type === 'team') {
      navigate(`/referee/team/${tournamentId}/${match.id}`);
    } else {
      navigate(`/referee/match/${tournamentId}/${match.id}`);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[50vh]">
        <p className="text-2xl text-gray-400 animate-pulse">{t('referee.home.loadingMatches')}</p>
      </div>
    );
  }

  return (
    <div className="p-4 max-w-2xl mx-auto">
      <h1 className="text-2xl font-bold text-yellow-400 mb-4 text-center">{t('referee.home.title')}</h1>

      {/* 테이블별 지금·다음 경기와 지연 (관리자 일정 표와 같은 계산, M1e) */}
      <NextOnTables matches={matches} tournament={tournament} />

      {/* Active match recovery prompt */}
      {recoveryMatch && (
        <div className="card border-yellow-500 mb-4 p-4 text-center">
          <p className="text-yellow-300 font-bold mb-2">{t('referee.home.activeMatchRecovery')}</p>
          <div className="flex justify-center gap-2">
            <button
              className="btn btn-primary"
              onClick={() => {
                // Determine if it's a team or individual match from the matches list
                const found = matches.find(m => m.id === recoveryMatch.matchId);
                if (found?.type === 'team') {
                  navigate(`/referee/team/${recoveryMatch.tournamentId}/${recoveryMatch.matchId}`);
                } else {
                  navigate(`/referee/match/${recoveryMatch.tournamentId}/${recoveryMatch.matchId}`);
                }
                setRecoveryMatch(null);
              }}
            >
              {t('referee.home.continueMatch')}
            </button>
            <button
              className="btn btn-secondary"
              onClick={() => {
                localStorage.removeItem('showdown_active_match');
                setRecoveryMatch(null);
              }}
            >
              {t('referee.home.dismissRecovery')}
            </button>
          </div>
        </div>
      )}

      {/* Tab buttons */}
      <div className="flex justify-center gap-2 mb-4" role="tablist" aria-label={t('referee.home.viewModeAriaLabel')}>
        <button
          role="tab"
          aria-selected={viewMode === 'active'}
          className={`px-4 py-2 rounded-lg font-bold text-sm transition-colors ${viewMode === 'active' ? 'bg-yellow-500 text-black' : 'bg-gray-700 text-gray-300 hover:bg-gray-600'}`}
          onClick={() => setViewMode('active')}
        >
          {t('referee.home.activeTab')} ({activeMatches.length})
        </button>
        <button
          role="tab"
          aria-selected={viewMode === 'completed'}
          className={`px-4 py-2 rounded-lg font-bold text-sm transition-colors ${viewMode === 'completed' ? 'bg-yellow-500 text-black' : 'bg-gray-700 text-gray-300 hover:bg-gray-600'}`}
          onClick={() => setViewMode('completed')}
        >
          {t('referee.home.completedTab')} ({completedMatches.length})
        </button>
      </div>
      <div className="flex justify-center gap-2 mb-6">
        <button
          className={`px-3 py-1.5 rounded text-xs font-bold transition-colors ${showOnlyMine ? 'bg-blue-600 text-white' : 'bg-gray-700 text-gray-300'}`}
          onClick={() => setShowOnlyMine(true)}
          aria-pressed={showOnlyMine}
        >
          {t('referee.home.myMatches')}
        </button>
        <button
          className={`px-3 py-1.5 rounded text-xs font-bold transition-colors ${!showOnlyMine ? 'bg-blue-600 text-white' : 'bg-gray-700 text-gray-300'}`}
          onClick={() => setShowOnlyMine(false)}
          aria-pressed={!showOnlyMine}
        >
          {t('referee.home.allMatches')}
        </button>
      </div>

      {currentList.length === 0 ? (
        <div className="card text-center py-12">
          <p className="text-xl text-gray-400">
            {viewMode === 'active' ? t('referee.home.noActiveMatches') : t('referee.home.noCompletedMatches')}
          </p>
          {showOnlyMine && matches.length > 0 && (
            <p className="text-sm text-gray-500 mt-2">
              {t('referee.home.tryAllMatches')}
            </p>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3" role="list" aria-label={`${t('referee.home.title')} (${currentList.length})`}>
          {currentList.map((match, matchIdx) => {
            const score = getCurrentScore(match);
            // 앞 경기 결과를 기다리는 경기(빈 슬롯/BYE)는 시작할 수 없다.
            // disabled 대신 aria-disabled로 두어 스크린리더 사용자도 목록에서 찾고 이유를 들을 수 있게 한다.
            const notReady = match.status === 'pending' && hasUndecidedParticipant(match);
            const notReadyId = `match-not-ready-${match.id}`;
            // 부(M1d): 부가 여럿이면 경기의 부 이름을 보이고 읽는다. 조 이름은 그 부의 단계에서 찾는다.
            const divisionName = tournament ? matchDivisionName(tournament, match) : '';
            const groupTour = tournament && hasDivisionNodes(tournament) ? divisionView(tournament, divisionIdOfMatch(tournament, match)) : tournament;
            return (
              <button
                key={match.id}
                role="listitem"
                aria-setsize={currentList.length}
                aria-posinset={matchIdx + 1}
                aria-disabled={notReady || undefined}
                aria-describedby={notReady ? notReadyId : undefined}
                className={`card w-full text-left transition-colors ${notReady ? 'opacity-70 cursor-not-allowed' : 'hover:border-yellow-400 cursor-pointer'}`}
                onClick={() => { if (!notReady) handleMatchClick(match); }}
                aria-label={`${divisionName ? `${divisionName}, ` : ''}${getMatchLabel(match)}, ${STATUS_LABELS[match.status]}${match.courtName ? `, ${t('referee.home.court')} ${match.courtName}` : ''}${match.scheduledTime ? `, ${match.scheduledTime}` : ''}`}
              >
                <div className="flex items-center justify-between mb-2">
                  <div className="flex items-center gap-2">
                    {match.type === 'team' && (
                      <span className="px-2 py-0.5 rounded bg-purple-700 text-purple-100 text-xs font-bold">{t('referee.home.teamMatch')}</span>
                    )}
                    {divisionName && <span className="px-2 py-0.5 rounded bg-indigo-800 text-indigo-100 text-xs font-bold">{divisionName}</span>}
                    <span className="text-lg font-bold">{getMatchLabel(match)}</span>
                    {match.roundLabel && <span className="text-xs bg-gray-700 px-2 py-0.5 rounded">{match.roundLabel}</span>}
                    {match.groupId && <span className="text-xs bg-blue-900 px-2 py-0.5 rounded">{flowGroupLabel(groupTour, match.groupId, t) ?? `${match.groupId}${t('common.units.group')}`}</span>}
                  </div>
                  <span className={`px-3 py-1 rounded-full text-sm font-bold ${STATUS_COLORS[match.status]}`}>
                    {STATUS_LABELS[match.status]}
                  </span>
                </div>
                <div className="flex items-center gap-4 text-gray-400 text-sm">
                  {match.courtName && <span>{t('referee.home.court')}: {match.courtName}</span>}
                  {match.scheduledDate && <span>{match.scheduledDate}</span>}
                  {match.scheduledTime && <span>{match.scheduledTime}</span>}
                  {match.refereeName && <span>{t('referee.home.mainReferee')}: {match.refereeName}</span>}
                  {match.assistantRefereeName && <span>{t('referee.home.assistantReferee')}: {match.assistantRefereeName}</span>}
                </div>
                {score && (
                  <div className="mt-2 text-2xl font-bold text-cyan-400" aria-live="polite">
                    {score}
                  </div>
                )}
                {notReady && (
                  <p id={notReadyId} className="mt-2 text-sm font-bold text-orange-300">
                    {t('referee.home.awaitingParticipants')}
                  </p>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Practice mode link */}
      <div className="mt-6 text-center">
        <button
          className="btn btn-accent"
          onClick={() => navigate('/referee/practice')}
          aria-label={t('referee.login.practiceAriaLabel')}
        >
          {t('referee.login.practiceMode')}
        </button>
      </div>
    </div>
  );
}
