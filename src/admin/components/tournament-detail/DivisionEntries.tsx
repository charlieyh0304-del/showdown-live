import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Player, Team, Tournament } from '@shared/types';
import { findDivision, planSetEntries } from '@shared/rules/divisions';
import { eligibilityIssueText, entrantEligibilityIssues, otherDivisionNames, tournamentYear } from '@shared/utils/divisionScope';
import { showConfirm } from '@shared/utils/confirm';
import { notifyTournamentWrite } from '@shared/utils/dataWrites';

export interface DivisionEntriesProps {
  tournament: Tournament;
  divisionId: string;
  tournamentPlayers: Player[];
  teams: Team[];
  updateTournament: (data: Record<string, unknown>) => Promise<boolean | void>;
}

/**
 * 부 참가자 고르기 (M1d): 대회 선수(개인 부) 또는 팀(단체 부)을 이 부에 넣고 뺀다.
 * 다른 부에도 나가는 참가자는 '다른 부: …'로 보이고, 부 자격(성별·등급)에 맞지 않으면 경고 후 확인을 받는다.
 * 챗봇 set_division_entries와 같은 함수(planSetEntries·eligibilityIssues)를 쓴다.
 */
export default function DivisionEntries({ tournament, divisionId, tournamentPlayers, teams, updateTournament }: DivisionEntriesProps) {
  const { t } = useTranslation();
  const division = findDivision(tournament, divisionId);
  const saved = useMemo(() => new Set(division?.entries ?? []), [division]);
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [status, setStatus] = useState('');
  const current = picked ?? saved;
  if (!division || division.implicit) return null;

  const team = division.kind === 'team';
  const pool: Array<{ id: string; name: string } & Partial<Player> & Partial<Team>> = team ? teams : tournamentPlayers;
  const year = tournamentYear(tournament);
  const issuesOf = (id: string) => {
    const e = pool.find(p => p.id === id);
    return e ? entrantEligibilityIssues(division, e, tournamentPlayers, year) : [];
  };
  const toggle = (id: string) => setPicked(() => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const add = [...current].filter(id => !saved.has(id));
  const remove = [...saved].filter(id => !current.has(id));
  const dirty = add.length + remove.length > 0;

  const handleSaveEntries = async () => {
    if (!dirty) { setStatus(t('admin.divisions.entries.unchanged')); return; }
    const issues = add.flatMap(issuesOf);
    if (issues.length > 0) {
      const ok = await showConfirm({ message: `${t('admin.divisions.entries.ineligibleConfirm', { count: issues.length })}\n${issues.map(i => eligibilityIssueText(i, t)).join('\n')}` });
      if (!ok) { setStatus(t('admin.divisions.entries.cancelled')); return; }
    }
    const plan = planSetEntries(tournament, division.id, add, remove);
    if (!plan.ok) { setStatus(plan.error); return; }
    if (!notifyTournamentWrite(await updateTournament(plan.updates), t)) return;
    setPicked(null);
    setStatus(t('admin.divisions.entries.saved', { name: division.name, added: add.length, removed: remove.length }));
  };

  const listId = `division-entries-${division.id}`;
  return (
    <section className="card space-y-3" aria-labelledby={`${listId}-title`}>
      <h2 id={`${listId}-title`} className="text-xl font-bold text-yellow-400">
        {t(team ? 'admin.divisions.entries.titleTeams' : 'admin.divisions.entries.titlePlayers', { name: division.name })}
      </h2>
      <p className="text-sm text-gray-400">{t('admin.divisions.entries.description', { count: current.size })}</p>
      {pool.length === 0 ? (
        <p className="text-gray-300">{t(team ? 'admin.divisions.entries.noTeams' : 'admin.divisions.entries.noPlayers')}</p>
      ) : (
        <fieldset>
          <legend className="sr-only">{t(team ? 'admin.divisions.entries.titleTeams' : 'admin.divisions.entries.titlePlayers', { name: division.name })}</legend>
          <ul className="space-y-1">
            {pool.map(p => {
              const others = otherDivisionNames(tournament, division.id, p.id, teams);
              const issues = issuesOf(p.id);
              const hintId = `${listId}-${p.id}-hint`;
              const hasHint = others.length > 0 || issues.length > 0;
              return (
                <li key={p.id} className="flex flex-wrap items-center gap-2">
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={current.has(p.id)} onChange={() => toggle(p.id)} aria-describedby={hasHint ? hintId : undefined} />
                    <span>{p.name}</span>
                  </label>
                  {hasHint && (
                    <span id={hintId} className="text-sm">
                      {others.length > 0 && <span className="text-cyan-300">{t('admin.divisions.entries.otherDivisions', { names: others.join(', ') })} </span>}
                      {issues.length > 0 && <span className="text-yellow-300">{issues.map(i => eligibilityIssueText(i, t)).join(' ')}</span>}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </fieldset>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-primary" onClick={() => { void handleSaveEntries(); }}>{t('admin.divisions.entries.save')}</button>
        {picked && <button type="button" className="btn btn-secondary" onClick={() => { setPicked(null); setStatus(''); }}>{t('common.cancel')}</button>}
        <p role="status" aria-live="polite" className="text-sm text-green-400">{status || (dirty ? t('admin.divisions.entries.dirty', { added: add.length, removed: remove.length }) : '')}</p>
      </div>
    </section>
  );
}
