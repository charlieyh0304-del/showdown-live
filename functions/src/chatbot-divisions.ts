/**
 * 챗봇 도구의 부(division) 인자 관문 (M1d). chatbot-dispatch.ts가 모든 도구 호출 전에 부른다.
 *
 * - 부가 없는 대회(기존 대회)와 부가 하나인 대회: divisionId를 몰라도 된다(하나뿐인 부로 채운다).
 * - 부가 여러 개인 대회: 부마다 따로인 도구(단계 흐름·조 편성·순위 조정·선수 추가 …)는 divisionId가 있어야 한다.
 *   없으면 실행하지 않고 부 목록과 함께 "어느 부인지 물어보라"고 돌려준다. 단계 ID(stageId)가 있으면 그 단계의 부로 정한다.
 * - divisionId에는 부 ID나 부 이름(예: '여자부')을 쓸 수 있다. 이름이면 ID로 바꾼다.
 * 순수 함수 + Getter(path → 값): Firebase(chatbot-dispatch)와 테스트(메모리)가 같은 코드를 쓴다.
 */
import { divisionOfStageId, hasDivisionNodes, listDivisions, resolveDivisionArg } from "./shared/rules/divisions";
import type { Getter } from "./chatbot-confirm";

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** 부가 여러 개면 부를 정해야 하는 도구 */
export const DIVISION_REQUIRED_TOOLS: readonly string[] = [
  "get_stage_flow", "define_stage_flow", "set_stage_seeds", "override_flow_slot", "draw_groups", "set_final_place",
  "decide_tie", "move_group_member", "set_top_seeds", "generate_round_robin", "generate_finals", "draw_random_teams",
  "add_players_bulk", "import_global_players", "add_team", "add_match",
  "update_division", "remove_division", "set_division_entries",
];

/** divisionId를 받지만 없으면 대회 전체(모든 부)로 하는 도구 */
export const DIVISION_OPTIONAL_TOOLS: readonly string[] = [
  "get_tournament_rankings", "list_matches", "list_players", "generate_next_stage", "generate_schedule", "shift_schedule",
  "update_rules", "update_tournament",
];

export const DIVISION_TOOLS: readonly string[] = [...DIVISION_REQUIRED_TOOLS, ...DIVISION_OPTIONAL_TOOLS];

export type DivisionGate =
  | { ok: true; input: Data }
  | { ok: false; result: string };

/**
 * 도구 인자의 divisionId를 정한다. 바꾼 인자 또는 실행하지 말아야 할 때의 결과(JSON 문자열).
 */
export async function resolveToolDivision(name: string, input: Data, get: Getter): Promise<DivisionGate> {
  if (!DIVISION_TOOLS.includes(name)) return { ok: true, input };
  const tid = str(input.tournamentId);
  if (!tid) return { ok: true, input };
  const t = (await get(`tournaments/${tid}`)) as Data | null;
  if (!t || !hasDivisionNodes(t)) {
    // 기존 대회: 부는 하나(기본 부)라 divisionId가 필요 없다. 잘못 준 값은 지운다(도구가 엉뚱한 경로에 쓰지 않게).
    if (input.divisionId === undefined) return { ok: true, input };
    const rest = { ...input };
    delete rest.divisionId;
    return { ok: true, input: rest };
  }
  const given = str(input.divisionId);
  if (given) {
    const r = resolveDivisionArg(t, given);
    if (!r.ok) {
      return { ok: false, result: JSON.stringify({ error: `부를 찾을 수 없습니다: ${given}`, code: "division_not_found", divisions: r.divisions }) };
    }
    return { ok: true, input: { ...input, divisionId: r.divisionId } };
  }
  const byStage = str(input.stageId) ? divisionOfStageId(t, str(input.stageId)) : null;
  if (byStage) return { ok: true, input: { ...input, divisionId: byStage } };
  const ds = listDivisions(t);
  if (ds.length === 1) return { ok: true, input: { ...input, divisionId: ds[0].id } };
  // 단체 팀 추가는 단체 부가 하나면 그 부
  if (name === "add_team" || name === "draw_random_teams") {
    const teamDs = ds.filter(d => d.kind === "team");
    if (teamDs.length === 1) return { ok: true, input: { ...input, divisionId: teamDs[0].id } };
  }
  if (name === "add_players_bulk" || name === "import_global_players") {
    const indDs = ds.filter(d => d.kind === "individual");
    if (indDs.length === 1) return { ok: true, input: { ...input, divisionId: indDs[0].id } };
  }
  if (!DIVISION_REQUIRED_TOOLS.includes(name)) return { ok: true, input };
  return {
    ok: false,
    result: JSON.stringify({
      error: "부가 여러 개인 대회입니다. 어느 부에 할지 정해야 합니다.",
      code: "division_required",
      divisions: ds.map(d => ({ id: d.id, name: d.name, kind: d.kind })),
      instruction: "아직 실행하지 않았습니다. 사용자에게 어느 부인지 물은 뒤 divisionId(부 ID 또는 이름)를 넣어 다시 부르세요.",
    }),
  };
}
