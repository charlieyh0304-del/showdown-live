/**
 * 부(division) 관리 도구 (M1d): add_division, update_division, remove_division, set_division_entries, list_divisions.
 * 관리자 대회 상세의 '부 관리'(DivisionManager.tsx)와 같은 순수 함수(shared/rules/divisions.ts plan*)를 쓴다.
 * 부가 없는 기존 대회에 부를 추가하면 지금 설정·참가자는 '기본 부'로 옮겨진다(planAddDivision, 지연 변환).
 */
import { db } from "../db-helpers";
import {
  conversionEntrantIds, divisionsOfParticipant, eligibilityIssues, findDivision, hasDivisionNodes, listDivisions, planAddDivision, planMoveDivision,
  planRemoveDivision, planSetEntries, planUpdateDivision, resolveDivisionArg, DIVISION_GENDERS, DIVISION_KINDS,
  type DivisionEligibility, type DivisionInput, type DivisionKind, type EligibilityIssue,
} from "../shared/rules/divisions";
import { divisionSummary } from "./reads";

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const fail = (error: string, code: string, extra: Data = {}) => JSON.stringify({ error, code, ...extra });

async function val<T = Data>(path: string): Promise<T | null> {
  const snap = await db.ref(path).once("value");
  return snap.exists() ? snap.val() as T : null;
}

function eligibilityInput(v: unknown): Partial<DivisionEligibility> | undefined {
  if (!v || typeof v !== "object") return undefined;
  const e = v as Data;
  const out: Partial<DivisionEligibility> = {};
  if (typeof e.gender === "string" && (DIVISION_GENDERS as readonly string[]).includes(e.gender)) out.gender = e.gender as DivisionEligibility["gender"];
  if (Array.isArray(e.classes)) out.classes = e.classes.map(String);
  if (typeof e.minAge === "number") out.minAge = e.minAge;
  if (typeof e.maxAge === "number") out.maxAge = e.maxAge;
  if (typeof e.note === "string") out.note = e.note;
  return out;
}

function kindInput(v: unknown): DivisionKind | undefined {
  return typeof v === "string" && (DIVISION_KINDS as readonly string[]).includes(v) ? v as DivisionKind : undefined;
}

/** 자격 문제를 쉬운 문장으로 */
export function eligibilityIssueText(i: EligibilityIssue): string {
  if (i.code === "gender") return `${i.name}: 성별(${i.actual === "male" ? "남" : "여"})이 부 자격(${i.expected === "male" ? "남자" : "여자"})과 다릅니다.`;
  if (i.code === "class") return `${i.name}: 등급 ${i.actual}이(가) 부 자격(${i.expected.join("·")})에 없습니다.`;
  return `${i.name}: 나이 ${i.age}세가 부 자격(${i.minAge || "제한 없음"}~${i.maxAge || "제한 없음"}세) 밖입니다.`;
}

async function entrantPool(tid: string, kind: DivisionKind): Promise<Array<{ id: string; name: string; gender?: unknown; class?: unknown; members?: Data[] }>> {
  const players = (await val<Record<string, Data>>(`tournamentPlayers/${tid}`)) ?? {};
  if (kind === "individual") return Object.entries(players).map(([id, p]) => ({ id, name: str(p.name) || id, gender: p.gender, class: p.class }));
  const teams = (await val<Record<string, Data>>(`teams/${tid}`)) ?? {};
  return Object.entries(teams).map(([id, tm]) => {
    const ids = [
      ...(Array.isArray(tm.memberIds) ? tm.memberIds.map(String) : []),
      ...(Array.isArray(tm.roster) ? (tm.roster as Data[]).map(r => str(r?.playerId)).filter(Boolean) : []),
    ];
    return { id, name: str(tm.name) || id, members: [...new Set(ids)].map(pid => ({ name: str(players[pid]?.name) || pid, gender: players[pid]?.gender, class: players[pid]?.class })) };
  });
}

export async function listDivisionsTool(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const t = await val(`tournaments/${tid}`);
  if (!t) return fail("대회를 찾을 수 없습니다.", "not_found");
  if (!hasDivisionNodes(t)) return JSON.stringify({ success: true, divisions: [], message: "부가 하나뿐인 대회입니다(기본 부). 부를 나누려면 add_division을 쓰세요." });
  return JSON.stringify({ success: true, divisions: divisionSummary(t) });
}

export async function addDivisionTool(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const t = await val(`tournaments/${tid}`);
  if (!t) return fail("대회를 찾을 수 없습니다.", "not_found");
  const converted = !hasDivisionNodes(t);
  // 단체 대회: 팀 + 아직 팀에 없는 선수(랜덤 팀 추첨 전 등)도 기본 부에 남긴다 (관리자 화면과 같은 함수)
  let current: string[] = [];
  if (converted) {
    const [players, teams] = await Promise.all([val<Record<string, Data>>(`tournamentPlayers/${tid}`), val<Record<string, Data>>(`teams/${tid}`)]);
    current = conversionEntrantIds(t.type, Object.keys(players ?? {}), Object.entries(teams ?? {}).map(([id, tm]) => ({ ...tm, id })));
  }
  const d: DivisionInput = {
    name: str(input.name),
    kind: kindInput(input.kind),
    eligibility: eligibilityInput(input.eligibility),
    ...(input.rules && typeof input.rules === "object" ? { rules: input.rules as DivisionInput["rules"] } : {}),
    ...(input.genderSubRanking === true ? { subRankings: { gender: true } } : {}),
  };
  const plan = planAddDivision(t, d, { now: Date.now(), currentEntrantIds: current, defaultName: str(input.defaultDivisionName) || undefined });
  if (!plan.ok) return fail(plan.error, plan.code);
  await db.ref(`tournaments/${tid}`).update({ ...plan.updates, updatedAt: Date.now() });
  return JSON.stringify({
    success: true, divisionId: plan.divisionId, converted,
    message: `부 '${d.name}'을(를) 추가했습니다.${converted ? " 지금까지의 설정·참가자는 '기본 부'로 옮겼습니다." : ""} 참가자는 set_division_entries, 형식은 define_stage_flow(divisionId)로 정하세요.`,
  });
}

export async function updateDivisionTool(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const t = await val(`tournaments/${tid}`);
  if (!t) return fail("대회를 찾을 수 없습니다.", "not_found");
  const did = str(input.divisionId);
  if (input.move === "up" || input.move === "down") {
    const plan = planMoveDivision(t, did, input.move === "up" ? -1 : 1);
    if (!plan.ok) return fail(plan.error, plan.code);
    if (Object.keys(plan.updates).length > 0) await db.ref(`tournaments/${tid}`).update({ ...plan.updates, updatedAt: Date.now() });
    return JSON.stringify({ success: true, order: listDivisions({ ...t, divisions: applyOrder(t, plan.updates) }).map(d => d.name) });
  }
  const matches = Object.values((await val<Record<string, Data>>(`matches/${tid}`)) ?? {});
  const plan = planUpdateDivision(t, did, {
    ...(input.name !== undefined ? { name: str(input.name) } : {}),
    ...(kindInput(input.kind) ? { kind: kindInput(input.kind) } : {}),
    ...(input.eligibility !== undefined ? { eligibility: eligibilityInput(input.eligibility) ?? {} } : {}),
    ...(typeof input.genderSubRanking === "boolean" ? { subRankings: { gender: input.genderSubRanking } } : {}),
  }, matches);
  if (!plan.ok) return fail(plan.error, plan.code);
  if (Object.keys(plan.updates).length === 0) return fail("바꿀 항목(name, kind, eligibility, genderSubRanking, move)이 없습니다.", "invalid_input");
  await db.ref(`tournaments/${tid}`).update({ ...plan.updates, updatedAt: Date.now() });
  return JSON.stringify({ success: true, message: "부 정보를 바꿨습니다." });
}

function applyOrder(t: Data, updates: Data): Record<string, Data> {
  const divs = { ...(t.divisions as Record<string, Data>) };
  for (const [k, v] of Object.entries(updates)) {
    const m = /^divisions\/([^/]+)\/order$/.exec(k);
    if (m && divs[m[1]]) divs[m[1]] = { ...divs[m[1]], order: v };
  }
  return divs;
}

export async function removeDivisionTool(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const t = await val(`tournaments/${tid}`);
  if (!t) return fail("대회를 찾을 수 없습니다.", "not_found");
  const matches = Object.values((await val<Record<string, Data>>(`matches/${tid}`)) ?? {});
  const plan = planRemoveDivision(t, str(input.divisionId), matches);
  if (!plan.ok) return fail(plan.error, plan.code);
  await db.ref(`tournaments/${tid}`).update({ ...plan.updates, updatedAt: Date.now() });
  return JSON.stringify({ success: true, message: `부 '${findDivision(t, input.divisionId)?.name ?? ""}'을(를) 지웠습니다. 선수 명부는 그대로입니다.` });
}

/**
 * 부 참가자 넣기·빼기. add/remove는 선수(팀) ID 또는 이름. 부 자격(성별·등급·나이)에 맞지 않으면 넣지 않고 경고를 돌려준다:
 * 사용자가 확인하면 allowIneligible:true로 다시 부른다(관리자 화면의 확인 창과 같다).
 */
export async function setDivisionEntriesTool(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const t = await val(`tournaments/${tid}`);
  if (!t) return fail("대회를 찾을 수 없습니다.", "not_found");
  const r = resolveDivisionArg(t, input.divisionId);
  if (!r.ok) return fail("부를 찾을 수 없습니다.", r.code, { divisions: r.divisions });
  const d = findDivision(t, r.divisionId);
  if (!d || d.implicit) return fail("부가 하나뿐인 대회입니다. 먼저 add_division으로 부를 만드세요.", "no_divisions");
  const pool = await entrantPool(tid, d.kind);
  const pick = (v: unknown) => {
    const out: string[] = [];
    const missing: string[] = [];
    for (const x of Array.isArray(v) ? v : []) {
      const k = str(x);
      if (!k) continue;
      const hit = pool.find(p => p.id === k) ?? pool.find(p => p.name === k);
      if (hit) out.push(hit.id); else missing.push(k);
    }
    return { out, missing };
  };
  const add = pick(input.add);
  const remove = pick(input.remove);
  if (add.missing.length || remove.missing.length) {
    return fail(`${d.kind === "team" ? "팀" : "선수"}를 찾을 수 없습니다: ${[...add.missing, ...remove.missing].join(", ")}`, "participant_not_found");
  }
  const year = Number(String(t.date ?? "").slice(0, 4)) || new Date().getFullYear();
  const issues = pool.filter(p => add.out.includes(p.id)).flatMap(p => eligibilityIssues(d.eligibility, p.members ?? [p], year));
  if (issues.length > 0 && input.allowIneligible !== true) {
    return JSON.stringify({
      needsDecision: true, code: "eligibility",
      warnings: issues.map(eligibilityIssueText),
      instruction: "아직 넣지 않았습니다. 경고를 사용자에게 보여 주고, 그래도 넣으라고 하면 같은 인자에 allowIneligible:true를 더해 다시 부르세요.",
    });
  }
  const plan = planSetEntries(t, d.id, add.out, remove.out);
  if (!plan.ok) return fail(plan.error, plan.code);
  await db.ref(`tournaments/${tid}`).update({ ...plan.updates, updatedAt: Date.now() });
  const teams = d.kind === "team" ? [] : Object.entries((await val<Record<string, Data>>(`teams/${tid}`)) ?? {}).map(([id, tm]) => ({ ...tm, id }));
  const fresh = (await val(`tournaments/${tid}`)) ?? t;
  const multi = add.out.map(id => ({ id, divisions: divisionsOfParticipant(fresh, id, teams).map(x => x.name) })).filter(x => x.divisions.length > 1);
  const nameOf = (id: string) => pool.find(p => p.id === id)?.name ?? id;
  return JSON.stringify({
    success: true,
    message: `${d.name}: ${add.out.length ? `${add.out.map(nameOf).join(", ")} 넣음` : ""}${add.out.length && remove.out.length ? ", " : ""}${remove.out.length ? `${remove.out.map(nameOf).join(", ")} 뺌` : ""}`,
    ...(issues.length ? { warnings: issues.map(eligibilityIssueText) } : {}),
    ...(multi.length ? { multiDivision: multi.map(x => `${nameOf(x.id)}: ${x.divisions.join(", ")}`) } : {}),
  });
}
