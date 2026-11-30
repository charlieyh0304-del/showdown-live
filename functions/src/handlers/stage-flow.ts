/**
 * 다단계 흐름 챗봇 도구 (M1a): 단계 정의, 시드 지정, 다음 단계 생성, 자리 수정, 흐름 조회.
 * 순수 로직은 lib/stage-flow-plan.ts와 shared/rules(progression·flowGenerate·flowTemplates)에 있다.
 * 여기서는 DB 읽기/쓰기만 한다.
 */
import { db } from "../db-helpers";
import { isObject, isTeamType, toList } from "../shared/rules/competitionRules";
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
import { dnpMatchUpdates } from "../shared/rules/dnp";
import { finalRankingFor, genderAwards, placeOverridesOf, qualifyingOrderFrom } from "../shared/rules/finalRanking";
import { resolveCompetitionRules } from "../shared/rules/competitionRules";
import { resultContextFor } from "../shared/rules/standings";
import { drawGroups, evenGroupSizes, parseGroupPosition, parseRankingList, toStoredGroups } from "../shared/rules/flowDraw";
import { makeSeed } from "../shared/rules/rng";
import type { MatchLike } from "../shared/rules/standings";
import { applySeeds, flowErrors, mergeStages, normalizeFlowInput, quickStages, templateStages, type SeedInput } from "../lib/stage-flow-plan";
import { generateReadyFlowStages } from "../lib/flow-advance";
import { createFlowStore } from "../flow-store";
import { divisionScope, type DivisionScope } from "../lib/division-scope";
import { stageIdConflict } from "../shared/rules/divisions";

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * 대회와 경기 읽기. 부(M1d)가 있는 대회는 input.divisionId의 부 보기(그 부의 단계·규칙)와 그 부의 경기만 돌려준다
 * (챗봇 관문이 divisionId를 채운다, chatbot-divisions.ts). 쓰기는 scope.rel/rulesRel/update 경로로.
 */
async function load(tid: string, divisionId?: unknown): Promise<{ tour: Data; matches: Array<MatchLike & { id: string }>; scope: DivisionScope } | null> {
  const t = await db.ref(`tournaments/${tid}`).once("value");
  if (!t.exists()) return null;
  const m = await db.ref(`matches/${tid}`).once("value");
  const all = (m.exists() ? m.val() : {}) as Record<string, Data>;
  const scope = divisionScope(t.val() as Data, divisionId);
  const list: Array<MatchLike & { id: string }> = Object.entries(all).map(([id, x]) => ({ id, ...x }));
  return { tour: scope.tour, matches: scope.matchesOf(list), scope };
}

async function participants(tid: string, tour: Data, scope?: DivisionScope): Promise<Array<{ id: string; name: string; affiliation?: string; gender?: string }>> {
  const path = isTeamType(tour.type) ? `teams/${tid}` : `tournamentPlayers/${tid}`;
  const snap = await db.ref(path).once("value");
  const val = (snap.exists() ? snap.val() : {}) as Record<string, Data>;
  const people = Object.entries(val).map(([id, p]) => ({
    id: str(p.id) || id, name: str(p.name) || id,
    ...(str(p.club) || str(p.region) ? { affiliation: str(p.club) || str(p.region) } : {}),
    ...(str(p.gender) ? { gender: str(p.gender) } : {}),
  }));
  return scope ? scope.entrantsOf(people) : people;
}

/** 흐름 변경 기록 (tournaments/{tid}/flowAudit): 자리 수정·순위 이동·불참·결과 뒤 매핑 수정 */
async function audit(tid: string, entry: Data): Promise<void> {
  await db.ref(`tournaments/${tid}/flowAudit`).push({ ...entry, at: Date.now(), by: "chatbot" });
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
  const data = await load(tid, input.divisionId);
  if (!data) return JSON.stringify({ error: "대회를 찾을 수 없습니다.", code: "not_found" });
  const stages = flowStagesOf(data.tour);
  const fr = resolveCompetitionRules(data.tour).finalRanking;
  const view = finalRankingFor(data.matches, data.tour);
  let awards: unknown;
  if (isObject(input.genderAwards)) {
    // 혼성 부 성별 시상: 성별마다 최고 순위 + 나머지 통합
    const people = await participants(tid, data.tour, data.scope);
    const genderOf = new Map(people.map(p => [p.id, p.gender ?? ""]));
    const ga = input.genderAwards as Data;
    const genders = [...new Set(people.map(p => p.gender).filter((g): g is string => !!g))];
    awards = genderAwards(view.placements, id => genderOf.get(id), genders, {
      separateTop: typeof ga.separateTop === "number" ? ga.separateTop : 1, combined: typeof ga.combined === "number" ? ga.combined : 2,
    }, qualifyingOrderFrom(data.matches, resultContextFor(data.tour)), new Map(people.map(p => [p.id, p.name])));
  }
  return JSON.stringify({
    ...(data.scope.multi ? { divisionId: data.scope.did, divisionName: str((data.scope.raw.divisions as Record<string, Data>)[data.scope.did]?.name) } : {}),
    summary: describeFlow(stages, undefined, undefined, { rankingUpTo: fr.rankingUpTo, outOfRange: fr.outOfRange }),
    rankingUpTo: fr.rankingUpTo, outOfRange: fr.outOfRange,
    unranked: view.unranked.map(u => ({ name: u.name, reason: u.reason, reachedStage: u.reached.stageName ?? "", reachedRound: u.reached.round })),
    placeOverrides: placeOverridesOf(data.tour),
    ...(awards ? { genderAwards: awards } : {}),
    stages: stages.map(s => ({ id: s.id, name: s.name, type: s.type, groups: s.groups.map(g => ({ id: g.id, name: g.name })), flow: s.flow })),
    issues: validateFlow(stages),
    status: stageStatus(data.tour, data.matches),
    finalPlacements: view.placements.map(p => ({ place: p.place, name: p.name, joint: p.joint, ...(p.unresolved ? { unresolved: true } : {}), basis: p.basis })),
  });
}

export async function defineStageFlow(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const data = await load(tid, input.divisionId);
  if (!data) return JSON.stringify({ error: "대회를 찾을 수 없습니다.", code: "not_found" });
  const existing = flowStagesOf(data.tour);
  const idPrefix = `fs${Date.now().toString(36)}`;
  let stages: FlowStage[];
  if (str(input.template) === "quick") {
    const r = quickStages(data.tour, input, idPrefix);
    if ("error" in r) return JSON.stringify({ error: r.error, code: "invalid_template" });
    stages = r.stages;
  } else if (str(input.template)) {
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
  // 단계 ID는 대회 전체에서 하나뿐이어야 한다 (다른 부의 단계와 겹치면 경기가 섞인다)
  const clash = data.scope.multi ? stageIdConflict(data.scope.raw, data.scope.did, merged.stages) : null;
  if (clash) return JSON.stringify({ error: `단계 ID ${clash}가 다른 부의 단계와 겹칩니다. 다른 ID를 쓰세요.`, code: "stage_id_conflict" });
  await db.ref(`tournaments/${tid}/${data.scope.rel("stages")}`).set(merged.stages);
  // 조건부 추첨(포트) 단계는 추첨 seed가 있어야 대진이 정해진다: 단계·대회 어디에도 없으면 지금 만들어 저장한다
  const needsSeed = stages.some(st => (st.flow?.slots ?? []).some(r => r.kind === "draw") && !st.flow?.draw?.seed);
  if (needsSeed && !str(data.tour.drawSeed)) await db.ref(`tournaments/${tid}/${data.scope.rel("drawSeed")}`).set(makeSeed(Date.now(), Math.random()));
  // 순위 산출 범위·범위 밖 처리 (대회 규칙)
  const frUpdate: Data = {};
  if (typeof input.rankingUpTo === "number" && input.rankingUpTo >= 0) frUpdate.rankingUpTo = Math.floor(input.rankingUpTo);
  if (input.outOfRange === "unranked" || input.outOfRange === "joint_round" || input.outOfRange === "record") frUpdate.outOfRange = input.outOfRange;
  if (Object.keys(frUpdate).length > 0) await db.ref(`tournaments/${tid}/${data.scope.rulesRel("finalRanking")}`).update(frUpdate);
  // 경기가 이미 있는 단계를 고쳤으면(결과 뒤 순위 매핑 수정) 기록을 남긴다
  const touched = stages.filter(st => withMatches.has(st.id)).map(st => st.id);
  if (touched.length > 0) await audit(tid, { kind: "flow_edit_after_results", stageIds: touched });
  return JSON.stringify({
    success: true,
    summary: describeFlow(stages),
    warnings: validateFlow(stages).filter(i => i.severity === "warning"),
    message: `단계 ${stages.length}개 저장\n${describeFlow(stages).join("\n")}`,
  });
}

export async function setStageSeeds(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const data = await load(tid, input.divisionId);
  if (!data) return JSON.stringify({ error: "대회를 찾을 수 없습니다.", code: "not_found" });
  const stages = flowStagesOf(data.tour);
  const stage = stages.find(s => s.id === str(input.stageId) || s.name === str(input.stageId));
  if (!stage) return JSON.stringify({ error: "단계를 찾을 수 없습니다.", code: "unknown_stage" });
  const withMatches = stagesWithMatchesOf(stages, data.matches);
  if (withMatches.has(stage.id)) return JSON.stringify({ error: "이미 경기가 있는 단계입니다.", code: "stage_has_matches" });
  const people = await participants(tid, data.tour, data.scope);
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
  await db.ref(`tournaments/${tid}`).update(data.scope.update({
    stages: merged.stages,
    drawSeed: lotSeed,
    seeds: seeds.map(s => ({ position: s.seed, ...(team ? { teamId: s.id } : { playerId: s.id }), name: nameOf.get(s.id) || s.id, ...(typeof s.slot === "number" ? { slot: s.slot } : {}) })),
  }));
  return JSON.stringify({ success: true, lotSeed, issues: r.issues, summary: describeFlow(next) });
}

export async function generateNextStage(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const resetMarkers: string[] = [];
  if (input.resetStaleMarkers === true) {
    // 생성 표시만 남고 경기가 없는 곳(생성 중 중단·경기 삭제)의 표시를 지운다
    const data = await load(tid, input.divisionId);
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
  const report = await generateReadyFlowStages(createFlowStore(tid), tid, Date.now(), { stageId: str(input.stageId) || undefined, divisionId: str(input.divisionId) || undefined, respectOptOut: false });
  if (report.skipped === "not_flow") return JSON.stringify({ error: "다단계 흐름을 쓰지 않는 대회입니다. 기존 본선 생성(generate_finals)을 쓰세요.", code: "not_flow" });
  const data = await load(tid, input.divisionId);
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
  const data = await load(tid, input.divisionId);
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
    await audit(tid, { kind: "slot_reset", stageId: stage.id, slotKey });
    return JSON.stringify({ success: true, message: "자리를 규칙 결과로 되돌렸습니다." });
  }
  const people = await participants(tid, data.tour, data.scope);
  const pid = str(input.participantId) || people.find(p => p.name === str(input.participantName))?.id || "";
  if (!pid && input.bye !== true) return JSON.stringify({ error: "participantId/participantName 또는 bye:true가 필요합니다.", code: "invalid_input" });
  const issue = checkOverride(ctx, stage.id, slotKey, pid, generatedOf(data.tour), k => destinationHasMatches(stage, k, data.matches));
  if (issue) return JSON.stringify({ error: `자리를 바꿀 수 없습니다: ${issue}`, code: issue });
  const name = people.find(p => p.id === pid)?.name || "";
  await db.ref(path).set({ id: pid, name, at: Date.now() });
  await audit(tid, { kind: "slot_override", stageId: stage.id, slotKey, participantId: pid, participantName: name });
  return JSON.stringify({ success: true, slotKey, participant: name || "부전승" });
}

/** 예선 조 편성 추첨 (제약: 고정 자리, 순위표 스네이크, 같은 소속 분리) */
export async function drawGroupsTool(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const data = await load(tid, input.divisionId);
  if (!data) return JSON.stringify({ error: "대회를 찾을 수 없습니다.", code: "not_found" });
  const rawStages = toList<Data>(data.tour.stages).filter(x => x && typeof x === "object");
  const qi = rawStages.findIndex(x => x.type === "qualifying");
  if (qi < 0) return JSON.stringify({ error: "예선(조별) 단계가 없습니다.", code: "no_qualifying" });
  const qual = rawStages[qi];
  const withMatches = stagesWithMatchesOf(flowStagesOf(data.tour), data.matches);
  if (withMatches.has(str(qual.id))) return JSON.stringify({ error: "예선 경기가 이미 있어 조 편성을 바꾸지 않습니다.", code: "stage_has_matches" });
  const people = await participants(tid, data.tour, data.scope);
  const idOf = (v: unknown) => { const x = str(v); return people.find(p => p.id === x)?.id ?? people.find(p => p.name === x)?.id ?? ""; };
  let ranking: string[] = toList<unknown>(input.ranking).map(idOf).filter(Boolean);
  let affiliations: Record<string, string> = {};
  let unknown: string[] = [];
  if (str(input.rankingText)) {
    const parsed = parseRankingList(str(input.rankingText), people);
    ranking = parsed.order;
    affiliations = parsed.affiliations;
    unknown = parsed.unknown;
  }
  const sizes = Array.isArray(input.groupSizes) ? toList<unknown>(input.groupSizes).map(n => Math.max(0, Math.floor(Number(n) || 0)))
    : evenGroupSizes(people.length, typeof input.groupCount === "number" ? input.groupCount : 2);
  const fixed = toList<Data>(input.fixed).filter(f => f && typeof f === "object").map(f => {
    const gp = parseGroupPosition(`${str(f.group)}${typeof f.position === "number" ? f.position : 1}`);
    return gp ? { id: idOf(f.participantId) || idOf(f.name), ...gp } : null;
  }).filter((f): f is { id: string; group: number; position: number } => !!f && !!f.id);
  const lotSeed = str(input.lotSeed) || str(data.tour.drawSeed) || makeSeed(Date.now(), Math.random());
  const result = drawGroups({
    entrants: people.map(p => ({ id: p.id, name: p.name, affiliation: affiliations[p.id] || p.affiliation })),
    groupSizes: sizes, fixed, ranking, ...(typeof input.seedCount === "number" ? { seedCount: input.seedCount } : {}),
    avoidSameAffiliation: input.avoidSameAffiliation === true, lotSeed,
  });
  const groups = toStoredGroups(result, str(qual.id), isTeamType(data.tour.type));
  const next = rawStages.map((x, i) => (i === qi ? { ...x, groups } : x));
  await db.ref(`tournaments/${tid}`).update(data.scope.update({ stages: next, drawSeed: lotSeed }));
  await audit(tid, { kind: "group_draw", lotSeed, fixed: fixed.length, ranking: ranking.length, avoidSameAffiliation: input.avoidSameAffiliation === true });
  const nameOf = new Map(people.map(p => [p.id, p.name]));
  return JSON.stringify({
    success: true, lotSeed, issues: result.issues, unknownNames: unknown,
    groups: groups.map(g => ({ name: g.name, members: [...g.playerIds, ...g.teamIds].map(id => nameOf.get(id) || id) })),
  });
}

/** 관리자 순위 이동 / 불참(DNP) */
export async function setFinalPlace(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const data = await load(tid, input.divisionId);
  if (!data) return JSON.stringify({ error: "대회를 찾을 수 없습니다.", code: "not_found" });
  const people = await participants(tid, data.tour, data.scope);
  const pid = str(input.participantId) || people.find(p => p.name === str(input.participantName))?.id || "";
  if (!pid) return JSON.stringify({ error: "participantId 또는 participantName이 필요합니다.", code: "invalid_input" });
  const note = str(input.note);
  let dnpMatches = 0;
  if (typeof input.dnp === "boolean") {
    await db.ref(`tournaments/${tid}/${data.scope.rel(`dnp/${pid}`)}`).set(input.dnp ? true : null);
    await audit(tid, { kind: input.dnp ? "dnp_set" : "dnp_clear", participantId: pid, ...(note ? { note } : {}) });
    // 남은 경기 (M1c): 대회 규칙(rules.dnp.groupPolicy)대로 부전패 또는 조 경기 무효. 풀면 이 처리로 기록한 경기만 되돌린다.
    const ups = dnpMatchUpdates(data.tour, data.matches, pid, input.dnp);
    if (ups.length > 0) {
      const now = Date.now();
      const bulk: Record<string, unknown> = {};
      for (const u of ups) {
        for (const [k, v] of Object.entries({ ...u.data, updatedAt: now })) bulk[`matches/${tid}/${u.matchId}/${k}`] = v;
      }
      await db.ref().update(bulk);
      dnpMatches = ups.length;
    }
  }
  if (input.reset === true) {
    await db.ref(`tournaments/${tid}/${data.scope.rel(`placeOverrides/${pid}`)}`).remove();
    await audit(tid, { kind: "place_reset", participantId: pid, ...(note ? { note } : {}) });
  } else if (typeof input.place === "number" && input.place >= 1) {
    await db.ref(`tournaments/${tid}/${data.scope.rel(`placeOverrides/${pid}`)}`).set({ place: Math.floor(input.place), at: Date.now(), ...(note ? { note } : {}) });
    await audit(tid, { kind: "place_override", participantId: pid, place: Math.floor(input.place), ...(note ? { note } : {}) });
  }
  const fresh = await load(tid, input.divisionId);
  const view = fresh ? finalRankingFor(fresh.matches, fresh.tour) : { placements: [], unranked: [] };
  return JSON.stringify({ success: true, ...(dnpMatches ? { dnpMatchesUpdated: dnpMatches } : {}), finalPlacements: view.placements.map(p => ({ place: p.place, name: p.name, joint: p.joint, basis: p.basis })), unranked: view.unranked.map(u => ({ name: u.name, reason: u.reason })) });
}
