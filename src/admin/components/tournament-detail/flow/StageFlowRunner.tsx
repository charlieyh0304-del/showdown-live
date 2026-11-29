import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  checkOverride,
  createFlowContext,
  destinationsOf,
  generatedOf,
  resolveFlowStage,
  type FlowStage,
} from '@shared/rules/progression';
import { destinationHasMatches, planReadyFlowGenerations } from '@shared/rules/flowGenerate';
import type { UnresolvedTie } from '@shared/rules/tiebreak';
import { describeRefText, slotStateText } from '@shared/utils/flowText';
import { claimFlowGeneration, newMatchKey, releaseFlowGeneration } from '@shared/hooks/useFirebase';
import type { MatchesBulkOptions } from '@shared/utils/dataWrites';
import type { Match, Team, Tournament } from '@shared/types';
import { showConfirm } from '@shared/utils/confirm';
import TieDecisionPanel from '../TieDecisionPanel';
import { auditWrite } from './flowAudit';

/**
 * 단계 진행 (M1a): 단계마다 자리가 어떻게 풀렸는지(정해짐/대기/동률), 다음 단계 경기 만들기, 자리 직접 지정.
 * 서버 진출 트리거도 같은 계획 함수로 자동으로 만든다(같은 생성 표시를 잡으므로 두 번 만들지 않는다).
 * 결과는 aria-live로 알린다.
 */
export interface StageFlowRunnerProps {
  tournament: Tournament;
  matches: Match[];
  participants: Array<{ id: string; name: string }>;
  teams: Team[];
  setMatchesBulk: (matches: Omit<Match, 'id'>[], options: MatchesBulkOptions) => Promise<string[] | void>;
  updateTournament: (data: Record<string, unknown>) => Promise<boolean | void>;
}

export default function StageFlowRunner({ tournament, matches, participants, teams, setMatchesBulk, updateTournament }: StageFlowRunnerProps) {
  const { t } = useTranslation();
  const k = 'admin.stageFlow.run';
  const [announcement, setAnnouncement] = useState('');
  const [busy, setBusy] = useState(false);
  const names = useMemo(() => new Map(participants.map(p => [p.id, p.name])), [participants]);
  const ctx = useMemo(() => createFlowContext(tournament, matches, { names }), [tournament, matches, names]);
  const flowStages = ctx.stages.filter(s => s.flow && destinationsOf(s).length > 0);
  const resolutions = useMemo(() => new Map(flowStages.map(s => [s.id, resolveFlowStage(ctx, s.id)])), [ctx, flowStages]);
  const generated = generatedOf(tournament);
  const teamMap = useMemo(() => Object.fromEntries(teams.map(tm => [tm.id, { memberIds: tm.memberIds, memberNames: tm.memberNames, coachName: tm.coachName }])), [teams]);

  const ties: UnresolvedTie[] = [];
  for (const r of resolutions.values()) for (const tie of r.blockingTies) if (!ties.some(x => x.scope === tie.scope && x.fromRank === tie.fromRank)) ties.push(tie);
  const groupLabel = (scope: string) => {
    for (const s of ctx.stages) {
      const g = s.groups.find(x => x.id === scope);
      if (g) return t('common.stageFlow.text.group', { stage: s.name, group: g.name });
    }
    const m = /^best_(.+)_(\d+)$/.exec(scope);
    if (m) return t(`${k}.bestScope`, { stage: ctx.stages.find(s => s.id === m[1])?.name ?? m[1], rank: m[2] });
    return scope;
  };

  const generate = async (stage: FlowStage) => {
    setBusy(true);
    try {
      const { plans } = planReadyFlowGenerations(tournament.id, tournament, matches, {
        makeKey: () => newMatchKey(tournament.id), now: Date.now(), teams: teamMap,
        labels: { undecided: t('admin.tournamentDetail.bracketTab.undecided'), bye: t('admin.tournamentDetail.bracketTab.byeSlot') },
      }, { stageId: stage.id, ctx });
      if (plans.length === 0) { setAnnouncement(t(`${k}.nothingReady`, { stage: stage.name })); return; }
      const done: string[] = [];
      for (const plan of plans) {
        if (!(await claimFlowGeneration(tournament.id, plan.stageId, plan.destinationKey, Date.now()))) continue;
        try {
          await setMatchesBulk(plan.matches.map(m => m.match as unknown as Omit<Match, 'id'>), { replaceStages: [], keys: plan.matches.map(m => m.key) });
          done.push(t(`${k}.generatedItem`, { name: plan.destinationName, count: plan.matches.length }));
        } catch {
          await releaseFlowGeneration(tournament.id, plan.stageId, plan.destinationKey);
          done.push(t(`${k}.generateFailed`, { name: plan.destinationName }));
        }
      }
      setAnnouncement(done.length > 0 ? t(`${k}.generated`, { stage: stage.name, items: done.join(', ') }) : t(`${k}.alreadyGenerated`, { stage: stage.name }));
    } finally {
      setBusy(false);
    }
  };

  /** 생성 표시만 남고 경기가 없는 곳(생성 중 중단·경기 삭제): 표시를 지워 다시 만들 수 있게 한다 */
  const resetMarker = async (stage: FlowStage, destKey: string, destName: string) => {
    if (!(await showConfirm({ message: t(`${k}.resetMarkerConfirm`, { name: destName }) }))) return;
    setBusy(true);
    try {
      await releaseFlowGeneration(tournament.id, stage.id, destKey);
      setAnnouncement(t(`${k}.markerReset`, { name: destName }));
    } finally {
      setBusy(false);
    }
  };

  const override = async (stage: FlowStage, slotKey: string, value: string) => {
    const path = `flowOverrides/${stage.id}/${slotKey}`;
    if (value === '__rule') {
      await updateTournament({ [path]: null, ...auditWrite('slot_reset', { stageId: stage.id, slotKey }) });
      setAnnouncement(t(`${k}.overrideReset`));
      return;
    }
    const id = value === '__bye' ? '' : value;
    const issue = checkOverride(ctx, stage.id, slotKey, id, generated, key => destinationHasMatches(stage, key, matches));
    if (issue) { setAnnouncement(t(`${k}.overrideIssues.${issue}`)); return; }
    const ok = await updateTournament({ [path]: { id, name: names.get(id) || '', at: Date.now() }, ...auditWrite('slot_override', { stageId: stage.id, slotKey, participantId: id }) });
    if (ok === false) { setAnnouncement(t('common.write.tournamentConflict')); return; }
    setAnnouncement(t(`${k}.overrideSaved`, { name: id ? names.get(id) || id : t('common.stageFlow.text.bye') }));
  };

  if (flowStages.length === 0) return <p className="text-gray-400">{t(`${k}.none`)}</p>;

  return (
    <div className="space-y-4">
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</p>
      <TieDecisionPanel ties={ties} nameOf={id => names.get(id) || id} groupLabel={groupLabel} updateTournament={updateTournament} tournamentId={tournament.id} />
      {flowStages.map(stage => {
        const res = resolutions.get(stage.id)!;
        const pending = res.destinations.filter(d => !generated[stage.id]?.[d.key] && !destinationHasMatches(stage, d.key, matches));
        const readyCount = pending.filter(d => d.ready).length;
        const headingId = `flow-run-${stage.id.replace(/[^A-Za-z0-9_-]/g, '_')}`;
        return (
          <section key={stage.id} className="card space-y-3" aria-labelledby={headingId}>
            <h4 id={headingId} className="text-lg font-bold">
              {stage.name}
              {stage.flow?.places && <span className="text-sm text-gray-300"> · {t(`${k}.places`, { from: stage.flow.places.from, to: stage.flow.places.to })}</span>}
            </h4>
            <p className="text-sm text-gray-300">{t(`${k}.stageStatus`, { done: res.destinations.length - pending.length, total: res.destinations.length, ready: readyCount })}</p>
            {res.duplicates.length > 0 && <p className="text-sm text-red-300" role="alert">{t(`${k}.duplicates`, { names: res.duplicates.map(id => names.get(id) || id).join(', ') })}</p>}
            <button type="button" className="btn btn-primary" disabled={busy || readyCount === 0} onClick={() => generate(stage)}>
              {t(`${k}.generate`, { stage: stage.name, count: readyCount })}
            </button>
            {res.destinations.map(d => {
              const hasMatches = destinationHasMatches(stage, d.key, matches);
              const markerOnly = !!generated[stage.id]?.[d.key] && !hasMatches;
              const made = !!generated[stage.id]?.[d.key] || hasMatches;
              return (
                <div key={d.key} className="space-y-1">
                  <h5 className="font-semibold">{d.name} · {markerOnly ? t(`${k}.markerOnly`) : made ? t(`${k}.made`) : d.ready ? t(`${k}.ready`) : t(`${k}.waiting`)}</h5>
                  {markerOnly && (
                    <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => resetMarker(stage, d.key, d.name)}>
                      {t(`${k}.resetMarker`, { name: d.name })}
                    </button>
                  )}
                  <ol className="space-y-1">
                    {d.slots.map(s => {
                      const sel = `flow-ov-${stage.id}-${s.key}`.replace(/[^A-Za-z0-9_-]/g, '_');
                      const refText = describeRefText(ctx.stages, s.ref, t, names);
                      const stateText = slotStateText(s.state, t, names);
                      const value = s.override ? (s.override.id || '__bye') : '__rule';
                      return (
                        <li key={s.key} className="flex flex-wrap gap-2 items-end">
                          <span className="min-w-48">{t(`${k}.slotLine`, { n: s.index + 1, ref: refText, state: stateText })}{s.override ? ` (${t(`${k}.overridden`)})` : ''}{s.duplicate ? ` (${t(`${k}.duplicate`)})` : ''}</span>
                          {!made && (
                            <div className="min-w-44">
                              <label htmlFor={sel} className="block text-xs font-semibold">{t(`${k}.overrideLabel`, { dest: d.name, n: s.index + 1 })}</label>
                              <select id={sel} className="input w-full" value={value} onChange={e => override(stage, s.key, e.target.value)}>
                                <option value="__rule">{t(`${k}.useRule`)}</option>
                                {stage.flow?.generator === 'knockout' && <option value="__bye">{t('common.stageFlow.text.bye')}</option>}
                                {participants.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                              </select>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ol>
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}
