import { useParams, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { hasUndecidedParticipant } from '@shared/utils/bracketSkeleton';
import { useTeamMatchScoring } from '../hooks/useTeamMatchScoring';
import { playersOnCourtOf } from '@shared/rules/serve';
import TimerModal from '../components/TimerModal';
import ScoreHistoryView from '@shared/components/ScoreHistoryView';
import TeamMatchCompletedView from '../components/TeamMatchCompletedView';
import TeamMatchPendingView from '../components/TeamMatchPendingView';
import ActionToast from '../components/ActionToast';
import FoulClassifyOverlay from '../components/FoulClassifyOverlay';
import MatchClockPanel from '../components/MatchClockPanel';

export default function TeamMatchScoring() {
  const { t } = useTranslation();
  const { tournamentId, matchId } = useParams<{ tournamentId: string; matchId: string }>();
  const navigate = useNavigate();
  const s = useTeamMatchScoring(tournamentId, matchId);
  const {
    match, matchLoading, updateMatch,
    team1Name, team2Name,
    announcement, lastAction, setLastAction,
    scoreFlash,
    pendingSideChange, setPendingSideChange,
    setSideChangeDismissed,
    showHistory, setShowHistory,
    showWarmup, setShowWarmup,
    showSubstitution,
    expandedSection, toggleSection,
    foulClassify, setFoulClassify,
    subTeam,
    subOutIndex, setSubOutIndex,
    subInIndex, setSubInIndex,
    team1Order, setTeam1Order,
    team2Order, setTeam2Order,
    coinTossStep, setCoinTossStep,
    tossWinner, setTossWinner,
    setCourtChangeByLoser,
    pendingChoice, setPendingChoice,
    sideChangeTimer, warmupTimer, timeoutTimer,
    shortWhistle, longWhistle, goalWhistle, initAudio,
    matchClock, handleGoldenCoinToss,
    handleStartMatch, handleWarmup, handleWalkover,
    handleIBSAScore, handleUndo, handleChangeServe,
    handleServeMiss, handleDeadBall, handleTimeout,
    handlePenalty, handleQuickFoul, handleClassifyFoul,
    handleSubstitution, openSubstitution, closeSubstitution, handleInjuryRetirement,
    getTeamActivePlayers, getTeamReservePlayers,
    getSubstitutionBlock, canOfferInjuryRetirement, getSubstitutionsLeft, substitutionReasons,
    subReason, setSubReason, subError,
    roster1, roster2, secretLineups, lineupIssuesFor, lineupErrors, confirmTeamOrder, handleTossWinner,
    sets, currentSet, currentSetIndex, setWins, rules, currentServe, serveCountVal, serverName, maxServes,
    history,
    t1TimeoutsUsed, t2TimeoutsUsed,
    p1Warnings, p2Warnings, p1Penalties, p2Penalties,
    showSideChange, scoringDisabled, nonGoalDisabled,
  } = s;

  if (matchLoading) {
    return <div className="flex items-center justify-center min-h-screen"><p className="text-2xl text-gray-400 animate-pulse">{t('common.loading')}</p></div>;
  }

  if (!match) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen gap-4">
        <p className="text-2xl text-red-400">{t('spectator.liveMatch.notFound')}</p>
        <button className="btn btn-primary btn-large" onClick={() => navigate('/referee/games')}>{t('referee.home.title')}</button>
      </div>
    );
  }

  // ===== NOT READY: 앞 경기 결과 대기 중 (빈 슬롯/BYE) — 시작할 수 없음 =====
  if (match.status === 'pending' && hasUndecidedParticipant(match)) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen gap-4 p-4 text-center" role="alert">
        <h1 className="text-2xl font-bold text-orange-300">{t('referee.home.awaitingParticipantsTitle')}</h1>
        <p className="text-lg text-gray-300">{t('referee.home.awaitingParticipantsBody')}</p>
        <button className="btn btn-primary btn-large" onClick={() => navigate('/referee/games')}>{t('referee.home.title')}</button>
      </div>
    );
  }

  // ===== PENDING =====
  if (match.status === 'pending') {
    return (
      <TeamMatchPendingView
        match={match}
        ruleSummary={{ winScore: rules.winScore, setsToWin: rules.setsToWin, maxSets: rules.maxSets, servesPerTurn: maxServes, minLead: rules.minLead }}
        team1Name={team1Name}
        team2Name={team2Name}
        coinTossStep={coinTossStep}
        setCoinTossStep={setCoinTossStep}
        tossWinner={tossWinner}
        setTossWinner={setTossWinner}
        pendingChoice={pendingChoice}
        setPendingChoice={setPendingChoice}
        team1Order={team1Order}
        setTeam1Order={setTeam1Order}
        team2Order={team2Order}
        setTeam2Order={setTeam2Order}
        setCourtChangeByLoser={setCourtChangeByLoser}
        initAudio={initAudio}
        handleStartMatch={handleStartMatch}
        handleWalkover={handleWalkover}
        updateMatch={updateMatch}
        warmupTimer={warmupTimer}
        setShowWarmup={setShowWarmup}
        announcement={announcement}
        roster1={roster1}
        roster2={roster2}
        secretLineups={secretLineups}
        playersOnCourt={playersOnCourtOf(rules)}
        lineupIssuesFor={lineupIssuesFor}
        lineupErrors={lineupErrors}
        confirmTeamOrder={confirmTeamOrder}
        handleTossWinner={handleTossWinner}
      />
    );
  }

  // ===== COMPLETED =====
  if (match.status === 'completed') {
    return <TeamMatchCompletedView match={match} team1Name={team1Name} team2Name={team2Name} rules={rules} />;
  }

  // ===== IN_PROGRESS =====
  return (
    <div className="min-h-screen flex flex-col">
      <div aria-live="assertive" aria-atomic="true" className="sr-only">{announcement}</div>
      <ActionToast message={lastAction} />

      {/* Warmup Timer Modal */}
      {showWarmup && warmupTimer.isRunning && (
        <TimerModal
          title={`🔥 ${t('referee.scoring.warmupStart')}`}
          seconds={warmupTimer.seconds}
          isWarning={warmupTimer.isWarning}
          subtitle={`${t('referee.home.teamMatch')} ${t('referee.scoring.warmupStart')} (90${t('common.time.seconds')})`}
          onClose={() => { warmupTimer.stop(); setShowWarmup(false); longWhistle(); }}
          closeLabel={t('common.done')}
        />
      )}

      {/* Side Change: Phase 1 */}
      {pendingSideChange && !showSideChange && (
        <TimerModal
          title={`${t('common.matchHistory.sideChange')}! (16${t('common.units.point')})`}
          seconds={0}
          isWarning={false}
          subtitle={t('common.matchHistory.sideChange')}
          onClose={async () => {
            setPendingSideChange(false);
            const ok = await updateMatch({ sideChangeStartTime: Date.now() });
            if (!ok) {
              setLastAction('⚠️ ' + t('referee.scoring.conflictError'));
            }
          }}
          closeLabel={`⏱️ ${t('referee.scoring.timeoutTitle.player')} ${t('common.start')}`}
          required
        />
      )}

      {/* Side Change: Phase 2 */}
      {showSideChange && (
        <TimerModal
          title={`${t('common.matchHistory.sideChange')}! (16${t('common.units.point')})`}
          seconds={sideChangeTimer.seconds}
          isWarning={sideChangeTimer.isWarning}
          subtitle={`1${t('common.time.minutes')}`}
          onClose={() => {
            sideChangeTimer.stop();
            setSideChangeDismissed(true);
            updateMatch({ sideChangeStartTime: null });
            longWhistle();
          }}
          closeLabel={t('common.confirm')}
          required
        />
      )}

      {/* Timeout Modal */}
      {match.activeTimeout && (timeoutTimer.isRunning || match.activeTimeout.type === 'referee') && (
        <TimerModal
          title={match.activeTimeout.type === 'medical' ? `🏥 ${t('referee.scoring.timeoutTitle.medical')}` : match.activeTimeout.type === 'referee' ? `🟨 ${t('referee.scoring.timeoutTitle.referee')}` : `⏱️ ${t('referee.scoring.timeoutTitle.player')}`}
          seconds={timeoutTimer.seconds}
          isWarning={timeoutTimer.isWarning}
          subtitle={match.activeTimeout.type === 'referee' ? '' : (match.activeTimeout.playerId === match.team1Id ? team1Name : team2Name)}
          onClose={() => { timeoutTimer.stop(); updateMatch({ activeTimeout: null }); longWhistle(); }}
          closeLabel={t('referee.scoring.timeoutEnd')}
        />
      )}

      {/* Substitution Modal (M0h: 횟수·사유·혼성·자리 승계·재투입 금지, 교체 불가 시 부상 기권 제안) */}
      {showSubstitution && subTeam !== null && (() => {
        const active = getTeamActivePlayers(subTeam);
        const reserves = getTeamReservePlayers(subTeam);
        const subTeamName = subTeam === 1 ? team1Name : team2Name;
        const block = getSubstitutionBlock(subTeam);
        // 교체가 막혔거나, 고른 자리를 맡아 구성(혼성 등)을 맞출 교체 선수가 없으면 경기 포기를 제안한다
        const offerRetire = canOfferInjuryRetirement(subTeam, subOutIndex);
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onKeyDown={e => { if (e.key === 'Escape') closeSubstitution(); }}>
            <div className="bg-gray-800 rounded-xl p-6 w-full max-w-md space-y-4 max-h-[90vh] overflow-y-auto" role="dialog" aria-modal="true" aria-labelledby="sub-dialog-title" aria-describedby="sub-dialog-help">
              <h2 id="sub-dialog-title" className="text-xl font-bold text-indigo-300 text-center">
                <span aria-hidden="true">🔄 </span>{subTeamName} {t('common.matchHistory.substitution')}
              </h2>
              <p id="sub-dialog-help" className="text-sm text-gray-300">{t('referee.substitution.help', { left: getSubstitutionsLeft(subTeam) })}</p>
              {subError && <p role="alert" className="text-red-200 bg-red-900/40 border border-red-500 rounded p-2 text-sm">{subError}</p>}
              {/* 고른 자리를 맡을 수 있는 교체 선수가 없을 때 (항상 있는 live 영역에 내용을 넣어 읽힌다) */}
              <p role="status" aria-live="polite" aria-atomic="true" className={!block && offerRetire && subOutIndex !== null ? 'text-yellow-200 text-sm' : 'sr-only'}>
                {!block && offerRetire && subOutIndex !== null ? t('referee.substitution.noValidForSlot', { name: active.names[subOutIndex] ?? '' }) : ''}
              </p>

              {!block && (
                <>
                  <fieldset>
                    <legend className="text-sm font-bold text-gray-300 mb-2">{t('referee.substitution.outLegend')}</legend>
                    <div className="space-y-1">
                      {active.names.map((name, i) => (
                        <button
                          key={active.ids[i] ?? i}
                          type="button"
                          autoFocus={i === 0}
                          className={`w-full text-left px-3 py-2 rounded text-sm ${subOutIndex === i ? 'bg-red-700 text-white' : 'bg-gray-700 text-gray-200 hover:bg-gray-600'}`}
                          style={{ minHeight: '44px' }}
                          onClick={() => setSubOutIndex(i)}
                          aria-pressed={subOutIndex === i}
                        >
                          {t('referee.substitution.slotLabel', { pos: i + 1, name })}
                        </button>
                      ))}
                    </div>
                  </fieldset>

                  <fieldset>
                    <legend className="text-sm font-bold text-gray-300 mb-2">{t('referee.substitution.inLegend')}</legend>
                    <div className="space-y-1">
                      {reserves.names.map((name, i) => (
                        <button
                          key={reserves.ids[i] ?? i}
                          type="button"
                          className={`w-full text-left px-3 py-2 rounded text-sm ${subInIndex === i ? 'bg-green-700 text-white' : 'bg-gray-700 text-gray-200 hover:bg-gray-600'}`}
                          style={{ minHeight: '44px' }}
                          onClick={() => setSubInIndex(i)}
                          aria-pressed={subInIndex === i}
                        >
                          {name}
                        </button>
                      ))}
                    </div>
                  </fieldset>

                  <fieldset>
                    <legend className="text-sm font-bold text-gray-300 mb-2">{t('referee.substitution.reasonLegend')}</legend>
                    <div className="space-y-1">
                      {substitutionReasons.map(r => (
                        <label key={r} className="flex items-center gap-3 cursor-pointer" style={{ minHeight: '44px' }}>
                          <input type="radio" name="sub-reason" className="w-5 h-5" value={r} checked={subReason === r} onChange={() => setSubReason(r)} />
                          <span>{t(`referee.substitution.reasons.${r}`)}</span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                </>
              )}

              {offerRetire && match.status === 'in_progress' && (
                <div className="border-t border-gray-700 pt-3 space-y-2">
                  <p className="text-sm text-yellow-200">{t('referee.substitution.retireHelp')}</p>
                  <button type="button" className="btn w-full bg-red-800 hover:bg-red-700 text-white" onClick={() => handleInjuryRetirement(subTeam)}>
                    {t('referee.substitution.retireButton', { team: subTeamName })}
                  </button>
                </div>
              )}

              <div className="flex gap-3 pt-2">
                <button
                  type="button"
                  autoFocus={!!block}
                  className="btn flex-1 bg-gray-600 hover:bg-gray-500 text-white"
                  onClick={closeSubstitution}
                >
                  {block ? t('common.close') : t('common.cancel')}
                </button>
                {!block && (
                  <button
                    type="button"
                    className="btn flex-1 bg-indigo-600 hover:bg-indigo-500 text-white"
                    onClick={handleSubstitution}
                  >
                    {t('common.confirm')}
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Header */}
      <div className="bg-gray-900 border-b border-gray-700 px-4 py-2">
        <div className="flex items-center justify-between">
          <button className="btn btn-accent text-sm" onClick={() => navigate('/referee/games')} aria-label={t('referee.home.title')}>← {t('referee.home.title')}</button>
          <div className="text-center">
            <h1 className="text-lg font-bold text-yellow-400">{t('referee.home.teamMatch')}</h1>
            {rules.maxSets > 1 && (
              <>
                <div className="text-sm text-yellow-300">{t('common.matchHistory.setLabel', { num: currentSetIndex + 1 })}/{rules.maxSets}</div>
                <div className="text-sm text-gray-400" aria-label={`${t('common.units.set')} ${setWins.player1} : ${setWins.player2}`}>{t('common.units.set')}: {setWins.player1} - {setWins.player2}</div>
              </>
            )}
          </div>
          <div className="text-sm text-gray-400 text-right">
            {match.courtName && <div>{match.courtName}</div>}
            {match.refereeName && <div>{t('referee.home.mainReferee')}: {match.refereeName}</div>}
            {match.assistantRefereeName && <div>{t('referee.home.assistantReferee')}: {match.assistantRefereeName}</div>}
          </div>
        </div>
      </div>

      {/* Serve */}
      <div className="bg-blue-900/50 px-4 py-1.5 flex items-center justify-center gap-3" role="status" aria-label={`${serverName} ${t('common.matchHistory.serve')} ${serveCountVal + 1}/${maxServes}`}>
        <span className="text-blue-300 font-semibold text-sm">
          🎾 {serverName} {t('common.matchHistory.serve')} {serveCountVal + 1}/{maxServes}
        </span>
        <button className="text-xs text-blue-400 underline" onClick={handleChangeServe} aria-label={t('common.matchHistory.serve')} style={{ minHeight: '44px', minWidth: '44px' }}>{t('common.matchHistory.serve')}</button>
      </div>

      {/* Score display */}
      <div className="flex border-b border-gray-700" aria-live="polite">
        <div className="flex-1 flex flex-col items-center py-3 px-2 border-r border-gray-700" style={currentServe === 'player1' ? { borderLeft: '3px solid rgba(234,179,8,0.4)' } : undefined}>
          <h2 className="text-lg font-bold text-yellow-400">
            {currentServe === 'player1' && <span aria-hidden="true">🎾 </span>}{team1Name}
          </h2>
          <div key={`t1-${scoreFlash}`} className="text-7xl font-bold my-1 text-yellow-400" style={{ animation: 'scoreFlash 0.3s ease-out' }}>
            {currentSet.player1Score}
          </div>
          <div className="flex gap-1.5 mt-1">
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-800/60 text-amber-300 font-bold">W{p1Warnings}</span>
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-red-800/60 text-red-300 font-bold">P{p1Penalties}</span>
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-800/60 text-blue-300 font-bold">T{t1TimeoutsUsed}</span>
          </div>
        </div>
        <div className="flex-1 flex flex-col items-center py-3 px-2" style={currentServe === 'player2' ? { borderRight: '3px solid rgba(6,182,212,0.4)' } : undefined}>
          <h2 className="text-lg font-bold text-cyan-400">
            {currentServe === 'player2' && <span aria-hidden="true">🎾 </span>}{team2Name}
          </h2>
          <div key={`t2-${scoreFlash}`} className="text-7xl font-bold my-1 text-cyan-400" style={{ animation: 'scoreFlash 0.3s ease-out' }}>
            {currentSet.player2Score}
          </div>
          <div className="flex gap-1.5 mt-1">
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-800/60 text-amber-300 font-bold">W{p2Warnings}</span>
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-red-800/60 text-red-300 font-bold">P{p2Penalties}</span>
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-800/60 text-blue-300 font-bold">T{t2TimeoutsUsed}</span>
          </div>
        </div>
      </div>
      <style>{`@keyframes scoreFlash { 0% { transform: scale(1.2); } 100% { transform: scale(1); } }`}</style>

      {/* 경기 시계 (시간 제한 경기) / 골든골 동전 던지기 */}
      <MatchClockPanel clock={matchClock} rawClock={match.clock} side1Name={team1Name} side2Name={team2Name} onGoldenCoinToss={handleGoldenCoinToss} />

      {/* Scoring area */}
      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
        {/* Row 1: 골 +2 */}
        <div className="grid grid-cols-2 gap-3">
          <button className="btn btn-success text-lg py-5 font-bold" disabled={scoringDisabled}
            onClick={() => handleIBSAScore(1, 'goal', 2, false, `${team1Name} ${t('common.scoreActions.goal')}`)}
            aria-label={`${team1Name} ${t('common.scoreActions.goal')} +2`}>
            ⚽ {team1Name}<br/>{t('common.scoreActions.goal')} +2
          </button>
          <button className="btn btn-success text-lg py-5 font-bold" disabled={scoringDisabled}
            onClick={() => handleIBSAScore(2, 'goal', 2, false, `${team2Name} ${t('common.scoreActions.goal')}`)}
            aria-label={`${team2Name} ${t('common.scoreActions.goal')} +2`}>
            ⚽ {team2Name}<br/>{t('common.scoreActions.goal')} +2
          </button>
        </div>

        {/* Row 2: 파울 +1 */}
        <div className="grid grid-cols-2 gap-3">
          <button className="btn bg-yellow-900 hover:bg-yellow-800 text-yellow-200 text-base py-4 font-bold" disabled={nonGoalDisabled}
            onClick={() => handleQuickFoul(1)}
            aria-label={`${team1Name} ${t('common.scoreActions.foul')}, ${team2Name} +1`}>
            🟡 {team1Name} {t('common.scoreActions.foul')}<br/><span className="text-sm font-normal">→ {team2Name} +1</span>
          </button>
          <button className="btn bg-yellow-900 hover:bg-yellow-800 text-yellow-200 text-base py-4 font-bold" disabled={nonGoalDisabled}
            onClick={() => handleQuickFoul(2)}
            aria-label={`${team2Name} ${t('common.scoreActions.foul')}, ${team1Name} +1`}>
            🟡 {team2Name} {t('common.scoreActions.foul')}<br/><span className="text-sm font-normal">→ {team1Name} +1</span>
          </button>
        </div>

        {/* Row 2.5 */}
        <div className="grid grid-cols-2 gap-2">
          <button className="btn bg-purple-700 hover:bg-purple-600 text-white text-base py-3 font-bold" disabled={nonGoalDisabled || match.status !== 'in_progress'}
            onClick={() => handleDeadBall(match.currentServe === 'player1' ? 1 : 2)}
            aria-label={t('common.matchHistory.deadBall', { server: '' }).trim()}>
            🔵 {t('common.matchHistory.deadBall', { server: '' }).trim()}
          </button>
          <button className="btn bg-orange-700 hover:bg-orange-600 text-white text-base py-3 font-bold" disabled={nonGoalDisabled || match.status !== 'in_progress'}
            onClick={handleServeMiss}
            aria-label={t('common.scoreActions.serveMiss')}>
            🎾 {t('common.scoreActions.serveMiss')}
          </button>
        </div>

        {/* Row 3 */}
        <div className="grid grid-cols-3 gap-2">
          <button className="btn btn-danger py-3 text-sm" onClick={handleUndo} disabled={history.length === 0}
            aria-label={t('common.undo')}>↩️ {t('common.cancel')}</button>
          <button className="btn bg-yellow-800 hover:bg-yellow-700 text-white py-3 text-sm" onClick={() => handleTimeout(1, 'referee')} disabled={!!match.activeTimeout}
            aria-label={t('referee.scoring.timeoutTitle.referee')}>
            🟨 {t('referee.scoring.timeoutTitle.referee')}
          </button>
          <button className="btn bg-gray-700 hover:bg-gray-600 text-white py-3 text-sm" onClick={shortWhistle}
            aria-label={t('referee.scoring.whistleServeAriaLabel')} style={{ minHeight: '44px' }}>
            📣 {t('referee.scoring.whistleServeButton')}
          </button>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <button className="btn bg-gray-700 hover:bg-gray-600 text-white py-3 text-sm font-bold" onClick={goalWhistle}
            aria-label={t('referee.scoring.whistleGoalAriaLabel')} style={{ minHeight: '44px' }}>
            ⚽ {t('referee.scoring.whistleGoalButton')}
          </button>
          <button className="btn bg-gray-700 hover:bg-gray-600 text-white py-3 text-sm font-bold" onClick={longWhistle}
            aria-label={t('referee.scoring.whistleEndAriaLabel')} style={{ minHeight: '44px' }}>
            📢 {t('referee.scoring.whistleEndButton')}
          </button>
        </div>

        {/* 접이식: 타임아웃 */}
        <div className="border border-gray-700 rounded-lg overflow-hidden">
          <button className="w-full flex items-center justify-between px-4 py-3 bg-gray-800 hover:bg-gray-750 text-left" onClick={() => toggleSection('timeout')} aria-expanded={expandedSection === 'timeout'}
            aria-label={t('referee.scoring.timeoutTitle.player')}>
            <span className="text-sm font-bold text-gray-300" aria-hidden="true">⏱️ {t('referee.scoring.timeoutTitle.player')}</span>
            <span className="text-gray-400" aria-hidden="true">{expandedSection === 'timeout' ? '▲' : '▼'}</span>
          </button>
          {expandedSection === 'timeout' && (
            <div className="px-3 py-3 space-y-2 bg-gray-900/50">
              <div className="grid grid-cols-2 gap-2">
                <button className="btn btn-secondary text-sm py-2" onClick={() => handleTimeout(1, 'player')} disabled={t1TimeoutsUsed >= 1 || !!match.activeTimeout}
                  aria-label={`${team1Name} ${t('referee.scoring.timeoutTitle.player')} (${1 - t1TimeoutsUsed}/1)`}>
                  ⏱️ {team1Name} {t('referee.scoring.timeoutTitle.player')} ({1 - t1TimeoutsUsed}/1)
                </button>
                <button className="btn btn-secondary text-sm py-2" onClick={() => handleTimeout(2, 'player')} disabled={t2TimeoutsUsed >= 1 || !!match.activeTimeout}
                  aria-label={`${team2Name} ${t('referee.scoring.timeoutTitle.player')} (${1 - t2TimeoutsUsed}/1)`}>
                  ⏱️ {team2Name} {t('referee.scoring.timeoutTitle.player')} ({1 - t2TimeoutsUsed}/1)
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button className="btn bg-teal-800 hover:bg-teal-700 text-white text-sm py-2" onClick={() => handleTimeout(1, 'medical')} disabled={!!match.activeTimeout || history.filter(h => h.actionType === 'timeout_medical' && h.actionPlayer === team1Name).length >= 1}
                  aria-label={`${team1Name} ${t('referee.scoring.timeoutTitle.medical')} (${1 - history.filter(h => h.actionType === 'timeout_medical' && h.actionPlayer === team1Name).length}/1)`}>
                  🏥 {team1Name} {t('referee.scoring.timeoutTitle.medical')} ({1 - history.filter(h => h.actionType === 'timeout_medical' && h.actionPlayer === team1Name).length}/1)
                </button>
                <button className="btn bg-teal-800 hover:bg-teal-700 text-white text-sm py-2" onClick={() => handleTimeout(2, 'medical')} disabled={!!match.activeTimeout || history.filter(h => h.actionType === 'timeout_medical' && h.actionPlayer === team2Name).length >= 1}
                  aria-label={`${team2Name} ${t('referee.scoring.timeoutTitle.medical')} (${1 - history.filter(h => h.actionType === 'timeout_medical' && h.actionPlayer === team2Name).length}/1)`}>
                  🏥 {team2Name} {t('referee.scoring.timeoutTitle.medical')} ({1 - history.filter(h => h.actionType === 'timeout_medical' && h.actionPlayer === team2Name).length}/1)
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 접이식: 벌점 */}
        <div className="border border-gray-700 rounded-lg overflow-hidden">
          <button className="w-full flex items-center justify-between px-4 py-3 bg-gray-800 hover:bg-gray-750 text-left" onClick={() => toggleSection('penalty')} aria-expanded={expandedSection === 'penalty'}
            aria-label={t('referee.scoring.penaltySection')}>
            <span className="text-sm font-bold text-gray-300" aria-hidden="true">🔴 {t('referee.scoring.penaltySection')}</span>
            <span className="text-gray-400" aria-hidden="true">{expandedSection === 'penalty' ? '▲' : '▼'}</span>
          </button>
          {expandedSection === 'penalty' && (
            <div className="px-3 py-3 space-y-2 bg-gray-900/50">
              <div className="grid grid-cols-2 gap-2">
                {(['penalty_table_pushing', 'penalty_electronic', 'penalty_talking'] as const).map(pType => {
                  const label = t(`common.scoreActions.${pType === 'penalty_table_pushing' ? 'penaltyTablePushing' : pType === 'penalty_electronic' ? 'penaltyElectronic' : 'penaltyTalking'}`);
                  return (
                  <button key={`t1-${pType}`} className="btn bg-red-900/70 hover:bg-red-800 text-red-200 text-xs py-2 rounded" disabled={scoringDisabled}
                    onClick={() => handlePenalty(1, pType)}
                    aria-label={`${team1Name} ${label}`}>
                    {team1Name} {label}
                  </button>
                  );
                })}
                {(['penalty_table_pushing', 'penalty_electronic', 'penalty_talking'] as const).map(pType => {
                  const label = t(`common.scoreActions.${pType === 'penalty_table_pushing' ? 'penaltyTablePushing' : pType === 'penalty_electronic' ? 'penaltyElectronic' : 'penaltyTalking'}`);
                  return (
                  <button key={`t2-${pType}`} className="btn bg-red-900/70 hover:bg-red-800 text-red-200 text-xs py-2 rounded" disabled={scoringDisabled}
                    onClick={() => handlePenalty(2, pType)}
                    aria-label={`${team2Name} ${label}`}>
                    {team2Name} {label}
                  </button>
                  );
                })}
              </div>
              <div className="border-t border-red-800 pt-2">
                <p className="text-[10px] text-red-400 mb-1">{t('referee.scoring.gogglesTouchHint')}</p>
                <div className="grid grid-cols-2 gap-2">
                  <button className="btn bg-red-800 hover:bg-red-700 text-white text-xs py-2 rounded font-bold"
                    disabled={scoringDisabled}
                    onClick={() => handleIBSAScore(1, 'mask_touch', 2, true, t('referee.scoring.gogglesTouchButton', { name: team1Name }))}
                    aria-label={t('referee.scoring.gogglesTouchAriaLabel', { name: team1Name, opponent: team2Name })} style={{ minHeight: '44px' }}>
                    🥽 {t('referee.scoring.gogglesTouchButton', { name: team1Name })}
                  </button>
                  <button className="btn bg-red-800 hover:bg-red-700 text-white text-xs py-2 rounded font-bold"
                    disabled={scoringDisabled}
                    onClick={() => handleIBSAScore(2, 'mask_touch', 2, true, t('referee.scoring.gogglesTouchButton', { name: team2Name }))}
                    aria-label={t('referee.scoring.gogglesTouchAriaLabel', { name: team2Name, opponent: team1Name })} style={{ minHeight: '44px' }}>
                    🥽 {t('referee.scoring.gogglesTouchButton', { name: team2Name })}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 접이식: 기타 */}
        <div className="border border-gray-700 rounded-lg overflow-hidden">
          <button className="w-full flex items-center justify-between px-4 py-3 bg-gray-800 hover:bg-gray-750 text-left" onClick={() => toggleSection('etc')} aria-expanded={expandedSection === 'etc'}
            aria-label={t('referee.scoring.otherActions')}>
            <span className="text-sm font-bold text-gray-300" aria-hidden="true">⚙️ {t('common.scoreActions.walkover')}</span>
            <span className="text-gray-400" aria-hidden="true">{expandedSection === 'etc' ? '▲' : '▼'}</span>
          </button>
          {expandedSection === 'etc' && (
            <div className="px-4 py-3 space-y-3 bg-gray-900/50">
              {!match.warmupUsed && (match.currentSet ?? 0) === 0 && (
                <div className="flex gap-3">
                  <button className="btn flex-1 bg-orange-700 hover:bg-orange-600 text-white" onClick={handleWarmup}
                    aria-label={`${t('referee.scoring.warmupStart')} 90${t('common.time.seconds')}`}>
                    🔥 {t('referee.scoring.warmupStart')} 90{t('common.time.seconds')}
                  </button>
                </div>
              )}
              {/* 선수 교체: 항상 보인다. 할 수 없으면 대화상자가 이유를 알려 주고, 부상이면 경기 포기를 제안한다 (M0h) */}
              <div className="grid grid-cols-2 gap-2">
                {([1, 2] as const).map(n => {
                  const name = n === 1 ? team1Name : team2Name;
                  const left = getSubstitutionsLeft(n);
                  return (
                    <button key={n} type="button" className="btn bg-indigo-700 hover:bg-indigo-600 text-white text-sm py-2 rounded"
                      onClick={() => openSubstitution(n)}
                      aria-label={t('referee.substitution.openAria', { team: name, left })}>
                      <span aria-hidden="true">🔄 </span>{name} {t('common.matchHistory.substitution')} ({t('referee.substitution.left', { left })})
                    </button>
                  );
                })}
              </div>
              <div className="border-t border-gray-700 pt-3">
                <div className="grid grid-cols-2 gap-2">
                  <button className="btn bg-gray-700 hover:bg-gray-600 text-gray-300 text-sm py-2" onClick={() => handleWalkover(1)} disabled={match.status !== 'in_progress' && match.status !== 'pending'}
                    aria-label={`${team1Name} ${t('common.scoreActions.walkover')}`}>{team1Name} {t('common.scoreActions.walkover')}</button>
                  <button className="btn bg-gray-700 hover:bg-gray-600 text-gray-300 text-sm py-2" onClick={() => handleWalkover(2)} disabled={match.status !== 'in_progress' && match.status !== 'pending'}
                    aria-label={`${team2Name} ${t('common.scoreActions.walkover')}`}>{team2Name} {t('common.scoreActions.walkover')}</button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* History */}
        <div>
          <button className="text-sm text-gray-400 underline mb-2" onClick={() => setShowHistory(!showHistory)} style={{ minHeight: '44px' }}
            aria-expanded={showHistory} aria-label={t('common.matchHistory.title')}>
            <span aria-hidden="true">{showHistory ? '▲' : '▼'}</span> {showHistory ? t('common.matchHistory.title') : t('common.matchHistory.titleWithCount', { count: history.length })}
          </button>
          {showHistory && history.length > 0 && (
            <div className="w-full">
              <ScoreHistoryView history={history} sets={sets} />
            </div>
          )}
        </div>
      </div>

      {/* Foul classification overlay */}
      {foulClassify && (
        <FoulClassifyOverlay
          playerName={foulClassify.player === 1 ? team1Name : team2Name}
          player={foulClassify.player}
          onClassify={handleClassifyFoul}
          onPenalty={async (player, penaltyType) => {
            await handleUndo();
            setFoulClassify(null);
            handlePenalty(player, penaltyType);
          }}
          onDismiss={() => setFoulClassify(null)}
        />
      )}
    </div>
  );
}
