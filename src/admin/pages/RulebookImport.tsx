/**
 * 요강으로 대회 만들기 (M-AI1): 요강 파일 올리기 또는 붙여 넣기 → AI 해석(진행 상황 aria-live) → 검토(요약·출처·확인이 필요한 점·
 * 자동으로 하지 못하는 조건·모의 실행) → 관리자가 확인한 뒤에만 대회 만들기(또는 ?target=대회 ID: 경기 없는 초안 대회에 적용).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useMatches, useTournament } from '@shared/hooks/useFirebase';
import { parseDraft, type TournamentDraft } from '@shared/rules/rulebookDraft';
import RulebookReview, { type RulebookReviewMeta } from '../components/rulebook/RulebookReview';
import { apiErrorText, buildReview, editedDraft, MAX_RULEBOOK_FILE_BYTES, nextStepTexts, type RulebookEdits } from '../components/rulebook/rulebookReviewModel';
import { callRulebook, fileToBase64 } from '../components/rulebook/rulebookApi';

const K = 'admin.rulebook';

type Phase = 'input' | 'working' | 'review' | 'done';

export default function RulebookImport() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const target = params.get('target') ?? '';
  const { tournament: targetTournament } = useTournament(target || null);
  const { matches: targetMatches } = useMatches(target || null);
  const targetBlocked = !!target && !!targetTournament && ((targetTournament.status && targetTournament.status !== 'draft') || targetMatches.length > 0);

  const [phase, setPhase] = useState<Phase>('input');
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [interpretationId, setInterpretationId] = useState('');
  const [original, setOriginal] = useState<TournamentDraft | null>(null);
  const [meta, setMeta] = useState<RulebookReviewMeta>({});
  const [edits, setEdits] = useState<RulebookEdits>({});
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [confirmed, setConfirmed] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState('');
  const [result, setResult] = useState<{ tournamentId: string; nextSteps: string[]; created: boolean } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const reviewHeadingRef = useRef<HTMLHeadingElement>(null);
  const doneHeadingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (phase !== 'working') return;
    const start = Date.now();
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(id);
  }, [phase]);

  useEffect(() => {
    if (phase === 'review') reviewHeadingRef.current?.focus();
    if (phase === 'done') doneHeadingRef.current?.focus();
  }, [phase]);

  const review = useMemo(() => (original ? buildReview(original, edits, choices, t, interpretationId || 'review') : null), [original, edits, choices, t, interpretationId]);

  const showError = useCallback((msg: string) => {
    setError(msg);
    requestAnimationFrame(() => errorRef.current?.focus());
  }, []);

  const handleInterpret = useCallback(async () => {
    setError('');
    if (!file && !text.trim()) { showError(t(`${K}.input.noInput`)); return; }
    if (file && file.size > MAX_RULEBOOK_FILE_BYTES) { showError(t(`${K}.input.tooLarge`)); return; }
    setPhase('working');
    setElapsed(0);
    abortRef.current = new AbortController();
    try {
      let payload: Record<string, unknown> = { action: 'interpret', text: text.trim() };
      if (file) {
        setStatus(t(`${K}.progress.reading`));
        payload = { action: 'interpret', file: { name: file.name, data: await fileToBase64(file) } };
      }
      setStatus(t(`${K}.progress.interpreting`));
      const res = await callRulebook(payload, abortRef.current.signal);
      const body = res.body;
      if (!body.draft) {
        setPhase('input');
        setStatus('');
        showError(apiErrorText(body, t));
        return;
      }
      setOriginal(parseDraft(body.draft).draft);
      setInterpretationId(typeof body.interpretationId === 'string' ? body.interpretationId : '');
      setMeta({
        model: typeof body.model === 'string' ? body.model : undefined,
        repaired: body.repaired === true,
        examplesUsed: typeof body.examplesUsed === 'number' ? body.examplesUsed : 0,
        extraction: (body.extraction ?? undefined) as RulebookReviewMeta['extraction'],
      });
      setEdits({});
      setChoices({});
      setConfirmed(false);
      setApplyError('');
      setStatus(t(`${K}.progress.done`));
      setPhase('review');
    } catch (err) {
      setPhase('input');
      if ((err as Error).name === 'AbortError') { setStatus(t(`${K}.progress.cancelled`)); return; }
      setStatus('');
      showError(t(`${K}.error.network`, { message: (err as Error).message }));
    }
  }, [file, text, t, showError]);

  const cancel = () => abortRef.current?.abort();

  const handleApply = useCallback(async () => {
    if (!original || !review || applying) return;
    const focusSummary = () => requestAnimationFrame(() => summaryRef.current?.focus());
    if (!confirmed) { setApplyError(t(`${K}.confirm.needCheck`)); focusSummary(); return; }
    if (!review.canApply) { setApplyError(review.errors.length > 0 ? t(`${K}.confirm.blocked`) : t(`${K}.confirm.dryRunBlocked`)); focusSummary(); return; }
    setApplying(true);
    setApplyError('');
    try {
      const res = await callRulebook({
        action: 'apply', interpretationId, draft: editedDraft(original, edits), choices, ...(target ? { tournamentId: target } : {}),
      });
      if (res.body.success !== true) { setApplyError(apiErrorText(res.body, t)); focusSummary(); return; }
      setResult({
        tournamentId: String(res.body.tournamentId ?? target),
        nextSteps: nextStepTexts(review.draft, t),
        created: res.body.created === true,
      });
      setPhase('done');
    } catch (err) {
      setApplyError(t(`${K}.error.network`, { message: (err as Error).message }));
      focusSummary();
    } finally {
      setApplying(false);
    }
  }, [original, review, applying, confirmed, interpretationId, edits, choices, target, t]);

  const startOver = () => {
    setPhase('input'); setOriginal(null); setResult(null); setFile(null); setText(''); setStatus(''); setError('');
  };

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <h1 className="text-3xl font-bold text-yellow-400 text-center">{target ? t(`${K}.applyTitle`) : t(`${K}.title`)}</h1>
      <p>{t(`${K}.intro`)}</p>
      {target && <p className="font-semibold">{targetTournament?.name ? `${targetTournament.name} — ` : ''}{t(`${K}.applyIntro`)}</p>}

      {/* 진행 상황 (화면낭독기에 한 번씩 알린다. 초 단위 경과는 화면에만) */}
      <div role="status" aria-live="polite" className="text-center">{status}</div>
      {phase === 'working' && (
        <div className="text-center space-y-2">
          <p aria-hidden="true" className="text-gray-400">{t(`${K}.progress.elapsed`, { sec: elapsed })}</p>
          <button type="button" className="btn btn-secondary" onClick={cancel}>{t(`${K}.progress.cancel`)}</button>
        </div>
      )}

      {error && (
        <div ref={errorRef} tabIndex={-1} role="alert" className="card border-red-500 bg-red-900/30">
          <h2 className="text-lg font-bold text-red-300">{t(`${K}.error.title`)}</h2>
          <p>{error}</p>
        </div>
      )}

      {phase === 'input' && (
        <form className="card space-y-4" onSubmit={e => { e.preventDefault(); void handleInterpret(); }}>
          <fieldset className="space-y-4" disabled={targetBlocked}>
            <legend className="text-xl font-bold text-yellow-400">{t(`${K}.input.legend`)}</legend>
            <label className="block">
              <span className="block font-medium mb-1">{t(`${K}.input.fileLabel`)}</span>
              <input
                type="file"
                className="block w-full min-h-[44px]"
                accept=".hwp,.hwpx,.docx,.pdf,.txt,application/pdf,text/plain"
                onChange={e => setFile(e.target.files?.[0] ?? null)}
              />
            </label>
            {file && (
              <p className="flex items-center gap-3">
                <span>{t(`${K}.input.fileChosen`, { name: file.name, size: Math.ceil(file.size / 1024) })}</span>
                <button type="button" className="btn btn-secondary" onClick={() => setFile(null)}>{t(`${K}.input.clearFile`)}</button>
              </p>
            )}
            <label className="block">
              <span className="block font-medium mb-1">{t(`${K}.input.textLabel`)}</span>
              <textarea className="input w-full min-h-[10rem]" value={text} onChange={e => setText(e.target.value)} />
            </label>
            <p className="text-sm text-gray-400">{t(`${K}.input.privacy`)}</p>
            <button type="submit" className="btn btn-primary w-full">{t(`${K}.input.interpret`)}</button>
          </fieldset>
          {targetBlocked && <p role="alert" className="text-orange-300">{t(`${K}.applyIntro`)}</p>}
        </form>
      )}

      {phase === 'review' && original && review && (
        <RulebookReview
          review={review}
          original={original}
          edits={edits}
          choices={choices}
          meta={meta}
          targetName={target ? targetTournament?.name ?? target : undefined}
          confirmed={confirmed}
          applying={applying}
          applyError={applyError}
          summaryRef={summaryRef}
          headingRef={reviewHeadingRef}
          onEdit={setEdits}
          onChoice={(a, o) => setChoices(prev => ({ ...prev, [a]: o }))}
          onConfirmed={setConfirmed}
          onApply={() => void handleApply()}
        />
      )}

      {phase === 'done' && result && (
        <section aria-labelledby="rulebook-done" className="card space-y-3">
          <h2 id="rulebook-done" ref={doneHeadingRef} tabIndex={-1} className="text-2xl font-bold text-green-300">{result.created ? t(`${K}.confirm.created`) : t(`${K}.confirm.applied`)}</h2>
          {result.nextSteps.length > 0 && (
            <>
              <h3 className="text-lg font-bold">{t(`${K}.confirm.nextSteps`)}</h3>
              <ol className="list-decimal list-inside">{result.nextSteps.map((s, i) => <li key={i}>{s}</li>)}</ol>
            </>
          )}
          <div className="flex gap-3">
            <Link className="btn btn-primary flex-1 text-center" to={`/admin/tournament/${result.tournamentId}`}>{t(`${K}.confirm.openTournament`)}</Link>
            <button type="button" className="btn btn-secondary flex-1" onClick={startOver}>{t(`${K}.confirm.startOver`)}</button>
          </div>
        </section>
      )}

      {phase !== 'done' && (
        <button type="button" className="btn btn-accent" onClick={() => navigate(target ? `/admin/tournament/${target}` : '/admin/tournament/new')}>{t('common.back')}</button>
      )}
    </div>
  );
}
