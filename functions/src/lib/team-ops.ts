/**
 * 챗봇 팀전 운영 도구의 순수 로직 (M0h): 팀 명단 입력 해석, 출전 명단(라인업) 해석·검증.
 * DB 접근은 handlers/team-roster.ts가 한다. 규칙은 shared/rules(teamComposition, competitionRules)를 쓴다.
 */
import {
  applyTeamCompositionLayer,
  buildLineup,
  DEFAULT_TEAM_COMPOSITION,
  genderFrom,
  rosterOf,
  staffOf,
  teamRosterWrite,
  validateLineup,
  validateRoster,
  visualClassFrom,
  STAFF_ROLES,
  type CompositionIssue,
  type RosterEntry,
  type StaffEntry,
  type StaffRole,
  type TeamCompositionRules,
  type TeamLineup,
  type TeamRosterLike,
} from "../shared/rules/teamComposition";

export interface RosterPlayerInput {
  playerId?: unknown;
  name?: unknown;
  gender?: unknown;
  visualClass?: unknown;
  /** 소속 (시도). club도 받는다 */
  affiliation?: unknown;
  club?: unknown;
}

export interface StaffInput {
  role?: unknown;
  name?: unknown;
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/**
 * 입력 선수 목록을 명단으로. 찾는 순서:
 * 1) 이 팀 명단의 같은 ID 또는 같은 이름 (ID 유지)
 * 2) 대회 선수(known: tournamentPlayers)의 같은 ID 또는 같은 이름 — 다른 팀·개인 등록 선수를 중복 등록하지 않는다
 * 3) 없으면 newId()로 새 선수 ID를 만들고 newPlayers에 담는다(대회 선수로 등록해야 한다).
 * 입력 ID가 어디에도 없으면 그 ID를 쓰지 않는다(지어낸 ID로 대회 선수 노드를 덮어쓰지 않게): 이름으로 찾거나 새로 만든다.
 * 이름이 같은 대회 선수가 여럿이면 고를 수 없으므로 ambiguous에 담고 명단에 넣지 않는다(호출한 쪽이 ID를 받아 다시 부른다).
 */
export function planRoster(
  existing: ReadonlyArray<RosterEntry>,
  input: ReadonlyArray<RosterPlayerInput>,
  newId: () => string,
  known: ReadonlyArray<RosterEntry> = [],
): { roster: RosterEntry[]; newPlayers: RosterEntry[]; ambiguous: string[] } {
  const roster: RosterEntry[] = [];
  const newPlayers: RosterEntry[] = [];
  const ambiguous: string[] = [];
  for (const p of input) {
    const name = str(p.name);
    const id = str(p.playerId);
    let found = (id && existing.find(e => e.playerId === id)) || (name && existing.find(e => e.name === name)) || null;
    if (!found && id) found = known.find(e => e.playerId === id) ?? null;
    if (!found && name) {
      const byName = known.filter(e => e.name === name);
      if (byName.length > 1) { ambiguous.push(name); continue; }
      found = byName[0] ?? null;
    }
    if (!found && !name) continue;
    const entry: RosterEntry = {
      playerId: found?.playerId || newId(),
      name: name || found?.name || "",
      gender: p.gender !== undefined ? genderFrom(p.gender) : (found?.gender ?? ""),
      visualClass: p.visualClass !== undefined ? visualClassFrom(p.visualClass) : (found?.visualClass ?? "unknown"),
      affiliation: str(p.affiliation) || str(p.club) || found?.affiliation || "",
    };
    if (!found) newPlayers.push(entry);
    roster.push(entry);
  }
  return { roster, newPlayers, ambiguous };
}

/** tournamentPlayers/{tid} 원시 값 → 명단 항목 (planRoster의 known) */
export function knownPlayersFrom(raw: unknown): RosterEntry[] {
  if (!raw || typeof raw !== "object") return [];
  return Object.entries(raw as Record<string, unknown>)
    .filter(([, v]) => !!v && typeof v === "object")
    .map(([playerId, v]) => {
      const o = v as Record<string, unknown>;
      return { playerId, name: str(o.name), gender: genderFrom(o.gender), visualClass: visualClassFrom(o.class), affiliation: str(o.club) };
    })
    .filter(e => e.name);
}

export function planStaff(input: ReadonlyArray<StaffInput>): StaffEntry[] {
  return input
    .map(s => ({ role: ((STAFF_ROLES as readonly string[]).includes(str(s.role)) ? str(s.role) : "coach") as StaffRole, name: str(s.name) }))
    .filter(s => s.name);
}

/**
 * set_team_roster: 팀 노드에 쓸 값과 규칙 검사 결과. players/staff가 없으면 그 부분은 그대로 둔다.
 * 규칙에 맞지 않아도 저장한다(관리자 화면과 같다). 결과에 문제를 알려 준다.
 */
export function planTeamRosterUpdate(
  team: TeamRosterLike,
  input: { players?: ReadonlyArray<RosterPlayerInput>; staff?: ReadonlyArray<StaffInput> },
  rules: TeamCompositionRules,
  newId: () => string,
  known: ReadonlyArray<RosterEntry> = [],
): { write: ReturnType<typeof teamRosterWrite>; newPlayers: RosterEntry[]; ambiguous: string[]; issues: CompositionIssue[] } {
  const current = rosterOf(team, known.map(k => ({ id: k.playerId, name: k.name, gender: k.gender, class: k.visualClass, club: k.affiliation })));
  const { roster, newPlayers, ambiguous } = input.players ? planRoster(current, input.players, newId, known) : { roster: current, newPlayers: [], ambiguous: [] };
  const staff = input.staff ? planStaff(input.staff) : staffOf(team);
  return { write: teamRosterWrite(roster, staff), newPlayers, ambiguous, issues: validateRoster(roster, staff, rules) };
}

/** 이름 또는 ID 목록을 명단 ID로. 찾지 못한 항목은 그대로 둔다(검증이 '명단에 없음'으로 알린다). */
export function resolvePlayerRefs(refs: ReadonlyArray<unknown>, roster: ReadonlyArray<RosterEntry>): string[] {
  return refs.map(str).filter(Boolean).map(r => roster.find(e => e.playerId === r)?.playerId ?? roster.find(e => e.name === r)?.playerId ?? r);
}

export type LineupPlan =
  | { ok: true; lineup: TeamLineup; warnings: CompositionIssue[] }
  | { ok: false; error: "revealed" | "notPending" | "invalid"; issues: CompositionIssue[] };

/**
 * submit_lineup: 라인업 해석·검증. 공개 뒤(lineupRevealedAt)나 시작한 경기에는 내지 못한다.
 * 오류가 있으면 저장하지 않는다(경고는 저장하고 알려 준다).
 */
export function planLineupSubmit(
  match: { status?: unknown; lineupRevealedAt?: unknown },
  roster: ReadonlyArray<RosterEntry>,
  input: { order?: ReadonlyArray<unknown>; captain?: unknown; substitutes?: ReadonlyArray<unknown> },
  rules: TeamCompositionRules,
  playersOnCourt: number,
  now: number,
): LineupPlan {
  if (typeof match.lineupRevealedAt === "number") return { ok: false, error: "revealed", issues: [] };
  if (match.status !== "pending") return { ok: false, error: "notPending", issues: [] };
  const order = resolvePlayerRefs(input.order ?? [], roster);
  const substituteIds = resolvePlayerRefs(input.substitutes ?? [], roster);
  const captainId = input.captain !== undefined ? resolvePlayerRefs([input.captain], roster)[0] : undefined;
  const lineupInput = { order, substituteIds, captainId: captainId || null };
  const issues = validateLineup(lineupInput, roster, rules, playersOnCourt);
  if (issues.some(i => i.severity === "error")) return { ok: false, error: "invalid", issues };
  return {
    ok: true,
    lineup: buildLineup(lineupInput, roster, { now, submittedBy: "chatbot" }),
    warnings: issues.filter(i => i.severity === "warning"),
  };
}

/** 문제 코드 → 챗봇이 읽을 한국어 문장 (관리자 화면 ko 문장과 같은 뜻) */
const ISSUE_TEXT: Record<string, (p: Record<string, string | number>) => string> = {
  rosterTooFew: p => `등록 선수가 ${p.min}명 이상이어야 합니다 (지금 ${p.count}명).`,
  rosterTooMany: p => `등록 선수는 ${p.max}명까지입니다 (지금 ${p.count}명).`,
  delegationTooMany: p => `선수단은 ${p.max}명까지입니다 (지금 ${p.count}명).`,
  duplicatePlayer: p => `${p.name} 선수가 두 번 들어 있습니다.`,
  emptyName: () => "이름이 빈 항목이 있습니다.",
  lineupSize: p => `코트에 설 선수를 ${p.need}명 골라야 합니다 (지금 ${p.count}명).`,
  notInRoster: p => `팀 명단에 없는 선수: ${p.names}`,
  duplicateInLineup: () => "같은 선수를 두 자리에 넣었습니다.",
  substituteOnCourt: p => `코트 위 선수를 교체 선수로도 넣었습니다: ${p.names}`,
  tooManySubstitutes: p => `교체 선수는 ${p.max}명까지입니다 (지금 ${p.count}명).`,
  captainNotInLineup: () => "주장은 출전 명단 안에서 골라야 합니다.",
  mixedGenderRequired: () => "코트 위 선수에 남녀가 모두 있어야 합니다(혼성).",
  genderUnknown: p => `성별을 몰라 혼성 여부를 확인하지 못함: ${p.names}`,
  compositionMismatch: p => `코트 위 구성은 시각장애 ${p.vi}명 + 비장애 ${p.sighted}명이어야 합니다 (지금 ${p.curVi} + ${p.curSighted}).`,
  classUnknown: p => `시각 등급을 몰라 구성을 확인하지 못함: ${p.names}`,
};

export function issueMessages(issues: ReadonlyArray<CompositionIssue>): string[] {
  return issues.map(i => (ISSUE_TEXT[i.code] ?? (() => i.code))(i.params ?? {}));
}

/**
 * update_team(옛 도구)로 memberIds/memberNames만 바꿀 때 새 명단(roster)도 맞춘다.
 * 이미 있는 선수는 성별·등급·소속을 유지하고, 새 선수는 이름만. 명단이 없던 팀이면 null(옛 필드만 쓴다).
 */
export function rosterForLegacyMembers(team: TeamRosterLike, memberIds: ReadonlyArray<unknown>, memberNames: ReadonlyArray<unknown> | undefined): RosterEntry[] | null {
  if (!Array.isArray(team.roster) && !(team.roster && typeof team.roster === "object")) return null;
  const current = rosterOf(team);
  return memberIds.map(str).filter(Boolean).map((id, i) => {
    const found = current.find(e => e.playerId === id);
    const name = str(memberNames?.[i]) || found?.name || id;
    return found ? { ...found, name } : { playerId: id, name, gender: "" as const, visualClass: "unknown" as const };
  });
}

/** 대회 생성 입력의 팀 하나 → 명단 (players가 있으면 그것, 없으면 memberNames). 새 ID는 newId()로. */
export function teamMemberInputs(
  team: { memberNames?: ReadonlyArray<unknown>; players?: ReadonlyArray<RosterPlayerInput> },
  newId: () => string,
): RosterEntry[] {
  const list: RosterPlayerInput[] = Array.isArray(team.players) && team.players.length > 0
    ? [...team.players]
    : (team.memberNames ?? []).map(name => ({ name }));
  return planRoster([], list, newId).roster;
}

const TEAM_RULE_KEYS = [
  "rosterMin", "rosterMax", "delegationMax", "lineupMixedGender", "composition",
  "substitutionsPerMatch", "substitutionReasons", "substituteKeepsSlot", "replacedMayReturn", "noSubstituteInjury",
] as const;

/**
 * update_tournament의 teamComposition(단체전 명단·교체 규칙) → 다중 경로 업데이트. 순수 함수.
 * 대회 전체면 rules/teamComposition/{키}, stageId가 있으면 stages/{인덱스}/rules/teamComposition/{키}.
 * composition: null 또는 {visuallyImpaired:0, sighted:0} = 정확한 구성 없음. 모르는 키·잘못된 값은 오류.
 */
export function teamCompositionRuleUpdate(
  cur: Record<string, unknown>,
  tc: unknown,
  stageId: unknown,
  skipRulesPaths = false,
): { updates: Record<string, unknown> } | { error: string } {
  if (!tc || typeof tc !== "object" || Array.isArray(tc)) return { error: "teamComposition은 객체여야 합니다." };
  let base = "rules/teamComposition";
  if (typeof stageId === "string" && stageId) {
    const raw = cur.stages;
    const entries: [string, unknown][] = Array.isArray(raw) ? raw.map((s, i) => [String(i), s]) : raw && typeof raw === "object" ? Object.entries(raw) : [];
    const hit = entries.find(([, s]) => !!s && typeof s === "object" && (s as Record<string, unknown>).id === stageId);
    if (!hit) return { error: `스테이지 ${stageId}를 찾을 수 없습니다.` };
    base = `stages/${hit[0]}/rules/teamComposition`;
  } else if (skipRulesPaths) {
    return { updates: {} };
  }
  const input = tc as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const probe = applyTeamCompositionLayer(DEFAULT_TEAM_COMPOSITION, {});
  for (const [k, v] of Object.entries(input)) {
    if (!(TEAM_RULE_KEYS as readonly string[]).includes(k)) return { error: `알 수 없는 단체전 규칙: ${k}` };
    if (k === "composition") {
      if (v === null) { out[`${base}/composition`] = { visuallyImpaired: 0, sighted: 0 }; continue; }
      const next = applyTeamCompositionLayer(probe, { composition: v });
      out[`${base}/composition`] = next.composition ?? { visuallyImpaired: 0, sighted: 0 };
      continue;
    }
    const next = applyTeamCompositionLayer(probe, { [k]: v });
    // 받아들인 값이 입력과 같아야 올바른 값이다 (잘못된 값은 기본값으로 남는다)
    if ((next as unknown as Record<string, unknown>)[k] !== v) return { error: `${k} 값이 올바르지 않습니다.` };
    out[`${base}/${k}`] = (next as unknown as Record<string, unknown>)[k];
  }
  return { updates: out };
}
