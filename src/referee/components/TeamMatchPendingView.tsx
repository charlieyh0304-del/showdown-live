import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { showError } from '@shared/utils/toast';
import type { CompositionIssue, LineupSide, RosterEntry, TeamLineup } from '@shared/rules/teamComposition';
import { benchOf, initialOrder, replaceInOrder, substitutesFor } from '../hooks/lineupModel';

type CoinTossStep = 'team_order' | 'toss' | 'choice' | 'court_change' | 'warmup_ask';
type TossWinner = 'team1' | 'team2' | null;
type PendingChoice = 'serve' | 'receive' | null;
type Order = { ids: string[]; names: string[] };
type SetOrder = (o: Order) => void;

interface MatchLike {
  team1?: { coachName?: string };
  team2?: { coachName?: string };
  courtName?: string;
  lineupRevealedAt?: number | null;
  team1Lineup?: TeamLineup | null;
  team2Lineup?: TeamLineup | null;
}

interface Props {
  match: MatchLike;
  team1Name: string;
  team2Name: string;
  coinTossStep: CoinTossStep;
  setCoinTossStep: (s: CoinTossStep) => void;
  tossWinner: TossWinner;
  setTossWinner: (w: TossWinner) => void;
  pendingChoice: PendingChoice;
  setPendingChoice: (c: PendingChoice) => void;
  team1Order: Order;
  setTeam1Order: SetOrder;
  team2Order: Order;
  setTeam2Order: SetOrder;
  setCourtChangeByLoser: (b: boolean) => void;
  initAudio: () => void;
  handleStartMatch: (winner: 'team1' | 'team2', choice: 'serve' | 'receive') => Promise<void>;
  handleWalkover: (winnerSide: 1 | 2) => void | Promise<void>;
  updateMatch: (patch: Record<string, unknown>) => Promise<unknown>;
  warmupTimer: { start: (seconds: number) => void };
  setShowWarmup: (b: boolean) => void;
  /** 이 경기의 규칙 요약 (대회 규칙 resolveMatchScoring에서): 목표 점수·세트·서브 수·2점 차 */
  ruleSummary: { winScore: number; setsToWin: number; maxSets: number; servesPerTurn: number; minLead: number };
  // ===== 출전 명단 (M0h) =====
  /** 화면 낭독기 알림 (명단 공개 등). 이 화면의 aria-live 영역에 읽힌다. */
  announcement?: string;
  roster1?: RosterEntry[];
  roster2?: RosterEntry[];
  /** 미리 낸 비공개 라인업 (동전 던지기 전, 관리자·심판만 읽음) */
  secretLineups?: { team1: TeamLineup | null; team2: TeamLineup | null };
  playersOnCourt?: number;
  /** 지금 순서의 검사 결과 (대회 규칙) */
  lineupIssuesFor?: (side: LineupSide) => CompositionIssue[];
  /** 마지막 확정 시도의 오류 (오류 요약) */
  lineupErrors?: { side: LineupSide; issue: CompositionIssue }[];
  /** 출전 순서 확정 (오류가 있으면 false) */
  confirmTeamOrder?: () => Promise<boolean>;
  /** 동전 던지기 승자 결정 + 명단 공개 */
  handleTossWinner?: (winner: 'team1' | 'team2') => Promise<void>;
}

/**
 * 팀전 점수판 — 대기(pending) 상태 뷰
 * 출전 순서(미리 낸 라인업 확인 또는 심판 입력, 규칙 검사) → 코인토스(두 팀 명단 공개) → 서브/리시브 선택(상대 순서를 보고) → 코트 변경 → 워밍업/시작
 */
export default function TeamMatchPendingView({
  match,
  team1Name,
  team2Name,
  coinTossStep,
  setCoinTossStep,
  tossWinner,
  setTossWinner,
  pendingChoice,
  setPendingChoice,
  team1Order,
  setTeam1Order,
  team2Order,
  setTeam2Order,
  setCourtChangeByLoser,
  initAudio,
  handleStartMatch,
  handleWalkover,
  updateMatch,
  warmupTimer,
  setShowWarmup,
  ruleSummary,
  announcement = '',
  roster1 = [],
  roster2 = [],
  secretLineups = { team1: null, team2: null },
  playersOnCourt = 3,
  lineupIssuesFor,
  lineupErrors = [],
  confirmTeamOrder,
  handleTossWinner,
}: Props) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [localMsg, setLocalMsg] = useState('');
  const summaryRef = useRef<HTMLDivElement>(null);
  const [focusSummary, setFocusSummary] = useState(0);

  // 확정 실패 시 오류 요약으로 초점 이동
  useEffect(() => {
    if (focusSummary > 0) summaryRef.current?.focus();
  }, [focusSummary]);

  const teamName = (side: LineupSide) => (side === 'team1' ? team1Name : team2Name);
  const issueText = (i: CompositionIssue) => t(`common.teamComposition.issues.${i.code}`, i.params ?? {});
  const focusLater = (id: string) => requestAnimationFrame(() => document.getElementById(id)?.focus());

  /** 공개된 명단(또는 확정한 순서)을 읽기 쉬운 목록으로 */
  const renderLineupSummary = (side: LineupSide, headingLevel: 'h3' | 'h4' = 'h3') => {
    const revealed = side === 'team1' ? match.team1Lineup : match.team2Lineup;
    const order = side === 'team1' ? team1Order : team2Order;
    const names = revealed?.names ?? order.names;
    const subs = revealed?.substituteNames ?? [];
    const captainId = revealed?.captainId;
    const ids = revealed?.order ?? order.ids;
    const H = headingLevel;
    return (
      <div className="bg-gray-800 rounded p-3">
        <H className={`font-bold ${side === 'team1' ? 'text-yellow-400' : 'text-cyan-400'}`}>{t('referee.lineup.orderOf', { team: teamName(side) })}</H>
        <ol className="list-decimal list-inside text-white">
          {names.map((n, i) => (
            <li key={ids[i] ?? i}>{n}{captainId && ids[i] === captainId ? ` (${t('referee.lineup.captain')})` : ''}</li>
          ))}
        </ol>
        {subs.length > 0 && <p className="text-sm text-gray-300 mt-1">{t('referee.lineup.substitutes')}: {subs.join(', ')}</p>}
      </div>
    );
  };

  return (
    <div className="flex flex-col items-center justify-center min-h-screen gap-8 p-4">
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">{localMsg}</div>
      <div className="sr-only" aria-live="assertive" aria-atomic="true">{announcement}</div>
      <h1 className="text-3xl font-bold text-yellow-400">{t('referee.home.teamMatch')} {t('referee.scoring.matchStartLabel')}</h1>
      <div className="flex items-center gap-8 text-2xl">
        <div className="text-center">
          <span className="text-yellow-400 font-bold">{team1Name}</span>
          {match.team1?.coachName && <div className="text-sm text-gray-400">{match.team1.coachName}</div>}
        </div>
        <span className="text-gray-400">vs</span>
        <div className="text-center">
          <span className="text-cyan-400 font-bold">{team2Name}</span>
          {match.team2?.coachName && <div className="text-sm text-gray-400">{match.team2.coachName}</div>}
        </div>
      </div>
      <p className="text-lg text-gray-400 text-center">{t('referee.scoring.matchRuleSummary', {
        points: ruleSummary.winScore,
        sets: ruleSummary.maxSets > 1 ? t('referee.scoring.ruleBestOf', { max: ruleSummary.maxSets, win: ruleSummary.setsToWin }) : t('referee.scoring.ruleSingleSet'),
        serves: ruleSummary.servesPerTurn,
        lead: ruleSummary.minLead >= 2 ? t('referee.scoring.ruleWinBy2') : t('referee.scoring.ruleNoWinBy2'),
      })}</p>
      {match.courtName && <p className="text-gray-400 text-center">{t('referee.home.court')}: {match.courtName}</p>}

      {/* 공개 뒤에는 순서를 고칠 수 없다 (훅이 동전 던지기 단계로 넘긴다) */}
      {coinTossStep === 'team_order' && !match.lineupRevealedAt && (() => {
        const swapOrder = (side: LineupSide, setter: SetOrder, order: Order, i: number, dir: -1 | 1) => {
          const j = i + dir;
          if (j < 0 || j >= order.ids.length) return;
          const newIds = [...order.ids];
          const newNames = [...order.names];
          [newIds[i], newIds[j]] = [newIds[j], newIds[i]];
          [newNames[i], newNames[j]] = [newNames[j], newNames[i]];
          setter({ ids: newIds, names: newNames });
          setLocalMsg(t('referee.lineup.moved', { name: order.names[i], pos: j + 1, team: teamName(side) }));
          // 맨 끝으로 가서 버튼이 비활성화되면 반대 버튼으로 초점
          const dirName = dir === -1 ? 'up' : 'down';
          const edge = (dir === -1 && j === 0) || (dir === 1 && j === order.ids.length - 1);
          focusLater(`lineup-${side}-${j}-${edge ? (dirName === 'up' ? 'down' : 'up') : dirName}`);
        };
        const renderOrder = (side: LineupSide, order: Order, setter: SetOrder, roster: RosterEntry[], color: string) => {
          const lineup = secretLineups[side];
          const bench = benchOf(roster, order.ids);
          const subs = substitutesFor(lineup, roster, order.ids);
          const subNames = subs.map(id => roster.find(r => r.playerId === id)?.name || id);
          const issues = lineupIssuesFor?.(side) ?? [];
          const fromLineup = lineup ? initialOrder(lineup, roster, playersOnCourt) : null;
          const differs = !!fromLineup && fromLineup.ids.join(',') !== order.ids.join(',');
          const genderLabel = (id: string) => {
            const g = roster.find(r => r.playerId === id)?.gender;
            return g === 'male' ? t('common.gender.male') : g === 'female' ? t('common.gender.female') : '';
          };
          return (
            <fieldset id={`lineup-${side}`} tabIndex={-1} className="border border-gray-700 rounded p-3 focus:outline-none focus:ring-2 focus:ring-yellow-400">
              <legend className={`text-sm font-bold ${color} px-1`}>{teamName(side)}</legend>
              <p className="text-sm text-gray-300 mb-2">
                {lineup
                  ? t('referee.lineup.submittedStatus', { by: lineup.submittedByName || t(`referee.lineup.by.${lineup.submittedBy === 'referee' ? 'referee' : lineup.submittedBy === 'chatbot' ? 'chatbot' : 'admin'}`) })
                  : t('referee.lineup.notSubmittedStatus')}
              </p>
              <ol className="space-y-1" aria-label={t('referee.lineup.orderOf', { team: teamName(side) })}>
                {order.names.map((name, i) => (
                  <li key={order.ids[i] ?? i} className="flex flex-wrap items-center gap-2 bg-gray-700 rounded px-3 py-2">
                    <span className="text-gray-400 text-sm w-6" aria-hidden="true">{i + 1}</span>
                    <span className="flex-1 text-white">
                      <span className="sr-only">{t('referee.lineup.position', { pos: i + 1 })} </span>{name}
                      {genderLabel(order.ids[i]) && <span className="ml-1 text-xs text-gray-300">({genderLabel(order.ids[i])})</span>}
                      {lineup?.captainId === order.ids[i] && <span className="ml-1 text-xs text-yellow-300">({t('referee.lineup.captain')})</span>}
                    </span>
                    <button id={`lineup-${side}-${i}-up`} type="button" className="text-gray-400 hover:text-white px-1" disabled={i === 0} onClick={() => swapOrder(side, setter, order, i, -1)} style={{ minHeight: '44px', minWidth: '44px' }} aria-label={`${name} ${t('admin.tournamentDetail.bracketTab.orderUpAriaLabel')}`}><span aria-hidden="true">▲</span></button>
                    <button id={`lineup-${side}-${i}-down`} type="button" className="text-gray-400 hover:text-white px-1" disabled={i === order.names.length - 1} onClick={() => swapOrder(side, setter, order, i, 1)} style={{ minHeight: '44px', minWidth: '44px' }} aria-label={`${name} ${t('admin.tournamentDetail.bracketTab.orderDownAriaLabel')}`}><span aria-hidden="true">▼</span></button>
                    {bench.length > 0 && (
                      <select
                        className="input text-sm"
                        value=""
                        aria-label={t('referee.lineup.replaceAria', { pos: i + 1, name, team: teamName(side) })}
                        onChange={e => {
                          const p = bench.find(b => b.playerId === e.target.value);
                          if (!p) return;
                          setter(replaceInOrder(order, i, p));
                          setLocalMsg(t('referee.lineup.replaced', { pos: i + 1, out: name, in: p.name, team: teamName(side) }));
                        }}
                      >
                        <option value="">{t('referee.lineup.replacePlaceholder')}</option>
                        {bench.map(b => <option key={b.playerId} value={b.playerId}>{b.name}</option>)}
                      </select>
                    )}
                  </li>
                ))}
              </ol>
              <p className="text-sm text-gray-300 mt-2">{t('referee.lineup.substitutes')}: {subNames.length > 0 ? subNames.join(', ') : t('referee.lineup.none')}</p>
              {differs && fromLineup && (
                <button type="button" className="text-sm underline text-cyan-300 mt-2" style={{ minHeight: '44px' }}
                  onClick={() => { setter(fromLineup); setLocalMsg(t('referee.lineup.restored', { team: teamName(side) })); }}>
                  {t('referee.lineup.restore')}
                </button>
              )}
              {issues.length > 0 && (
                <ul className="mt-2 text-sm space-y-1" aria-label={t('referee.lineup.checkResult', { team: teamName(side) })}>
                  {issues.map((iss, k) => (
                    <li key={k} className={iss.severity === 'error' ? 'text-red-300' : 'text-yellow-200'}>
                      {iss.severity === 'error' ? t('referee.lineup.errorPrefix') : t('referee.lineup.warningPrefix')} {issueText(iss)}
                    </li>
                  ))}
                </ul>
              )}
            </fieldset>
          );
        };
        return (
          <div className="card w-full max-w-md space-y-4">
            <h2 className="text-xl font-bold text-center">{t('referee.scoring.teamOrderTitle')}</h2>
            <p className="text-sm text-gray-400 text-center">{t('referee.lineup.orderHelp', { count: playersOnCourt })}</p>
            {lineupErrors.length > 0 && (
              <div ref={summaryRef} tabIndex={-1} role="alert" aria-labelledby="lineup-error-summary-title" className="border-2 border-red-500 bg-red-900/20 rounded p-3 focus:outline-none focus:ring-2 focus:ring-yellow-400">
                <h3 id="lineup-error-summary-title" className="font-bold text-red-300">{t('referee.lineup.errorSummary', { count: lineupErrors.length })}</h3>
                <ul className="list-disc list-inside text-sm">
                  {lineupErrors.map((e, i) => (
                    <li key={i}>
                      <button type="button" className="underline text-left text-red-200" onClick={() => document.getElementById(`lineup-${e.side}`)?.focus()}>
                        {teamName(e.side)}: {issueText(e.issue)}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {renderOrder('team1', team1Order, setTeam1Order, roster1, 'text-yellow-400')}
            {renderOrder('team2', team2Order, setTeam2Order, roster2, 'text-cyan-400')}
            <button
              type="button"
              className="btn btn-primary btn-large w-full"
              onClick={async () => {
                if (!confirmTeamOrder) { setCoinTossStep('toss'); return; }
                const ok = await confirmTeamOrder();
                if (!ok) setFocusSummary(n => n + 1);
              }}
            >
              {t('referee.scoring.teamOrderConfirm')}
            </button>
          </div>
        );
      })()}
      {coinTossStep === 'toss' && (
        <div className="card w-full max-w-md space-y-4">
          <h2 className="text-xl font-bold text-center">{t('referee.scoring.coinToss')}</h2>
          {!match.lineupRevealedAt && <p className="text-sm text-yellow-200 text-center">{t('referee.lineup.revealNote')}</p>}
          <div className="flex gap-4">
            <button className="btn btn-primary btn-large flex-1" onClick={() => { if (handleTossWinner) void handleTossWinner('team1'); else { initAudio(); setTossWinner('team1'); setCoinTossStep('choice'); } }} aria-label={`${team1Name} ${t('referee.scoring.coinToss')}`}>
              {team1Name}
            </button>
            <button className="btn btn-primary btn-large flex-1" onClick={() => { if (handleTossWinner) void handleTossWinner('team2'); else { initAudio(); setTossWinner('team2'); setCoinTossStep('choice'); } }} aria-label={`${team2Name} ${t('referee.scoring.coinToss')}`}>
              {team2Name}
            </button>
          </div>
          {!match.lineupRevealedAt && (
            <div className="text-center">
              <button className="text-sm text-gray-400 underline" onClick={() => setCoinTossStep('team_order')} style={{ minHeight: '44px' }}>
                {t('common.back')}
              </button>
            </div>
          )}
        </div>
      )}
      {coinTossStep === 'choice' && tossWinner && (
        <div className="card w-full max-w-md space-y-4">
          <h2 className="text-xl font-bold text-center">
            {tossWinner === 'team1' ? team1Name : team2Name}!
          </h2>
          {/* 동전 던지기 승자는 상대 팀 순서를 보고 고른다 (IBSA): 상대 순서를 먼저 보여 준다 */}
          <section aria-label={t('referee.lineup.revealedTitle')} className="space-y-2">
            <p className="text-sm text-gray-300">{t('referee.lineup.chooseAfterSeeing', { winner: tossWinner === 'team1' ? team1Name : team2Name })}</p>
            {renderLineupSummary(tossWinner === 'team1' ? 'team2' : 'team1')}
            {renderLineupSummary(tossWinner)}
          </section>
          <p className="text-gray-400 text-center">{t('referee.scoring.serveChoice')} / {t('referee.scoring.receiveChoice')}</p>
          <div className="flex gap-4">
            <button className="btn btn-success btn-large flex-1" onClick={() => { setPendingChoice('serve'); setCoinTossStep('court_change'); }} aria-label={`${tossWinner === 'team1' ? team1Name : team2Name} ${t('referee.scoring.serveChoice')}`}>
              {t('referee.scoring.serveChoice')}
            </button>
            <button className="btn btn-accent btn-large flex-1" onClick={() => { setPendingChoice('receive'); setCoinTossStep('court_change'); }} aria-label={`${tossWinner === 'team1' ? team1Name : team2Name} ${t('referee.scoring.receiveChoice')}`}>
              {t('referee.scoring.receiveChoice')}
            </button>
          </div>
          <div className="text-center">
            <button className="text-sm text-gray-400 underline" onClick={() => { setCoinTossStep('toss'); setTossWinner(null); }} aria-label={t('common.back')} style={{ minHeight: '44px' }}>
              {t('common.back')}
            </button>
          </div>
        </div>
      )}
      {coinTossStep === 'court_change' && tossWinner && (
        <div className="card w-full max-w-md space-y-4">
          <h2 className="text-xl font-bold text-center">{t('referee.scoring.courtChangeTitle')}</h2>
          <p className="text-gray-400 text-center" aria-live="polite">
            {t('referee.scoring.courtChangeQuestion', { loser: tossWinner === 'team1' ? team2Name : team1Name })}
          </p>
          <div className="flex gap-4" role="group" aria-label={t('referee.scoring.courtChangeAriaLabel')}>
            <button
              className="btn btn-primary btn-large flex-1 text-xl py-6"
              onClick={() => { setCourtChangeByLoser(true); setCoinTossStep('warmup_ask'); }}
              aria-label={`${tossWinner === 'team1' ? team2Name : team1Name}: ${t('referee.scoring.courtChangeYesButton')}`}
            >
              {t('referee.scoring.courtChangeYesButton')}
            </button>
            <button
              className="btn bg-gray-700 text-white btn-large flex-1 text-xl py-6"
              onClick={() => { setCourtChangeByLoser(false); setCoinTossStep('warmup_ask'); }}
              aria-label={`${tossWinner === 'team1' ? team2Name : team1Name}: ${t('referee.scoring.courtChangeNoButton')}`}
            >
              {t('referee.scoring.courtChangeNoButton')}
            </button>
          </div>
          <div className="text-center">
            <button className="text-sm text-gray-400 underline" onClick={() => setCoinTossStep('choice')} aria-label={t('common.back')} style={{ minHeight: '44px' }}>
              {t('common.back')}
            </button>
          </div>
        </div>
      )}
      {coinTossStep === 'warmup_ask' && tossWinner && pendingChoice && (
        <div className="card w-full max-w-md space-y-4">
          <h2 className="text-xl font-bold text-center">{t('referee.scoring.warmupStart')}</h2>
          <p className="text-gray-400 text-center">{t('referee.scoring.warmupStart')} (90{t('common.time.seconds')})?</p>
          <div className="flex gap-4">
            <button
              className="btn btn-success btn-large flex-1 text-xl py-6"
              onClick={async () => {
                try {
                  await handleStartMatch(tossWinner!, pendingChoice!);
                } catch (err) {
                  showError(String(err));
                  return;
                }
                await updateMatch({ warmupUsed: true });
                warmupTimer.start(90);
                setShowWarmup(true);
              }}
              aria-label={t('referee.scoring.warmupStart')}
            >
              {t('referee.scoring.warmupStart')}
            </button>
            <button
              className="btn btn-accent btn-large flex-1 text-xl py-6"
              onClick={async () => {
                try {
                  await handleStartMatch(tossWinner!, pendingChoice!);
                } catch (err) {
                  showError(String(err));
                }
              }}
              aria-label={t('referee.scoring.matchStartLabel')}
            >
              {t('referee.scoring.matchStartLabel')}
            </button>
          </div>
        </div>
      )}
      <div className="card w-full max-w-md space-y-4">
        <div className="border-t border-gray-700 pt-3">
          <h3 className="text-sm font-bold text-gray-400 mb-2 text-center">{t('common.scoreActions.walkover')}</h3>
          <div className="grid grid-cols-2 gap-2">
            <button
              className="btn bg-gray-700 hover:bg-gray-600 text-gray-300 text-sm py-2"
              onClick={() => handleWalkover(1)}
            >
              {team1Name} {t('common.scoreActions.walkover')}
            </button>
            <button
              className="btn bg-gray-700 hover:bg-gray-600 text-gray-300 text-sm py-2"
              onClick={() => handleWalkover(2)}
            >
              {team2Name} {t('common.scoreActions.walkover')}
            </button>
          </div>
        </div>
      </div>

      <div className="text-center">
        <button className="btn btn-accent" onClick={() => navigate('/referee/games')}>{t('referee.home.title')}</button>
      </div>
    </div>
  );
}
