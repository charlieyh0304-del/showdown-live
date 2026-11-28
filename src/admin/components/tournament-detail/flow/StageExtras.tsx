import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { knockoutMatchKeys, type FlowStage, type MatchPlace, type RankPlace } from '@shared/rules/progression';
import RefEditor from './RefEditor';
import {
  addFifthToEighth,
  defaultRef,
  applyAllPlaces,
  patchFlow,
  patchGroup,
  setByeCounts,
  setMatchPlaces,
  setPotMembers,
  setRankPlaces,
  type Draft,
} from './flowEditorModel';

/**
 * 단계 고급 설정 (M1b): 같은 상대 경기 수·이월, BYE 집계, 조별 순위 범위, 순위 직접 지정(조 k위 → p위, 경기 승자·패자 → p위),
 * 조건부 추첨 포트, 모든 순위 결정·5~8위 단계 추가. 모든 칸에 라벨, 목록은 추가/삭제 버튼(끌어다 놓기 없음).
 */
export interface StageExtrasProps {
  draft: Draft;
  index: number;
  earlier: FlowStage[];
  participants: Array<{ id: string; name: string }>;
  locked: boolean;
  idBase: string;
  upTo: number;
  edit: (next: Draft, message?: string) => void;
}

const num = (v: string, min: number) => Math.max(min, Math.floor(Number(v) || 0));

export default function StageExtras({ draft, index, earlier, participants, locked, idBase, upTo, edit }: StageExtrasProps) {
  const { t } = useTranslation();
  const k = 'admin.stageFlow.extras';
  const s = draft[index];
  const f = s.flow;
  const [f58, setF58] = useState<'league' | 'mini_ko' | 'pairs'>('mini_ko');
  if (!f) return null;
  const isKo = f.generator === 'knockout';
  const id = (x: string) => `${idBase}-${x}`;
  const rankPlaces = f.rankPlaces ?? [];
  const matchPlaces = f.matchPlaces ?? [];
  const keys = isKo ? knockoutMatchKeys((f.slots ?? []).length, f.rounds, f.thirdPlace) : [];
  const pots = f.pots ?? [];

  return (
    <details className="border border-gray-700 rounded p-2">
      <summary className="font-semibold cursor-pointer">{t(`${k}.title`)}</summary>
      <div className="space-y-3 mt-2">
        {!isKo && (
          <div className="flex flex-wrap gap-2 items-end">
            <div className="w-36">
              <label htmlFor={id('legs')} className="block text-sm font-semibold">{t(`${k}.legs`)}</label>
              <input id={id('legs')} type="number" min={1} className="input w-full" value={f.legs ?? 1} disabled={locked} aria-describedby={id('legs-help')}
                onChange={e => { const n = num(e.target.value, 1); edit(patchFlow(draft, index, { legs: n > 1 ? n : undefined })); }} />
              <p id={id('legs-help')} className="text-xs text-gray-400">{t(`${k}.legsHelp`)}</p>
            </div>
            <div className="min-w-56">
              <label htmlFor={id('carry')} className="block text-sm font-semibold">{t(`${k}.carryOver`)}</label>
              <select id={id('carry')} className="input w-full" value={f.carryOver ?? 'none'} disabled={locked}
                onChange={e => edit(patchFlow(draft, index, { carryOver: e.target.value === 'points' || e.target.value === 'matches' ? e.target.value : undefined }))}>
                {(['none', 'points', 'matches'] as const).map(m => <option key={m} value={m}>{t(`${k}.carryOptions.${m}`)}</option>)}
              </select>
            </div>
          </div>
        )}

        {isKo && (
          <div className="min-w-64">
            <label htmlFor={id('bye')} className="block text-sm font-semibold">{t(`${k}.byeCounts`)}</label>
            <select id={id('bye')} className="input w-full" value={s.byeCountsAsWalkover === undefined ? 'default' : s.byeCountsAsWalkover ? 'yes' : 'no'}
              onChange={e => edit(setByeCounts(draft, index, e.target.value === 'default' ? undefined : e.target.value === 'yes'))}>
              {(['default', 'yes', 'no'] as const).map(v => <option key={v} value={v}>{t(`${k}.byeOptions.${v}`)}</option>)}
            </select>
          </div>
        )}

        {/* 조마다 같은 상대 경기 수·순위 범위 */}
        {!isKo && (f.groups ?? []).length > 0 && (
          <fieldset className="border border-gray-700 rounded p-2 space-y-2">
            <legend className="font-semibold px-1">{t(`${k}.groupRanges`)}</legend>
            <p className="text-xs text-gray-400">{t(`${k}.groupRangesHelp`)}</p>
            {(f.groups ?? []).map(g => (
              <div key={g.id} className="flex flex-wrap gap-2 items-end" role="group" aria-label={g.name}>
                <span className="min-w-24">{g.name}</span>
                <div className="w-28">
                  <label htmlFor={id(`g-${g.id}-from`)} className="block text-xs font-semibold">{t(`${k}.groupFrom`, { group: g.name })}</label>
                  <input id={id(`g-${g.id}-from`)} type="number" min={0} className="input w-full" value={g.places?.from ?? 0}
                    onChange={e => { const from = num(e.target.value, 0); edit(patchGroup(draft, index, g.id, { places: from > 0 ? { from, to: Math.max(from, g.places?.to ?? from + g.entrants.length - 1) } : undefined })); }} />
                </div>
                <div className="w-28">
                  <label htmlFor={id(`g-${g.id}-to`)} className="block text-xs font-semibold">{t(`${k}.groupTo`, { group: g.name })}</label>
                  <input id={id(`g-${g.id}-to`)} type="number" min={0} className="input w-full" value={g.places?.to ?? 0} disabled={!g.places}
                    onChange={e => g.places && edit(patchGroup(draft, index, g.id, { places: { from: g.places.from, to: Math.max(g.places.from, num(e.target.value, 1)) } }))} />
                </div>
                <div className="w-28">
                  <label htmlFor={id(`g-${g.id}-legs`)} className="block text-xs font-semibold">{t(`${k}.groupLegs`, { group: g.name })}</label>
                  <input id={id(`g-${g.id}-legs`)} type="number" min={1} className="input w-full" value={g.legs ?? f.legs ?? 1} disabled={locked}
                    onChange={e => edit(patchGroup(draft, index, g.id, { legs: num(e.target.value, 1) }))} />
                </div>
              </div>
            ))}
          </fieldset>
        )}

        {/* 조 순위 → 최종 순위 */}
        {!isKo && (
          <fieldset className="border border-gray-700 rounded p-2 space-y-2">
            <legend className="font-semibold px-1">{t(`${k}.rankPlaces`)}</legend>
            <p className="text-xs text-gray-400">{t(`${k}.rankPlacesHelp`)}</p>
            <ol className="space-y-1">
              {rankPlaces.map((rp, i) => {
                const upd = (patch: Partial<RankPlace>) => edit(setRankPlaces(draft, index, rankPlaces.map((x, j) => (j === i ? { ...x, ...patch } : x))));
                return (
                  <li key={i} className="flex flex-wrap gap-2 items-end">
                    <div className="min-w-32">
                      <label htmlFor={id(`rp${i}-g`)} className="block text-xs font-semibold">{t(`${k}.rpGroup`, { n: i + 1 })}</label>
                      <select id={id(`rp${i}-g`)} className="input w-full" value={rp.groupId ?? ''} onChange={e => upd({ groupId: e.target.value || undefined })}>
                        <option value="">{t(`${k}.rpOnlyGroup`)}</option>
                        {(f.groups ?? s.groups).map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
                      </select>
                    </div>
                    <div className="w-24">
                      <label htmlFor={id(`rp${i}-r`)} className="block text-xs font-semibold">{t(`${k}.rpRank`, { n: i + 1 })}</label>
                      <input id={id(`rp${i}-r`)} type="number" min={1} className="input w-full" value={rp.rank} onChange={e => upd({ rank: num(e.target.value, 1) })} />
                    </div>
                    <div className="w-24">
                      <label htmlFor={id(`rp${i}-p`)} className="block text-xs font-semibold">{t(`${k}.rpPlace`, { n: i + 1 })}</label>
                      <input id={id(`rp${i}-p`)} type="number" min={1} className="input w-full" value={rp.place} onChange={e => upd({ place: num(e.target.value, 1) })} />
                    </div>
                    <button type="button" className="btn btn-danger" aria-label={t(`${k}.removeRow`, { n: i + 1 })}
                      onClick={() => edit(setRankPlaces(draft, index, rankPlaces.filter((_, j) => j !== i)), t(`${k}.rowRemoved`, { n: i + 1 }))}>{t('admin.stageFlow.remove')}</button>
                  </li>
                );
              })}
            </ol>
            <button type="button" className="btn btn-secondary" onClick={() => edit(setRankPlaces(draft, index, [...rankPlaces, { rank: 1, place: (f.places?.from ?? 1) }]), t(`${k}.rowAdded`))}>{t(`${k}.addRankPlace`)}</button>
          </fieldset>
        )}

        {/* 경기 결과 → 최종 순위 */}
        {isKo && (
          <fieldset className="border border-gray-700 rounded p-2 space-y-2">
            <legend className="font-semibold px-1">{t(`${k}.matchPlaces`)}</legend>
            <p className="text-xs text-gray-400">{t(`${k}.matchPlacesHelp`)}</p>
            <ol className="space-y-1">
              {matchPlaces.map((mp, i) => {
                const upd = (patch: Partial<MatchPlace>) => edit(setMatchPlaces(draft, index, matchPlaces.map((x, j) => (j === i ? { ...x, ...patch } : x))));
                return (
                  <li key={i} className="flex flex-wrap gap-2 items-end">
                    <div className="min-w-32">
                      <label htmlFor={id(`mp${i}-m`)} className="block text-xs font-semibold">{t(`${k}.mpMatch`, { n: i + 1 })}</label>
                      <select id={id(`mp${i}-m`)} className="input w-full" value={mp.matchKey} onChange={e => upd({ matchKey: e.target.value })}>
                        {!keys.some(x => x.key === mp.matchKey) && <option value={mp.matchKey}>{mp.matchKey}</option>}
                        {keys.map(x => <option key={x.key} value={x.key}>{x.key}</option>)}
                      </select>
                    </div>
                    <div className="w-24">
                      <label htmlFor={id(`mp${i}-w`)} className="block text-xs font-semibold">{t(`${k}.mpWinner`, { n: i + 1 })}</label>
                      <input id={id(`mp${i}-w`)} type="number" min={0} className="input w-full" value={mp.winner ?? 0} onChange={e => { const n = num(e.target.value, 0); upd({ winner: n > 0 ? n : undefined }); }} />
                    </div>
                    <div className="w-24">
                      <label htmlFor={id(`mp${i}-l`)} className="block text-xs font-semibold">{t(`${k}.mpLoser`, { n: i + 1 })}</label>
                      <input id={id(`mp${i}-l`)} type="number" min={0} className="input w-full" value={mp.loser ?? 0} onChange={e => { const n = num(e.target.value, 0); upd({ loser: n > 0 ? n : undefined }); }} />
                    </div>
                    <button type="button" className="btn btn-danger" aria-label={t(`${k}.removeRow`, { n: i + 1 })}
                      onClick={() => edit(setMatchPlaces(draft, index, matchPlaces.filter((_, j) => j !== i)), t(`${k}.rowRemoved`, { n: i + 1 }))}>{t('admin.stageFlow.remove')}</button>
                  </li>
                );
              })}
            </ol>
            <button type="button" className="btn btn-secondary" disabled={keys.length === 0}
              onClick={() => edit(setMatchPlaces(draft, index, [...matchPlaces, { matchKey: keys[0]?.key ?? 'R1-M1' }]), t(`${k}.rowAdded`))}>{t(`${k}.addMatchPlace`)}</button>
          </fieldset>
        )}

        {/* 조건부 추첨 포트 */}
        {isKo && (
          <fieldset className="border border-gray-700 rounded p-2 space-y-2">
            <legend className="font-semibold px-1">{t(`${k}.pots`)}</legend>
            <p className="text-xs text-gray-400">{t(`${k}.potsHelp`)}</p>
            {pots.map(pot => (
              <fieldset key={pot.id} className="border border-gray-800 rounded p-2 space-y-1">
                <legend className="text-sm font-semibold px-1">{t(`${k}.potLegend`, { name: pot.name || pot.id, count: pot.members.length })}</legend>
                <ol className="space-y-1">
                  {pot.members.map((m, mi) => (
                    <li key={mi} className="flex flex-wrap gap-2 items-end">
                      <RefEditor earlier={earlier} value={m} idBase={id(`pot-${pot.id}-${mi}`)} label={t(`${k}.potMember`, { pot: pot.name || pot.id, n: mi + 1 })} participants={participants} allowBye={false} disabled={locked}
                        onChange={r => edit(setPotMembers(draft, index, pot.id, pot.members.map((x, j) => (j === mi ? r : x))))} />
                      <button type="button" className="btn btn-danger" disabled={locked} aria-label={t(`${k}.removePotMember`, { pot: pot.name || pot.id, n: mi + 1 })}
                        onClick={() => edit(setPotMembers(draft, index, pot.id, pot.members.filter((_, j) => j !== mi)))}>{t('admin.stageFlow.remove')}</button>
                    </li>
                  ))}
                </ol>
                <button type="button" className="btn btn-secondary" disabled={locked}
                  onClick={() => edit(setPotMembers(draft, index, pot.id, [...pot.members, defaultRef('rank', earlier, participants)]), t(`${k}.rowAdded`))}>{t(`${k}.addPotMember`, { pot: pot.name || pot.id })}</button>
                <button type="button" className="btn btn-danger ml-2" disabled={locked}
                  onClick={() => edit(patchFlow(draft, index, { pots: pots.filter(p => p.id !== pot.id) }), t(`${k}.potRemoved`, { pot: pot.name || pot.id }))}>{t(`${k}.removePot`, { pot: pot.name || pot.id })}</button>
              </fieldset>
            ))}
            <button type="button" className="btn btn-secondary" disabled={locked}
              onClick={() => { let n = pots.length + 1; while (pots.some(p => p.id === `p${n}`)) n++; edit(patchFlow(draft, index, { pots: [...pots, { id: `p${n}`, name: String(n), members: [] }] }), t(`${k}.potAdded`)); }}>{t(`${k}.addPot`)}</button>
            <div className="flex flex-wrap gap-4">
              <label className="flex items-center gap-1"><input type="checkbox" checked={!!f.draw?.avoidSameGroup} disabled={locked}
                onChange={e => edit(patchFlow(draft, index, { draw: { ...(f.draw ?? {}), avoidSameGroup: e.target.checked || undefined } }))} />{t(`${k}.avoidSameGroup`)}</label>
              <label className="flex items-center gap-1"><input type="checkbox" checked={!!f.draw?.avoidSameAffiliation} disabled={locked}
                onChange={e => edit(patchFlow(draft, index, { draw: { ...(f.draw ?? {}), avoidSameAffiliation: e.target.checked || undefined } }))} />{t(`${k}.avoidSameAffiliation`)}</label>
            </div>
          </fieldset>
        )}

        {/* 모든 순위 결정 · 5~8위 */}
        {isKo && (
          <div className="flex flex-wrap gap-2 items-end">
            <button type="button" className="btn btn-secondary" disabled={locked}
              onClick={() => { const next = applyAllPlaces(draft, index, { idPrefix: `fs${Date.now().toString(36)}`, upTo, rangeName: t(`${k}.rangeName`) }); edit(next, t(`${k}.allPlacesApplied`, { count: next.length - draft.length })); }}>
              {t(`${k}.allPlaces`)}
            </button>
            <div className="min-w-40">
              <label htmlFor={id('f58')} className="block text-sm font-semibold">{t(`${k}.fifthFormat`)}</label>
              <select id={id('f58')} className="input w-full" value={f58} onChange={e => setF58(e.target.value as typeof f58)}>
                {(['mini_ko', 'league', 'pairs'] as const).map(v => <option key={v} value={v}>{t(`${k}.fifthOptions.${v}`)}</option>)}
              </select>
            </div>
            <button type="button" className="btn btn-secondary" disabled={(f.slots ?? []).length < 8}
              onClick={() => edit(addFifthToEighth(draft, index, f58, { id: `fs${Date.now().toString(36)}`, name: t(`${k}.fifthName`) }), t(`${k}.fifthAdded`))}>
              {t(`${k}.addFifth`)}
            </button>
          </div>
        )}
      </div>
    </details>
  );
}
