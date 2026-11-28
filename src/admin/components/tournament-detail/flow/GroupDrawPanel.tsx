import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { drawGroups, evenGroupSizes, groupLetter, parseGroupPosition, parseRankingList, toStoredGroups, type GroupDrawIssueCode } from '@shared/rules/flowDraw';
import { auditWrite, newLotSeed } from './flowAudit';
import type { Tournament, TournamentStage } from '@shared/types';

/**
 * 예선 조 편성 추첨 (M1b): 조 수·조 인원, 정해진 자리 고정(개최지 A1, 전년도 우승 L1), 순위표 붙여넣기(스네이크 시드),
 * 같은 소속(시·도/국가/클럽) 다른 조, 저장된 seed로 재현. 결과와 문제는 aria-live로 알리고, 결과 조 편성을 글로 보여 준다.
 */
export interface GroupDrawPanelProps {
  tournament: Tournament;
  participants: Array<{ id: string; name: string; affiliation?: string }>;
  isTeam: boolean;
  locked: boolean;
  updateTournament: (data: Record<string, unknown>) => Promise<boolean | void>;
}

export default function GroupDrawPanel({ tournament, participants, isTeam, locked, updateTournament }: GroupDrawPanelProps) {
  const { t } = useTranslation();
  const k = 'admin.stageFlow.groupDraw';
  const stages: TournamentStage[] = Array.isArray(tournament.stages) ? tournament.stages : Object.values((tournament.stages ?? {}) as Record<string, TournamentStage>);
  const qual = stages.find(s => s.type === 'qualifying');
  const [groupCount, setGroupCount] = useState<number>(Math.max(1, (qual?.groups?.length || tournament.qualifyingConfig?.groupCount || 2)));
  const [sizesText, setSizesText] = useState('');
  const [avoidAff, setAvoidAff] = useState(false);
  const [fixed, setFixed] = useState<Array<{ id: string; pos: string }>>([]);
  const [rankingText, setRankingText] = useState('');
  const [seedCount, setSeedCount] = useState(0);
  const [announcement, setAnnouncement] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  if (!qual) return null;

  const sizes = sizesText.trim() ? sizesText.split(/[^0-9]+/).map(Number).filter(n => n > 0) : evenGroupSizes(participants.length, groupCount);
  const nameOf = new Map(participants.map(p => [p.id, p.name]));

  const apply = async () => {
    const parsed = rankingText.trim() ? parseRankingList(rankingText, participants) : { order: [], affiliations: {}, unknown: [] };
    const fx = fixed.map(f => { const gp = parseGroupPosition(f.pos); return gp && f.id ? { id: f.id, ...gp } : null; }).filter((x): x is { id: string; group: number; position: number } => !!x);
    const lotSeed = tournament.drawSeed || newLotSeed();
    const result = drawGroups({
      entrants: participants.map(p => ({ id: p.id, name: p.name, affiliation: parsed.affiliations[p.id] || p.affiliation })),
      groupSizes: sizes, fixed: fx, ranking: parsed.order, ...(seedCount > 0 ? { seedCount } : {}), avoidSameAffiliation: avoidAff, lotSeed,
    });
    const groups = toStoredGroups(result, qual.id, isTeam, l => t(`${k}.groupName`, { letter: l }));
    const next = stages.map(s => (s.id === qual.id ? { ...s, groups } : s));
    const ok = await updateTournament({ stages: next, drawSeed: lotSeed, ...auditWrite('group_draw', { lotSeed, fixed: fx.length, ranking: parsed.order.length, avoidSameAffiliation: avoidAff }) });
    if (ok === false) { setAnnouncement(t('common.write.tournamentConflict')); return; }
    const issueText = (code: GroupDrawIssueCode, id?: string, group?: number) => t(`${k}.issues.${code}`, { name: id ? nameOf.get(id) || id : '', group: group !== undefined ? groupLetter(group) : '' });
    const list = [...result.issues.map(i => issueText(i.code, i.id, i.group)), ...parsed.unknown.map(u => t(`${k}.unknownName`, { name: u }))];
    setProblems(list);
    const lines = groups.map(g => `${g.name}: ${[...g.playerIds, ...g.teamIds].map(id => nameOf.get(id) || id).join(', ')}`);
    setAnnouncement(t(`${k}.done`, { count: groups.length, seed: lotSeed, problems: list.length }) + ' ' + lines.join('. '));
  };

  return (
    <details className="border border-gray-700 rounded p-2">
      <summary className="font-semibold cursor-pointer">{t(`${k}.title`)}</summary>
      <div className="space-y-3 mt-2">
        <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</p>
        <p className="text-sm text-gray-400" id="flow-gd-help">{t(`${k}.help`)}</p>
        {locked && <p className="text-sm text-orange-300">{t(`${k}.locked`)}</p>}
        <div className="flex flex-wrap gap-2 items-end">
          <div className="w-28">
            <label htmlFor="flow-gd-count" className="block text-sm font-semibold">{t(`${k}.groupCount`)}</label>
            <input id="flow-gd-count" type="number" min={1} className="input w-full" value={groupCount} onChange={e => setGroupCount(Math.max(1, Math.floor(Number(e.target.value) || 1)))} />
          </div>
          <div className="min-w-48">
            <label htmlFor="flow-gd-sizes" className="block text-sm font-semibold">{t(`${k}.sizes`)}</label>
            <input id="flow-gd-sizes" className="input w-full" value={sizesText} placeholder={evenGroupSizes(participants.length, groupCount).join(',')} aria-describedby="flow-gd-sizes-help" onChange={e => setSizesText(e.target.value)} />
            <p id="flow-gd-sizes-help" className="text-xs text-gray-400">{t(`${k}.sizesHelp`, { sizes: sizes.join(', '), total: sizes.reduce((a, b) => a + b, 0), count: participants.length })}</p>
          </div>
          <div className="flex items-center gap-2">
            <input id="flow-gd-aff" type="checkbox" checked={avoidAff} onChange={e => setAvoidAff(e.target.checked)} />
            <label htmlFor="flow-gd-aff">{t(`${k}.avoidAffiliation`)}</label>
          </div>
        </div>
        <fieldset className="border border-gray-700 rounded p-2 space-y-2">
          <legend className="font-semibold px-1">{t(`${k}.fixed`)}</legend>
          <ol className="space-y-1">
            {fixed.map((f, i) => (
              <li key={i} className="flex flex-wrap gap-2 items-end">
                <div className="min-w-44">
                  <label htmlFor={`flow-gd-fx${i}-p`} className="block text-xs font-semibold">{t(`${k}.fixedWho`, { n: i + 1 })}</label>
                  <select id={`flow-gd-fx${i}-p`} className="input w-full" value={f.id} onChange={e => setFixed(x => x.map((y, j) => (j === i ? { ...y, id: e.target.value } : y)))}>
                    <option value="">{t(`${k}.choose`)}</option>
                    {participants.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </div>
                <div className="w-24">
                  <label htmlFor={`flow-gd-fx${i}-pos`} className="block text-xs font-semibold">{t(`${k}.fixedPos`, { n: i + 1 })}</label>
                  <input id={`flow-gd-fx${i}-pos`} className="input w-full" value={f.pos} placeholder="A1" onChange={e => setFixed(x => x.map((y, j) => (j === i ? { ...y, pos: e.target.value } : y)))} />
                </div>
                <button type="button" className="btn btn-danger" aria-label={t(`${k}.removeFixed`, { n: i + 1 })} onClick={() => setFixed(x => x.filter((_, j) => j !== i))}>{t('admin.stageFlow.remove')}</button>
              </li>
            ))}
          </ol>
          <button type="button" className="btn btn-secondary" onClick={() => setFixed(x => [...x, { id: '', pos: '' }])}>{t(`${k}.addFixed`)}</button>
        </fieldset>
        <div>
          <label htmlFor="flow-gd-ranking" className="block text-sm font-semibold">{t(`${k}.ranking`)}</label>
          <textarea id="flow-gd-ranking" className="input w-full" rows={4} value={rankingText} aria-describedby="flow-gd-ranking-help" onChange={e => setRankingText(e.target.value)} />
          <p id="flow-gd-ranking-help" className="text-xs text-gray-400">{t(`${k}.rankingHelp`)}</p>
        </div>
        <div className="w-36">
          <label htmlFor="flow-gd-seeds" className="block text-sm font-semibold">{t(`${k}.seedCount`)}</label>
          <input id="flow-gd-seeds" type="number" min={0} className="input w-full" value={seedCount} aria-describedby="flow-gd-seeds-help" onChange={e => setSeedCount(Math.max(0, Math.floor(Number(e.target.value) || 0)))} />
          <p id="flow-gd-seeds-help" className="text-xs text-gray-400">{t(`${k}.seedCountHelp`)}</p>
        </div>
        {tournament.drawSeed && <p className="text-xs text-gray-400">{t('common.competitionRules.draw.seed', { seed: tournament.drawSeed })}</p>}
        <button type="button" className="btn btn-primary" disabled={locked || participants.length === 0} aria-describedby="flow-gd-help" onClick={apply}>{t(`${k}.apply`)}</button>
        {problems.length > 0 && (
          <div role="alert">
            <h5 className="font-semibold text-yellow-300">{t(`${k}.problems`, { count: problems.length })}</h5>
            <ul className="list-disc list-inside text-yellow-200 text-sm">{problems.map((p, i) => <li key={i}>{p}</li>)}</ul>
          </div>
        )}
      </div>
    </details>
  );
}
