import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Player, Team } from '@shared/types';
import {
  cleanRosterEntry,
  cleanStaffEntry,
  rosterOf,
  staffOf,
  validateRoster,
  STAFF_ROLES,
  VISUAL_CLASSES,
  type RosterEntry,
  type StaffEntry,
  type StaffRole,
  type TeamCompositionRules,
  type VisualClass,
} from '@shared/rules/teamComposition';
import { moveItem } from '../rules/rulesEditorModel';

/**
 * 팀 명단 편집 (M0h): 선수(이름·성별·시각 등급·소속)와 관계자(코치 여러 명, 가이드·보호자, 매니저).
 *
 * 접근성: 모든 입력에 레이블, 선수·관계자는 fieldset으로 묶고, 순서는 위/아래 버튼(끌어다 놓기 없음).
 * 추가·삭제·이동 결과와 규칙 검사 결과는 aria-live로 알린다. 저장은 막지 않는다(명단은 조금씩 채우므로):
 * 규칙에 맞지 않으면 경고로 보여 주고, 출전 명단(라인업)을 낼 때 다시 검사한다.
 * 한글 입력(IME)이 끊기지 않도록 이름 입력은 제어하지 않고 입력을 마칠 때(blur) 반영한다.
 */
/** 저장하지 않은 명단 (addedIds = 이번 편집에서 대회 선수로 새로 등록한 ID) */
export interface TeamRosterDraft {
  roster: RosterEntry[];
  staff: StaffEntry[];
  addedIds: string[];
}

const draftKey = (roster: ReadonlyArray<RosterEntry>, staff: ReadonlyArray<StaffEntry>) =>
  JSON.stringify([roster.map(cleanRosterEntry), staff.map(cleanStaffEntry)]);

export interface TeamRosterEditorProps {
  team: Team;
  players: Player[];
  rules: TeamCompositionRules;
  /** 새 선수를 대회 선수로 등록하고 ID를 돌려준다 */
  onAddPlayer: (name: string, gender: '' | 'male' | 'female') => Promise<string | null>;
  /** addedIds: 이번 편집에서 새로 등록한 선수 ID (명단에 남지 않은 선수는 부모가 지운다) */
  onSave: (roster: RosterEntry[], staff: StaffEntry[], addedIds: string[]) => Promise<void>;
  /** 저장하지 않은 변경이 생기거나(값) 없어질 때(null) 알린다. 부모가 다른 저장 버튼·닫기에서 쓴다. */
  onDraftChange?: (draft: TeamRosterDraft | null) => void;
}

export default function TeamRosterEditor({ team, players, rules, onAddPlayer, onSave, onDraftChange }: TeamRosterEditorProps) {
  const { t } = useTranslation();
  const [roster, setRoster] = useState<RosterEntry[]>(() => rosterOf(team, players));
  const [staff, setStaff] = useState<StaffEntry[]>(() => staffOf(team));
  const [msg, setMsg] = useState('');
  const [saving, setSaving] = useState(false);
  /** 마지막으로 저장한(또는 불러온) 명단 */
  const [savedKey, setSavedKey] = useState(() => draftKey(rosterOf(team, players), staffOf(team)));
  const [addedIds, setAddedIds] = useState<string[]>([]);
  const dirty = draftKey(roster, staff) !== savedKey;
  const onDraftChangeRef = useRef(onDraftChange);
  useEffect(() => { onDraftChangeRef.current = onDraftChange; }, [onDraftChange]);
  useEffect(() => {
    onDraftChangeRef.current?.(dirty || addedIds.length > 0 ? { roster, staff, addedIds } : null);
  }, [dirty, roster, staff, addedIds]);
  const newNameRef = useRef<HTMLInputElement>(null);
  const newGenderRef = useRef<HTMLSelectElement>(null);
  const newStaffNameRef = useRef<HTMLInputElement>(null);
  const newStaffRoleRef = useRef<HTMLSelectElement>(null);
  const composing = useRef(false);
  const pid = `team-${team.id}`;
  const issues = validateRoster(roster, staff, rules);
  const focusLater = (id: string) => requestAnimationFrame(() => document.getElementById(id)?.focus());

  const updateEntry = (i: number, patch: Partial<RosterEntry>) => setRoster(r => r.map((e, k) => (k === i ? { ...e, ...patch } : e)));
  const updateStaff = (i: number, patch: Partial<StaffEntry>) => setStaff(s => s.map((e, k) => (k === i ? { ...e, ...patch } : e)));

  const addPlayer = async () => {
    const name = newNameRef.current?.value.trim() ?? '';
    if (!name) { setMsg(t('admin.teamRoster.nameRequired')); newNameRef.current?.focus(); return; }
    const gender = (newGenderRef.current?.value ?? '') as '' | 'male' | 'female';
    const id = await onAddPlayer(name, gender);
    if (!id) { setMsg(t('admin.teamRoster.addFailed')); return; }
    setRoster(r => [...r, { playerId: id, name, gender, visualClass: 'unknown' }]);
    setAddedIds(a => [...a, id]);
    if (newNameRef.current) newNameRef.current.value = '';
    if (newGenderRef.current) newGenderRef.current.value = '';
    setMsg(t('admin.teamRoster.added', { name, count: roster.length + 1 }));
    newNameRef.current?.focus();
  };

  const addStaff = () => {
    const name = newStaffNameRef.current?.value.trim() ?? '';
    if (!name) { setMsg(t('admin.teamRoster.nameRequired')); newStaffNameRef.current?.focus(); return; }
    const role = (newStaffRoleRef.current?.value ?? 'coach') as StaffRole;
    setStaff(s => [...s, { role, name }]);
    if (newStaffNameRef.current) newStaffNameRef.current.value = '';
    setMsg(t('admin.teamRoster.staffAdded', { name, role: t(`common.teamComposition.staffRoles.${role}`) }));
    newStaffNameRef.current?.focus();
  };

  const save = async () => {
    setSaving(true);
    try {
      await onSave(roster, staff, addedIds);
      setSavedKey(draftKey(roster, staff));
      setAddedIds([]);
      setMsg(issues.length > 0 ? t('admin.teamRoster.savedWithIssues', { count: issues.length }) : t('admin.teamRoster.saved'));
    } finally {
      setSaving(false);
    }
  };

  const onEnter = (fn: () => void) => (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !composing.current) { e.preventDefault(); fn(); }
  };

  return (
    <div className="mt-3 pt-3 border-t border-gray-700 space-y-4">
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{msg}</p>

      <fieldset className="space-y-2">
        <legend className="font-bold text-gray-200">{t('admin.teamRoster.playersLegend', { count: roster.length, min: rules.rosterMin, max: rules.rosterMax })}</legend>
        {roster.length === 0 && <p className="text-sm text-gray-400">{t('admin.teamRoster.noPlayers')}</p>}
        <ol className="space-y-2">
          {roster.map((e, i) => {
            const rid = `${pid}-p-${e.playerId}`;
            return (
              <li key={e.playerId} className="bg-gray-700 rounded p-2 space-y-2">
                <div className="flex flex-wrap items-end gap-2">
                  <div className="flex-1 min-w-[8rem]">
                    <label htmlFor={`${rid}-name`} className="block text-xs text-gray-300">{t('admin.teamRoster.playerName', { pos: i + 1 })}</label>
                    <input
                      id={`${rid}-name`}
                      className="input w-full text-sm"
                      defaultValue={e.name}
                      onCompositionStart={() => { composing.current = true; }}
                      onCompositionEnd={() => { composing.current = false; }}
                      onBlur={ev => { const v = ev.target.value.trim(); if (v && v !== e.name) updateEntry(i, { name: v }); }}
                    />
                  </div>
                  <div>
                    <label htmlFor={`${rid}-gender`} className="block text-xs text-gray-300">{t('admin.teamRoster.gender')}</label>
                    <select id={`${rid}-gender`} className="input text-sm" value={e.gender ?? ''} onChange={ev => updateEntry(i, { gender: ev.target.value as '' | 'male' | 'female' })}>
                      <option value="">{t('admin.teamRoster.unknown')}</option>
                      <option value="male">{t('common.gender.male')}</option>
                      <option value="female">{t('common.gender.female')}</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor={`${rid}-class`} className="block text-xs text-gray-300">{t('admin.teamRoster.visualClass')}</label>
                    <select id={`${rid}-class`} className="input text-sm" value={e.visualClass ?? 'unknown'} onChange={ev => updateEntry(i, { visualClass: ev.target.value as VisualClass })}>
                      {VISUAL_CLASSES.map(c => <option key={c} value={c}>{t(`common.teamComposition.visualClass.${c}`)}</option>)}
                    </select>
                  </div>
                  <div className="flex-1 min-w-[8rem]">
                    <label htmlFor={`${rid}-aff`} className="block text-xs text-gray-300">{t('admin.teamRoster.affiliation')}</label>
                    <input
                      id={`${rid}-aff`}
                      className="input w-full text-sm"
                      defaultValue={e.affiliation ?? ''}
                      onCompositionStart={() => { composing.current = true; }}
                      onCompositionEnd={() => { composing.current = false; }}
                      onBlur={ev => updateEntry(i, { affiliation: ev.target.value.trim() })}
                    />
                  </div>
                </div>
                <div className="flex gap-2">
                  <button id={`${rid}-up`} type="button" className="btn bg-gray-600 text-white text-sm px-3" style={{ minHeight: '44px' }} disabled={i === 0}
                    aria-label={t('admin.teamRoster.moveUp', { name: e.name })}
                    onClick={() => { setRoster(r => moveItem(r, i, -1)); setMsg(t('admin.teamRoster.moved', { name: e.name, pos: i })); focusLater(i - 1 === 0 ? `${rid}-down` : `${rid}-up`); }}>
                    <span aria-hidden="true">▲</span>
                  </button>
                  <button id={`${rid}-down`} type="button" className="btn bg-gray-600 text-white text-sm px-3" style={{ minHeight: '44px' }} disabled={i === roster.length - 1}
                    aria-label={t('admin.teamRoster.moveDown', { name: e.name })}
                    onClick={() => { setRoster(r => moveItem(r, i, 1)); setMsg(t('admin.teamRoster.moved', { name: e.name, pos: i + 2 })); focusLater(i + 1 === roster.length - 1 ? `${rid}-up` : `${rid}-down`); }}>
                    <span aria-hidden="true">▼</span>
                  </button>
                  <button type="button" className="btn bg-red-800 text-white text-sm px-3" style={{ minHeight: '44px' }}
                    aria-label={t('admin.teamRoster.removePlayer', { name: e.name })}
                    onClick={() => { setRoster(r => r.filter((_, k) => k !== i)); setMsg(t('admin.teamRoster.removed', { name: e.name, count: roster.length - 1 })); focusLater(`${pid}-new-name`); }}>
                    {t('common.delete')}
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex-1 min-w-[8rem]">
            <label htmlFor={`${pid}-new-name`} className="block text-xs text-gray-300">{t('admin.teamRoster.newPlayer')}</label>
            <input id={`${pid}-new-name`} ref={newNameRef} className="input w-full text-sm"
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
              onKeyDown={onEnter(() => { void addPlayer(); })} />
          </div>
          <div>
            <label htmlFor={`${pid}-new-gender`} className="block text-xs text-gray-300">{t('admin.teamRoster.gender')}</label>
            <select id={`${pid}-new-gender`} ref={newGenderRef} className="input text-sm" defaultValue="">
              <option value="">{t('admin.teamRoster.unknown')}</option>
              <option value="male">{t('common.gender.male')}</option>
              <option value="female">{t('common.gender.female')}</option>
            </select>
          </div>
          <button type="button" className="btn btn-success text-sm" style={{ minHeight: '44px' }} onClick={() => { void addPlayer(); }}>{t('admin.teamRoster.addPlayer')}</button>
        </div>
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="font-bold text-gray-200">{t('admin.teamRoster.staffLegend', { count: staff.length })}</legend>
        <p className="text-xs text-gray-400">{t('admin.teamRoster.staffHelp')}</p>
        <ul className="space-y-2">
          {staff.map((s, i) => {
            const sid = `${pid}-s-${i}`;
            return (
              <li key={`${i}-${s.name}`} className="flex flex-wrap items-end gap-2 bg-gray-700 rounded p-2">
                <div>
                  <label htmlFor={`${sid}-role`} className="block text-xs text-gray-300">{t('admin.teamRoster.role')}</label>
                  <select id={`${sid}-role`} className="input text-sm" value={s.role} onChange={ev => updateStaff(i, { role: ev.target.value as StaffRole })}>
                    {STAFF_ROLES.map(r => <option key={r} value={r}>{t(`common.teamComposition.staffRoles.${r}`)}</option>)}
                  </select>
                </div>
                <div className="flex-1 min-w-[8rem]">
                  <label htmlFor={`${sid}-name`} className="block text-xs text-gray-300">{t('admin.teamRoster.staffName')}</label>
                  <input id={`${sid}-name`} className="input w-full text-sm" defaultValue={s.name}
                    onCompositionStart={() => { composing.current = true; }}
                    onCompositionEnd={() => { composing.current = false; }}
                    onBlur={ev => { const v = ev.target.value.trim(); if (v && v !== s.name) updateStaff(i, { name: v }); }} />
                </div>
                <button type="button" className="btn bg-red-800 text-white text-sm px-3" style={{ minHeight: '44px' }}
                  aria-label={t('admin.teamRoster.removeStaff', { name: s.name })}
                  onClick={() => { setStaff(list => list.filter((_, k) => k !== i)); setMsg(t('admin.teamRoster.removed', { name: s.name, count: staff.length - 1 })); focusLater(`${pid}-new-staff`); }}>
                  {t('common.delete')}
                </button>
              </li>
            );
          })}
        </ul>
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label htmlFor={`${pid}-new-staff-role`} className="block text-xs text-gray-300">{t('admin.teamRoster.role')}</label>
            <select id={`${pid}-new-staff-role`} ref={newStaffRoleRef} className="input text-sm" defaultValue="coach">
              {STAFF_ROLES.map(r => <option key={r} value={r}>{t(`common.teamComposition.staffRoles.${r}`)}</option>)}
            </select>
          </div>
          <div className="flex-1 min-w-[8rem]">
            <label htmlFor={`${pid}-new-staff`} className="block text-xs text-gray-300">{t('admin.teamRoster.staffName')}</label>
            <input id={`${pid}-new-staff`} ref={newStaffNameRef} className="input w-full text-sm"
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }}
              onKeyDown={onEnter(addStaff)} />
          </div>
          <button type="button" className="btn btn-success text-sm" style={{ minHeight: '44px' }} onClick={addStaff}>{t('admin.teamRoster.addStaff')}</button>
        </div>
      </fieldset>

      <div role="status" aria-live="polite" className={issues.length > 0 ? 'text-yellow-200 text-sm' : 'text-green-300 text-sm'}>
        {issues.length === 0 ? t('admin.teamRoster.rulesOk') : (
          <>
            <p className="font-semibold">{t('admin.teamRoster.rulesIssues', { count: issues.length })}</p>
            <ul className="list-disc list-inside">
              {issues.map((iss, k) => <li key={k}>{t(`common.teamComposition.issues.${iss.code}`, iss.params ?? {})}</li>)}
            </ul>
          </>
        )}
      </div>

      {dirty && <p className="text-sm text-yellow-200">{t('admin.teamRoster.unsaved')}</p>}
      <button type="button" className="btn btn-primary w-full" disabled={saving} onClick={() => { void save(); }}>
        {saving ? t('common.saving') : t('admin.teamRoster.save')}
      </button>
    </div>
  );
}
