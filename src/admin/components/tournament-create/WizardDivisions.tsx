import { useState, type Dispatch } from 'react';
import { useTranslation } from 'react-i18next';
import { DIVISION_GENDERS } from '@shared/rules/divisions';
import { wizardDivisionFieldId, type Action, type WizardDivision } from './wizardModel';

interface WizardDivisionsProps {
  divisions: WizardDivision[];
  dispatch: Dispatch<Action>;
  /** 'wizard-division-name-{i}' → 오류 문장 (다음 단계로 갈 때 검사) */
  fieldErrors: Record<string, string>;
}


/**
 * 대회 만들기 마법사의 '부 나누기' (M1d): 비우면 부 하나(기존과 같다). 부를 넣으면 부마다 같은 형식으로 시작하고,
 * 대회 상세의 '부' 탭에서 부마다 참가자·형식·규칙을 정한다.
 */
export default function WizardDivisions({ divisions, dispatch, fieldErrors }: WizardDivisionsProps) {
  const { t } = useTranslation();
  const [status, setStatus] = useState('');
  const label = (d: WizardDivision, i: number) => d.name.trim() || t('admin.divisions.wizard.unnamed', { n: i + 1 });

  const add = () => {
    dispatch({ type: 'ADD_DIVISION' });
    setStatus(t('admin.divisions.wizard.addedStatus', { n: divisions.length + 1 }));
    // 새 부의 이름 칸으로 초점
    requestAnimationFrame(() => document.getElementById(wizardDivisionFieldId(divisions.length))?.focus());
  };
  const move = (i: number, direction: -1 | 1) => {
    dispatch({ type: 'MOVE_DIVISION', index: i, direction });
    setStatus(t(direction < 0 ? 'admin.divisions.movedUp' : 'admin.divisions.movedDown', { name: label(divisions[i], i) }));
  };
  const remove = (i: number) => {
    dispatch({ type: 'REMOVE_DIVISION', index: i });
    setStatus(t('admin.divisions.removed', { name: label(divisions[i], i) }));
  };

  return (
    <fieldset className="card space-y-3">
      <legend className="text-lg font-bold text-yellow-400 px-1">{t('admin.divisions.wizard.legend')}</legend>
      <p className="text-sm text-gray-400">{t('admin.divisions.wizard.description')}</p>
      {divisions.length === 0 ? (
        <p className="text-gray-300">{t('admin.divisions.wizard.single')}</p>
      ) : (
        <ol className="space-y-3">
          {divisions.map((d, i) => {
            const fieldId = wizardDivisionFieldId(i);
            const err = fieldErrors[fieldId];
            return (
              <li key={i} className="bg-gray-800 rounded p-3 space-y-2">
                <div>
                  <label htmlFor={fieldId} className="block text-sm text-gray-300 mb-1">{t('admin.divisions.wizard.nameLabel', { n: i + 1 })}</label>
                  <input
                    id={fieldId}
                    className="input w-full"
                    value={d.name}
                    placeholder={t('admin.divisions.namePlaceholder')}
                    aria-invalid={err ? true : undefined}
                    aria-describedby={err ? `${fieldId}-error` : undefined}
                    onChange={e => dispatch({ type: 'UPDATE_DIVISION', index: i, patch: { name: e.target.value } })}
                  />
                  {err && <p id={`${fieldId}-error`} className="text-red-400 text-sm mt-1">{err}</p>}
                </div>
                <fieldset>
                  <legend className="text-sm text-gray-300">{t('admin.divisions.kind')}</legend>
                  <div className="flex gap-4">
                    {(['individual', 'team'] as const).map(k => (
                      <label key={k} className="flex items-center gap-2">
                        <input type="radio" name={`wizard-division-kind-${i}`} checked={d.kind === k} onChange={() => dispatch({ type: 'UPDATE_DIVISION', index: i, patch: { kind: k } })} />
                        {t(k === 'team' ? 'admin.divisions.kindTeam' : 'admin.divisions.kindIndividual')}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <fieldset>
                  <legend className="text-sm text-gray-300">{t('admin.divisions.genderLegend')}</legend>
                  <div className="flex flex-wrap gap-4">
                    {DIVISION_GENDERS.map(g => (
                      <label key={g} className="flex items-center gap-2">
                        <input type="radio" name={`wizard-division-gender-${i}`} checked={d.gender === g} onChange={() => dispatch({ type: 'UPDATE_DIVISION', index: i, patch: { gender: g } })} />
                        {t(`admin.divisions.gender.${g}`)}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className="btn btn-secondary text-sm" disabled={i === 0} onClick={() => move(i, -1)} aria-label={t('admin.divisions.moveUpAria', { name: label(d, i) })}>↑</button>
                  <button type="button" className="btn btn-secondary text-sm" disabled={i === divisions.length - 1} onClick={() => move(i, 1)} aria-label={t('admin.divisions.moveDownAria', { name: label(d, i) })}>↓</button>
                  <button type="button" className="btn btn-danger text-sm" onClick={() => remove(i)} aria-label={t('admin.divisions.removeAria', { name: label(d, i) })}>{t('common.delete')}</button>
                </div>
              </li>
            );
          })}
        </ol>
      )}
      <button type="button" className="btn btn-secondary" onClick={add}>{t('admin.divisions.wizard.add')}</button>
      <p className="sr-only" role="status" aria-live="polite">{status}</p>
    </fieldset>
  );
}
