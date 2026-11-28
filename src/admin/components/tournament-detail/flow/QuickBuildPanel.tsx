import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CROSS_VARIANTS } from '@shared/rules/progression';
import { RANGE_FORMATS, type QuickBuildInput, type RangeFormat } from '@shared/rules/flowTemplates';
import { FAIR_RECORD_CRITERIA } from '@shared/rules/recordOrder';

/**
 * 빠른 구성 (M1b): "조 k위까지 본선(방식), 나머지는 N명씩 순위 결정(방식)"만 고르면 단계·진출 매핑·순위 범위를 만든다.
 * 순위 범위 목록은 위/아래·삭제 버튼으로 고친다(끌어다 놓기 없음). 결과는 시작점이고 단계마다 다시 고칠 수 있다.
 */
export interface QuickBuildPanelProps {
  disabled: boolean;
  rankingUpTo: number;
  onApply: (input: Omit<QuickBuildInput, 'qualifying' | 'groupSizes'>) => void;
}

type MainSeeding = NonNullable<QuickBuildInput['mainSeeding']>;
const SEEDINGS: readonly MainSeeding[] = [...CROSS_VARIANTS, 'record_seed'];

export default function QuickBuildPanel({ disabled, rankingUpTo, onApply }: QuickBuildPanelProps) {
  const { t } = useTranslation();
  const k = 'admin.stageFlow.quick';
  const [advance, setAdvance] = useState(2);
  const [wcRank, setWcRank] = useState(0);
  const [wcCount, setWcCount] = useState(0);
  const [wcMin, setWcMin] = useState(0);
  const [mainFormat, setMainFormat] = useState<QuickBuildInput['mainFormat']>('knockout');
  const [seeding, setSeeding] = useState<MainSeeding>('standard');
  const [third, setThird] = useState(true);
  const [upTo, setUpTo] = useState(rankingUpTo);
  const [ranges, setRanges] = useState<Array<{ size: number; format: RangeFormat }>>([{ size: 8, format: 'league' }]);
  const n = (v: string, min: number) => Math.max(min, Math.floor(Number(v) || 0));
  const move = (i: number, d: -1 | 1) => setRanges(r => { const j = i + d; if (j < 0 || j >= r.length) return r; const x = [...r]; [x[i], x[j]] = [x[j], x[i]]; return x; });

  return (
    <fieldset className="card space-y-3">
      <legend className="text-lg font-bold">{t(`${k}.legend`)}</legend>
      <p className="text-sm text-gray-400" id="flow-quick-help">{t(`${k}.help`)}</p>
      <div className="flex flex-wrap gap-2 items-end">
        <div className="w-32">
          <label htmlFor="flow-quick-adv" className="block text-sm font-semibold">{t(`${k}.advance`)}</label>
          <input id="flow-quick-adv" type="number" min={1} className="input w-full" value={advance} onChange={e => setAdvance(n(e.target.value, 1))} />
        </div>
        <div className="min-w-44">
          <label htmlFor="flow-quick-main" className="block text-sm font-semibold">{t(`${k}.mainFormat`)}</label>
          <select id="flow-quick-main" className="input w-full" value={mainFormat} onChange={e => setMainFormat(e.target.value as QuickBuildInput['mainFormat'])}>
            {(['knockout', 'all_places', 'league'] as const).map(m => <option key={m} value={m}>{t(`${k}.mainFormats.${m}`)}</option>)}
          </select>
        </div>
        {mainFormat !== 'league' && (
          <div className="min-w-52">
            <label htmlFor="flow-quick-seed" className="block text-sm font-semibold">{t(`${k}.seeding`)}</label>
            <select id="flow-quick-seed" className="input w-full" value={seeding} onChange={e => setSeeding(e.target.value as MainSeeding)}>
              {SEEDINGS.map(m => <option key={m} value={m}>{t(`admin.stageFlow.seedings.${m}`)}</option>)}
            </select>
          </div>
        )}
        <div className="flex items-center gap-2">
          <input id="flow-quick-third" type="checkbox" checked={third} onChange={e => setThird(e.target.checked)} />
          <label htmlFor="flow-quick-third">{t('admin.stageFlow.thirdPlace')}</label>
        </div>
        <div className="w-32">
          <label htmlFor="flow-quick-upto" className="block text-sm font-semibold">{t(`${k}.rankingUpTo`)}</label>
          <input id="flow-quick-upto" type="number" min={0} className="input w-full" value={upTo} aria-describedby="flow-quick-upto-help" onChange={e => setUpTo(n(e.target.value, 0))} />
          <p id="flow-quick-upto-help" className="text-xs text-gray-400">{t(`${k}.rankingUpToHelp`)}</p>
        </div>
      </div>
      <fieldset className="border border-gray-700 rounded p-2">
        <legend className="font-semibold px-1">{t(`${k}.wildcards`)}</legend>
        <div className="flex flex-wrap gap-2 items-end">
          <div className="w-28">
            <label htmlFor="flow-quick-wcr" className="block text-sm font-semibold">{t(`${k}.wcRank`)}</label>
            <input id="flow-quick-wcr" type="number" min={0} className="input w-full" value={wcRank} onChange={e => setWcRank(n(e.target.value, 0))} />
          </div>
          <div className="w-28">
            <label htmlFor="flow-quick-wcc" className="block text-sm font-semibold">{t(`${k}.wcCount`)}</label>
            <input id="flow-quick-wcc" type="number" min={0} className="input w-full" value={wcCount} onChange={e => setWcCount(n(e.target.value, 0))} />
          </div>
          <div className="w-36">
            <label htmlFor="flow-quick-wcm" className="block text-sm font-semibold">{t(`${k}.wcMinGroup`)}</label>
            <input id="flow-quick-wcm" type="number" min={0} className="input w-full" value={wcMin} onChange={e => setWcMin(n(e.target.value, 0))} />
          </div>
        </div>
      </fieldset>
      <fieldset className="border border-gray-700 rounded p-2 space-y-2">
        <legend className="font-semibold px-1">{t(`${k}.ranges`)}</legend>
        <p className="text-xs text-gray-400">{t(`${k}.rangesHelp`)}</p>
        <ol className="space-y-1">
          {ranges.map((r, i) => (
            <li key={i} className="flex flex-wrap gap-2 items-end">
              <div className="w-28">
                <label htmlFor={`flow-quick-r${i}-size`} className="block text-xs font-semibold">{t(`${k}.rangeSize`, { n: i + 1 })}</label>
                <input id={`flow-quick-r${i}-size`} type="number" min={0} className="input w-full" value={r.size} onChange={e => setRanges(x => x.map((y, j) => (j === i ? { ...y, size: n(e.target.value, 0) } : y)))} />
              </div>
              <div className="min-w-40">
                <label htmlFor={`flow-quick-r${i}-fmt`} className="block text-xs font-semibold">{t(`${k}.rangeFormat`, { n: i + 1 })}</label>
                <select id={`flow-quick-r${i}-fmt`} className="input w-full" value={r.format} onChange={e => setRanges(x => x.map((y, j) => (j === i ? { ...y, format: e.target.value as RangeFormat } : y)))}>
                  {RANGE_FORMATS.map(f => <option key={f} value={f}>{t(`${k}.rangeFormats.${f}`)}</option>)}
                </select>
              </div>
              <button type="button" className="btn btn-secondary" disabled={i === 0} aria-label={t(`${k}.moveUp`, { n: i + 1 })} onClick={() => move(i, -1)}>↑</button>
              <button type="button" className="btn btn-secondary" disabled={i === ranges.length - 1} aria-label={t(`${k}.moveDown`, { n: i + 1 })} onClick={() => move(i, 1)}>↓</button>
              <button type="button" className="btn btn-danger" aria-label={t(`${k}.removeRange`, { n: i + 1 })} onClick={() => setRanges(x => x.filter((_, j) => j !== i))}>{t('admin.stageFlow.remove')}</button>
            </li>
          ))}
        </ol>
        <button type="button" className="btn btn-secondary" onClick={() => setRanges(x => [...x, { size: 8, format: 'league' }])}>{t(`${k}.addRange`)}</button>
      </fieldset>
      <button type="button" className="btn btn-primary" disabled={disabled} aria-describedby="flow-quick-help"
        onClick={() => onApply({
          idPrefix: `fs${Date.now().toString(36)}`, advancePerGroup: advance, mainFormat, mainSeeding: seeding, thirdPlace: third, rest: ranges, rankingUpTo: upTo,
          ...(wcRank > 0 && wcCount > 0 ? { wildcards: { rank: wcRank, count: wcCount, ...(wcMin > 0 ? { minGroupSize: wcMin, criteria: [...FAIR_RECORD_CRITERIA] } : {}) } } : {}),
        })}>
        {t(`${k}.apply`)}
      </button>
    </fieldset>
  );
}
