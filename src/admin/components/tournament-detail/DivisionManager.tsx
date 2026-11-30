import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Match, Player, Team, Tournament } from '@shared/types';
import {
  conversionEntrantIds, DIVISION_GENDERS, divisionKindOfType, listDivisions, planAddDivision, planMoveDivision, planRemoveDivision, planUpdateDivision,
  type DivisionGender, type DivisionInfo, type DivisionKind, type DivisionPlan,
} from '@shared/rules/divisions';
import { showConfirm } from '@shared/utils/confirm';
import { notifyTournamentWrite } from '@shared/utils/dataWrites';

/** 등급 고르기 (빈 목록 = 제한 없음). 그 밖의 분류(학교급 등)는 설명(note)에 쓴다. */
const CLASS_OPTIONS = ['B1', 'B2', 'B3', 'sighted'] as const;

interface Draft {
  name: string;
  kind: DivisionKind;
  gender: DivisionGender;
  classes: string[];
  minAge: string;
  maxAge: string;
  note: string;
  genderSubRanking: boolean;
}

const emptyDraft = (kind: DivisionKind): Draft => ({ name: '', kind, gender: 'any', classes: [], minAge: '', maxAge: '', note: '', genderSubRanking: false });

function draftOf(d: DivisionInfo): Draft {
  return {
    name: d.name, kind: d.kind, gender: d.eligibility.gender, classes: [...d.eligibility.classes],
    minAge: d.eligibility.minAge ? String(d.eligibility.minAge) : '', maxAge: d.eligibility.maxAge ? String(d.eligibility.maxAge) : '',
    note: d.eligibility.note, genderSubRanking: d.subRankingByGender,
  };
}

const ageOf = (v: string) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };

export interface DivisionManagerProps {
  tournament: Tournament;
  matches: Match[];
  tournamentPlayers: Player[];
  teams: Team[];
  updateTournament: (data: Record<string, unknown>) => Promise<boolean | void>;
  /** 부를 추가하면 그 부를 고른다 */
  onSelect: (divisionId: string) => void;
}

/**
 * 부 관리 (M1d): 부 추가·수정·순서(위/아래)·삭제. 경기가 있는 부는 지울 수 없다.
 * 부가 없는 기존 대회에 처음 추가하면 지금 설정·참가자가 '기본 부'로 옮겨진다(planAddDivision).
 * 챗봇 add_division / update_division / remove_division과 같은 함수(shared/rules/divisions.ts)를 쓴다.
 */
export default function DivisionManager({ tournament, matches, tournamentPlayers, teams, updateTournament, onSelect }: DivisionManagerProps) {
  const { t } = useTranslation();
  const baseKind = divisionKindOfType(tournament.type);
  const divisions = listDivisions(tournament);
  const multi = !divisions[0]?.implicit;
  const [draft, setDraft] = useState<Draft>(() => emptyDraft(baseKind));
  const [editingId, setEditingId] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [status, setStatus] = useState('');

  const errorText = (plan: Extract<DivisionPlan, { ok: false }>) =>
    t(`admin.divisions.errors.${plan.code}`, { defaultValue: plan.error, stageId: plan.stageId ?? '' });

  const validate = (d: Draft): string[] => {
    const out: string[] = [];
    if (!d.name.trim()) out.push(t('admin.divisions.errors.name_required'));
    const lo = ageOf(d.minAge);
    const hi = ageOf(d.maxAge);
    if (lo && hi && lo > hi) out.push(t('admin.divisions.errors.age_range'));
    return out;
  };

  const eligibilityOf = (d: Draft) => ({ gender: d.gender, classes: d.classes, minAge: ageOf(d.minAge), maxAge: ageOf(d.maxAge), note: d.note });

  const apply = async (plan: DivisionPlan, message: string): Promise<boolean> => {
    if (!plan.ok) { setErrors([errorText(plan)]); return false; }
    setErrors([]);
    if (Object.keys(plan.updates).length === 0) return true;
    if (!notifyTournamentWrite(await updateTournament(plan.updates), t)) return false;
    setStatus(message);
    return true;
  };

  const handleAddDivision = async () => {
    const problems = validate(draft);
    if (problems.length) { setErrors(problems); return; }
    const converting = !multi;
    if (converting && !await showConfirm({ message: t('admin.divisions.convertConfirm', { name: t('admin.divisions.defaultName') }) })) return;
    const current = conversionEntrantIds(tournament.type, tournamentPlayers.map(p => p.id), teams);
    const plan = planAddDivision(tournament, {
      name: draft.name, kind: draft.kind, eligibility: eligibilityOf(draft), ...(draft.genderSubRanking ? { subRankings: { gender: true } } : {}),
    }, { now: Date.now(), currentEntrantIds: current, defaultName: t('admin.divisions.defaultName') });
    if (await apply(plan, t('admin.divisions.added', { name: draft.name.trim() }))) {
      setDraft(emptyDraft(baseKind));
      if (plan.ok) onSelect(plan.divisionId);
    }
  };

  const handleSaveDivision = async () => {
    if (!editingId) return;
    const problems = validate(draft);
    if (problems.length) { setErrors(problems); return; }
    const plan = planUpdateDivision(tournament, editingId, {
      name: draft.name, kind: draft.kind, eligibility: eligibilityOf(draft), subRankings: { gender: draft.genderSubRanking },
    }, matches);
    if (await apply(plan, t('admin.divisions.saved', { name: draft.name.trim() }))) {
      setEditingId(null);
      setDraft(emptyDraft(baseKind));
    }
  };

  const handleMoveDivision = async (d: DivisionInfo, dir: -1 | 1) => {
    await apply(planMoveDivision(tournament, d.id, dir), t(dir < 0 ? 'admin.divisions.movedUp' : 'admin.divisions.movedDown', { name: d.name }));
  };

  const handleRemoveDivision = async (d: DivisionInfo) => {
    const plan = planRemoveDivision(tournament, d.id, matches);
    if (!plan.ok) { setErrors([errorText(plan)]); return; }
    if (!await showConfirm({ message: t('admin.divisions.removeConfirm', { name: d.name, count: d.entries?.length ?? 0 }), destructive: true })) return;
    await apply(plan, t('admin.divisions.removed', { name: d.name }));
  };

  const startEdit = (d: DivisionInfo) => { setEditingId(d.id); setDraft(draftOf(d)); setErrors([]); };
  const cancelEdit = () => { setEditingId(null); setDraft(emptyDraft(baseKind)); setErrors([]); };
  const toggleClass = (c: string) => setDraft(d => ({ ...d, classes: d.classes.includes(c) ? d.classes.filter(x => x !== c) : [...d.classes, c] }));
  const kindLabel = (k: DivisionKind) => t(k === 'team' ? 'admin.divisions.kindTeam' : 'admin.divisions.kindIndividual');
  const genderLabel = (g: DivisionGender) => t(`admin.divisions.gender.${g}`);
  const formId = editingId ? 'division-edit' : 'division-add';

  return (
    <section className="card space-y-4" aria-labelledby="division-manager-title">
      <h2 id="division-manager-title" className="text-xl font-bold text-yellow-400">{t('admin.divisions.title')}</h2>
      <p className="text-sm text-gray-400">{t('admin.divisions.description')}</p>

      {multi ? (
        <ol className="space-y-2" aria-label={t('admin.divisions.listLabel')}>
          {divisions.map((d, i) => (
            <li key={d.id} className="flex flex-wrap items-center gap-2 bg-gray-800 rounded p-2">
              <span className="font-semibold flex-1 min-w-[10rem]">
                {i + 1}. {d.name}
                <span className="text-sm text-gray-400"> · {kindLabel(d.kind)} · {genderLabel(d.eligibility.gender)}
                  {d.eligibility.classes.length > 0 ? ` · ${d.eligibility.classes.map(c => (c === 'sighted' ? t('admin.divisions.classSighted') : c)).join('·')}` : ''}
                  {' · '}{t('admin.divisions.entryCount', { count: d.entries?.length ?? 0 })}</span>
              </span>
              <button type="button" className="btn btn-secondary text-sm" onClick={() => handleMoveDivision(d, -1)} disabled={i === 0} aria-label={t('admin.divisions.moveUpAria', { name: d.name })}>↑</button>
              <button type="button" className="btn btn-secondary text-sm" onClick={() => handleMoveDivision(d, 1)} disabled={i === divisions.length - 1} aria-label={t('admin.divisions.moveDownAria', { name: d.name })}>↓</button>
              <button type="button" className="btn btn-secondary text-sm" onClick={() => startEdit(d)} aria-label={t('admin.divisions.editAria', { name: d.name })}>{t('common.edit')}</button>
              <button type="button" className="btn btn-danger text-sm" onClick={() => handleRemoveDivision(d)} disabled={divisions.length <= 1} aria-label={t('admin.divisions.removeAria', { name: d.name })}>{t('common.delete')}</button>
            </li>
          ))}
        </ol>
      ) : (
        <p className="text-gray-300">{t('admin.divisions.singleNote')}</p>
      )}

      {errors.length > 0 && (
        <div role="alert" className="bg-red-900/40 border border-red-500 rounded p-3" aria-labelledby={`${formId}-errors-title`}>
          <p id={`${formId}-errors-title`} className="font-semibold text-red-300">{t('admin.divisions.errorSummary')}</p>
          <ul className="list-disc list-inside text-red-200">{errors.map(e => <li key={e}>{e}</li>)}</ul>
        </div>
      )}
      <p role="status" aria-live="polite" className="text-sm text-green-400">{status}</p>

      <form
        id={formId}
        className="space-y-3 border-t border-gray-700 pt-3"
        aria-labelledby={`${formId}-title`}
        onSubmit={e => { e.preventDefault(); void (editingId ? handleSaveDivision() : handleAddDivision()); }}
      >
        <h3 id={`${formId}-title`} className="font-bold">{editingId ? t('admin.divisions.editTitle', { name: divisions.find(d => d.id === editingId)?.name ?? '' }) : t('admin.divisions.addTitle')}</h3>
        <div>
          <label htmlFor={`${formId}-name`} className="block text-sm text-gray-300 mb-1">{t('admin.divisions.name')}</label>
          <input id={`${formId}-name`} className="input w-full" value={draft.name} required aria-required="true"
            placeholder={t('admin.divisions.namePlaceholder')} onChange={e => setDraft(d => ({ ...d, name: e.target.value }))} />
        </div>
        <fieldset>
          <legend className="text-sm text-gray-300 mb-1">{t('admin.divisions.kind')}</legend>
          <div className="flex gap-4">
            {(['individual', 'team'] as const).map(k => (
              <label key={k} className="flex items-center gap-2">
                <input type="radio" name={`${formId}-kind`} value={k} checked={draft.kind === k} onChange={() => setDraft(d => ({ ...d, kind: k }))} />
                {kindLabel(k)}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend className="text-sm text-gray-300 mb-1">{t('admin.divisions.genderLegend')}</legend>
          <div className="flex flex-wrap gap-4">
            {DIVISION_GENDERS.map(g => (
              <label key={g} className="flex items-center gap-2">
                <input type="radio" name={`${formId}-gender`} value={g} checked={draft.gender === g} onChange={() => setDraft(d => ({ ...d, gender: g }))} />
                {genderLabel(g)}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend className="text-sm text-gray-300 mb-1">{t('admin.divisions.classLegend')}</legend>
          <div className="flex flex-wrap gap-4">
            {CLASS_OPTIONS.map(c => (
              <label key={c} className="flex items-center gap-2">
                <input type="checkbox" checked={draft.classes.includes(c)} onChange={() => toggleClass(c)} />
                {c === 'sighted' ? t('admin.divisions.classSighted') : c}
              </label>
            ))}
          </div>
          <p className="text-xs text-gray-400 mt-1">{t('admin.divisions.classHint')}</p>
        </fieldset>
        <fieldset className="flex flex-wrap gap-4 items-end">
          <legend className="text-sm text-gray-300 mb-1">{t('admin.divisions.ageLegend')}</legend>
          <div>
            <label htmlFor={`${formId}-min-age`} className="block text-xs text-gray-400">{t('admin.divisions.minAge')}</label>
            <input id={`${formId}-min-age`} type="number" min={0} className="input w-24" value={draft.minAge} onChange={e => setDraft(d => ({ ...d, minAge: e.target.value }))} />
          </div>
          <div>
            <label htmlFor={`${formId}-max-age`} className="block text-xs text-gray-400">{t('admin.divisions.maxAge')}</label>
            <input id={`${formId}-max-age`} type="number" min={0} className="input w-24" value={draft.maxAge} onChange={e => setDraft(d => ({ ...d, maxAge: e.target.value }))} />
          </div>
          <p className="text-xs text-gray-400">{t('admin.divisions.ageHint')}</p>
        </fieldset>
        <div>
          <label htmlFor={`${formId}-note`} className="block text-sm text-gray-300 mb-1">{t('admin.divisions.note')}</label>
          <input id={`${formId}-note`} className="input w-full" value={draft.note} placeholder={t('admin.divisions.notePlaceholder')} onChange={e => setDraft(d => ({ ...d, note: e.target.value }))} />
        </div>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={draft.genderSubRanking} onChange={e => setDraft(d => ({ ...d, genderSubRanking: e.target.checked }))} />
          {t('admin.divisions.genderSubRanking')}
        </label>
        <div className="flex gap-2">
          <button type="submit" className="btn btn-primary">{editingId ? t('common.save') : t('admin.divisions.addButton')}</button>
          {editingId && <button type="button" className="btn btn-secondary" onClick={cancelEdit}>{t('common.cancel')}</button>}
        </div>
      </form>
    </section>
  );
}
