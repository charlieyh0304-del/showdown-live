/**
 * 챗봇 단계 흐름 도구의 순수 로직 (M1a): 입력 정규화, 템플릿, 기존 스테이지와 합치기, 시드 반영.
 * 검증은 화면과 같은 shared/rules/progression.ts validateFlow를 쓴다.
 */
import { isObject, toList } from "../shared/rules/competitionRules";
import {
  FLOW_ROLES,
  flowStagesOf,
  parseFlow,
  parseRef,
  seededDrawSlots,
  seededGroupDraw,
  validateFlow,
  type FlowStage,
  type SeedAssignment,
  type SourceRef,
  type StageFlow,
} from "../shared/rules/progression";
import { buildFlowTemplate, FLOW_TEMPLATE_IDS, type FlowTemplateId } from "../shared/rules/flowTemplates";

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** 단계 이름 또는 ID → ID */
function stageIdOf(v: unknown, stages: FlowStage[]): string {
  const s = str(v).trim();
  if (!s) return "";
  return stages.find(x => x.id === s)?.id ?? stages.find(x => x.name === s)?.id ?? s;
}

/** 조 이름 또는 ID → ID ("A조", "A", "group_A" 모두) */
function groupIdOf(v: unknown, stage: FlowStage | undefined): string {
  const s = str(v).trim();
  if (!stage) return s;
  const g = stage.groups.find(x => x.id === s || x.name === s || x.name === `${s}조` || x.id === `group_${s}`);
  return g ? g.id : s;
}

/** 챗봇 참조 입력 (관대하게: stage/group 이름, "BYE" 문자열) */
export function normalizeRefInput(v: unknown, stages: FlowStage[]): SourceRef | null {
  if (typeof v === "string") return /^(bye|부전승)$/i.test(v.trim()) ? { kind: "bye" } : null;
  if (!isObject(v)) return null;
  const stageId = stageIdOf(v.stageId ?? v.stage, stages);
  const stage = stages.find(s => s.id === stageId);
  const raw: Data = { ...v, stageId };
  if (v.kind === "rank") raw.groupId = groupIdOf(v.groupId ?? v.group, stage);
  if (v.kind === "bestOfRank" && Array.isArray(v.groupIds ?? v.groups)) raw.groupIds = toList<unknown>(v.groupIds ?? v.groups).map(g => groupIdOf(g, stage));
  if (v.kind === "entrant") raw.id = str(v.id ?? v.participantId);
  return parseRef(raw);
}

export interface FlowInputResult { stages: FlowStage[]; errors: string[] }

/**
 * 챗봇 단계 입력 → 흐름 단계. 기존 단계(이름/ID로 참조 가능)를 앞에 두고, 입력 순서대로 뒤에 붙인다.
 * 입력에 같은 ID가 있으면 그 단계를 바꾼다.
 */
export function normalizeFlowInput(raw: unknown, existing: FlowStage[], idPrefix: string): FlowInputResult {
  const errors: string[] = [];
  const list = toList<unknown>(raw).filter(isObject);
  // 먼저 ID와 이름을 정해 서로 참조할 수 있게 한다
  const heads = list.map((s, i) => ({ s, id: str(s.id) || stageIdOf(s.name, existing) || `${idPrefix}${i + 1}`, name: str(s.name) || `단계 ${i + 1}` }));
  const known: FlowStage[] = [...existing.filter(e => !heads.some(h => h.id === e.id))];
  for (const h of heads) {
    const isKo = h.s.generator === "knockout";
    const groups = isKo ? [] : toList<unknown>(h.s.groups).filter(isObject).map((g, gi) => ({ id: str(g.id) || `${h.id}g${gi + 1}`, name: str(g.name) || `${gi + 1}조`, memberIds: [] }));
    const prev = existing.find(e => e.id === h.id);
    known.push({ id: h.id, name: h.name, order: 0, type: prev?.type ?? "", groups: groups.length > 0 || isKo ? groups : prev?.groups ?? [], flow: null });
  }
  const out: FlowStage[] = [...existing.filter(e => !heads.some(h => h.id === e.id))];
  heads.forEach(({ s, id, name }) => {
    const generator = s.generator === "knockout" ? "knockout" : s.generator === "round_robin" ? "round_robin" : null;
    if (!generator) { errors.push(`${name}: generator는 round_robin 또는 knockout`); return; }
    const refs = (v: unknown, where: string): SourceRef[] => toList<unknown>(v).map((r, ri) => {
      const ref = normalizeRefInput(r, known);
      if (!ref) errors.push(`${name} ${where} ${ri + 1}번 참조를 읽을 수 없습니다`);
      return ref ?? { kind: "bye" as const };
    });
    const flowRaw: Data = { generator };
    if (FLOW_ROLES.includes(s.role as never)) flowRaw.role = s.role;
    if (generator === "round_robin" && s.groups !== undefined) {
      flowRaw.groups = toList<unknown>(s.groups).filter(isObject).map((g, gi) => ({
        id: str(g.id) || `${id}g${gi + 1}`, name: str(g.name) || `${gi + 1}조`, entrants: refs(g.entrants, `${str(g.name) || gi + 1}조`),
      }));
    }
    if (generator === "knockout") {
      flowRaw.slots = refs(s.slots, "자리");
      if (typeof s.rounds === "number") flowRaw.rounds = s.rounds;
      if (s.thirdPlace === true) flowRaw.thirdPlace = true;
    }
    if (isObject(s.places)) flowRaw.places = s.places;
    if (s.placesPolicy === "joint" || s.placesPolicy === "record") flowRaw.placesPolicy = s.placesPolicy;
    flowRaw.preset = "custom";
    const flow = parseFlow(flowRaw);
    const prev = existing.find(e => e.id === id);
    const stage = known.find(k => k.id === id)!;
    out.push({ ...stage, type: prev?.type ?? "", order: 0, flow });
  });
  return { stages: out.map((s, i) => ({ ...s, order: i })), errors };
}

/** 대회의 첫 예선(조 편성) 단계로 템플릿을 만든다 */
export function templateStages(tour: Data, templateId: string, opts: { idPrefix: string; perGroup?: number; playoffRank?: number; directBest?: number }): { stages: FlowStage[] } | { error: string } {
  if (!FLOW_TEMPLATE_IDS.includes(templateId as FlowTemplateId)) return { error: `template은 ${FLOW_TEMPLATE_IDS.join(", ")} 중 하나` };
  const all = flowStagesOf(tour);
  const qual = all.find(s => s.type === "qualifying") ?? all[0];
  if (!qual || qual.groups.length === 0) return { error: "조 편성이 있는 예선 단계가 먼저 필요합니다." };
  const groupSize = Math.max(...qual.groups.map(g => g.memberIds.length), 2);
  const stages = buildFlowTemplate(templateId as FlowTemplateId, {
    qualifying: { id: qual.id, name: qual.name, groups: qual.groups.map(g => ({ id: g.id, name: g.name })) },
    groupSize, idPrefix: opts.idPrefix, perGroup: opts.perGroup, playoffRank: opts.playoffRank, directBest: opts.directBest,
  });
  // 예선 단계는 기존 조 편성 그대로 (조 인원 정보 유지)
  return { stages: stages.map(s => (s.id === qual.id ? { ...s, groups: qual.groups, type: qual.type || "qualifying" } : s)) };
}

export { mergeFlowStages as mergeStages, type MergeResult } from "../shared/rules/flowTemplates";

export function flowErrors(stages: FlowStage[]): string[] {
  return validateFlow(stages).filter(i => i.severity === "error").map(i => `${i.stageId}${i.slotKey ? `/${i.slotKey}` : ""}: ${i.code}${i.params ? ` ${JSON.stringify(i.params)}` : ""}`);
}

export interface SeedInput { id: string; seed: number; slot?: number }

/** 시드 지정 → 단계 흐름 갱신 (토너먼트: 시드 추첨 자리, 조: 조 머리 + 추첨) */
export function applySeeds(
  stage: FlowStage,
  entrants: Array<{ id: string; name: string }>,
  seeds: SeedInput[],
  opts: { mode: "standard" | "custom"; lotSeed: string; groupCount?: number },
): { flow: StageFlow; issues: string[] } | { error: string } {
  const nameOf = new Map(entrants.map(e => [e.id, e.name]));
  const assigns: SeedAssignment[] = seeds.map(s => ({ id: s.id, name: nameOf.get(s.id) || s.id, seed: s.seed, ...(typeof s.slot === "number" ? { slot: s.slot } : {}) }));
  if (stage.flow?.generator === "knockout" || (!stage.flow && !opts.groupCount)) {
    const r = seededDrawSlots(entrants, assigns, { mode: opts.mode, lotSeed: opts.lotSeed });
    return { flow: { ...(stage.flow ?? { generator: "knockout" }), generator: "knockout", slots: r.slots, preset: "seeded" }, issues: r.issues.map(i => `${i.code}${i.id ? ` ${i.id}` : ""}`) };
  }
  const count = opts.groupCount ?? stage.flow?.groups?.length ?? 0;
  if (count < 1) return { error: "조 수(groupCount)가 필요합니다." };
  const drawn = seededGroupDraw(entrants, assigns, count, opts.lotSeed);
  const prevGroups = stage.flow?.groups ?? [];
  const groups = drawn.map((entrantsOf, i) => ({ id: prevGroups[i]?.id ?? `${stage.id}g${i + 1}`, name: prevGroups[i]?.name ?? `${String.fromCharCode(65 + i)}조`, entrants: entrantsOf }));
  return { flow: { ...(stage.flow ?? { generator: "round_robin" }), generator: "round_robin", groups, preset: "seeded" }, issues: [] };
}
