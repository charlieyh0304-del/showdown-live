import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { dnpIdsOf, finalRankingFor, placeOverridesOf, type Placement } from '@shared/rules/finalRanking';
import { unrankedLabel } from '@shared/utils/flowText';
import { dnpMatchUpdates } from '@shared/rules/dnp';
import { auditWrite, nowMs } from './flowAudit';
import type { Match, MatchUpdate, Tournament } from '@shared/types';

/**
 * 최종 순위 조정 (M1b): 결과 뒤 관리자가 순위를 옮기거나(그 자리 사람과 맞바꿈) 불참(DNP: 순위 없음)으로 표시한다.
 * 기록(flowAudit)이 남고 다시 계산해도 유지된다. 표는 순위·이름·근거를 글로 보여 주고, 결과는 aria-live로 알린다.
 */
export interface FinalPlacesPanelProps {
  tournament: Tournament;
  matches: Match[];
  participants: Array<{ id: string; name: string }>;
  updateTournament: (data: Record<string, unknown>) => Promise<boolean | void>;
  /**
   * 경기 여러 개 쓰기 (M1c): 불참으로 표시하면 그 선수의 남은 경기를 대회 규칙(rules.dnp.groupPolicy)대로
   * 부전패 또는 조 경기 무효로 기록하고, 풀면 되돌린다. 없으면 순위만 바꾼다.
   */
  updateMatchesBulk?: (updates: Array<{ matchId: string; data: MatchUpdate }>) => Promise<void>;
}

export default function FinalPlacesPanel({ tournament, matches, participants, updateTournament, updateMatchesBulk }: FinalPlacesPanelProps) {
  const { t } = useTranslation();
  const k = 'admin.stageFlow.places';
  const [announcement, setAnnouncement] = useState('');
  const [targets, setTargets] = useState<Record<string, string>>({});
  const view = useMemo(() => finalRankingFor(matches, tournament), [matches, tournament]);
  const overrides = placeOverridesOf(tournament);
  const dnp = dnpIdsOf(tournament);
  const names = new Map(participants.map(p => [p.id, p.name]));

  const write = async (data: Record<string, unknown>, message: string) => {
    const ok = await updateTournament(data);
    setAnnouncement(ok === false ? t('common.write.tournamentConflict') : message);
  };
  const move = (p: { id: string; name: string }) => {
    const place = Math.floor(Number(targets[p.id]));
    if (!(place >= 1)) { setAnnouncement(t(`${k}.invalidPlace`)); return; }
    void write({ [`placeOverrides/${p.id}`]: { place, at: nowMs() }, ...auditWrite('place_override', { participantId: p.id, place }) }, t(`${k}.moved`, { name: p.name, place }));
  };
  const reset = (p: { id: string; name: string }) => void write({ [`placeOverrides/${p.id}`]: null, ...auditWrite('place_reset', { participantId: p.id }) }, t(`${k}.reset`, { name: p.name }));
  const setDnp = async (id: string, on: boolean) => {
    const name = names.get(id) || id;
    const ok = await updateTournament({ [`dnp/${id}`]: on ? true : null, ...auditWrite(on ? 'dnp_set' : 'dnp_clear', { participantId: id }) });
    if (ok === false) { setAnnouncement(t('common.write.tournamentConflict')); return; }
    // 남은 경기: 부전패(조에 남김, IBSA) 또는 조 경기 무효(조에서 뺌). 불참을 풀면 이 처리로 기록한 경기만 되돌린다.
    const ups = updateMatchesBulk ? dnpMatchUpdates(tournament, matches, id, on) : [];
    if (ups.length > 0) {
      try {
        await updateMatchesBulk!(ups.map(u => ({ matchId: u.matchId, data: u.data as MatchUpdate })));
      } catch {
        setAnnouncement(t(`${k}.dnpMatchesFailed`, { name }));
        return;
      }
    }
    const base = t(on ? `${k}.dnpSet` : `${k}.dnpCleared`, { name });
    setAnnouncement(ups.length > 0 ? `${base} ${t(on ? `${k}.dnpMatches` : `${k}.dnpMatchesCleared`, { count: ups.length })}` : base);
  };

  const placeLabel = (p: Placement) => (p.joint ? t('common.competitionRules.jointPlace', { place: p.place }) : t(`${k}.place`, { place: p.place }));

  return (
    <section className="card space-y-3" aria-labelledby="flow-places-title">
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</p>
      <h4 id="flow-places-title" className="text-lg font-bold">{t(`${k}.title`)}</h4>
      <p className="text-sm text-gray-400">{t(`${k}.help`)}</p>
      {view.placements.length === 0 ? <p className="text-gray-400">{t(`${k}.none`)}</p> : (
        <ol className="space-y-1">
          {view.placements.map(p => {
            const fid = `flow-place-${p.id.replace(/[^A-Za-z0-9_-]/g, '_')}`;
            return (
              <li key={p.id} className="flex flex-wrap gap-2 items-end">
                <span className="min-w-48">{t(`${k}.row`, { place: placeLabel(p), name: p.name, basis: t(`${k}.basis.${p.basis}`) })}{p.unresolved ? ` (${t('common.competitionRules.tiedUnresolved')})` : ''}{overrides[p.id] ? ` (${t(`${k}.overridden`)})` : ''}</span>
                <div className="w-28">
                  <label htmlFor={fid} className="block text-xs font-semibold">{t(`${k}.moveTo`, { name: p.name })}</label>
                  <input id={fid} type="number" min={1} className="input w-full" value={targets[p.id] ?? ''} onChange={e => setTargets(x => ({ ...x, [p.id]: e.target.value }))} />
                </div>
                <button type="button" className="btn btn-secondary" onClick={() => move(p)}>{t(`${k}.apply`, { name: p.name })}</button>
                {overrides[p.id] && <button type="button" className="btn btn-secondary" onClick={() => reset(p)}>{t(`${k}.undo`, { name: p.name })}</button>}
              </li>
            );
          })}
        </ol>
      )}
      {view.unranked.length > 0 && (
        <div>
          <h5 className="font-semibold">{t(`${k}.unrankedTitle`, { count: view.unranked.length })}</h5>
          <ul className="list-disc list-inside text-sm text-gray-300">
            {view.unranked.map(u => <li key={u.id}>{u.name}: {unrankedLabel(u, t)}</li>)}
          </ul>
        </div>
      )}
      <fieldset className="border border-gray-700 rounded p-2">
        <legend className="font-semibold px-1">{t(`${k}.dnpLegend`)}</legend>
        <p className="text-xs text-gray-400">{t(`${k}.dnpHelp`)}</p>
        <ul className="flex flex-wrap gap-3">
          {participants.map(p => (
            <li key={p.id}>
              <label className="flex items-center gap-1"><input type="checkbox" checked={dnp.has(p.id)} onChange={e => void setDnp(p.id, e.target.checked)} />{t(`${k}.dnpOf`, { name: p.name })}</label>
            </li>
          ))}
        </ul>
      </fieldset>
    </section>
  );
}
