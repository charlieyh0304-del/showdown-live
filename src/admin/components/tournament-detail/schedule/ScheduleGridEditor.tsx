import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { showConfirm } from '@shared/utils/confirm';
import {
  buildGrid, checkChanges, dayRows, delayAnnounceStep, fromAbs, hhmm, issuesOfMatch, moveChange, planRecompute, projectDelays, scheduleDatesOf, swapChanges,
  type ScheduleChange, type ScheduleConfig, type ScheduleIssue, type ScheduleReason, type SchedMatch,
} from '@shared/rules/scheduleEngine';
import { issueI18n, matchShortLabel, reasonI18n, type I18nText } from './scheduleEditorModel';

export interface ScheduleGridEditorProps {
  cfg: ScheduleConfig;
  ms: SchedMatch[];
  issues: ScheduleIssue[];
  /** 지금(대회 시간대 절대 분) */
  now: number;
  /** 마지막 자동 배정의 이유 (경기 ID → 이유) */
  explanations?: Record<string, ScheduleReason[]>;
  /** 바뀐 자리 쓰기 (되돌리기 기록 포함). 성공하면 true */
  applyChanges: (changes: ScheduleChange[], label: string) => Promise<boolean>;
  undoLabel: string | null;
  onUndo: () => Promise<void>;
  /** 조 이름·라운드 글 (화면 읽기 글 보기) */
  groupName: (m: SchedMatch) => string;
  roundText: (m: SchedMatch) => string;
}

const K = 'admin.scheduleEngine.grid';

/**
 * 날짜 × 테이블 × 시간칸 일정 표 (M1e). 드래그 없이 모두 키보드로: 칸의 경기 버튼으로 고르고 '옮기기' 칸(날짜·테이블·시각 고르기,
 * 맞바꾸기, 고정)으로 옮긴다. 표는 열 머리(테이블)·행 머리(시각)가 있고, 화살표 키로 칸 사이를 움직인다.
 * 충돌·경고 요약은 항상 보이고(검증기 validateSchedule = 자동 배정·챗봇과 같은 검사), 같은 사람 같은 시간은 막고,
 * 나머지 경고는 확인을 받는다. 글로 보기는 화면 읽기 프로그램용 한 줄씩 일정이다.
 */
export default function ScheduleGridEditor({ cfg, ms, issues, now, explanations = {}, applyChanges, undoLabel, onUndo, groupName, roundText }: ScheduleGridEditorProps) {
  const { t } = useTranslation();
  const uid = useId();
  const dates = useMemo(() => scheduleDatesOf(ms, cfg), [ms, cfg]);
  const today = fromAbs(now).date;
  const [dateSel, setDate] = useState('');
  const date = dates.includes(dateSel) ? dateSel : (dates.includes(today) ? today : dates[0] ?? '');
  const [view, setView] = useState<'grid' | 'text'>('grid');
  const [selected, setSelected] = useState<string | null>(null);
  const [target, setTarget] = useState<{ date: string; time: string; courtId: string }>({ date: '', time: '', courtId: '' });
  const [swapWith, setSwapWith] = useState('');
  const [pinAfter, setPinAfter] = useState(true);
  const [message, setMessage] = useState('');
  const [blocked, setBlocked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const moveRef = useRef<HTMLHeadingElement>(null);
  const summaryRef = useRef<HTMLHeadingElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);

  const byId = useMemo(() => new Map(ms.map(m => [m.id, m])), [ms]);
  const courtName = (id: string) => cfg.courts.find(c => c.id === id)?.name ?? id;
  const labelOf = (id: string) => { const m = byId.get(id); return m ? matchShortLabel(m, groupName(m), roundText(m), t(`${K}.vs`)) : id; };
  const tx = (x: I18nText) => t(x.key, x.params);
  const issueText = (i: ScheduleIssue) => tx(issueI18n(i, labelOf, courtName));
  const grid = useMemo(() => (date ? buildGrid(ms, cfg, date) : []), [ms, cfg, date]);
  const proj = useMemo(() => projectDelays(ms, cfg, now), [ms, cfg, now]);
  const unplaced = ms.filter(m => !m.placed && m.status !== 'completed');
  const errors = issues.filter(i => i.severity === 'error');
  const warnings = issues.filter(i => i.severity === 'warning');
  const sel = selected ? byId.get(selected) ?? null : null;

  const statusText = (m: SchedMatch) => t(m.status === 'in_progress' ? 'common.matchStatus.inProgress' : m.status === 'completed' ? 'common.matchStatus.completed' : 'common.matchStatus.pending');

  const select = (id: string) => {
    const m = byId.get(id);
    if (!m) return;
    setSelected(id);
    setBlocked([]);
    setSwapWith('');
    setTarget({ date: m.placed?.date ?? date, time: m.placed ? hhmm(m.placed.start) : '', courtId: m.placed?.courtId ?? cfg.courts[0]?.id ?? '' });
    setTimeout(() => moveRef.current?.focus(), 0);
  };

  /** 판정 → 막기(같은 사람 같은 시간) / 확인(경고) → 쓰기 */
  const commit = async (changes: ScheduleChange[], label: string): Promise<boolean> => {
    if (changes.length === 0) return false;
    const c = checkChanges(ms, cfg, changes);
    if (c.errors.length > 0) {
      setBlocked(c.errors.map(issueText));
      setMessage(t(`${K}.blocked`));
      return false;
    }
    setBlocked([]);
    const lines = [...c.startedIds.map(id => t(`${K}.startedWarning`, { match: labelOf(id) })), ...c.warnings.map(issueText)];
    if (lines.length > 0 && !await showConfirm({ message: [t(`${K}.warningsTitle`), ...lines, t(`${K}.saveAnyway`)].join('\n') })) return false;
    setBusy(true);
    try {
      const ok = await applyChanges(changes, label);
      setMessage(ok ? t(`${K}.saved`, { label }) : t(`${K}.saveFailed`));
      return ok;
    } finally {
      setBusy(false);
    }
  };

  const handleMoveMatch = async () => {
    if (!sel) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(target.date) || !/^\d{1,2}:\d{2}$/.test(target.time) || !target.courtId) { setMessage(t(`${K}.pickTarget`)); return; }
    const [h, mi] = target.time.split(':').map(Number);
    const changes = moveChange(ms, sel.id, { date: target.date, start: h * 60 + mi, courtId: target.courtId }, pinAfter ? true : undefined);
    if (await commit(changes, t(`${K}.moveLabel`, { match: labelOf(sel.id), date: target.date, time: target.time, court: courtName(target.courtId) }))) setDate(target.date);
  };

  const handleUnassignMatch = async () => {
    if (!sel) return;
    await commit(moveChange(ms, sel.id, null, false), t(`${K}.unassignLabel`, { match: labelOf(sel.id) }));
  };

  const handleSwapMatch = async () => {
    if (!sel || !swapWith) return;
    await commit(swapChanges(ms, sel.id, swapWith), t(`${K}.swapLabel`, { a: labelOf(sel.id), b: labelOf(swapWith) }));
  };

  const handleTogglePin = async (id: string) => {
    const m = byId.get(id);
    if (!m) return;
    setBusy(true);
    try {
      const ok = await applyChanges([{ matchId: id, from: m.placed, to: m.placed, pinned: !m.pinned }], t(m.pinned ? `${K}.unpinLabel` : `${K}.pinLabel`, { match: labelOf(id) }));
      setMessage(ok ? t(m.pinned ? `${K}.unpinned` : `${K}.pinned`, { match: labelOf(id) }) : t(`${K}.saveFailed`));
    } finally {
      setBusy(false);
    }
  };

  const handleRecompute = async () => {
    const { changes, plan } = planRecompute(ms, cfg, now);
    if (changes.length === 0) { setMessage(t(`${K}.delay.nothing`)); return; }
    const lines = changes.slice(0, 15).map(c => {
      const why = (plan.explanations[c.matchId] ?? []).map(r => tx(reasonI18n(r))).join(', ');
      return t(`${K}.delay.changeLine`, { match: labelOf(c.matchId), from: c.from ? `${hhmm(c.from.start)} ${courtName(c.from.courtId)}` : '-', to: c.to ? `${c.to.date} ${hhmm(c.to.start)} ${courtName(c.to.courtId)}` : '-', why });
    });
    if (changes.length > 15) lines.push(t(`${K}.delay.more`, { count: changes.length - 15 }));
    if (!await showConfirm({ message: [t(`${K}.delay.confirm`, { count: changes.length }), ...lines].join('\n') })) return;
    setBusy(true);
    try {
      const ok = await applyChanges(changes, t(`${K}.delay.label`, { count: changes.length }));
      setMessage(ok ? t(`${K}.delay.done`, { count: changes.length }) : t(`${K}.saveFailed`));
    } finally {
      setBusy(false);
    }
  };

  const handleUndoChange = async () => {
    setBusy(true);
    try { await onUndo(); setMessage(t(`${K}.undone`)); } finally { setBusy(false); }
  };

  // 화살표 키로 칸 사이 이동 (각 칸의 첫 버튼, 없으면 칸 자체)
  const onGridKey = (e: KeyboardEvent<HTMLTableElement>) => {
    const dir = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
    if (!dir) return;
    const cell = (e.target as HTMLElement).closest('[data-r]') as HTMLElement | null;
    if (!cell) return;
    const r = Number(cell.dataset.r) + dir[0];
    const c = Number(cell.dataset.c) + dir[1];
    const next = tableRef.current?.querySelector(`[data-r="${r}"][data-c="${c}"]`) as HTMLElement | null;
    if (!next) return;
    e.preventDefault();
    ((next.querySelector('button') as HTMLElement | null) ?? next).focus();
  };

  const cellAria = (m: SchedMatch) => {
    const n = issuesOfMatch(issues, m.id).length;
    const delay = proj.matches[m.id]?.delay ?? 0;
    return [
      t(`${K}.cellAria`, { time: hhmm(m.placed!.start), court: courtName(m.placed!.courtId), match: labelOf(m.id), minutes: m.duration, status: statusText(m) }),
      m.pinned ? t(`${K}.pinnedMark`) : '',
      n ? t(`${K}.issueCount`, { count: n }) : '',
      delay > 0 && !m.started ? t(`${K}.delayMark`, { minutes: delay }) : '',
      selected === m.id ? t(`${K}.selectedMark`) : '',
    ].filter(Boolean).join(', ');
  };

  const placedOthers = ms.filter(m => m.placed && m.id !== selected && !m.started).sort((a, b) => (a.placed!.date + hhmm(a.placed!.start)).localeCompare(b.placed!.date + hhmm(b.placed!.start)));
  const textRows = date ? dayRows(ms, cfg, date, 'court') : [];
  const delayed = proj.courts.filter(c => c.delay > 0);

  return (
    <section aria-labelledby={`${uid}-title`} className="card space-y-4">
      <h2 id={`${uid}-title`} className="text-xl font-bold text-center">{t(`${K}.title`)}</h2>
      <p className="text-sm text-gray-300">{t(`${K}.help`)}</p>
      <p role="status" aria-live="polite" className="text-sm text-cyan-300 min-h-[1.25rem]">{message}</p>

      {/* 충돌·경고 요약 (항상) */}
      <section aria-labelledby={`${uid}-sum`} className={`rounded-lg p-3 ${errors.length ? 'bg-red-900/40 border border-red-600' : warnings.length ? 'bg-yellow-900/30 border border-yellow-600' : 'bg-gray-800'}`}>
        <h3 id={`${uid}-sum`} ref={summaryRef} tabIndex={-1} className="font-bold">
          {errors.length || warnings.length ? t(`${K}.summaryTitle`, { errors: errors.length, warnings: warnings.length }) : t(`${K}.summaryNone`)}
        </h3>
        {(errors.length > 0 || warnings.length > 0) && (
          <ul className="mt-2 space-y-1 text-sm">
            {[...errors, ...warnings].slice(0, 50).map((i, n) => (
              <li key={n} className="flex flex-wrap items-center gap-2">
                <span className={i.severity === 'error' ? 'text-red-300' : 'text-yellow-200'}>{i.severity === 'error' ? t(`${K}.errorPrefix`) : t(`${K}.warningPrefix`)} {issueText(i)}</span>
                {byId.has(i.matchId) && <button type="button" className="underline text-cyan-300" onClick={() => { if (byId.get(i.matchId)?.placed) setDate(byId.get(i.matchId)!.placed!.date); select(i.matchId); }}>{t(`${K}.goToMatch`)}</button>}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 지연 */}
      <section aria-labelledby={`${uid}-delay`} className="rounded-lg p-3 bg-gray-800 space-y-2">
        <h3 id={`${uid}-delay`} className="font-bold">{t(`${K}.delay.title`)}</h3>
        {/* 정확한 분(1분마다 바뀜)은 알림 밖, 알림은 단계(5분·10분 단위)가 바뀔 때만 */}
        <p className="text-sm">
          {delayed.length ? delayed.map(c => t(`${K}.delay.court`, { court: c.courtName, minutes: c.delay })).join(', ') : t(`${K}.delay.none`)}
        </p>
        <p aria-live="polite" className="sr-only">
          {delayed.filter(c => delayAnnounceStep(c.delay) > 0).map(c => t(`${K}.delay.courtAtLeast`, { court: c.courtName, minutes: delayAnnounceStep(c.delay) })).join(', ')}
        </p>
        <button type="button" className="btn btn-secondary" style={{ minHeight: 44 }} onClick={() => { void handleRecompute(); }} disabled={busy}>{t(`${K}.delay.recompute`)}</button>
        <p className="text-xs text-gray-400">{t(`${K}.delay.help`)}</p>
      </section>

      <div className="flex flex-wrap gap-4 items-end">
        <div>
          <label htmlFor={`${uid}-date`} className="block text-sm text-gray-300">{t(`${K}.date`)}</label>
          <select id={`${uid}-date`} className="input" value={date} onChange={e => setDate(e.target.value)}>
            {dates.length === 0 && <option value="">{t(`${K}.noDates`)}</option>}
            {dates.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
        </div>
        <fieldset>
          <legend className="text-sm text-gray-300">{t(`${K}.view`)}</legend>
          <div className="flex gap-3">
            <label className="flex items-center gap-1"><input type="radio" name={`${uid}-view`} checked={view === 'grid'} onChange={() => setView('grid')} />{t(`${K}.viewGrid`)}</label>
            <label className="flex items-center gap-1"><input type="radio" name={`${uid}-view`} checked={view === 'text'} onChange={() => setView('text')} />{t(`${K}.viewText`)}</label>
          </div>
        </fieldset>
        {undoLabel && <button type="button" className="btn btn-secondary" style={{ minHeight: 44 }} onClick={() => { void handleUndoChange(); }} disabled={busy}>{t(`${K}.undo`, { label: undoLabel })}</button>}
      </div>

      {view === 'grid' ? (
        grid.length === 0 ? <p className="text-gray-400">{t(`${K}.empty`)}</p> : (
          <div className="overflow-x-auto">
            <table ref={tableRef} className="w-full border-collapse" onKeyDown={onGridKey} aria-describedby={`${uid}-keys`}>
              <caption className="text-left text-sm text-gray-300 mb-2">{t(`${K}.caption`, { date })}</caption>
              <thead>
                <tr>
                  <th scope="col" className="border border-gray-600 p-2 bg-gray-800 text-left">{t(`${K}.timeHeader`)}</th>
                  {cfg.courts.map(c => <th key={c.id} scope="col" className="border border-gray-600 p-2 bg-gray-800">{c.name}</th>)}
                </tr>
              </thead>
              <tbody>
                {grid.map((row, r) => (
                  <tr key={row.time} className={row.inBreak ? 'bg-gray-900' : ''}>
                    <th scope="row" className="border border-gray-600 p-2 text-left text-cyan-300 whitespace-nowrap">
                      {hhmm(row.time)}{row.inBreak && <span className="block text-xs text-yellow-300">{t(`${K}.break`)}</span>}
                    </th>
                    {row.cells.map((cell, c) => (
                      <td key={cell.courtId} data-r={r} data-c={c} tabIndex={cell.matchIds.length === 0 && !sel ? 0 : undefined} className="border border-gray-600 p-1 align-top min-w-[9rem]"
                        aria-label={cell.matchIds.length === 0 && !sel ? t(`${K}.emptyCell`, { time: hhmm(row.time), court: courtName(cell.courtId) }) : undefined}>
                        {cell.matchIds.map(id => {
                          const m = byId.get(id)!;
                          const n = issuesOfMatch(issues, id).length;
                          return (
                            <button key={id} type="button" onClick={() => select(id)} aria-pressed={selected === id} aria-label={cellAria(m)}
                              className={`w-full text-left rounded p-1 mb-1 text-sm ${selected === id ? 'ring-2 ring-yellow-400' : ''} ${n ? 'bg-red-900/50' : m.status === 'completed' ? 'bg-green-900/40' : m.status === 'in_progress' ? 'bg-orange-900/50' : 'bg-gray-700'}`}>
                              <span className="block font-semibold">{labelOf(id)}</span>
                              <span className="block text-xs text-gray-300">{hhmm(m.placed!.start)}–{hhmm(m.placed!.start + m.duration)} · {statusText(m)}{m.pinned ? ` · ${t(`${K}.pinnedShort`)}` : ''}{n ? ` · ⚠ ${n}` : ''}</span>
                            </button>
                          );
                        })}
                        {cell.continuing.map(id => <span key={id} className="block text-xs text-gray-400">{t(`${K}.continuing`, { match: labelOf(id) })}</span>)}
                        {sel && cell.matchIds.length === 0 && (
                          <button type="button" className="w-full text-xs text-cyan-300 underline p-1"
                            onClick={() => { setTarget({ date, time: hhmm(row.time), courtId: cell.courtId }); setTimeout(() => moveRef.current?.focus(), 0); }}
                            aria-label={t(`${K}.pickCellAria`, { time: hhmm(row.time), court: courtName(cell.courtId), match: labelOf(sel.id) })}>
                            {t(`${K}.pickCell`)}
                          </button>
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            <p id={`${uid}-keys`} className="text-xs text-gray-400 mt-1">{t(`${K}.keysHelp`)}</p>
          </div>
        )
      ) : (
        <section aria-labelledby={`${uid}-text`}>
          <h3 id={`${uid}-text`} className="font-bold">{t(`${K}.textTitle`, { date })}</h3>
          {textRows.length === 0 ? <p className="text-gray-400">{t(`${K}.empty`)}</p> : (
            <ol className="space-y-1 list-decimal pl-6">
              {textRows.map(r => {
                const m = byId.get(r.matchId)!;
                const n = issuesOfMatch(issues, r.matchId).length;
                return (
                  <li key={r.matchId}>
                    <button type="button" className="text-left underline-offset-2 hover:underline" onClick={() => select(r.matchId)}>
                      {t(`${K}.textLine`, { court: r.courtName || t(`${K}.noTable`), time: hhmm(r.start), match: labelOf(r.matchId), status: statusText(m) })}
                      {m.pinned ? `, ${t(`${K}.pinnedMark`)}` : ''}{n ? `, ${t(`${K}.issueCount`, { count: n })}` : ''}
                    </button>
                  </li>
                );
              })}
            </ol>
          )}
        </section>
      )}

      {unplaced.length > 0 && (
        <section aria-labelledby={`${uid}-unplaced`} className="space-y-1">
          <h3 id={`${uid}-unplaced`} className="font-bold">{t(`${K}.unplacedTitle`, { count: unplaced.length })}</h3>
          <ul className="flex flex-wrap gap-2">
            {unplaced.map(m => (
              <li key={m.id}><button type="button" className="btn btn-secondary text-sm" aria-pressed={selected === m.id} onClick={() => select(m.id)}>{labelOf(m.id)}</button></li>
            ))}
          </ul>
        </section>
      )}

      {sel && (
        <section aria-labelledby={`${uid}-move`} className="rounded-lg p-3 bg-gray-800 border border-yellow-600 space-y-3">
          <h3 id={`${uid}-move`} ref={moveRef} tabIndex={-1} className="font-bold">{t(`${K}.moveTitle`, { match: labelOf(sel.id) })}</h3>
          <p className="text-sm text-gray-300">
            {sel.placed ? t(`${K}.currentPlace`, { date: sel.placed.date, time: hhmm(sel.placed.start), court: courtName(sel.placed.courtId) }) : t(`${K}.notPlaced`)}
            {' '}{t(`${K}.duration`, { minutes: sel.duration, rest: sel.minRestBefore })}
          </p>
          {sel.started && <p className="text-sm text-yellow-300">{t(`${K}.startedWarning`, { match: labelOf(sel.id) })}</p>}
          {(explanations[sel.id] ?? []).length > 0 && (
            <p className="text-sm text-gray-300">{t(`${K}.why`)} {(explanations[sel.id] ?? []).map(r => tx(reasonI18n(r))).join(', ')}</p>
          )}
          {issuesOfMatch(issues, sel.id).length > 0 && (
            <ul className="text-sm text-yellow-200 list-disc pl-5">{issuesOfMatch(issues, sel.id).map((i, n) => <li key={n}>{issueText(i)}</li>)}</ul>
          )}
          {blocked.length > 0 && (
            <div role="alert" className="text-sm text-red-300">
              <p className="font-bold">{t(`${K}.blocked`)}</p>
              <ul className="list-disc pl-5">{blocked.map((b, n) => <li key={n}>{b}</li>)}</ul>
            </div>
          )}
          <div className="flex flex-wrap gap-3 items-end">
            <div>
              <label htmlFor={`${uid}-mdate`} className="block text-sm text-gray-300">{t(`${K}.moveDate`)}</label>
              <select id={`${uid}-mdate`} className="input" value={target.date} onChange={e => setTarget({ ...target, date: e.target.value })}>
                {!dates.includes(target.date) && target.date && <option value={target.date}>{target.date}</option>}
                {dates.map(d => <option key={d} value={d}>{d}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor={`${uid}-mcourt`} className="block text-sm text-gray-300">{t(`${K}.moveTable`)}</label>
              <select id={`${uid}-mcourt`} className="input" value={target.courtId} onChange={e => setTarget({ ...target, courtId: e.target.value })}>
                {cfg.courts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor={`${uid}-mtime`} className="block text-sm text-gray-300">{t(`${K}.moveTime`)}</label>
              <input id={`${uid}-mtime`} type="time" step={300} className="input" value={target.time} onChange={e => setTarget({ ...target, time: e.target.value })} />
            </div>
            <label className="flex items-center gap-2"><input type="checkbox" checked={pinAfter} onChange={e => setPinAfter(e.target.checked)} />{t(`${K}.pinAfter`)}</label>
            <button type="button" className="btn btn-accent" style={{ minHeight: 44 }} onClick={() => { void handleMoveMatch(); }} disabled={busy}>{t(`${K}.move`)}</button>
          </div>
          <div className="flex flex-wrap gap-3 items-end">
            <div>
              <label htmlFor={`${uid}-swap`} className="block text-sm text-gray-300">{t(`${K}.swapWith`)}</label>
              <select id={`${uid}-swap`} className="input" value={swapWith} onChange={e => setSwapWith(e.target.value)}>
                <option value="">{t(`${K}.choose`)}</option>
                {placedOthers.map(m => <option key={m.id} value={m.id}>{`${m.placed!.date} ${hhmm(m.placed!.start)} ${courtName(m.placed!.courtId)} — ${labelOf(m.id)}`}</option>)}
              </select>
            </div>
            <button type="button" className="btn btn-secondary" style={{ minHeight: 44 }} onClick={() => { void handleSwapMatch(); }} disabled={busy || !swapWith}>{t(`${K}.swap`)}</button>
            <button type="button" className="btn btn-secondary" style={{ minHeight: 44 }} onClick={() => { void handleTogglePin(sel.id); }} disabled={busy}>{sel.pinned ? t(`${K}.unpin`) : t(`${K}.pin`)}</button>
            {sel.placed && !sel.started && <button type="button" className="btn btn-secondary" style={{ minHeight: 44 }} onClick={() => { void handleUnassignMatch(); }} disabled={busy}>{t(`${K}.unassign`)}</button>}
            <button type="button" className="btn btn-secondary" style={{ minHeight: 44 }} onClick={() => { setSelected(null); setBlocked([]); setTimeout(() => summaryRef.current?.focus(), 0); }}>{t(`${K}.close`)}</button>
          </div>
        </section>
      )}
    </section>
  );
}
