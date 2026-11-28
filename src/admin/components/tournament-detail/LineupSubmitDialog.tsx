import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Match, Player, Team, Tournament } from '@shared/types';
import { useMatchLineups } from '@shared/hooks/useFirebase';
import { resolveCompetitionRules, resolveMatchScoring } from '@shared/rules/competitionRules';
import { playersOnCourtOf } from '@shared/rules/serve';
import {
  buildLineup,
  hasBlockingIssue,
  rosterOf,
  validateLineup,
  type CompositionIssue,
  type LineupSide,
  type TeamLineup,
} from '@shared/rules/teamComposition';
import { showConfirm } from '@shared/utils/confirm';
import { showError, showSuccess } from '@shared/utils/toast';

/**
 * 출전 명단(라인업) 사전 제출 (M0h). 관리자가 코치에게 받은 명단을 경기 전에 입력한다.
 * 저장 위치는 비공개 경로(lineups/{tid}/{mid}/{team1|team2}, 관리자·심판만 읽음).
 * 동전 던지기에서 심판이 공개하기 전까지 상대 팀·관중에게 보이지 않는다. 공개된 뒤에는 고칠 수 없다.
 *
 * 접근성: 팀마다 fieldset, 순서는 "N번(서브 순서)" 선택 상자(끌어다 놓기 없음), 저장 실패 시 오류 요약에 초점.
 */
export interface LineupSubmitDialogProps {
  tournament: Tournament;
  match: Match;
  teams: Team[];
  players: Player[];
  onClose: () => void;
}

/** 제출 시각 (렌더 밖 이벤트 처리에서만 부른다) */
function submitTime(): number {
  return Date.now();
}

interface Draft { order: string[]; captainId: string; substituteIds: string[] }

function draftFrom(l: TeamLineup | null, n: number): Draft {
  const order = Array.from({ length: n }, (_, i) => l?.order[i] ?? '');
  return { order, captainId: l?.captainId ?? '', substituteIds: l?.substituteIds ?? [] };
}

export default function LineupSubmitDialog({ tournament, match, teams, players, onClose }: LineupSubmitDialogProps) {
  const { t } = useTranslation();
  const { lineups, loading, saveLineup } = useMatchLineups(tournament.id, match.id);
  const n = playersOnCourtOf(resolveMatchScoring({ ...match, type: 'team' }, tournament));
  const rules = resolveCompetitionRules(tournament, match.stageId).teamComposition;
  const rosters = {
    team1: rosterOf(teams.find(tm => tm.id === match.team1Id) ?? match.team1, players),
    team2: rosterOf(teams.find(tm => tm.id === match.team2Id) ?? match.team2, players),
  };
  const names = { team1: match.team1Name || t('referee.home.team1Default'), team2: match.team2Name || t('referee.home.team2Default') };
  const [drafts, setDrafts] = useState<Record<LineupSide, Draft>>({ team1: draftFrom(null, n), team2: draftFrom(null, n) });
  const [loaded, setLoaded] = useState(false);
  const [errors, setErrors] = useState<{ side: LineupSide; issue: CompositionIssue }[]>([]);
  const [msg, setMsg] = useState('');
  const summaryRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const locked = !!match.lineupRevealedAt || match.status !== 'pending';

  useEffect(() => { titleRef.current?.focus(); }, []);
  // 저장된 라인업을 한 번 불러온다
  if (!loading && !loaded) {
    setLoaded(true);
    setDrafts({ team1: draftFrom(lineups.team1, n), team2: draftFrom(lineups.team2, n) });
  }
  useEffect(() => { if (errors.length > 0) summaryRef.current?.focus(); }, [errors]);

  const issueText = (i: CompositionIssue) => t(`common.teamComposition.issues.${i.code}`, i.params ?? {});
  const setDraft = (side: LineupSide, patch: Partial<Draft>) => setDrafts(d => ({ ...d, [side]: { ...d[side], ...patch } }));

  const save = async (side: LineupSide) => {
    const d = drafts[side];
    const input = { order: d.order.filter(Boolean), captainId: d.captainId || null, substituteIds: d.substituteIds.filter(id => !d.order.includes(id)) };
    const issues = validateLineup(input, rosters[side], rules, n);
    const errs = issues.filter(i => i.severity === 'error').map(issue => ({ side, issue }));
    setErrors(errs);
    if (hasBlockingIssue(issues)) { setMsg(t('referee.lineup.errorsAnnounce', { count: errs.length })); return; }
    const warnings = issues.filter(i => i.severity === 'warning');
    if (warnings.length > 0 && !await showConfirm({ message: `${t('referee.lineup.warningsConfirm')}\n${warnings.map(issueText).join('\n')}` })) return;
    const ok = await saveLineup(side, buildLineup(input, rosters[side], { now: submitTime(), submittedBy: 'admin' }));
    if (!ok) { showError(t('admin.lineupSubmit.saveFailed')); return; }
    const done = t('admin.lineupSubmit.saved', { team: names[side] });
    setMsg(done);
    showSuccess(done);
  };

  const remove = async (side: LineupSide) => {
    if (!await showConfirm({ message: t('admin.lineupSubmit.deleteConfirm', { team: names[side] }), destructive: true })) return;
    if (await saveLineup(side, null)) {
      setDrafts(d => ({ ...d, [side]: draftFrom(null, n) }));
      setMsg(t('admin.lineupSubmit.deleted', { team: names[side] }));
    }
  };

  const renderSide = (side: LineupSide) => {
    const roster = rosters[side];
    const d = drafts[side];
    const fid = `lineup-${match.id}-${side}`;
    const saved = lineups[side];
    const chosen = d.order.filter(Boolean);
    return (
      <fieldset id={fid} tabIndex={-1} className="border border-gray-700 rounded p-3 space-y-3 focus:outline-none focus:ring-2 focus:ring-yellow-400" disabled={locked}>
        <legend className="font-bold text-cyan-300 px-1">{names[side]}</legend>
        <p className="text-sm text-gray-300">{saved ? t('admin.lineupSubmit.savedStatus', { time: new Date(saved.submittedAt).toLocaleString() }) : t('admin.lineupSubmit.notSaved')}</p>
        {roster.length === 0 && <p className="text-sm text-yellow-200">{t('admin.lineupSubmit.noRoster')}</p>}
        {d.order.map((id, i) => (
          <div key={i}>
            <label htmlFor={`${fid}-pos-${i}`} className="block text-sm font-semibold">{t('admin.lineupSubmit.position', { pos: i + 1 })}</label>
            <select id={`${fid}-pos-${i}`} className="input w-full" value={id}
              onChange={e => { const order = [...d.order]; order[i] = e.target.value; setDraft(side, { order }); }}>
              <option value="">{t('admin.lineupSubmit.choose')}</option>
              {roster.map(r => (
                <option key={r.playerId} value={r.playerId} disabled={d.order.includes(r.playerId) && r.playerId !== id}>
                  {r.name}{r.gender ? ` (${t(`common.gender.${r.gender}`)})` : ''}{r.visualClass && r.visualClass !== 'unknown' ? ` [${t(`common.teamComposition.visualClass.${r.visualClass}`)}]` : ''}
                </option>
              ))}
            </select>
          </div>
        ))}
        <fieldset>
          <legend className="text-sm font-semibold">{t('admin.lineupSubmit.substitutes')}</legend>
          {roster.filter(r => !chosen.includes(r.playerId)).map(r => (
            <label key={r.playerId} className="flex items-center gap-2" style={{ minHeight: '44px' }}>
              <input type="checkbox" className="w-5 h-5" checked={d.substituteIds.includes(r.playerId)}
                onChange={e => setDraft(side, { substituteIds: e.target.checked ? [...d.substituteIds, r.playerId] : d.substituteIds.filter(x => x !== r.playerId) })} />
              <span>{r.name}</span>
            </label>
          ))}
        </fieldset>
        <div>
          <label htmlFor={`${fid}-captain`} className="block text-sm font-semibold">{t('admin.lineupSubmit.captain')}</label>
          <select id={`${fid}-captain`} className="input w-full" value={d.captainId} onChange={e => setDraft(side, { captainId: e.target.value })}>
            <option value="">{t('admin.lineupSubmit.noCaptain')}</option>
            {[...chosen, ...d.substituteIds.filter(x => !chosen.includes(x))].map(pid => (
              <option key={pid} value={pid}>{roster.find(r => r.playerId === pid)?.name ?? pid}</option>
            ))}
          </select>
        </div>
        <div className="flex gap-2">
          <button type="button" className="btn btn-primary flex-1" onClick={() => { void save(side); }}>{t('admin.lineupSubmit.save', { team: names[side] })}</button>
          {saved && <button type="button" className="btn bg-red-800 text-white" onClick={() => { void remove(side); }}>{t('common.delete')}</button>}
        </div>
      </fieldset>
    );
  };

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4" onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
      <div className="bg-gray-900 rounded-xl p-6 w-full max-w-lg space-y-4 border border-gray-700 max-h-[90vh] overflow-y-auto" role="dialog" aria-modal="true" aria-labelledby="lineup-dialog-title" aria-describedby="lineup-dialog-help">
        <h3 id="lineup-dialog-title" ref={titleRef} tabIndex={-1} className="text-lg font-bold text-yellow-400 focus:outline-none">{t('admin.lineupSubmit.title', { team1: names.team1, team2: names.team2 })}</h3>
        <p id="lineup-dialog-help" className="text-sm text-gray-300">{locked ? t('admin.lineupSubmit.locked') : t('admin.lineupSubmit.help', { count: n })}</p>
        <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{msg}</p>
        {errors.length > 0 && (
          <div ref={summaryRef} tabIndex={-1} role="alert" aria-labelledby="lineup-dialog-errors" className="border-2 border-red-500 bg-red-900/20 rounded p-3 focus:outline-none focus:ring-2 focus:ring-yellow-400">
            <h4 id="lineup-dialog-errors" className="font-bold text-red-300">{t('referee.lineup.errorSummary', { count: errors.length })}</h4>
            <ul className="list-disc list-inside text-sm">
              {errors.map((e, i) => (
                <li key={i}><button type="button" className="underline text-left text-red-200" onClick={() => document.getElementById(`lineup-${match.id}-${e.side}`)?.focus()}>{names[e.side]}: {issueText(e.issue)}</button></li>
              ))}
            </ul>
          </div>
        )}
        {loading ? <p className="text-gray-400">{t('common.loading')}</p> : <>{renderSide('team1')}{renderSide('team2')}</>}
        <button type="button" className="btn btn-secondary w-full" onClick={onClose}>{t('common.close')}</button>
      </div>
    </div>
  );
}
