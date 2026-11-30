/**
 * 관리자 화면 동작의 챗봇 도구 (M0i: 챗봇 동등성).
 *
 * 화면과 같은 순수 함수(shared/rules/adminOps, shared/rules/teamDraw)로 쓰기 내용을 만든다. 결과를 바꾸는 쓰기는
 * 경기 노드에만 쓰고, 다음 경기 진출·충돌 기록은 서버 진출 트리거(triggers/advance-on-match-result.ts →
 * lib/advancement.ts)가 관리자 화면에서 쓸 때와 똑같이 처리한다.
 * 미리보기·확인(confirmToken)과 감사 기록은 chatbot-dispatch.ts가 맡는다(여기서는 실제 쓰기만).
 */
import { db } from "../db-helpers";
import {
  bracketSlotUpdate, conflictApplyUpdate, conflictRoster, manualScheduleIssues, manualScheduleWrite, moveGroupMember,
  tieDecisionRecord,
} from "../shared/rules/adminOps";
import { isObject, isTeamType, tiebreakDecisionKey, toList } from "../shared/rules/competitionRules";
import { isByeMatch } from "../shared/rules/walkover";
import { drawTeams, genderShortage } from "../shared/rules/teamDraw";
import { makeSeed } from "../shared/rules/rng";
import { walkoverSetsForTournament } from "../lib/advancement";
import { matchLabel, setsText, winnerName } from "../lib/admin-preview";
import { durationOf, planMatchOutcome, planMatchResult, rescheduleTarget, scheduleIssueText } from "../lib/admin-plan";
import { divisionScope } from "../lib/division-scope";
import { planSetEntries } from "../shared/rules/divisions";
import { teamMemberMap } from "../shared/rules/scheduling";
import { filterRegistry, registryScopeOf } from "../shared/rules/testMode";

export { durationOf, planMatchOutcome, planMatchResult, rescheduleTarget, scheduleIssueText };

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const fail = (error: string, code: string, extra: Data = {}) => JSON.stringify({ error, code, ...extra });
const EMPTY_SET = { player1Score: 0, player2Score: 0, player1Faults: 0, player2Faults: 0, player1Violations: 0, player2Violations: 0, winnerId: null };

async function val<T = Data>(path: string): Promise<T | null> {
  const snap = await db.ref(path).once("value");
  return snap.exists() ? snap.val() as T : null;
}


interface Who { id: string; name: string; kind: "player" | "team" }

/** 대회 참가자 (선수 + 팀) */
async function participantsOf(tid: string): Promise<Who[]> {
  const [players, teams] = await Promise.all([val<Record<string, Data>>(`tournamentPlayers/${tid}`), val<Record<string, Data>>(`teams/${tid}`)]);
  return [
    ...Object.entries(players ?? {}).map(([id, p]) => ({ id, name: str(p?.name) || id, kind: "player" as const })),
    ...Object.entries(teams ?? {}).map(([id, tm]) => ({ id: str(tm?.id) || id, name: str(tm?.name) || id, kind: "team" as const })),
  ];
}

/** ID 또는 이름으로 한 명을 찾는다. 같은 이름이 여럿이면 ambiguous. */
type WhoError = { error: string; code: string; candidates?: string[] };
function findWho(people: Who[], id: unknown, name: unknown): Who | WhoError {
  const i = str(id);
  if (i) {
    const hit = people.find(p => p.id === i);
    return hit ?? { error: `참가자 ${i}를 찾을 수 없습니다.`, code: "participant_not_found" };
  }
  const n = str(name);
  const hits = people.filter(p => p.name === n);
  if (!n || hits.length === 0) return { error: `참가자 ${n || "(이름 없음)"}를 찾을 수 없습니다.`, code: "participant_not_found" };
  if (hits.length > 1) return { error: `같은 이름이 ${hits.length}명입니다. participantId로 다시 요청하세요.`, code: "ambiguous", candidates: hits.map(h => h.id) };
  return hits[0];
}


// ===== 결과 입력·정정 =====


export async function recordMatchResult(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const mid = str(input.matchId);
  const [m, tour] = await Promise.all([val(`matches/${tid}/${mid}`), val(`tournaments/${tid}`)]);
  if (!m) return fail("경기를 찾을 수 없습니다.", "not_found");
  const plan = planMatchResult(m, tour, input);
  if ("error" in plan) return fail(plan.error, plan.code);
  const prev = winnerName(m);
  await db.ref(`matches/${tid}/${mid}`).update(plan.updates);
  const after = { ...m, ...plan.updates };
  return JSON.stringify({
    success: true,
    message: `${matchLabel(m)} 결과 ${m.status === "completed" ? "정정" : "입력"}: ${setsText(plan.updates.sets)}, 승자 ${winnerName(after)}${m.status === "completed" ? ` (이전 승자 ${prev})` : ""}. 다음 경기 진출은 서버가 자동으로 다시 계산합니다.`,
  });
}


export async function recordMatchOutcome(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const mid = str(input.matchId);
  const [m, tour] = await Promise.all([val(`matches/${tid}/${mid}`), val(`tournaments/${tid}`)]);
  if (!m) return fail("경기를 찾을 수 없습니다.", "not_found");
  const plan = planMatchOutcome(m, tour, input);
  if ("error" in plan) return fail(plan.error, plan.code);
  await db.ref(`matches/${tid}/${mid}`).update(plan.updates);
  const after = { ...m, ...plan.updates };
  return JSON.stringify({ success: true, message: `${matchLabel(m)}: ${str(input.kind)} 기록, 승자 ${winnerName(after)}, 세트 ${setsText(after.sets)}. 다음 경기 진출은 서버가 자동으로 다시 계산합니다.` });
}

// ===== 진출 충돌 =====

export async function listAdvancementConflicts(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const [conf, matches] = await Promise.all([val<Record<string, Record<string, Data>>>(`advancementConflicts/${tid}`), val<Record<string, Data>>(`matches/${tid}`)]);
  const list = Object.values(conf ?? {}).flatMap(sides => Object.values(sides ?? {})).filter(isObject).map(c => ({
    downstreamMatchId: str(c.downstreamMatchId), side: c.side, match: matchLabel(matches?.[str(c.downstreamMatchId)]),
    source: matchLabel(matches?.[str(c.sourceMatchId)]), reason: c.reason === "manual_override" ? "관리자가 직접 바꾼 자리" : "이미 시작·완료된 경기",
    currentName: str(c.currentName) || "빈 자리", expectedName: str(c.expectedName) || "빈 자리",
  }));
  return JSON.stringify({ success: true, count: list.length, conflicts: list });
}

/** 진출 충돌 처리: apply = 와야 할 참가자로 바꾸기(대기 경기만), keep = 지금 값 유지(기록만 지움) */
export async function resolveAdvancementConflict(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const did = str(input.downstreamMatchId);
  const side = Number(input.side) === 2 ? 2 : Number(input.side) === 1 ? 1 : 0;
  if (!did || !side) return fail("downstreamMatchId와 side(1 또는 2)가 필요합니다.", "invalid_input");
  const action = str(input.action);
  if (action !== "apply" && action !== "keep") return fail("action은 apply(반영) 또는 keep(유지)입니다.", "invalid_input");
  const c = await val(`advancementConflicts/${tid}/${did}/player${side}`);
  if (!c) return fail("그 자리의 진출 충돌 기록이 없습니다.", "not_found");
  if (action === "apply") {
    const [m, src, teams] = await Promise.all([val(`matches/${tid}/${did}`), val(`matches/${tid}/${str(c.sourceMatchId)}`), val<Record<string, Data>>(`teams/${tid}`)]);
    if (!m) return fail("하위 경기를 찾을 수 없습니다.", "not_found");
    const conflict = { downstreamMatchId: did, side: side as 1 | 2, sourceMatchId: str(c.sourceMatchId), outcome: str(c.outcome), expectedId: str(c.expectedId), expectedName: str(c.expectedName) };
    const roster = conflictRoster(conflict, src, Object.entries(teams ?? {}).map(([id, tm]) => ({ ...tm, id: str(tm.id) || id })));
    const plan = conflictApplyUpdate(conflict, m, roster, "미정");
    if ("error" in plan) return fail(plan.error, plan.code);
    await db.ref(`matches/${tid}/${did}`).update({ ...plan.updates, updatedAt: Date.now() });
  }
  await db.ref(`advancementConflicts/${tid}/${did}/player${side}`).remove();
  return JSON.stringify({ success: true, message: action === "apply" ? `${str(c.expectedName) || "빈 자리"}(으)로 바꿨습니다.` : `지금 값(${str(c.currentName) || "빈 자리"})을 유지하고 충돌 기록을 지웠습니다.` });
}

// ===== 동률 결정 =====

/** 관리자 동률 결정 기록/지우기 (관리자 동률 패널 = decide_tie). scope·ids는 get_stage_flow/generate_finals가 알려 준 동률 */
export async function decideTie(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const tour = await val(`tournaments/${tid}`);
  if (!tour) return fail("대회를 찾을 수 없습니다.", "not_found");
  const scope = str(input.scope);
  const ids = toList<unknown>(input.ids).map(str).filter(Boolean);
  if (!scope || ids.length < 2) return fail("scope와 동률인 참가자 ids(2명 이상)가 필요합니다.", "invalid_input");
  // 부(M1d): 동률 결정은 그 부의 규칙 층에 둔다 (같은 범위 이름이 부마다 따로)
  const ds = divisionScope(tour, input.divisionId);
  if (input.clear === true) {
    const key = tiebreakDecisionKey(scope, ids);
    // 부가 있으면 부 층의 결정과 함께, 대회 층에 남은 같은 결정(변환 전 기록)도 지운다 (대회 층은 모든 부에 적용된다)
    const clear: Data = { [ds.rel(`rules/tiebreakDecisions/${key}`)]: null };
    if (ds.multi) clear[`rules/tiebreakDecisions/${key}`] = null;
    await db.ref(`tournaments/${tid}`).update(clear);
    return JSON.stringify({ success: true, message: "동률 결정을 지웠습니다. 순위는 동률 규칙으로 다시 계산됩니다." });
  }
  const people = ds.entrantsOf(await participantsOf(tid));
  const order = toList<unknown>(input.order).map(v => {
    const s = str(v);
    return ids.includes(s) ? s : people.find(p => p.name === s && ids.includes(p.id))?.id ?? s;
  });
  const rec = tieDecisionRecord({ ids, scope }, order, Date.now(), "chatbot", str(input.note) || null);
  if ("error" in rec) return fail(rec.error, rec.code);
  await db.ref(`tournaments/${tid}/${ds.rel(`rules/tiebreakDecisions/${rec.key}`)}`).set(rec.value);
  const nameOf = (id: string) => people.find(p => p.id === id)?.name || id;
  return JSON.stringify({ success: true, message: `동률 순서를 정했습니다: ${order.map((id, i) => `${i + 1}. ${nameOf(id)}`).join(", ")}` });
}

// ===== 대진 자리 (기존 본선) =====

/** 본선 대진 자리 하나 바꾸기 (관리자 본선 배치 = set_bracket_slot). BYE 경기에 넣으면 바로 부전승 완료. */
export async function setBracketSlot(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const mid = str(input.matchId);
  const slot = str(input.slot) === "player2" ? "player2" : str(input.slot) === "player1" ? "player1" : "";
  if (!slot) return fail("slot은 player1 또는 player2입니다.", "invalid_input");
  const [m, tour] = await Promise.all([val(`matches/${tid}/${mid}`), val(`tournaments/${tid}`)]);
  if (!m) return fail("경기를 찾을 수 없습니다.", "not_found");
  if (m.status === "in_progress") return fail("진행 중인 경기의 자리는 바꿀 수 없습니다.", "in_progress");
  let id = "";
  let name = "";
  if (input.clear !== true) {
    const who = findWho(await participantsOf(tid), input.participantId, input.participantName);
    if ("error" in who) return JSON.stringify(who);
    id = who.id;
    name = who.name;
  }
  const isTeam = isTeamType(m.type) || isTeamType(tour?.type);
  const byeSets = (side: 1 | 2, wid: string) => walkoverSetsForTournament(tour)(m, side, wid);
  const data = bracketSlotUpdate({ ...m, isBye: isByeMatch(m) }, slot, id, name, isTeam, byeSets, () => ({ ...EMPTY_SET }));
  await db.ref(`matches/${tid}/${mid}`).update({ ...data, updatedAt: Date.now() });
  return JSON.stringify({ success: true, message: `${matchLabel(m)}: ${slot === "player1" ? "첫째" : "둘째"} 자리를 ${name || "빈 자리"}(으)로 바꿨습니다${data.status === "completed" ? " (BYE: 부전승 완료)" : ""}.` });
}

// ===== 조 편성 (기존 예선) =====

/** 예선 조 편성에서 참가자 한 명을 다른 조로 옮긴다 (관리자 조 편집 = move_group_member) */
export async function moveGroupMemberTool(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const raw = await val(`tournaments/${tid}`);
  if (!raw) return fail("대회를 찾을 수 없습니다.", "not_found");
  const ds = divisionScope(raw, input.divisionId);
  const stages = toList<Data>(ds.tour.stages);
  const idx = stages.findIndex(s => s?.type === "qualifying");
  if (idx < 0) return fail("예선(조 편성) 단계가 없습니다.", "no_qualifying");
  const groups = toList<Data>(stages[idx].groups).map(g => ({ ...g, id: str(g.id), name: str(g.name), playerIds: toList<string>(g.playerIds), teamIds: toList<string>(g.teamIds) }));
  const who = findWho(ds.entrantsOf(await participantsOf(tid)), input.participantId, input.participantName);
  if ("error" in who) return JSON.stringify(who);
  const to = groups.find(g => g.id === str(input.toGroupId) || str(g.name) === str(input.toGroupName));
  if (!to) return fail("옮길 조(toGroupId 또는 toGroupName)를 찾을 수 없습니다.", "group_not_found", { groups: groups.map(g => ({ id: g.id, name: g.name })) });
  const next = moveGroupMember(groups, who.id, to.id);
  if (!next) return fail("옮길 조를 찾을 수 없습니다.", "group_not_found");
  // 아직 조에 없던 참가자는 대상 조에 넣는다(관리자 '조 배정' 선택과 같다)
  const placed = next.some(g => g.playerIds.includes(who.id) || g.teamIds.includes(who.id));
  const final = placed ? next : next.map(g => g.id === to.id ? (who.kind === "team" ? { ...g, teamIds: [...g.teamIds, who.id] } : { ...g, playerIds: [...g.playerIds, who.id] }) : g);
  const clean = final.map(g => {
    const out: Data = { ...g };
    if (g.teamIds.length === 0) delete out.teamIds;
    return out;
  });
  await db.ref(`tournaments/${tid}/${ds.rel(`stages/${idx}/groups`)}`).set(clean);
  await db.ref(`tournaments/${tid}/updatedAt`).set(Date.now());
  const matches = Object.values((await val<Record<string, Data>>(`matches/${tid}`)) ?? {});
  const affected = matches.filter(mm => [mm.player1Id, mm.player2Id, mm.team1Id, mm.team2Id].includes(who.id) && mm.groupId).length;
  return JSON.stringify({
    success: true, message: `${who.name}을(를) ${str(to.name) || to.id}(으)로 옮겼습니다.`,
    ...(affected > 0 ? { warning: `이미 만든 조 경기 ${affected}개는 그대로입니다. 필요하면 경기를 지우고 다시 만드세요.` } : {}),
  });
}

// ===== 일정 한 경기 =====

/** 경기 하나의 날짜·시간·코트 바꾸기 (관리자 일정 수동 편집 = reschedule_match). 같은 시각 겹침은 화면처럼 막는다. */
export async function rescheduleMatch(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const mid = str(input.matchId);
  const [m, tour, all, courts, teams] = await Promise.all([val(`matches/${tid}/${mid}`), val(`tournaments/${tid}`), val<Record<string, Data>>(`matches/${tid}`), val<Record<string, Data>>("courts"), val<Record<string, Data>>(`teams/${tid}`)]);
  if (!m) return fail("경기를 찾을 수 없습니다.", "not_found");
  const target = rescheduleTarget(m, input, filterRegistry(courts, registryScopeOf(tour)));
  if ("error" in target) return fail(target.error, target.code);
  const list = Object.entries(all ?? {}).map(([id, x]) => ({ ...x, id }));
  // 부(M1d): 모든 부의 경기와 비교하고, 팀 명단으로 개인 부·단체 부에 함께 나가는 선수를 한 사람으로 본다
  const issues = manualScheduleIssues(mid, { date: target.scheduledDate ?? "", time: target.scheduledTime ?? "", courtId: target.courtId }, list, tour, durationOf(input), teamMemberMap(teams ?? {}));
  const same = issues.find(i => i.kind === "same_time");
  if (same) return fail(`${same.participantId}: ${target.scheduledDate} ${target.scheduledTime}에 다른 경기(${same.label})가 있어 옮길 수 없습니다.`, "same_time");
  const data = manualScheduleWrite(target);
  await db.ref(`matches/${tid}/${mid}`).update({ ...data, updatedAt: Date.now() });
  // 일정표 슬롯도 같이 (관리자 화면 updateScheduleSlot과 같다: matchId로 찾고 없으면 matchId 키)
  const sched = (await val<Record<string, Data>>(`schedule/${tid}`)) ?? {};
  const existing = Object.entries(sched).find(([, s]) => s?.matchId === mid);
  const slot = { matchId: mid, courtId: data.courtId || "", courtName: data.courtName || "", scheduledTime: data.scheduledTime || "", scheduledDate: data.scheduledDate || "", label: matchLabel(m), status: str(m.status) || "pending" };
  await db.ref(`schedule/${tid}/${existing ? existing[0] : mid.replace(/[.#$[\]/]/g, "_")}`).update(slot);
  const warn = issues.filter(i => i.kind !== "same_time").map(scheduleIssueText);
  return JSON.stringify({ success: true, message: `${matchLabel(m)}: ${data.scheduledDate ?? "날짜 없음"} ${data.scheduledTime ?? "시간 없음"}, ${data.courtName ?? "코트 없음"}(으)로 옮겼습니다.`, ...(warn.length ? { warnings: warn } : {}) });
}


// ===== 선수·팀 탭 =====

/** 탑시드 지정 (관리자 선수 탭 '탑시드' = set_top_seeds). seeds 순서 = 시드 번호. clear:true면 모두 지움 */
export async function setTopSeeds(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const tour = await val(`tournaments/${tid}`);
  if (!tour) return fail("대회를 찾을 수 없습니다.", "not_found");
  const ds = divisionScope(tour, input.divisionId);
  if (input.clear === true) {
    await db.ref(`tournaments/${tid}`).update(ds.update({ seeds: null, updatedAt: Date.now() }));
    return JSON.stringify({ success: true, message: "탑시드를 모두 지웠습니다." });
  }
  const people = ds.entrantsOf(await participantsOf(tid));
  const raw = toList<unknown>(input.seeds);
  if (raw.length === 0) return fail("seeds가 필요합니다 ([{participantId 또는 name, position?}]).", "invalid_input");
  const seeds: Data[] = [];
  for (const [i, s] of raw.entries()) {
    const e = isObject(s) ? s : { name: s };
    const who = findWho(people, e.participantId, e.name);
    if ("error" in who) return JSON.stringify(who);
    if (seeds.some(x => x.playerId === who.id || x.teamId === who.id)) return fail(`${who.name}이(가) 두 번 들어 있습니다.`, "duplicate");
    const position = Number.isInteger(e.position) && (e.position as number) > 0 ? e.position as number : i + 1;
    seeds.push({ position, name: who.name, ...(who.kind === "team" ? { teamId: who.id } : { playerId: who.id }) });
  }
  seeds.sort((a, b) => (a.position as number) - (b.position as number));
  await db.ref(`tournaments/${tid}`).update(ds.update({ seeds, updatedAt: Date.now() }));
  return JSON.stringify({ success: true, message: `탑시드: ${seeds.map(s => `${s.position}번 ${s.name}`).join(", ")}` });
}

/** 출생 연도 (비공개, 나이 동률 기준용 = set_player_birth_year). birthYear null이면 지움 */
export async function setPlayerBirthYear(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const who = findWho((await participantsOf(tid)).filter(p => p.kind === "player"), input.playerId, input.playerName);
  if ("error" in who) return JSON.stringify(who);
  const y = input.birthYear === null || input.birthYear === 0 ? null : Number(input.birthYear);
  if (y !== null && (!Number.isInteger(y) || y < 1900 || y > 2100)) return fail("birthYear는 1900~2100 정수(0 = 지움)입니다.", "invalid_input");
  await db.ref(`playerPrivate/${tid}/${who.id}/birthYear`).set(y);
  return JSON.stringify({ success: true, message: y === null ? `${who.name} 출생 연도를 지웠습니다.` : `${who.name} 출생 연도를 저장했습니다(관리자만 볼 수 있음).` });
}

/** 전체 선수 명단에서 대회로 불러오기 (관리자 '전체 선수에서 가져오기' = import_global_players) */
export async function importGlobalPlayers(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const tour = await val(`tournaments/${tid}`);
  if (!tour) return fail("대회를 찾을 수 없습니다.", "not_found");
  const ds = divisionScope(tour, input.divisionId);
  const global = (await val<Record<string, Data>>("players")) ?? {};
  const ids = new Set(toList<unknown>(input.playerIds).map(str).filter(Boolean));
  const names = new Set(toList<unknown>(input.names).map(str).filter(Boolean));
  const pick = Object.entries(global).filter(([id, p]) => ids.has(id) || names.has(str(p?.name)));
  if (pick.length === 0) return fail("가져올 선수를 찾지 못했습니다 (playerIds 또는 names).", "not_found");
  const bulk: Data = {};
  const now = Date.now();
  for (const [, p] of pick) {
    const key = db.ref(`tournamentPlayers/${tid}`).push().key!;
    bulk[`tournamentPlayers/${tid}/${key}`] = { name: str(p.name), club: str(p.club), class: str(p.class), ...(str(p.gender) ? { gender: str(p.gender) } : {}), createdAt: now };
    // 부가 있는 대회: 고른 부의 참가자로도 넣는다
    if (ds.multi) {
      const plan = planSetEntries(ds.raw, ds.did, [key]);
      if (plan.ok) for (const [k, v] of Object.entries(plan.updates)) bulk[`tournaments/${tid}/${k}`] = v;
    }
  }
  await db.ref().update(bulk);
  return JSON.stringify({ success: true, count: pick.length, message: `${pick.map(([, p]) => str(p.name)).join(", ")} ${pick.length}명을 대회에 불러왔습니다.` });
}

/** 랜덤 팀 추첨 (관리자 선수 탭 '랜덤 팀 생성' = draw_random_teams). 같은 seed와 선수 목록이면 같은 결과, 기존 팀을 바꾼다 */
export async function drawRandomTeams(input: Data): Promise<string> {
  const tid = str(input.tournamentId);
  const tour = await val(`tournaments/${tid}`);
  if (!tour) return fail("대회를 찾을 수 없습니다.", "not_found");
  const ds = divisionScope(tour, input.divisionId);
  const [allPlayers, allTeams] = await Promise.all([
    val<Record<string, Data>>(`tournamentPlayers/${tid}`).then(v => v ?? {}),
    val<Record<string, Data>>(`teams/${tid}`).then(v => v ?? {}),
  ]);
  // playerIds를 주면 그 선수들로만. 부가 있는 대회에서 playerIds가 없으면 관리자 화면처럼 그 부의 선수만
  // (부 참가자로 적힌 선수 + 그 부 팀의 명단 선수 = divisionPlayers)
  const only = new Set(toList<unknown>(input.playerIds).map(str).filter(Boolean));
  if (only.size === 0 && ds.multi) {
    for (const p of ds.entrantsOf(Object.keys(allPlayers).map(id => ({ id })))) only.add(p.id);
    for (const tm of ds.entrantsOf(Object.entries(allTeams).map(([id, tm]): Data & { id: string } => ({ ...tm, id })))) {
      for (const id of toList<unknown>(tm.memberIds).map(str)) if (id) only.add(id);
      for (const r of toList<Data>(tm.roster)) if (str(r?.playerId)) only.add(str(r.playerId));
    }
    if (only.size === 0) return fail("이 부에 추첨할 선수가 없습니다. 먼저 add_players_bulk(divisionId)로 부에 선수를 넣으세요.", "not_enough");
  }
  const players = Object.entries(allPlayers)
    .filter(([id]) => only.size === 0 || only.has(id))
    .map(([id, p]) => ({ id, name: str(p.name) || id, gender: str(p.gender) }));
  if (players.length < 3) return fail("선수가 3명 이상이어야 팀을 만들 수 있습니다.", "not_enough");
  const rules = isObject(tour.teamRules) ? tour.teamRules : {};
  const teamSize = Number.isInteger(input.teamSize) && (input.teamSize as number) >= 2 ? input.teamSize as number : Number(rules.teamSize) || 3;
  const gr = isObject(rules.genderRatio) ? rules.genderRatio : null;
  const genderRatio = gr && (Number(gr.male) > 0 || Number(gr.female) > 0) ? { male: Number(gr.male) || 0, female: Number(gr.female) || 0 } : null;
  // 관리자 화면과 같은 성별 비율 부족 검사 (쓰기 전에 막는다)
  const shortage = genderShortage(players, teamSize, genderRatio);
  if (shortage) {
    return fail(`성별 비율에 맞는 선수가 부족합니다. 필요: 남자 ${shortage.requiredMale}명, 여자 ${shortage.requiredFemale}명 / 현재: 남자 ${shortage.currentMale}명, 여자 ${shortage.currentFemale}명`, "gender_shortage");
  }
  const seed = str(input.seed) || makeSeed(Date.now(), Math.random());
  const draw = drawTeams({ players: players.map(p => ({ id: p.id, gender: p.gender })), teamSize, seed, genderRatio });
  const byId = new Map(players.map(p => [p.id, p]));
  const teams: Record<string, Data> = {};
  draw.teams.forEach((ids, i) => {
    // 부가 있는 대회: 다른 부의 팀과 ID가 겹치지 않게 부 ID를 붙인다
    const id = ds.multi ? `${ds.did}_team_${i + 1}` : `team_${i + 1}`;
    teams[id] = { id, name: `${i + 1}팀`, memberIds: ids, memberNames: ids.map(x => byId.get(x)?.name || x) };
  });
  if (ds.multi) {
    // 이 부의 팀만 바꾼다 (다른 부의 팀은 그대로)
    const old = ds.entrantsOf(Object.keys(allTeams).map(id => ({ id })));
    const bulk: Data = {};
    for (const o of old) if (!teams[o.id]) { bulk[`teams/${tid}/${o.id}`] = null; bulk[`tournaments/${tid}/divisions/${ds.did}/entries/${o.id}`] = null; }
    for (const [id, tm] of Object.entries(teams)) { bulk[`teams/${tid}/${id}`] = tm; bulk[`tournaments/${tid}/divisions/${ds.did}/entries/${id}`] = true; }
    await db.ref().update(bulk);
  } else {
    await db.ref(`teams/${tid}`).set(teams);
  }
  // 추첨 기록은 부마다 (부 범위 필드: divisions/{did}/randomTeamDraw)
  await db.ref(`tournaments/${tid}`).update({
    [ds.rel("randomTeamDraw")]: { seed, drawnAt: Date.now(), teamSize, playerIds: players.map(p => p.id), teams: Object.values(teams).map(tm => ({ id: tm.id, memberIds: tm.memberIds })), ...(draw.unassigned.length ? { unassignedIds: draw.unassigned } : {}) },
    updatedAt: Date.now(),
  });
  return JSON.stringify({
    success: true, seed,
    message: `${draw.teams.length}팀을 추첨했습니다: ${Object.values(teams).map(tm => `${tm.name}(${(tm.memberNames as string[]).join(", ")})`).join(" / ")}`,
    ...(draw.unassigned.length ? { warning: `팀에 들어가지 못한 선수: ${draw.unassigned.map(x => byId.get(x)?.name || x).join(", ")}` } : {}),
  });
}

/** 시뮬레이션용 예시 이름 (관리자 설정 = set_sample_names) */
export async function setSampleNames(input: Data): Promise<string> {
  const cur = (await val<Data>("config/sampleNames")) ?? {};
  const clean = (v: unknown) => toList<unknown>(v).map(str).filter(Boolean).slice(0, 500);
  const next = {
    players: input.players !== undefined ? clean(input.players) : toList<string>(cur.players),
    referees: input.referees !== undefined ? clean(input.referees) : toList<string>(cur.referees),
  };
  await db.ref("config/sampleNames").set(next);
  return JSON.stringify({ success: true, message: `예시 이름 저장: 선수 ${next.players.length}명, 심판 ${next.referees.length}명` });
}

// ===== 감사 기록 =====

export async function listAuditLog(input: Data): Promise<string> {
  const tid = str(input.tournamentId) || "_global";
  const limit = Math.min(50, Math.max(1, Number(input.limit) || 20));
  const snap = await db.ref(`auditLog/${tid}`).orderByKey().limitToLast(limit).once("value");
  const rows = snap.exists() ? Object.values(snap.val() as Record<string, Data>) : [];
  return JSON.stringify({ success: true, count: rows.length, entries: rows.reverse().map(r => ({ at: new Date(Number(r.at) || 0).toISOString(), tool: r.tool, args: r.argsSummary, result: r.result })) });
}
