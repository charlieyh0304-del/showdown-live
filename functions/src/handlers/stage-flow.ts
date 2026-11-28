/**
 * 다단계 흐름 챗봇 도구 (M1a): 단계 정의, 시드 지정, 다음 단계 생성, 자리 수정, 흐름 조회.
 * 순수 로직은 lib/stage-flow-plan.ts와 shared/rules(progression·flowGenerate·flowTemplates)에 있다.
 * 여기서는 DB 읽기/쓰기만 한다.
 */
import { db } from "../db-helpers";
import { isTeamType, toList } from "../shared/rules/competitionRules";
import {
  checkOverride,
  createFlowContext,
  describeFlow,
  flowStagesOf,
  generatedOf,
  resolveFlowStage,
  slotKeyOf,
  stagesWithMatchesOf,
  validateFlow,
  type FlowStage,
} from "../shared/rules/progression";
import { destinationHasMatches } from "../shared/rules/flowGenerate";
import { flowPlacements } from "../shared/rules/finalRanking";
import { makeSeed } from "../shared/rules/rng";
import type { MatchLike } from "../shared/rules/standings";
import { applySeeds, flowErrors, mergeStages, normalizeFlowInput, templateStages, type SeedInput } from "../lib/stage-flow-plan";
import { generateReadyFlowStages } from "../lib/flow-advance";
import { createFlowStore } from "../flow-store";

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");

async function load(tid: string): Promise<{ tour: Data; matches: Array<MatchLike & { id: string }> } | null> {
  const t = await db.ref(`tournaments/${tid}`).once("value");
  if (!t.exists()) return null;
  const m = await db.ref(`matches/${tid}`).once("value");
  const all = (m.exists() ? m.val() : {}) as Record<string, Data>;
  return { tour: t.val() as Data, matches: Object.entries(all).map(([id, x]) => ({ id, ...x })) };
}

async function participants(tid: string, tour: Data): Promise<Array<{ id: string; name: string }>> {
  const path = isTeamType(tour.type) ? `teams/${tid}` : `tournamentPlayers/${tid}`;
  const snap = await db.ref(path).once("value");
  const val = (snap.exists() ? snap.val() : {}) as Record<string, Data>;
  return Object.entries(val).map(([id, p]) => ({ id: str(p.id) || id, name: str(p.name) || id }));
}

function stageStatus(tour: Data, matches: MatchLike[]) {
  const ctx = createFlowContext(tour, matches);
  return ctx.stages.filter(s => s.flow).map(s => {
    const res = resolveFlowStage(ctx, s.id);
    return {
      stageId: s.id, name: s.name, generator: s.flow!.generator, places: s.flow!.places ?? null,
      destinations: res.destinations.map(d => ({
        key: d.key, name: d.name, ready: d.ready,
        slots: d.slots.map(x => ({ slotKey: x.key, state: x.state.state, ...(x.state.state === "resolved" ? { participant: x.state.entrant.name, participantId: x.state.entrant.id } : {}), ...(x.override ? { override: true } : {}) })),
      })),
      blockingTies: res.blockingTies.map(t => ({ scope: t.scope, fromRank: t.fromRank, toRank: t.toRank, ids: t.ids })),
    };
  });
}

export async function getStageFlow(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const data = await load(tid);
  if (!data) return JSON.stringify({ error: "대회를 찾을 수 없습니다.", code: "not_found" });
  const stages = flowStagesOf(data.tour);
  return JSON.stringify({
    summary: describeFlow(stages),
    stages: stages.map(s => ({ id: s.id, name: s.name, type: s.type, groups: s.groups.map(g => ({ id: g.id, name: g.name })), flow: s.flow })),
    issues: validateFlow(stages),
    status: stageStatus(data.tour, data.matches),
    finalPlacements: flowPlacements(data.matches, data.tour).map(p => ({ place: p.place, name: p.name, joint: p.joint })),
  });
}

export async function defineStageFlow(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const data = await load(tid);
  if (!data) return JSON.stringify({ error: "대회를 찾을 수 없습니다.", code: "not_found" });
  const existing = flowStagesOf(data.tour);
  const idPrefix = `fs${Date.now().toString(36)}`;
  let stages: FlowStage[];
  if (str(input.template)) {
    const r = templateStages(data.tour, str(input.template), {
      idPrefix,
      perGroup: typeof input.perGroup === "number" ? input.perGroup : undefined,
      playoffRank: typeof input.playoffRank === "number" ? input.playoffRank : undefined,
      directBest: typeof input.directBest === "number" ? input.directBest : undefined,
    });
    if ("error" in r) return JSON.stringify({ error: r.error, code: "invalid_template" });
    stages = r.stages;
  } else {
    const r = normalizeFlowInput(input.stages, existing, idPrefix);
    if (r.errors.length > 0) return JSON.stringify({ error: r.errors.join("; "), code: "invalid_input" });
    stages = r.stages;
  }
  const errors = flowErrors(stages);
  if (errors.length > 0) return JSON.stringify({ error: `흐름 정의 오류: ${errors.join("; ")}`, code: "invalid_flow", issues: validateFlow(stages) });
  // 저장된 단계 기준: 새 목록(템플릿 포함)에서 빠진 단계도 경기가 있으면 거절된다
  const withMatches = stagesWithMatchesOf(existing, data.matches);
  const merged = mergeStages(data.tour.stages, stages, withMatches);
  if ("error" in merged) return JSON.stringify(merged);
  await db.ref(`tournaments/${tid}/stages`).set(merged.stages);
  return JSON.stringify({
    success: true,
    summary: describeFlow(stages),
    warnings: validateFlow(stages).filter(i => i.severity === "warning"),
    message: `단계 ${stages.length}개 저장\n${describeFlow(stages).join("\n")}`,
  });
}

export async function setStageSeeds(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const data = await load(tid);
  if (!data) return JSON.stringify({ error: "대회를 찾을 수 없습니다.", code: "not_found" });
  const stages = flowStagesOf(data.tour);
  const stage = stages.find(s => s.id === str(input.stageId) || s.name === str(input.stageId));
  if (!stage) return JSON.stringify({ error: "단계를 찾을 수 없습니다.", code: "unknown_stage" });
  const withMatches = stagesWithMatchesOf(stages, data.matches);
  if (withMatches.has(stage.id)) return JSON.stringify({ error: "이미 경기가 있는 단계입니다.", code: "stage_has_matches" });
  const people = await participants(tid, data.tour);
  const byName = new Map(people.map(p => [p.name, p.id]));
  const seeds: SeedInput[] = toList<Data>(input.seeds).filter(s => s && typeof s === "object").map(s => ({
    id: str(s.participantId) || byName.get(str(s.name)) || str(s.name),
    seed: typeof s.seed === "number" ? s.seed : 0,
    ...(typeof s.slot === "number" ? { slot: s.slot - 1 } : {}),
  }));
  const lotSeed = str(input.lotSeed) || str(data.tour.drawSeed) || makeSeed(Date.now(), Math.random());
  const r = applySeeds(stage, people, seeds, { mode: input.mode === "custom" ? "custom" : "standard", lotSeed, groupCount: typeof input.groupCount === "number" ? input.groupCount : undefined });
  if ("error" in r) return JSON.stringify({ error: r.error, code: "invalid_seeds" });
  const next = stages.map(s => (s.id === stage.id ? { ...s, flow: r.flow } : s));
  const errors = flowErrors(next);
  if (errors.length > 0) return JSON.stringify({ error: errors.join("; "), code: "invalid_flow" });
  const merged = mergeStages(data.tour.stages, next, withMatches);
  if ("error" in merged) return JSON.stringify(merged);
  const nameOf = new Map(people.map(p => [p.id, p.name]));
  const team = isTeamType(data.tour.type);
  await db.ref(`tournaments/${tid}`).update({
    stages: merged.stages,
    drawSeed: lotSeed,
    seeds: seeds.map(s => ({ position: s.seed, ...(team ? { teamId: s.id } : { playerId: s.id }), name: nameOf.get(s.id) || s.id, ...(typeof s.slot === "number" ? { slot: s.slot } : {}) })),
  });
  return JSON.stringify({ success: true, lotSeed, issues: r.issues, summary: describeFlow(next) });
}

export async function generateNextStage(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const resetMarkers: string[] = [];
  if (input.resetStaleMarkers === true) {
    // 생성 표시만 남고 경기가 없는 곳(생성 중 중단·경기 삭제)의 표시를 지운다
    const data = await load(tid);
    if (!data) return JSON.stringify({ error: "대회를 찾을 수 없습니다.", code: "not_found" });
    const gen = generatedOf(data.tour);
    const only = str(input.stageId);
    const updates: Record<string, null> = {};
    for (const stage of flowStagesOf(data.tour)) {
      if (only && stage.id !== only && stage.name !== only) continue;
      for (const destKey of Object.keys(gen[stage.id] ?? {})) {
        if (destinationHasMatches(stage, destKey, data.matches)) continue;
        updates[`tournaments/${tid}/flowGenerated/${stage.id}/${destKey}`] = null;
        resetMarkers.push(`${stage.id}/${destKey}`);
      }
    }
    if (resetMarkers.length > 0) await db.ref().update(updates);
  }
  const report = await generateReadyFlowStages(createFlowStore(tid), tid, Date.now(), { stageId: str(input.stageId) || undefined, respectOptOut: false });
  if (report.skipped === "not_flow") return JSON.stringify({ error: "다단계 흐름을 쓰지 않는 대회입니다. 기존 본선 생성(generate_finals)을 쓰세요.", code: "not_flow" });
  const data = await load(tid);
  const status = data ? stageStatus(data.tour, data.matches) : [];
  return JSON.stringify({
    success: report.generated.length > 0,
    generated: report.generated,
    ...(resetMarkers.length > 0 ? { resetMarkers } : {}),
    ...(report.skipped === "nothing_ready" ? { message: "지금 만들 수 있는 단계가 없습니다(앞 단계 미완료 또는 동률 결정 필요)." } : { message: report.generated.map(g => g.summary).join("\n") }),
    status,
  });
}

export async function overrideFlowSlot(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const data = await load(tid);
  if (!data) return JSON.stringify({ error: "대회를 찾을 수 없습니다.", code: "not_found" });
  const ctx = createFlowContext(data.tour, data.matches);
  const stage = ctx.stages.find(s => s.id === str(input.stageId) || s.name === str(input.stageId));
  if (!stage) return JSON.stringify({ error: "단계를 찾을 수 없습니다.", code: "unknown_stage" });
  let slotKey = str(input.slotKey);
  if (!slotKey) {
    const dest = stage.flow?.generator === "knockout" ? "ko" : `g:${stage.groups.find(g => g.id === str(input.groupId) || g.name === str(input.groupId))?.id ?? str(input.groupId)}`;
    slotKey = slotKeyOf(dest, Math.max(0, (typeof input.position === "number" ? input.position : 1) - 1));
  }
  const path = `tournaments/${tid}/flowOverrides/${stage.id}/${slotKey}`;
  if (input.reset === true) {
    await db.ref(path).remove();
    return JSON.stringify({ success: true, message: "자리를 규칙 결과로 되돌렸습니다." });
  }
  const people = await participants(tid, data.tour);
  const pid = str(input.participantId) || people.find(p => p.name === str(input.participantName))?.id || "";
  if (!pid && input.bye !== true) return JSON.stringify({ error: "participantId/participantName 또는 bye:true가 필요합니다.", code: "invalid_input" });
  const issue = checkOverride(ctx, stage.id, slotKey, pid, generatedOf(data.tour), k => destinationHasMatches(stage, k, data.matches));
  if (issue) return JSON.stringify({ error: `자리를 바꿀 수 없습니다: ${issue}`, code: issue });
  const name = people.find(p => p.id === pid)?.name || "";
  await db.ref(path).set({ id: pid, name, at: Date.now() });
  return JSON.stringify({ success: true, slotKey, participant: name || "부전승" });
}
