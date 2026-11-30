/**
 * 요강 해석 검토 화면 (M-AI1). 부마다 쉬운 말 요약과 출처, 확인이 필요한 점(라디오 묶음, 기본 선택), 자동으로 하지 못하는 조건,
 * 검증 문제(오류 요약, 초점), 모의 실행, 기본 정보 고치기, 확인 후 만들기. 끌어 놓기 없음.
 */
import { useTranslation } from 'react-i18next';
import type { RefObject } from 'react';
import type { TournamentDraft } from '@shared/rules/rulebookDraft';
import { citationFor } from '@shared/rules/rulebookDraft';
import { citationText, dryRunProblemText, issueLabel, type Review, type RulebookEdits } from './rulebookReviewModel';

const K = 'admin.rulebook';

export interface RulebookReviewMeta {
  model?: string;
  repaired?: boolean;
  examplesUsed?: number;
  extraction?: { kind?: string; chars?: number; warnings?: string[] };
}

export interface RulebookReviewProps {
  review: Review;
  original: TournamentDraft;
  edits: RulebookEdits;
  choices: Readonly<Record<string, string>>;
  meta: RulebookReviewMeta;
  /** 기존 대회에 적용할 때 */
  targetName?: string;
  confirmed: boolean;
  applying: boolean;
  applyError: string;
  /** 오류 요약 (만들기를 눌렀는데 막혔을 때 초점) */
  summaryRef: RefObject<HTMLDivElement | null>;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onEdit(edits: RulebookEdits): void;
  onChoice(ambiguityId: string, optionId: string): void;
  onConfirmed(v: boolean): void;
  onApply(): void;
}

export default function RulebookReview({
  review, original, edits, choices, meta, targetName, confirmed, applying, applyError, summaryRef, headingRef, onEdit, onChoice, onConfirmed, onApply,
}: RulebookReviewProps) {
  const { t } = useTranslation();
  const draft = review.draft;
  const dry = review.dryRun;
  return (
    <section aria-labelledby="rulebook-review-title" className="space-y-6">
      <h2 id="rulebook-review-title" ref={headingRef} tabIndex={-1} className="text-2xl font-bold text-yellow-400">{t(`${K}.review.title`)}</h2>
      <p className="font-semibold">{t(`${K}.review.notApplied`)}</p>
      <ul className="text-sm text-gray-300 list-disc list-inside">
        {meta.model && <li>{t(`${K}.review.model`, { model: meta.model })}</li>}
        {meta.repaired && <li>{t(`${K}.review.repaired`)}</li>}
        {!!meta.examplesUsed && <li>{t(`${K}.review.examplesUsed`, { count: meta.examplesUsed })}</li>}
        {meta.extraction?.chars ? <li>{t(`${K}.review.extraction`, { chars: meta.extraction.chars, kind: (meta.extraction.kind ?? '').toUpperCase() })}</li> : null}
        {meta.extraction?.warnings?.includes('distribution_preview_only') && <li>{t(`${K}.review.previewOnly`)}</li>}
      </ul>

      {(review.errors.length > 0 || applyError) && (
        <div ref={summaryRef} tabIndex={-1} role="alert" aria-labelledby="rulebook-errors-title" className="card border-red-500 bg-red-900/30 space-y-2">
          <h3 id="rulebook-errors-title" className="text-lg font-bold text-red-300">{review.errors.length > 0 ? t(`${K}.issues.errorsTitle`, { count: review.errors.length }) : t(`${K}.error.title`)}</h3>
          {review.errors.length > 0 && <p className="text-sm">{t(`${K}.issues.errorsHint`)}</p>}
          <ul className="list-disc list-inside text-red-200">
            {review.errors.map((i, n) => <li key={`e${n}`}>{issueLabel(i, draft, t)}</li>)}
            {applyError && <li>{applyError}</li>}
          </ul>
        </div>
      )}

      {/* 대회 */}
      <section aria-labelledby="rulebook-tournament" className="card space-y-2">
        <h3 id="rulebook-tournament" className="text-lg font-bold text-yellow-400">{t(`${K}.review.tournament`)}</h3>
        <p>{draft.tournament.name}{draft.tournament.date ? ` · ${draft.tournament.date}${draft.tournament.endDate && draft.tournament.endDate !== draft.tournament.date ? ` ~ ${draft.tournament.endDate}` : ''}` : ''}{draft.tournament.venue ? ` · ${draft.tournament.venue}` : ''}</p>
        <p className="text-sm text-gray-400">{citationText(citationFor(draft, 'tournament.name'), t)}</p>
      </section>

      {/* 부마다 */}
      <section aria-labelledby="rulebook-divisions" className="space-y-4">
        <h3 id="rulebook-divisions" className="text-lg font-bold text-yellow-400">{t(`${K}.review.divisionsTitle`, { count: review.divisions.length })}</h3>
        {review.divisions.map(d => (
          <article key={d.index} aria-labelledby={`rulebook-div-${d.index}`} className="card space-y-2">
            <h4 id={`rulebook-div-${d.index}`} className="text-lg font-bold">{d.name}</h4>
            <p>{d.meta}</p>
            {d.groups && <p>{d.groups}</p>}
            <p className="text-sm text-gray-400">{citationText(d.citation, t)}</p>
            <h5 className="font-semibold text-yellow-300">{t(`${K}.review.flowTitle`)}</h5>
            {d.flow.length > 0 ? <ul className="list-disc list-inside">{d.flow.map((line, i) => <li key={i}>{line}</li>)}</ul> : null}
            <p>{d.ranking}</p>
            <p className="text-sm text-gray-400">{citationText(d.formatCitation, t)}</p>
            <h5 className="font-semibold text-yellow-300">{t(`${K}.review.matchTitle`)}</h5>
            <p>{d.match}</p>
            <h5 className="font-semibold text-yellow-300">{t(`${K}.review.standingsTitle`)}</h5>
            <p>{d.standings}</p>
            {d.team && (<><h5 className="font-semibold text-yellow-300">{t(`${K}.review.teamTitle`)}</h5><p>{d.team}</p></>)}
            <p className="text-sm text-gray-400">{citationText(d.rulesCitation, t)}</p>
          </article>
        ))}
      </section>

      {/* 일정 */}
      <section aria-labelledby="rulebook-schedule" className="card space-y-2">
        <h3 id="rulebook-schedule" className="text-lg font-bold text-yellow-400">{t(`${K}.review.scheduleTitle`)}</h3>
        {draft.schedule ? (
          <>
            <ul className="list-disc list-inside">
              {draft.schedule.days.map((day, i) => (
                <li key={i}>{t(`${K}.review.scheduleDay`, { date: day.date, start: day.start, end: day.end })}{day.breaks.length > 0 ? ` · ${t(`${K}.review.scheduleBreaks`, { list: day.breaks.map(b => `${b.start}-${b.end}${b.label ? ` ${b.label}` : ''}`).join(', ') })}` : ''}</li>
              ))}
            </ul>
            <p>{t(`${K}.review.scheduleTables`, { count: draft.schedule.tables, minutes: draft.schedule.defaultMinutes.individual })}</p>
            <p className="text-sm text-gray-400">{t(`${K}.review.tablesNote`)} {citationText(citationFor(draft, 'schedule'), t)}</p>
          </>
        ) : <p>{t(`${K}.review.noSchedule`)}</p>}
      </section>

      {/* 확인이 필요한 점 */}
      <section aria-labelledby="rulebook-ambiguities" className="card space-y-3">
        <h3 id="rulebook-ambiguities" className="text-lg font-bold text-yellow-400">{t(`${K}.ambiguities.title`, { count: original.ambiguities.length })}</h3>
        {original.ambiguities.length === 0 ? <p>{t(`${K}.ambiguities.none`)}</p> : <p className="text-sm">{t(`${K}.ambiguities.hint`)}</p>}
        {original.ambiguities.map(a => {
          const chosen = choices[a.id] ?? a.defaultOptionId;
          return (
            <fieldset key={a.id} className="border border-gray-600 rounded p-3 space-y-2" aria-describedby={`rulebook-amb-${a.id}-quote`}>
              <legend className="font-semibold px-1">{a.question}</legend>
              <p id={`rulebook-amb-${a.id}-quote`} className="text-sm text-gray-400">{t(`${K}.ambiguities.quote`, { quote: a.quote, location: a.location })}</p>
              {a.options.map(o => (
                <label key={o.id} className="flex items-center gap-2 min-h-[44px] cursor-pointer">
                  <input type="radio" name={`rulebook-amb-${a.id}`} value={o.id} checked={chosen === o.id} onChange={() => onChoice(a.id, o.id)} className="w-5 h-5" />
                  <span>{o.label}{o.id === a.defaultOptionId ? ` ${t(`${K}.ambiguities.defaultMark`)}` : ''}</span>
                </label>
              ))}
            </fieldset>
          );
        })}
      </section>

      {/* 자동으로 하지 못하는 조건 */}
      <section aria-labelledby="rulebook-unsupported" className="card space-y-3">
        <h3 id="rulebook-unsupported" className="text-lg font-bold text-yellow-400">{t(`${K}.unsupported.title`, { count: draft.unsupported.length })}</h3>
        {draft.unsupported.length === 0 ? <p>{t(`${K}.unsupported.none`)}</p> : (
          <>
            <p className="text-sm">{t(`${K}.unsupported.hint`)}</p>
            <ul className="space-y-3">
              {draft.unsupported.map((u, i) => (
                <li key={i} className="border-l-4 border-orange-400 pl-3">
                  <p>{t(`${K}.unsupported.quote`, { quote: u.quote, location: u.location })}</p>
                  <p className="text-sm">{t(`${K}.unsupported.why`, { why: u.why })}</p>
                  <p className="text-sm">{t(`${K}.unsupported.workaround`, { workaround: u.workaround })}</p>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      {/* 모의 실행 */}
      <section aria-labelledby="rulebook-dryrun" className="card space-y-2">
        <h3 id="rulebook-dryrun" className="text-lg font-bold text-yellow-400">{t(`${K}.dryRun.title`)}</h3>
        <p className="text-sm">{t(`${K}.dryRun.intro`)}</p>
        {!dry ? <p>{t(`${K}.dryRun.problem.invalid_draft`, { count: review.errors.length })}</p> : (
          <>
            {dry.divisions.map(d => (
              <div key={d.key}>
                <p className="font-semibold">{t(`${K}.dryRun.division`, { name: d.name, matches: d.matches, placed: d.placed })}{d.unranked > 0 ? ` · ${t(`${K}.dryRun.unranked`, { count: d.unranked })}` : ''}</p>
                <ul className="list-disc list-inside text-sm">
                  {d.stages.map(s => <li key={s.id}>{s.skipped ? t(`${K}.dryRun.stageSkipped`, { name: s.name }) : t(`${K}.dryRun.stage`, { name: s.name, count: s.matches })}</li>)}
                </ul>
                <p className={d.problems.length > 0 ? 'text-orange-300' : 'text-green-300'}>{d.problems.length > 0 ? d.problems.map(x => dryRunProblemText(x, t)).join(' · ') : t(`${K}.dryRun.ok`)}</p>
              </div>
            ))}
            {dry.schedule ? <p>{t(`${K}.dryRun.schedule`, { scheduled: dry.schedule.scheduled, total: dry.schedule.totalMatches, daysUsed: dry.schedule.daysUsed, lastEnd: dry.schedule.lastEnd })}</p> : null}
            {dry.problems.map((x, i) => <p key={i} className="text-orange-300">{dryRunProblemText(x, t)}</p>)}
          </>
        )}
      </section>

      {review.warnings.length > 0 && (
        <details className="card">
          <summary className="cursor-pointer font-semibold min-h-[44px] flex items-center">{t(`${K}.issues.warningsTitle`, { count: review.warnings.length })}</summary>
          <ul className="list-disc list-inside text-sm text-yellow-200 mt-2">
            {review.warnings.map((i, n) => <li key={n}>{issueLabel(i, draft, t)}</li>)}
          </ul>
        </details>
      )}

      {/* 기본 정보 고치기 */}
      <section aria-labelledby="rulebook-edit" className="card space-y-3">
        <h3 id="rulebook-edit" className="text-lg font-bold text-yellow-400">{t(`${K}.edit.title`)}</h3>
        <p className="text-sm">{t(`${K}.edit.hint`)}</p>
        {!targetName && (
          <>
            <label className="block">
              <span className="block text-sm font-medium">{t(`${K}.edit.name`)}</span>
              <input className="input w-full" value={edits.name ?? original.tournament.name} onChange={e => onEdit({ ...edits, name: e.target.value })} />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="block text-sm font-medium">{t(`${K}.edit.date`)}</span>
                <input type="date" className="input w-full" value={edits.date ?? original.tournament.date} onChange={e => onEdit({ ...edits, date: e.target.value })} />
              </label>
              <label className="block">
                <span className="block text-sm font-medium">{t(`${K}.edit.endDate`)}</span>
                <input type="date" className="input w-full" value={edits.endDate ?? original.tournament.endDate} onChange={e => onEdit({ ...edits, endDate: e.target.value })} />
              </label>
            </div>
          </>
        )}
        {original.divisions.map((d, i) => (
          <label key={d.key} className="block">
            <span className="block text-sm font-medium">{t(`${K}.edit.divisionName`, { n: i + 1 })}</span>
            <input className="input w-full" value={edits.divisionNames?.[i] ?? d.name} onChange={e => onEdit({ ...edits, divisionNames: { ...(edits.divisionNames ?? {}), [i]: e.target.value } })} />
          </label>
        ))}
      </section>

      {/* 확인하고 만들기 */}
      <section aria-labelledby="rulebook-confirm" className="card space-y-3">
        <h3 id="rulebook-confirm" className="text-lg font-bold text-yellow-400">{t(`${K}.confirm.title`)}</h3>
        <label className="flex items-start gap-3 min-h-[44px] cursor-pointer">
          <input type="checkbox" className="w-5 h-5 mt-1" checked={confirmed} onChange={e => onConfirmed(e.target.checked)} />
          <span>{t(`${K}.confirm.checkbox`)}</span>
        </label>
        {!review.canApply && <p className="text-orange-300">{review.errors.length > 0 ? t(`${K}.confirm.blocked`) : t(`${K}.confirm.dryRunBlocked`)}</p>}
        <button type="button" className="btn btn-success w-full" onClick={onApply} disabled={applying} aria-disabled={!review.canApply || !confirmed}>
          {applying ? t(`${K}.confirm.working`) : targetName ? t(`${K}.confirm.apply`) : t(`${K}.confirm.create`)}
        </button>
      </section>
    </section>
  );
}
