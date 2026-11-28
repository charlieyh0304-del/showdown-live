import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  KO_DEST,
  destinationsOf,
  flowStagesOf,
  groupDestKey,
  hasFlowErrors,
  slotKeyOf,
  stagesWithMatchesOf,
  validateFlow,
  type FlowStage,
  type SeedAssignment,
} from '@shared/rules/progression';
import { FLOW_TEMPLATE_IDS, mergeFlowStages, type FlowTemplateId } from '@shared/rules/flowTemplates';
import { makeSeed } from '@shared/rules/rng';
import { describeFlowText, issueText } from '@shared/utils/flowText';
import { showConfirm } from '@shared/utils/confirm';
import type { Match, Tournament } from '@shared/types';
import RefEditor from './RefEditor';
import StageExtras from './StageExtras';
import QuickBuildPanel from './QuickBuildPanel';
import GroupDrawPanel from './GroupDrawPanel';
import { resolveCompetitionRules } from '@shared/rules/competitionRules';
import {
  addGroup,
  addStage,
  applyGroupsPreset,
  applyKnockoutSeeding,
  applyQuickBuild,
  KNOCKOUT_SEEDINGS,
  type KnockoutSeeding,
  applySeededGroups,
  applySeededKnockout,
  applyTemplate,
  moveStage,
  newStage,
  patchFlow,
  patchStage,
  removeGroup,
  removeStage,
  renameGroup,
  resizeDestination,
  setGenerator,
  setRef,
  usesRegisteredGroups,
  type Draft,
  type GroupsPresetMode,
} from './flowEditorModel';

/**
 * 단계 흐름 편집기 (M1a). 접근성: 단계마다 fieldset/legend, 모든 칸에 라벨, 순서는 위/아래 버튼(끌어다 놓기 없음),
 * 저장 시 오류가 있으면 오류 요약(role=alert)으로 초점을 옮기고 항목을 누르면 그 칸으로 이동, 결과는 aria-live로 알린다.
 * 흐름 요약 문장을 함께 보여 준다(화면 낭독기로 전체 흐름을 한 번에 확인).
 */
export interface StageFlowEditorProps {
  tournament: Tournament;
  matches: Match[];
  participants: Array<{ id: string; name: string; affiliation?: string }>;
  updateTournament: (data: Record<string, unknown>) => Promise<boolean | void>;
  isTeam?: boolean;
}

const safeId = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_');
const BRACKET_SIZES = [2, 4, 8, 16, 32, 64, 128];

export default function StageFlowEditor({ tournament, matches, participants, updateTournament, isTeam = false }: StageFlowEditorProps) {
  const { t } = useTranslation();
  const k = 'admin.stageFlow';
  const saved = useMemo(() => flowStagesOf(tournament), [tournament]);
  const [draft, setDraft] = useState<Draft>(saved);
  const [dirty, setDirty] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const [template, setTemplate] = useState<FlowTemplateId>('european');
  const [seeds, setSeeds] = useState<Record<string, Record<string, { seed: string; slot: string }>>>({});
  const [seedMode, setSeedMode] = useState<Record<string, 'standard' | 'custom'>>({});
  const [presetOpts, setPresetOpts] = useState<Record<string, { source: string; perGroup: number; wildcards: number; minGroupSize: number; seeding: KnockoutSeeding; from: number; to: number; mode: GroupsPresetMode }>>({});
  const [lotSeed, setLotSeed] = useState<string>(tournament.drawSeed || '');
  /** 빠른 구성에서 고른 순위 산출 범위 (저장 전, null = 대회 규칙 그대로) */
  const [draftUpTo, setDraftUpTo] = useState<number | null>(null);
  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  const summaryRef = useRef<HTMLDivElement>(null);

  // 저장된 흐름이 바뀌면(다른 기기·챗봇) 고치지 않은 초안을 따라간다
  useEffect(() => { if (!dirty) setDraft(saved); }, [saved, dirty]);
  useEffect(() => {
    if (!pendingFocus) return;
    document.getElementById(pendingFocus)?.focus();
    setPendingFocus(null);
  }, [pendingFocus]);

  const savedRange = useMemo(() => resolveCompetitionRules(tournament).finalRanking, [tournament]);
  const range = useMemo(() => (draftUpTo === null ? savedRange : { ...savedRange, rankingUpTo: draftUpTo }), [savedRange, draftUpTo]);
  const issues = useMemo(() => validateFlow(draft, { rankingUpTo: range.rankingUpTo }), [draft, range.rankingUpTo]);
  const errors = issues.filter(i => i.severity === 'error');
  const warnings = issues.filter(i => i.severity === 'warning');
  const summary = useMemo(() => describeFlowText(draft, t, undefined, { rankingUpTo: range.rankingUpTo, outOfRange: range.outOfRange }), [draft, t, range.rankingUpTo, range.outOfRange]);
  const names = useMemo(() => new Map(participants.map(p => [p.id, p.name])), [participants]);
  // 저장된 단계 기준: 초안에서 빠진 단계도 경기가 있으면 지우지 못하게 한다(기존 예선의 stageId 없는 경기 포함)
  const stagesWithMatches = useMemo(() => stagesWithMatchesOf(saved, matches), [saved, matches]);
  const groupName = (n: number) => t(`${k}.groupName`, { n });

  const edit = (next: Draft, message?: string) => {
    setDraft(next);
    setDirty(true);
    if (message) setAnnouncement(message);
  };

  const fieldIdFor = (stageId: string, slotKey?: string) => slotKey ? `flow-${safeId(stageId)}-${safeId(slotKey)}-kind` : `flow-${safeId(stageId)}-name`;

  const save = async () => {
    if (hasFlowErrors(issues)) {
      setShowErrors(true);
      setTimeout(() => summaryRef.current?.focus(), 0);
      return;
    }
    const merged = mergeFlowStages(tournament.stages, draft, stagesWithMatches);
    if ('error' in merged) {
      setAnnouncement(t(`${k}.stageHasMatches`, { stage: draft.find(s => s.id === merged.stageId)?.name ?? merged.stageId }));
      return;
    }
    const upToChanged = draftUpTo !== null && draftUpTo !== savedRange.rankingUpTo;
    const ok = await updateTournament({ stages: merged.stages, ...(lotSeed ? { drawSeed: lotSeed } : {}), ...(upToChanged ? { 'rules/finalRanking/rankingUpTo': draftUpTo } : {}) });
    if (ok === false) { setAnnouncement(t('common.write.tournamentConflict')); return; }
    setDirty(false);
    setDraftUpTo(null);
    setShowErrors(false);
    setAnnouncement(t(`${k}.saved`, { count: draft.length }));
  };

  const reset = () => { setDraft(saved); setDraftUpTo(null); setDirty(false); setShowErrors(false); setAnnouncement(t(`${k}.reverted`)); };

  const onTemplate = async () => {
    if (draft.some(s => s.flow && !usesRegisteredGroups(s)) && !(await showConfirm({ message: t(`${k}.templateConfirm`) }))) return;
    const next = applyTemplate(draft, template, {
      idPrefix: `fs${Date.now().toString(36)}`,
      names: {
        upper: t(`${k}.templateNames.upper`), lower: t(`${k}.templateNames.lower`), upperKnockout: t(`${k}.templateNames.upperKnockout`),
        upperClassification: t(`${k}.templateNames.upperClassification`), lowerKnockout: t(`${k}.templateNames.lowerKnockout`),
        lowerClassification: t(`${k}.templateNames.lowerClassification`), knockout: t(`${k}.templateNames.knockout`),
        tier: t(`${k}.templateNames.tier`), playoff: t(`${k}.templateNames.playoff`), groupName: t(`${k}.templateNames.groupName`),
      },
    });
    if (!next) { setAnnouncement(t(`${k}.templateNeedsGroups`)); return; }
    edit(next, t(`${k}.templateApplied`, { name: t(`${k}.templates.${template}`), count: next.length }));
  };

  const optsOf = (s: FlowStage) => {
    const earlierWithGroups = draft.filter(x => x.order < s.order && x.groups.length > 0);
    return presetOpts[s.id] ?? { source: earlierWithGroups.at(-1)?.id ?? '', perGroup: 2, wildcards: 0, minGroupSize: 0, seeding: 'standard' as KnockoutSeeding, from: 1, to: 2, mode: 'cross' as GroupsPresetMode };
  };
  const setOpts = (s: FlowStage, patch: Partial<ReturnType<typeof optsOf>>) => setPresetOpts(p => ({ ...p, [s.id]: { ...optsOf(s), ...patch } }));

  const seedAssignments = (stageId: string): SeedAssignment[] => Object.entries(seeds[stageId] ?? {})
    .filter(([, v]) => v.seed.trim() !== '' && Number(v.seed) > 0)
    .map(([id, v]) => ({ id, name: names.get(id) || id, seed: Math.floor(Number(v.seed)), ...(v.slot.trim() !== '' ? { slot: Math.floor(Number(v.slot)) - 1 } : {}) }));

  const ensureLot = () => {
    if (lotSeed) return lotSeed;
    const s = makeSeed(Date.now(), Math.random()); // eslint-disable-line react-hooks/purity -- 버튼을 눌렀을 때만 부른다
    setLotSeed(s);
    return s;
  };

  return (
    <div className="space-y-6">
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</p>

      {showErrors && errors.length > 0 && (
        <div ref={summaryRef} tabIndex={-1} role="alert" aria-labelledby="flow-error-summary-title"
          className="card border-2 border-red-500 bg-red-900/20 p-4 focus:outline-none focus:ring-2 focus:ring-yellow-400">
          <h3 id="flow-error-summary-title" className="text-lg font-bold text-red-300">{t(`${k}.errorSummary`, { count: errors.length })}</h3>
          <ul className="mt-2 space-y-1 list-disc list-inside">
            {errors.map((issue, i) => (
              <li key={`${issue.code}-${issue.stageId}-${issue.slotKey ?? ''}-${i}`}>
                <button type="button" className="underline text-left text-red-200 hover:text-white" onClick={() => setPendingFocus(fieldIdFor(issue.stageId, issue.slotKey && issue.slotKey.includes(':') ? issue.slotKey : undefined))}>
                  {issueText(issue, draft, t)}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <section className="card space-y-2" aria-labelledby="flow-summary-title">
        <h3 id="flow-summary-title" className="text-lg font-bold">{t(`${k}.summaryTitle`)}{dirty ? ` (${t(`${k}.unsaved`)})` : ''}</h3>
        {summary.length === 0 ? <p className="text-gray-400">{t(`${k}.summaryEmpty`)}</p> : (
          <ul className="list-disc list-inside space-y-1 text-gray-200">{summary.map((line, i) => <li key={i}>{line}</li>)}</ul>
        )}
        {warnings.length > 0 && (
          <div>
            <h4 className="font-semibold text-yellow-300">{t(`${k}.warningsTitle`, { count: warnings.length })}</h4>
            <ul className="list-disc list-inside text-yellow-200 text-sm">{warnings.map((w, i) => <li key={i}>{issueText(w, draft, t)}</li>)}</ul>
          </div>
        )}
      </section>

      <fieldset className="card space-y-2">
        <legend className="text-lg font-bold">{t(`${k}.templateLegend`)}</legend>
        <p className="text-sm text-gray-400" id="flow-template-help">{t(`${k}.templateHelp`)}</p>
        <div className="flex flex-wrap gap-2 items-end">
          <div className="min-w-64">
            <label htmlFor="flow-template" className="block font-semibold">{t(`${k}.templateLabel`)}</label>
            <select id="flow-template" className="input w-full" value={template} aria-describedby="flow-template-help" onChange={e => setTemplate(e.target.value as FlowTemplateId)}>
              {FLOW_TEMPLATE_IDS.map(id => <option key={id} value={id}>{t(`${k}.templates.${id}`)}</option>)}
            </select>
          </div>
          <button type="button" className="btn btn-secondary" onClick={onTemplate}>{t(`${k}.templateApply`)}</button>
        </div>
      </fieldset>

      <QuickBuildPanel disabled={false} rankingUpTo={range.rankingUpTo} onApply={async input => {
        if (draft.some(s => s.flow && !usesRegisteredGroups(s)) && !(await showConfirm({ message: t(`${k}.templateConfirm`) }))) return;
        const next = applyQuickBuild(draft, { ...input, names: { knockout: t(`${k}.templateNames.knockout`), range: t(`${k}.extras.rangeName`) } });
        if (!next) { setAnnouncement(t(`${k}.templateNeedsGroups`)); return; }
        // 고른 순위 산출 범위도 흐름과 함께 저장한다(챗봇 define_stage_flow와 같게)
        setDraftUpTo(input.rankingUpTo ?? 0);
        edit(next, t(`${k}.quick.applied`, { count: next.length }));
      }} />

      <ol className="space-y-4" aria-label={t(`${k}.stagesList`)}>
        {draft.map((s, si) => {
          const sid = safeId(s.id);
          const locked = stagesWithMatches.has(s.id);
          const earlier = draft.filter(x => x.order < s.order);
          const registered = usesRegisteredGroups(s);
          const f = s.flow;
          const o = optsOf(s);
          return (
            <li key={s.id}>
              <fieldset className="card space-y-3" aria-describedby={locked ? `flow-${sid}-locked` : undefined}>
                <legend className="text-lg font-bold">{t(`${k}.stageLegend`, { n: si + 1, name: s.name || t(`${k}.unnamed`) })}</legend>
                {locked && <p id={`flow-${sid}-locked`} className="text-sm text-orange-300">{t(`${k}.lockedHint`)}</p>}
                <div className="flex flex-wrap gap-2 items-end">
                  <div className="min-w-48">
                    <label htmlFor={`flow-${sid}-name`} className="block font-semibold">{t(`${k}.stageName`)}</label>
                    <input id={`flow-${sid}-name`} className="input w-full" value={s.name} onChange={e => edit(patchStage(draft, si, { name: e.target.value }))} />
                  </div>
                  {!registered && f && (
                    <div className="min-w-40">
                      <label htmlFor={`flow-${sid}-gen`} className="block font-semibold">{t(`${k}.generator`)}</label>
                      <select id={`flow-${sid}-gen`} className="input w-full" value={f.generator} disabled={locked}
                        onChange={e => edit(setGenerator(draft, si, e.target.value === 'knockout' ? 'knockout' : 'round_robin', groupName))}>
                        <option value="round_robin">{t(`${k}.generators.round_robin`)}</option>
                        <option value="knockout">{t(`${k}.generators.knockout`)}</option>
                      </select>
                    </div>
                  )}
                  {!registered && f && (
                    <div className="min-w-40">
                      <label htmlFor={`flow-${sid}-role`} className="block font-semibold">{t(`${k}.role`)}</label>
                      <select id={`flow-${sid}-role`} className="input w-full" value={f.role ?? 'main'} onChange={e => edit(patchFlow(draft, si, { role: e.target.value as 'main' }))}>
                        {(['main', 'playoff', 'classification'] as const).map(r => <option key={r} value={r}>{t(`${k}.roles.${r}`)}</option>)}
                      </select>
                    </div>
                  )}
                  <div className="flex gap-1">
                    <button type="button" className="btn btn-secondary" disabled={si === 0} aria-label={t(`${k}.moveUp`, { name: s.name })}
                      onClick={() => edit(moveStage(draft, si, -1), t(`${k}.moved`, { name: s.name, n: si }))}>↑</button>
                    <button type="button" className="btn btn-secondary" disabled={si === draft.length - 1} aria-label={t(`${k}.moveDown`, { name: s.name })}
                      onClick={() => edit(moveStage(draft, si, 1), t(`${k}.moved`, { name: s.name, n: si + 2 }))}>↓</button>
                    <button type="button" className="btn btn-danger" disabled={locked} aria-label={t(`${k}.removeStage`, { name: s.name })}
                      onClick={() => edit(removeStage(draft, si), t(`${k}.removed`, { name: s.name }))}>{t(`${k}.remove`)}</button>
                  </div>
                </div>

                {registered && <p className="text-sm text-gray-300">{t(`${k}.registeredGroups`, { groups: s.groups.map(g => g.name).join(', ') || t(`${k}.noGroups`) })}</p>}
                {registered && s.type === 'qualifying' && participants.length > 0 && (
                  <GroupDrawPanel tournament={tournament} participants={participants} isTeam={isTeam} locked={locked} updateTournament={updateTournament} />
                )}

                {/* 순위 범위 */}
                <div className="flex flex-wrap gap-2 items-end">
                  <div className="flex items-center gap-2">
                    <input id={`flow-${sid}-hasPlaces`} type="checkbox" checked={!!f?.places}
                      onChange={e => edit(patchFlow(draft, si, { places: e.target.checked ? { from: 1, to: 2 } : undefined }))} />
                    <label htmlFor={`flow-${sid}-hasPlaces`} className="font-semibold">{t(`${k}.decidesPlaces`)}</label>
                  </div>
                  {f?.places && (
                    <>
                      <div className="w-24">
                        <label htmlFor={`flow-${sid}-from`} className="block text-sm font-semibold">{t(`${k}.placesFrom`)}</label>
                        <input id={`flow-${sid}-from`} type="number" min={1} className="input w-full" value={f.places.from}
                          onChange={e => edit(patchFlow(draft, si, { places: { from: Math.max(1, Number(e.target.value) || 1), to: Math.max(f.places!.to, Number(e.target.value) || 1) } }))} />
                      </div>
                      <div className="w-24">
                        <label htmlFor={`flow-${sid}-to`} className="block text-sm font-semibold">{t(`${k}.placesTo`)}</label>
                        <input id={`flow-${sid}-to`} type="number" min={f.places.from} className="input w-full" value={f.places.to}
                          onChange={e => edit(patchFlow(draft, si, { places: { from: f.places!.from, to: Math.max(f.places!.from, Number(e.target.value) || 1) } }))} />
                      </div>
                      {(
                        <div className="min-w-48">
                          <label htmlFor={`flow-${sid}-policy`} className="block text-sm font-semibold">{t(`${k}.placesPolicy`)}</label>
                          <select id={`flow-${sid}-policy`} className="input w-full" value={f.placesPolicy ?? 'record'} onChange={e => edit(patchFlow(draft, si, { placesPolicy: e.target.value === 'joint' ? 'joint' : 'record' }))}>
                            <option value="record">{t(`${k}.policies.record`)}</option>
                            <option value="joint">{t(`${k}.policies.joint`)}</option>
                          </select>
                        </div>
                      )}
                    </>
                  )}
                </div>

                {f && !registered && (
                  <StageExtras draft={draft} index={si} earlier={earlier} participants={participants} locked={locked} idBase={`flow-${sid}-x`} upTo={range.rankingUpTo} edit={edit} />
                )}

                {/* 토너먼트 */}
                {f?.generator === 'knockout' && (
                  <div className="space-y-3">
                    <div className="flex flex-wrap gap-2 items-end">
                      <div className="w-32">
                        <label htmlFor={`flow-${sid}-size`} className="block text-sm font-semibold">{t(`${k}.bracketSize`)}</label>
                        <select id={`flow-${sid}-size`} className="input w-full" value={(f.slots ?? []).length} disabled={locked}
                          onChange={e => edit(resizeDestination(draft, si, KO_DEST, Number(e.target.value)))}>
                          {BRACKET_SIZES.map(n => <option key={n} value={n}>{t(`${k}.bracketSizeOption`, { n })}</option>)}
                        </select>
                      </div>
                      <div className="w-36">
                        <label htmlFor={`flow-${sid}-rounds`} className="block text-sm font-semibold">{t(`${k}.rounds`)}</label>
                        <input id={`flow-${sid}-rounds`} type="number" min={0} className="input w-full" value={f.rounds ?? 0} disabled={locked} aria-describedby={`flow-${sid}-rounds-help`}
                          onChange={e => { const n = Math.floor(Number(e.target.value) || 0); edit(patchFlow(draft, si, { rounds: n > 0 ? n : undefined })); }} />
                        <p id={`flow-${sid}-rounds-help`} className="text-xs text-gray-400">{t(`${k}.roundsHelp`)}</p>
                      </div>
                      <div className="flex items-center gap-2">
                        <input id={`flow-${sid}-third`} type="checkbox" checked={!!f.thirdPlace} disabled={locked} onChange={e => edit(patchFlow(draft, si, { thirdPlace: e.target.checked || undefined }))} />
                        <label htmlFor={`flow-${sid}-third`}>{t(`${k}.thirdPlace`)}</label>
                      </div>
                    </div>

                    {earlier.some(x => x.groups.length > 0) && (
                      <fieldset className="border border-gray-700 rounded p-2 space-y-2">
                        <legend className="font-semibold px-1">{t(`${k}.crossLegend`)}</legend>
                        <div className="flex flex-wrap gap-2 items-end">
                          <div className="min-w-40">
                            <label htmlFor={`flow-${sid}-psrc`} className="block text-sm font-semibold">{t(`${k}.presetSource`)}</label>
                            <select id={`flow-${sid}-psrc`} className="input w-full" value={o.source} onChange={e => setOpts(s, { source: e.target.value })}>
                              {earlier.filter(x => x.groups.length > 0).map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
                            </select>
                          </div>
                          <div className="w-28">
                            <label htmlFor={`flow-${sid}-ppg`} className="block text-sm font-semibold">{t(`${k}.perGroup`)}</label>
                            <input id={`flow-${sid}-ppg`} type="number" min={1} className="input w-full" value={o.perGroup} onChange={e => setOpts(s, { perGroup: Math.max(1, Number(e.target.value) || 1) })} />
                          </div>
                          <div className="w-28">
                            <label htmlFor={`flow-${sid}-pwc`} className="block text-sm font-semibold">{t(`${k}.wildcards`)}</label>
                            <input id={`flow-${sid}-pwc`} type="number" min={0} className="input w-full" value={o.wildcards} onChange={e => setOpts(s, { wildcards: Math.max(0, Number(e.target.value) || 0) })} />
                          </div>
                          <div className="w-32">
                            <label htmlFor={`flow-${sid}-pmin`} className="block text-sm font-semibold">{t(`${k}.wcMinGroup`)}</label>
                            <input id={`flow-${sid}-pmin`} type="number" min={0} className="input w-full" value={o.minGroupSize} onChange={e => setOpts(s, { minGroupSize: Math.max(0, Number(e.target.value) || 0) })} />
                          </div>
                          <div className="min-w-52">
                            <label htmlFor={`flow-${sid}-pseed`} className="block text-sm font-semibold">{t(`${k}.seeding`)}</label>
                            <select id={`flow-${sid}-pseed`} className="input w-full" value={o.seeding} onChange={e => setOpts(s, { seeding: e.target.value as KnockoutSeeding })}>
                              {KNOCKOUT_SEEDINGS.map(m => <option key={m} value={m}>{t(`${k}.seedings.${m}`)}</option>)}
                            </select>
                          </div>
                          <button type="button" className="btn btn-secondary" disabled={locked || !o.source}
                            onClick={() => edit(applyKnockoutSeeding(draft, si, { sourceStageId: o.source, perGroup: o.perGroup, wildcards: o.wildcards, minGroupSize: o.minGroupSize || undefined, seeding: o.seeding, ...(o.seeding === 'pots' ? { drawSeed: ensureLot() } : {}) }), t(`${k}.presetApplied`, { name: s.name }))}>
                            {t(`${k}.applyCross`)}
                          </button>
                        </div>
                      </fieldset>
                    )}

                    {participants.length > 0 && (
                      <SeedPanel
                        idBase={`flow-${sid}-seed`} participants={participants} locked={locked}
                        values={seeds[s.id] ?? {}} mode={seedMode[s.id] ?? 'standard'} lotSeed={lotSeed}
                        onValue={(id, v) => setSeeds(p => ({ ...p, [s.id]: { ...(p[s.id] ?? {}), [id]: v } }))}
                        onMode={m => setSeedMode(p => ({ ...p, [s.id]: m }))}
                        applyLabel={t(`${k}.seeds.applyKnockout`)}
                        onApply={() => {
                          const r = applySeededKnockout(draft, si, participants, seedAssignments(s.id), seedMode[s.id] ?? 'standard', ensureLot());
                          edit(r.draft, r.issues.length > 0 ? t(`${k}.seeds.appliedWithIssues`, { count: r.issues.length }) : t(`${k}.seeds.applied`, { name: s.name }));
                        }}
                      />
                    )}

                    <ol className="space-y-2" aria-label={t(`${k}.slotsList`, { name: s.name })}>
                      {(f.slots ?? []).map((ref, i) => {
                        const label = t(`${k}.koSlot`, { n: i + 1, match: Math.floor(i / 2) + 1 });
                        return (
                          <li key={i} className={i % 2 === 0 ? 'pt-2 border-t border-gray-700' : ''}>
                            <RefEditor earlier={earlier} value={ref} idBase={`flow-${sid}-${safeId(slotKeyOf(KO_DEST, i))}`} label={label} participants={participants} allowBye disabled={locked} pots={f.pots}
                              onChange={r => edit(setRef(draft, si, KO_DEST, i, r))} />
                          </li>
                        );
                      })}
                    </ol>
                  </div>
                )}

                {/* 조별 리그 */}
                {f?.generator === 'round_robin' && f.groups && (
                  <div className="space-y-3">
                    {earlier.some(x => x.groups.length > 0) && (
                      <fieldset className="border border-gray-700 rounded p-2 space-y-2">
                        <legend className="font-semibold px-1">{t(`${k}.groupsPresetLegend`)}</legend>
                        <div className="flex flex-wrap gap-2 items-end">
                          <div className="min-w-40">
                            <label htmlFor={`flow-${sid}-psrc`} className="block text-sm font-semibold">{t(`${k}.presetSource`)}</label>
                            <select id={`flow-${sid}-psrc`} className="input w-full" value={o.source} onChange={e => setOpts(s, { source: e.target.value })}>
                              {earlier.filter(x => x.groups.length > 0).map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
                            </select>
                          </div>
                          <div className="w-24">
                            <label htmlFor={`flow-${sid}-pfrom`} className="block text-sm font-semibold">{t(`${k}.rankFrom`)}</label>
                            <input id={`flow-${sid}-pfrom`} type="number" min={1} className="input w-full" value={o.from} onChange={e => setOpts(s, { from: Math.max(1, Number(e.target.value) || 1) })} />
                          </div>
                          <div className="w-24">
                            <label htmlFor={`flow-${sid}-pto`} className="block text-sm font-semibold">{t(`${k}.rankTo`)}</label>
                            <input id={`flow-${sid}-pto`} type="number" min={1} className="input w-full" value={o.to} onChange={e => setOpts(s, { to: Math.max(1, Number(e.target.value) || 1) })} />
                          </div>
                          <div className="min-w-44">
                            <label htmlFor={`flow-${sid}-pmode`} className="block text-sm font-semibold">{t(`${k}.presetMode`)}</label>
                            <select id={`flow-${sid}-pmode`} className="input w-full" value={o.mode} onChange={e => setOpts(s, { mode: e.target.value as GroupsPresetMode })}>
                              {(['cross', 'snake', 'same_rank'] as const).map(m => <option key={m} value={m}>{t(`${k}.presets.${m}`)}</option>)}
                            </select>
                          </div>
                          <button type="button" className="btn btn-secondary" disabled={locked || !o.source}
                            onClick={() => edit(applyGroupsPreset(draft, si, { sourceStageId: o.source, fromRank: o.from, toRank: o.to, mode: o.mode }, groupName), t(`${k}.presetApplied`, { name: s.name }))}>
                            {t(`${k}.applyPreset`)}
                          </button>
                        </div>
                      </fieldset>
                    )}
                    {participants.length > 0 && earlier.length === 0 && (
                      <SeedPanel
                        idBase={`flow-${sid}-seed`} participants={participants} locked={locked}
                        values={seeds[s.id] ?? {}} mode="standard" lotSeed={lotSeed} hideSlots
                        onValue={(id, v) => setSeeds(p => ({ ...p, [s.id]: { ...(p[s.id] ?? {}), [id]: v } }))}
                        onMode={() => {}}
                        applyLabel={t(`${k}.seeds.applyGroups`)}
                        onApply={() => edit(applySeededGroups(draft, si, participants, seedAssignments(s.id), ensureLot(), groupName), t(`${k}.seeds.applied`, { name: s.name }))}
                      />
                    )}
                    {f.groups.map(g => {
                      const gid = safeId(g.id);
                      const destKey = groupDestKey(g.id);
                      return (
                        <fieldset key={g.id} className="border border-gray-700 rounded p-2 space-y-2">
                          <legend className="font-semibold px-1">{t(`${k}.groupLegend`, { name: g.name, count: g.entrants.length })}</legend>
                          <div className="flex flex-wrap gap-2 items-end">
                            <div className="min-w-40">
                              <label htmlFor={`flow-${sid}-${gid}-name`} className="block text-sm font-semibold">{t(`${k}.groupNameLabel`)}</label>
                              <input id={`flow-${sid}-${gid}-name`} className="input w-full" value={g.name} onChange={e => edit(renameGroup(draft, si, g.id, e.target.value))} />
                            </div>
                            <div className="w-28">
                              <label htmlFor={`flow-${sid}-${gid}-size`} className="block text-sm font-semibold">{t(`${k}.groupSize`)}</label>
                              <input id={`flow-${sid}-${gid}-size`} type="number" min={2} className="input w-full" value={g.entrants.length} disabled={locked}
                                onChange={e => edit(resizeDestination(draft, si, destKey, Math.max(2, Number(e.target.value) || 2)))} />
                            </div>
                            <button type="button" className="btn btn-danger" disabled={locked || f.groups!.length <= 1} aria-label={t(`${k}.removeGroup`, { name: g.name })}
                              onClick={() => edit(removeGroup(draft, si, g.id), t(`${k}.removed`, { name: g.name }))}>{t(`${k}.remove`)}</button>
                          </div>
                          <ol className="space-y-2" aria-label={t(`${k}.slotsList`, { name: g.name })}>
                            {g.entrants.map((ref, i) => {
                              const label = t(`${k}.groupSlot`, { group: g.name, n: i + 1 });
                              return (
                                <li key={i}>
                                  <RefEditor earlier={earlier} value={ref} idBase={`flow-${sid}-${safeId(slotKeyOf(destKey, i))}`} label={label} participants={participants} allowBye={false} disabled={locked}
                                    onChange={r => edit(setRef(draft, si, destKey, i, r))} />
                                </li>
                              );
                            })}
                          </ol>
                        </fieldset>
                      );
                    })}
                    <button type="button" className="btn btn-secondary" disabled={locked} onClick={() => edit(addGroup(draft, si, groupName), t(`${k}.groupAdded`, { name: s.name }))}>{t(`${k}.addGroup`)}</button>
                  </div>
                )}
                {f && destinationsOf(s).length === 0 && !registered && <p className="text-sm text-gray-400">{t(`${k}.noDestinations`)}</p>}
              </fieldset>
            </li>
          );
        })}
      </ol>

      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-secondary" onClick={() => {
          const id = `fs${Date.now().toString(36)}`;
          edit(addStage(draft, newStage(id, t(`${k}.newGroupStage`, { n: draft.length + 1 }), 'round_robin', groupName)), t(`${k}.stageAdded`));
        }}>{t(`${k}.addGroupStage`)}</button>
        <button type="button" className="btn btn-secondary" onClick={() => {
          const id = `fs${Date.now().toString(36)}`;
          edit(addStage(draft, newStage(id, t(`${k}.newKnockoutStage`, { n: draft.length + 1 }), 'knockout', groupName)), t(`${k}.stageAdded`));
        }}>{t(`${k}.addKnockoutStage`)}</button>
      </div>

      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-primary" onClick={save} disabled={!dirty}>{t(`${k}.save`)}</button>
        <button type="button" className="btn btn-secondary" onClick={reset} disabled={!dirty}>{t(`${k}.revert`)}</button>
      </div>
    </div>
  );
}

interface SeedPanelProps {
  idBase: string;
  participants: Array<{ id: string; name: string }>;
  values: Record<string, { seed: string; slot: string }>;
  mode: 'standard' | 'custom';
  lotSeed: string;
  locked: boolean;
  hideSlots?: boolean;
  applyLabel: string;
  onValue: (id: string, v: { seed: string; slot: string }) => void;
  onMode: (m: 'standard' | 'custom') => void;
  onApply: () => void;
}

/** 탑시드 직접 지정: 참가자마다 시드 번호(비우면 추첨), custom이면 1라운드 자리 번호 */
function SeedPanel({ idBase, participants, values, mode, lotSeed, locked, hideSlots, applyLabel, onValue, onMode, onApply }: SeedPanelProps) {
  const { t } = useTranslation();
  const k = 'admin.stageFlow.seeds';
  return (
    <details className="border border-gray-700 rounded p-2">
      <summary className="font-semibold cursor-pointer">{t(`${k}.title`)}</summary>
      <div className="space-y-2 mt-2">
        <p className="text-sm text-gray-400" id={`${idBase}-help`}>{t(hideSlots ? `${k}.helpGroups` : `${k}.help`)}</p>
        {!hideSlots && (
          <fieldset className="flex gap-4">
            <legend className="text-sm font-semibold">{t(`${k}.mode`)}</legend>
            {(['standard', 'custom'] as const).map(m => (
              <label key={m} className="flex items-center gap-1">
                <input type="radio" name={`${idBase}-mode`} checked={mode === m} onChange={() => onMode(m)} />
                {t(`${k}.modes.${m}`)}
              </label>
            ))}
          </fieldset>
        )}
        <ul className="space-y-1">
          {participants.map(p => {
            const v = values[p.id] ?? { seed: '', slot: '' };
            const pid = `${idBase}-${p.id.replace(/[^A-Za-z0-9_-]/g, '_')}`;
            return (
              <li key={p.id} className="flex flex-wrap gap-2 items-end">
                <span className="min-w-32">{p.name}</span>
                <div className="w-28">
                  <label htmlFor={`${pid}-no`} className="block text-xs font-semibold">{t(`${k}.seedNo`, { name: p.name })}</label>
                  <input id={`${pid}-no`} type="number" min={1} className="input w-full" value={v.seed} aria-describedby={`${idBase}-help`} onChange={e => onValue(p.id, { ...v, seed: e.target.value })} />
                </div>
                {!hideSlots && mode === 'custom' && (
                  <div className="w-28">
                    <label htmlFor={`${pid}-slot`} className="block text-xs font-semibold">{t(`${k}.slotNo`, { name: p.name })}</label>
                    <input id={`${pid}-slot`} type="number" min={1} className="input w-full" value={v.slot} onChange={e => onValue(p.id, { ...v, slot: e.target.value })} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {lotSeed && <p className="text-xs text-gray-400">{t('common.competitionRules.draw.seed', { seed: lotSeed })}</p>}
        <button type="button" className="btn btn-secondary" disabled={locked} onClick={onApply}>{applyLabel}</button>
      </div>
    </details>
  );
}
