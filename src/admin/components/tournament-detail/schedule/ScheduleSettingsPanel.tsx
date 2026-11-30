import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { addDraftDay, draftIssues, type ConfigDraft, type DayDraft } from './scheduleEditorModel';

export interface ScheduleSettingsPanelProps {
  draft: ConfigDraft;
  onChange: (next: ConfigDraft) => void;
  courts: ReadonlyArray<{ id: string; name: string }>;
  /** 저장 (tournaments/{tid}/scheduleConfig). 없으면 저장 버튼을 숨긴다 */
  onSave?: () => Promise<void>;
  saving?: boolean;
  fallbackDate: string;
}

const K = 'admin.scheduleEngine.settings';

/**
 * 일정 설정: 날짜마다 시작·마감·휴식·쓰는 테이블, 기본 칸 길이(개인/단체), 테이블 버퍼, 결승 테이블·동시 진행.
 * 단계·라운드별 칸 길이와 단계 간격은 '경기 규칙' 탭(schedule.*)에서 정한다(대회 → 부 → 단계).
 * 모든 입력에 label이 있고, 잘못된 값은 aria-invalid + 오류 문장으로 알린다.
 */
export default function ScheduleSettingsPanel({ draft, onChange, courts, onSave, saving = false, fallbackDate }: ScheduleSettingsPanelProps) {
  const { t } = useTranslation();
  const uid = useId();
  const issues = draftIssues(draft);
  const setDay = (i: number, patch: Partial<DayDraft>) => onChange({ ...draft, days: draft.days.map((d, j) => (j === i ? { ...d, ...patch } : d)) });
  const removeDay = (i: number) => onChange({ ...draft, days: draft.days.filter((_, j) => j !== i) });
  const num = (v: string, min: number) => Math.max(min, Math.round(Number(v) || 0));
  const dayIssue = (i: number) => issues.filter(x => x.day === i);

  return (
    <section aria-labelledby={`${uid}-title`} className="space-y-4">
      <h3 id={`${uid}-title`} className="text-lg font-bold">{t(`${K}.title`)}</h3>
      <p className="text-sm text-gray-300">{t(`${K}.help`)}</p>
      {draft.days.length === 0 && <p className="text-yellow-300" role="status">{t(`${K}.noDays`)}</p>}
      {draft.days.map((d, i) => {
        const id = `${uid}-d${i}`;
        const errs = dayIssue(i);
        return (
          <fieldset key={i} className="bg-gray-800 rounded-lg p-3 space-y-2" aria-describedby={errs.length ? `${id}-err` : undefined}>
            <legend className="font-semibold px-1">{t(`${K}.dayLegend`, { n: i + 1, date: d.date })}</legend>
            <div className="flex flex-wrap gap-3 items-end">
              <div>
                <label htmlFor={`${id}-date`} className="block text-sm text-gray-300">{t(`${K}.date`)}</label>
                <input id={`${id}-date`} type="date" className="input" value={d.date} onChange={e => setDay(i, { date: e.target.value })} aria-invalid={errs.some(x => x.code === 'date' || x.code === 'duplicate') || undefined} />
              </div>
              <div>
                <label htmlFor={`${id}-start`} className="block text-sm text-gray-300">{t(`${K}.start`)}</label>
                <input id={`${id}-start`} type="time" className="input" value={d.start} onChange={e => setDay(i, { start: e.target.value })} aria-invalid={errs.some(x => x.code === 'time' || x.code === 'order') || undefined} />
              </div>
              <div>
                <label htmlFor={`${id}-end`} className="block text-sm text-gray-300">{t(`${K}.end`)}</label>
                <input id={`${id}-end`} type="time" className="input" value={d.end} onChange={e => setDay(i, { end: e.target.value })} aria-invalid={errs.some(x => x.code === 'time' || x.code === 'order') || undefined} />
              </div>
              <div className="flex-1 min-w-[12rem]">
                <label htmlFor={`${id}-breaks`} className="block text-sm text-gray-300">{t(`${K}.breaks`)}</label>
                <input id={`${id}-breaks`} type="text" className="input w-full" value={d.breaks} placeholder="12:00-13:00" onChange={e => setDay(i, { breaks: e.target.value })} aria-describedby={`${id}-breaks-help`} aria-invalid={errs.some(x => x.code === 'breaks') || undefined} />
                <p id={`${id}-breaks-help`} className="text-xs text-gray-400">{t(`${K}.breaksHelp`)}</p>
              </div>
              <button type="button" className="btn btn-secondary text-sm" style={{ minHeight: 44 }} onClick={() => removeDay(i)} aria-label={t(`${K}.removeDayAria`, { date: d.date })}>{t(`${K}.removeDay`)}</button>
            </div>
            {courts.length > 0 && (
              <fieldset>
                <legend className="text-sm text-gray-300">{t(`${K}.tables`)}</legend>
                <div className="flex flex-wrap gap-3">
                  {courts.map(c => {
                    const all = d.courtIds.length === 0;
                    const checked = all || d.courtIds.includes(c.id);
                    return (
                      <label key={c.id} className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={e => {
                            const base = all ? courts.map(x => x.id) : d.courtIds;
                            const next = e.target.checked ? [...new Set([...base, c.id])] : base.filter(x => x !== c.id);
                            setDay(i, { courtIds: next.length === courts.length ? [] : next });
                          }}
                        />
                        {c.name}
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            )}
            {errs.length > 0 && (
              <ul id={`${id}-err`} className="text-sm text-red-300 list-disc pl-5">
                {errs.map((x, j) => <li key={j}>{t(`${K}.issue.${x.code}`)}</li>)}
              </ul>
            )}
          </fieldset>
        );
      })}
      <button type="button" className="btn btn-secondary" style={{ minHeight: 44 }} onClick={() => onChange(addDraftDay(draft, fallbackDate))}>{t(`${K}.addDay`)}</button>

      <div className="flex flex-wrap gap-4 items-end">
        <div>
          <label htmlFor={`${uid}-ind`} className="block text-sm text-gray-300">{t(`${K}.individualMinutes`)}</label>
          <input id={`${uid}-ind`} type="number" min={5} max={600} inputMode="numeric" className="input w-28" value={draft.individualMinutes} onChange={e => onChange({ ...draft, individualMinutes: num(e.target.value, 5) })} />
        </div>
        <div>
          <label htmlFor={`${uid}-team`} className="block text-sm text-gray-300">{t(`${K}.teamMinutes`)}</label>
          <input id={`${uid}-team`} type="number" min={5} max={600} inputMode="numeric" className="input w-28" value={draft.teamMinutes} onChange={e => onChange({ ...draft, teamMinutes: num(e.target.value, 5) })} />
        </div>
        <div>
          <label htmlFor={`${uid}-buf`} className="block text-sm text-gray-300">{t(`${K}.buffer`)}</label>
          <input id={`${uid}-buf`} type="number" min={0} max={120} inputMode="numeric" className="input w-28" value={draft.bufferMinutes} onChange={e => onChange({ ...draft, bufferMinutes: num(e.target.value, 0) })} />
        </div>
        <div>
          <label htmlFor={`${uid}-max`} className="block text-sm text-gray-300">{t(`${K}.maxDay`)}</label>
          <input id={`${uid}-max`} type="number" min={0} max={1440} inputMode="numeric" className="input w-28" value={draft.maxDayMinutes} onChange={e => onChange({ ...draft, maxDayMinutes: num(e.target.value, 0) })} aria-describedby={`${uid}-max-help`} />
          <p id={`${uid}-max-help`} className="text-xs text-gray-400 max-w-xs">{t(`${K}.maxDayHelp`)}</p>
        </div>
        <div>
          <label htmlFor={`${uid}-feat`} className="block text-sm text-gray-300">{t(`${K}.featured`)}</label>
          <select id={`${uid}-feat`} className="input" value={draft.featuredCourtId} onChange={e => onChange({ ...draft, featuredCourtId: e.target.value })}>
            <option value="">{t(`${K}.featuredNone`)}</option>
            {courts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
      </div>
      <div className="flex flex-col gap-2">
        <label className="flex items-center gap-2"><input type="checkbox" checked={draft.finalsSimultaneous} onChange={e => onChange({ ...draft, finalsSimultaneous: e.target.checked })} />{t(`${K}.finalsSimultaneous`)}</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={draft.finalsLast} onChange={e => onChange({ ...draft, finalsLast: e.target.checked })} />{t(`${K}.finalsLast`)}</label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={draft.keepGroupOnCourt} onChange={e => onChange({ ...draft, keepGroupOnCourt: e.target.checked })} />{t(`${K}.keepGroup`)}</label>
      </div>
      <p className="text-xs text-gray-400">{t(`${K}.rulesHint`)}</p>
      {onSave && (
        <button type="button" className="btn btn-accent" style={{ minHeight: 44 }} onClick={() => { void onSave(); }} disabled={saving || issues.length > 0}>
          {saving ? t(`${K}.saving`) : t(`${K}.save`)}
        </button>
      )}
    </section>
  );
}
