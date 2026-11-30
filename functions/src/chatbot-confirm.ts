/**
 * 챗봇 확인 정책 (M0i): 어떤 호출이 미리보기·확인을 거쳐야 하는지와 그 미리보기 문장.
 *
 * 결과를 바꾸거나(결과 입력·정정, 부전승·기권·실격, 진출 충돌 반영, 동률 결정, 순위 조정·불참, 진행 중 규칙 변경,
 * 대회 완료), 지우거나(삭제, 일정 초기화, 팀 재추첨), 많이 바꾸는(일정 재생성·일괄 이동) 호출이 대상이다.
 * 읽기 도구는 확인하지 않는다. 미리보기는 쓰기와 같은 순수 함수(shared/rules/adminOps, lib/match-update,
 * lib/rules-update)와 같은 진출 코드(lib/admin-preview → lib/advancement)로 계산한다.
 * 데이터는 Getter(path → 값)로 받는다: Firebase(chatbot-dispatch)와 테스트(메모리)가 같은 코드를 쓴다.
 */
import { manualScheduleIssues, conflictApplyUpdate } from "./shared/rules/adminOps";
import { teamMemberMap } from "./shared/rules/scheduling";
import { divisionOfStageId, divisionView, findDivision } from "./shared/rules/divisions";
import { dnpMatchUpdates } from "./shared/rules/dnp";
import { isObject, toList } from "./shared/rules/competitionRules";
import { isByeMatch } from "./shared/rules/walkover";
import { planMatchUpdate } from "./lib/match-update";
import { rulesLayerUpdate } from "./lib/rules-update";
import { dryRunAdvancement, impactText, matchLabel, setsText, winnerName } from "./lib/admin-preview";
import { durationOf, planMatchOutcome, planMatchResult, rescheduleTarget, scheduleIssueText } from "./lib/admin-plan";
import { changePreview, generatePreview, loadScheduleData, planDelay, planGenerate, planShift, planSwap } from "./lib/schedule-ops";
import { localDateTime } from "./shared/rules/scheduleEngine";
import { filterRegistry, registryScopeOf } from "./shared/rules/testMode";
import { applyRulebookPreview } from "./lib/rulebook-apply-plan";
import { getterRulebookStore } from "./lib/rulebook-store";

type Data = Record<string, unknown>;
export type Getter = (path: string) => Promise<unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** 확인을 요구할 수 있는 도구 (도구 설명에 confirmToken을 붙인다). 조건부인 것은 아래 confirmationFor가 정한다. */
export const CONFIRMABLE_TOOLS: readonly string[] = [
  "record_match_result", "record_match_outcome", "update_match", "resolve_advancement_conflict", "decide_tie",
  "set_final_place", "update_tournament", "update_rules", "define_stage_flow", "set_bracket_slot", "reschedule_match",
  "move_group_member", "draw_random_teams", "submit_lineup", "delete_tournament", "delete_match", "delete_player",
  "delete_team", "delete_court", "delete_referee", "reset_schedule", "generate_schedule", "shift_schedule",
  "move_matches_to_court", "run_full_simulation", "remove_division", "swap_matches", "recompute_schedule",
  "apply_rulebook_draft",
];

export interface Confirmation {
  preview: string;
}

const RESULT_FIELDS = ["winnerId", "walkover", "sets", "status"];
const PARTICIPANT_FIELDS = ["player1Id", "player2Id", "team1Id", "team2Id"];
const RULE_FIELDS = ["timeLimitMinutes", "timeLimitUnit", "goldenGoalMode", "ibsaSanctioned", "teamComposition", "rankingUpTo", "outOfRange", "thirdPlace", "fifthToEighth", "classificationGroups", "rules"];

function asMap(v: unknown): Record<string, Data> {
  if (Array.isArray(v)) return Object.fromEntries(v.map((x, i) => [String(i), x]).filter(([, x]) => isObject(x))) as Record<string, Data>;
  return isObject(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => isObject(x))) as Record<string, Data> : {};
}

/** 대회가 이미 진행 중인가 (진행·일시정지·완료 상태이거나 끝난 경기가 있다) */
function started(tour: Data | null, matches: Record<string, Data>): { yes: boolean; completed: number } {
  const completed = Object.values(matches).filter(m => m.status === "completed" && !isByeMatch(m)).length;
  const st = str(tour?.status);
  return { yes: completed > 0 || st === "in_progress" || st === "paused" || st === "completed", completed };
}

async function resultPreview(label: string, before: Data, after: Data, matches: Record<string, Data>, mid: string, tour: Data | null): Promise<string> {
  const impact = await dryRunAdvancement(matches, mid, after, tour, Date.now());
  const prev = before.status === "completed" ? `지금 결과: ${setsText(before.sets)}, 승자 ${winnerName(before)}. ` : "";
  return `${label} ${matchLabel(before)}. ${prev}바꿀 결과: ${setsText(after.sets)}, 승자 ${winnerName(after)}. ${impactText(impact) || "다음 경기에는 영향이 없습니다."}`.trim();
}

/**
 * 이 호출에 확인이 필요하면 미리보기, 아니면 null. 입력이 잘못되어 실행해도 오류가 날 호출은 null(도구가 오류를 알린다).
 */
export async function confirmationFor(name: string, input: Data, get: Getter): Promise<Confirmation | null> {
  if (!CONFIRMABLE_TOOLS.includes(name)) return null;
  const tid = str(input.tournamentId);
  const cache = new Map<string, Promise<unknown>>();
  const g = (p: string) => { if (!cache.has(p)) cache.set(p, get(p)); return cache.get(p)!; };
  const tour = async () => (tid ? ((await g(`tournaments/${tid}`)) as Data | null) : null);
  /** 부(M1d) 보기: divisionId(관문이 정함) 또는 단계의 부. 부가 없는 대회는 그대로. */
  const scopedTour = async () => {
    const t = await tour();
    if (!t) return null;
    const did = str(input.divisionId) || divisionOfStageId(t, input.stageId) || "";
    return did ? divisionView(t, did) : t;
  };
  const matches = async () => (tid ? asMap(await g(`matches/${tid}`)) : {});
  const mid = str(input.matchId);
  const g_ = (p: string) => g(p);
  const today = () => localDateTime(Date.now()).date;

  switch (name) {
    case "apply_rulebook_draft": {
      // 요강 초안 적용은 항상 확인 (새 대회 또는 기존 대회 구조 바꾸기). 초안이 틀리면 미리보기 없이 도구가 오류를 알린다
      const preview = await applyRulebookPreview(input, null, getterRulebookStore(g_));
      return preview ? { preview } : null;
    }
    case "record_match_result": {
      const ms = await matches();
      const m = ms[mid];
      if (!m) return null;
      const t = await tour();
      const plan = planMatchResult(m, t, input);
      if ("error" in plan) return null;
      return { preview: await resultPreview(m.status === "completed" ? "결과 정정:" : "결과 입력:", m, { ...m, ...plan.updates }, ms, mid, t) };
    }
    case "record_match_outcome": {
      const ms = await matches();
      const m = ms[mid];
      if (!m) return null;
      const t = await tour();
      const plan = planMatchOutcome(m, t, input);
      if ("error" in plan) return null;
      const kind = { forfeit: "부전승", retired: "경기 포기(기권)", disqualified: "실격", double_forfeit: "쌍방 불참" }[str(input.kind)] ?? str(input.kind);
      return { preview: await resultPreview(`${kind} 기록 (사유: ${str(input.reason)}):`, m, { ...m, ...plan.updates }, ms, mid, t) };
    }
    case "update_match": {
      const ms = await matches();
      const m = ms[mid];
      if (!m) return null;
      const touchesResult = RESULT_FIELDS.some(k => k in input);
      const touchesPlayers = PARTICIPANT_FIELDS.some(k => k in input) && m.status !== "pending";
      if (!touchesResult && !touchesPlayers) return null;
      const t = await tour();
      const fields: Data = { ...input };
      delete fields.tournamentId; delete fields.matchId; delete fields.confirmToken;
      const plan = planMatchUpdate(m, t, fields);
      if ("error" in plan) return null;
      return { preview: await resultPreview("경기 결과·상태 변경:", m, { ...m, ...plan.updates }, ms, mid, t) };
    }
    case "resolve_advancement_conflict": {
      if (str(input.action) !== "apply") return null;
      const side = Number(input.side) === 2 ? 2 : 1;
      const did = str(input.downstreamMatchId);
      const c = (await g(`advancementConflicts/${tid}/${did}/player${side}`)) as Data | null;
      const m = (await matches())[did];
      if (!c || !m) return null;
      const plan = conflictApplyUpdate({ downstreamMatchId: did, side, sourceMatchId: str(c.sourceMatchId), outcome: str(c.outcome), expectedId: str(c.expectedId), expectedName: str(c.expectedName) }, m, null, "미정");
      if ("error" in plan) return null;
      return { preview: `진출 충돌 반영: ${matchLabel(m)}의 ${side === 1 ? "첫째" : "둘째"} 자리를 지금 ${str(c.currentName) || "빈 자리"}에서 ${str(c.expectedName) || "빈 자리"}(으)로 바꿉니다.` };
    }
    case "decide_tie": {
      const ids = toList<unknown>(input.ids).map(str);
      return { preview: input.clear === true
        ? `동률 결정(${str(input.scope)})을 지웁니다. 순위·진출이 동률 규칙으로 다시 계산됩니다.`
        : `동률(${str(input.scope)}, ${ids.length}명) 순서를 ${toList<unknown>(input.order).map(str).join(" → ")}(으)로 정합니다. 순위·진출이 이 순서로 다시 계산됩니다.` };
    }
    case "set_final_place": {
      const who = str(input.participantName) || str(input.participantId);
      if (typeof input.dnp === "boolean") {
        const ms = await matches();
        const t = await scopedTour();
        const pid = str(input.participantId) || who;
        const n = dnpMatchUpdates(t, Object.entries(ms).map(([id, x]) => ({ ...x, id })), pid, input.dnp).length;
        return { preview: input.dnp ? `${who}을(를) 불참(DNP)으로 표시합니다. 최종 순위에서 빠지고 남은 경기 ${n}개가 대회 규칙대로 처리됩니다.` : `${who}의 불참 표시를 풉니다. 불참 처리로 바뀐 경기 ${n}개를 되돌립니다.` };
      }
      if (input.reset === true) return { preview: `${who}의 관리자 순위 조정을 되돌립니다.` };
      return { preview: `${who}을(를) 최종 ${Number(input.place)}위로 옮깁니다(그 자리의 참가자와 맞바꿈, 다시 계산해도 유지).` };
    }
    case "update_tournament": {
      const t = await tour();
      if (!t) return null;
      const out: string[] = [];
      if (input.status === "completed") {
        const left = Object.values(await matches()).filter(m => m.status !== "completed").length;
        out.push(`대회 '${str(t.name)}'을(를) 완료로 바꿉니다.${left ? ` 아직 끝나지 않은 경기가 ${left}개 있습니다.` : ""}`);
      }
      const ruleKeys = RULE_FIELDS.filter(k => k in input);
      if (ruleKeys.length > 0) {
        const s = started(t, await matches());
        if (s.yes) out.push(`진행 중인 대회의 규칙(${ruleKeys.join(", ")})을 바꿉니다. 끝난 경기 ${s.completed}개의 순위·진출이 다시 계산될 수 있습니다.`);
      }
      return out.length ? { preview: out.join(" ") } : null;
    }
    case "update_rules": {
      const t = await tour();
      if (!t) return null;
      const s = started(t, await matches());
      if (!s.yes) return null;
      const r = rulesLayerUpdate((await scopedTour()) ?? t, input);
      if ("error" in r) return null;
      return { preview: `진행 중인 대회의 경기 규칙을 바꿉니다${input.stageId ? `(단계 ${str(input.stageId)})` : ""}: ${r.summary.join(", ")}. 끝난 경기 ${s.completed}개의 순위·진출이 새 규칙으로 다시 계산될 수 있습니다.` };
    }
    case "define_stage_flow": {
      const s = started(await tour(), await matches());
      return s.completed > 0 ? { preview: `경기 결과가 ${s.completed}개 있는 대회의 단계 흐름을 바꿉니다. 경기가 있는 단계는 이름·순위 범위만 바뀌고 최종 순위가 다시 계산됩니다.` } : null;
    }
    case "set_bracket_slot": {
      const m = (await matches())[mid];
      if (!m) return null;
      if (m.status === "pending" && !isByeMatch(m)) return null;
      return { preview: `${matchLabel(m)}: ${m.status === "completed" ? "이미 끝난 경기" : "BYE 경기"}의 자리를 ${str(input.participantName) || str(input.participantId) || "빈 자리"}(으)로 바꿉니다. 결과와 다음 경기 진출이 바뀔 수 있습니다.` };
    }
    case "reschedule_match": {
      const ms = await matches();
      const m = ms[mid];
      if (!m) return null;
      const target = rescheduleTarget(m, input, filterRegistry(asMap(await g("courts")), registryScopeOf(await tour())));
      if ("error" in target) return null;
      const issues = manualScheduleIssues(mid, { date: target.scheduledDate ?? "", time: target.scheduledTime ?? "", courtId: target.courtId }, Object.entries(ms).map(([id, x]) => ({ ...x, id })), await tour(), durationOf(input), teamMemberMap(asMap(await g(`teams/${tid}`))));
      if (issues.some(i => i.kind === "same_time")) return null; // 도구가 막는다
      if (issues.length === 0) return null;
      return { preview: `${matchLabel(m)}을(를) ${target.scheduledDate ?? ""} ${target.scheduledTime ?? ""} ${target.courtName ?? ""}(으)로 옮기면 경고가 있습니다: ${issues.map(scheduleIssueText).join(" ")} 그래도 옮길까요?` };
    }
    case "move_group_member": {
      const n = Object.values(await matches()).filter(m => m.groupId).length;
      return n > 0 ? { preview: `조 경기가 이미 ${n}개 있습니다. 조 편성만 바뀌고 이미 만든 경기는 그대로입니다.` } : null;
    }
    case "draw_random_teams": {
      const n = Object.keys(asMap(await g(`teams/${tid}`))).length;
      return n > 0 ? { preview: `기존 팀 ${n}개를 지우고 선수들을 새로 추첨해 팀을 만듭니다.` } : null;
    }
    case "submit_lineup":
      return input.clear === true ? { preview: "제출된 출전 명단을 지웁니다." } : null;
    case "delete_tournament": {
      const t = await tour();
      if (!t) return null;
      const [ms, ps, ts] = [await matches(), asMap(await g(`tournamentPlayers/${tid}`)), asMap(await g(`teams/${tid}`))];
      return { preview: `대회 '${str(t.name)}'을(를) 지웁니다: 경기 ${Object.keys(ms).length}개, 선수 ${Object.keys(ps).length}명, 팀 ${Object.keys(ts).length}개, 일정 전부. 되돌릴 수 없습니다.` };
    }
    case "delete_match": {
      const ms = await matches();
      const m = ms[mid];
      if (!m) return null;
      const impact = m.status === "completed" ? await dryRunAdvancement(ms, mid, null, await tour(), Date.now()) : { updated: [], conflicts: [] };
      return { preview: `경기 ${matchLabel(m)}을(를) 지웁니다${m.status === "completed" ? `(결과 ${setsText(m.sets)} 포함)` : ""}. ${impactText(impact)}`.trim() };
    }
    case "delete_player": {
      const pid = str(input.playerId);
      const p = (await g(tid ? `tournamentPlayers/${tid}/${pid}` : `players/${pid}`)) as Data | null;
      if (!p) return null;
      const n = Object.values(await matches()).filter(m => m.player1Id === pid || m.player2Id === pid).length;
      return { preview: `선수 ${str(p.name) || pid}을(를) 지웁니다.${n ? ` 이 선수의 경기 ${n}개는 남습니다(기권 처리를 권합니다).` : ""}` };
    }
    case "delete_team": {
      const teamId = str(input.teamId);
      const tm = (await g(`teams/${tid}/${teamId}`)) as Data | null;
      if (!tm) return null;
      const n = Object.values(await matches()).filter(m => m.team1Id === teamId || m.team2Id === teamId).length;
      return { preview: `팀 ${str(tm.name) || teamId}을(를) 지웁니다.${n ? ` 이 팀의 경기 ${n}개는 남습니다.` : ""}` };
    }
    case "delete_court": {
      const c = (await g(`courts/${str(input.courtId)}`)) as Data | null;
      return c ? { preview: `코트 ${str(c.name) || str(input.courtId)}을(를) 지웁니다.` } : null;
    }
    case "delete_referee": {
      const r = (await g(`referees/${str(input.refereeId)}`)) as Data | null;
      return r ? { preview: `심판 ${str(r.name) || str(input.refereeId)}을(를) 지웁니다.` } : null;
    }
    case "reset_schedule": {
      const n = Object.values(await matches()).filter(m => m.scheduledDate || m.scheduledTime || m.courtId).length;
      return { preview: `경기 ${n}개의 날짜·시간·코트와 일정표를 모두 지웁니다.` };
    }
    // 일정 엔진 (M1e): 도구와 같은 계획 함수(lib/schedule-ops)로 미리보기
    case "generate_schedule": {
      if (!tid) return null;
      const g = planGenerate(await loadScheduleData(tid, g_), input, today());
      return "error" in g ? null : (p => (p ? { preview: p } : null))(generatePreview(g));
    }
    case "shift_schedule": {
      if (!tid) return null;
      const p = planShift(await loadScheduleData(tid, g_), input, today());
      if ("error" in p || p.errors.length > 0) return null; // 도구가 오류를 알린다
      const min = Number(input.shiftMinutes) || 0;
      return { preview: `경기 ${p.changes.length}개를 ${Math.abs(min)}분 ${min >= 0 ? "뒤로" : "앞으로"} 옮깁니다. ${changePreview("바뀌는 경기", p)}` };
    }
    case "swap_matches": {
      if (!tid) return null;
      const p = planSwap(await loadScheduleData(tid, g_), input, today());
      if ("error" in p || p.errors.length > 0 || p.warnings.length === 0) return null;
      return { preview: `${changePreview("맞바꾸기", p)} 그래도 맞바꿀까요?` };
    }
    case "recompute_schedule": {
      if (!tid) return null;
      const p = planDelay(await loadScheduleData(tid, g_), input, today(), Date.now());
      if ("error" in p || p.changes.length === 0) return null;
      return { preview: `${p.delays.length ? `지연: ${p.delays.join(", ")}. ` : ""}남은 경기 ${p.changes.length}개를 다시 놓습니다(시작한 경기·고정 경기는 그대로, 원래 순서 유지). ${changePreview("바뀌는 경기", p)}` };
    }
    case "move_matches_to_court": {
      const n = Object.values(await matches()).filter(m => m.courtId === input.fromCourtId).length;
      return { preview: `코트의 경기 ${n}개를 ${str(input.toCourtName) || str(input.toCourtId)}(으)로 옮깁니다.` };
    }
    case "run_full_simulation": {
      const ms = await matches();
      const done = Object.values(ms).filter(m => m.status === "completed" && !isByeMatch(m)).length;
      if (done === 0) return null;
      const left = Object.values(ms).filter(m => m.status !== "completed").length;
      return { preview: `이미 결과가 ${done}개 있는 대회입니다. 남은 경기 ${left}개를 임의 점수로 끝내고 다음 단계까지 진행합니다. 실제 대회라면 취소하세요.` };
    }
    case "remove_division": {
      const t = await tour();
      const d = t ? findDivision(t, input.divisionId) : null;
      if (!d || d.implicit) return null;
      return { preview: `부 '${d.name}'을(를) 지웁니다: 그 부의 형식(단계)·부 규칙·참가자 목록(${d.entries?.length ?? 0}명/팀)이 사라집니다. 선수 명부와 다른 부는 그대로입니다.` };
    }
    default:
      return null;
  }
}
