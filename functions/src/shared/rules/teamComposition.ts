// 자동 생성 사본: 원본은 src/shared/rules/. 직접 고치지 말고 node scripts/sync-shared-rules.mjs를 실행하세요.
/**
 * 단체전 운영 규칙 (M0h): 팀 명단(선수·관계자), 출전 명단(라인업) 검증, 교체 규칙, 라인업 비공개.
 *
 * - 규칙 값은 CompetitionRules.teamComposition (competitionRules.ts, 대회·스테이지별로 바꿀 수 있다. 기본은 IBSA).
 *   IBSA: 등록 3~6명, 코트 위 3명은 반드시 혼성, 교체는 경기당 1회(기술·의료 사유), 교체 선수는 빠진 선수의
 *   서브 자리를 이어받고, 빠진 선수는 다시 들어오지 못한다. 교체 선수가 없는데 부상이면 경기 포기(기권).
 * - 팀 데이터: Team.roster(선수: id, 이름, 성별, 시각 등급, 소속)와 Team.staff(코치·가이드/보호자·매니저).
 *   옛 필드(memberIds/memberNames/coachName)도 읽고, 쓸 때는 옛 필드도 함께 맞춘다(legacyTeamFields).
 * - 라인업: 경기 전에 팀마다 코트 위 선수(서브·리시브 순서), 주장, 교체 선수를 낸다.
 *   동전 던지기 전까지 비공개다: lineups/{tid}/{mid}/{team1|team2}는 관리자·심판만 읽는다(database.rules.json).
 *   동전 던지기에서 심판이 두 팀 명단을 경기(match.team1Lineup/team2Lineup, lineupRevealedAt)에 공개한다.
 * - 부(division): 팀·라인업에는 부 필드를 두지 않는다. 부 구분은 shared/utils/divisions.ts getDivisions()를 거친다(M1).
 *
 * 순수 모듈. functions/src/shared/rules/는 이 폴더의 사본이다(scripts/sync-shared-rules.mjs).
 */
// competitionRules.ts가 이 모듈을 import하므로(규칙 층 병합) 순환을 피하려고 도우미를 따로 둔다.
function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function toList<T = unknown>(v: unknown): T[] {
  if (Array.isArray(v)) return v as T[];
  if (isObject(v)) return Object.values(v) as T[];
  return [];
}

// ===== 규칙 =====

/** 교체 사유 정책: technical_medical = 기술·의료 사유만(IBSA), any = 작전 교체도 허용 */
export type SubstitutionReasonPolicy = 'technical_medical' | 'any';
export const SUBSTITUTION_REASON_POLICIES: readonly SubstitutionReasonPolicy[] = ['technical_medical', 'any'];

/** 교체 선수 없이 부상이면: retirement = 경기 포기(기권) 처리를 제안한다(IBSA), manual = 제안하지 않는다(심판·관리자가 판단) */
export type NoSubstitutePolicy = 'retirement' | 'manual';
export const NO_SUBSTITUTE_POLICIES: readonly NoSubstitutePolicy[] = ['retirement', 'manual'];

/** 코트 위 정확한 구성 (예: 어울림 = 시각장애 2 + 비장애 1). 둘 다 0이면 제한 없음. */
export interface LineupComposition {
  visuallyImpaired: number;
  sighted: number;
}

export interface TeamCompositionRules {
  /** 팀 등록 선수 최소 인원 (IBSA 3) */
  rosterMin: number;
  /** 팀 등록 선수 최대 인원 (IBSA 6) */
  rosterMax: number;
  /** 선수단 최대 인원(선수 + 관계자). 0 = 제한 없음 */
  delegationMax: number;
  /** 코트 위 선수는 남녀가 모두 있어야 한다 (IBSA true) */
  lineupMixedGender: boolean;
  /** 코트 위 정확한 구성. null = 제한 없음 */
  composition: LineupComposition | null;
  /** 팀당 경기마다 쓸 수 있는 교체 횟수 (IBSA 1) */
  substitutionsPerMatch: number;
  substitutionReasons: SubstitutionReasonPolicy;
  /** 교체 선수가 빠진 선수의 서브 자리를 이어받는다 (IBSA true). false면 맨 뒤로 들어가고 나머지가 한 칸씩 당겨진다. */
  substituteKeepsSlot: boolean;
  /** 빠진 선수가 다시 들어올 수 있다 (IBSA false) */
  replacedMayReturn: boolean;
  /** 교체 선수가 없는데 부상일 때 (IBSA: 경기 포기 → retirement 규칙으로 기록) */
  noSubstituteInjury: NoSubstitutePolicy;
}

export const DEFAULT_TEAM_COMPOSITION: TeamCompositionRules = {
  rosterMin: 3,
  rosterMax: 6,
  delegationMax: 0,
  lineupMixedGender: true,
  composition: null,
  substitutionsPerMatch: 1,
  substitutionReasons: 'technical_medical',
  substituteKeepsSlot: true,
  replacedMayReturn: false,
  noSubstituteInjury: 'retirement',
};

function finiteNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function nonNegInt(v: unknown): number | undefined {
  const n = finiteNum(v);
  return n !== undefined && n >= 0 ? Math.floor(n) : undefined;
}

/**
 * 부분 값 한 겹을 덮는다 (competitionRules applyRulesLayer가 부른다).
 * composition: 두 값이 모두 0이면 제한 없음(Firebase는 null을 저장하지 못하므로 0 표식으로 상위 값을 끈다).
 */
export function applyTeamCompositionLayer(base: TeamCompositionRules, layer: unknown): TeamCompositionRules {
  if (!isObject(layer)) return base;
  const out: TeamCompositionRules = { ...base, composition: base.composition ? { ...base.composition } : null };
  const min = nonNegInt(layer.rosterMin);
  if (min !== undefined && min >= 1) out.rosterMin = min;
  const max = nonNegInt(layer.rosterMax);
  if (max !== undefined && max >= 1) out.rosterMax = max;
  const del = nonNegInt(layer.delegationMax);
  if (del !== undefined) out.delegationMax = del;
  if (typeof layer.lineupMixedGender === 'boolean') out.lineupMixedGender = layer.lineupMixedGender;
  if (layer.composition === null) out.composition = null;
  else if (isObject(layer.composition)) {
    const vi = nonNegInt(layer.composition.visuallyImpaired) ?? 0;
    const si = nonNegInt(layer.composition.sighted) ?? 0;
    out.composition = vi === 0 && si === 0 ? null : { visuallyImpaired: vi, sighted: si };
  }
  const subs = nonNegInt(layer.substitutionsPerMatch);
  if (subs !== undefined) out.substitutionsPerMatch = subs;
  if (typeof layer.substitutionReasons === 'string' && (SUBSTITUTION_REASON_POLICIES as readonly string[]).includes(layer.substitutionReasons)) {
    out.substitutionReasons = layer.substitutionReasons as SubstitutionReasonPolicy;
  }
  if (typeof layer.substituteKeepsSlot === 'boolean') out.substituteKeepsSlot = layer.substituteKeepsSlot;
  if (typeof layer.replacedMayReturn === 'boolean') out.replacedMayReturn = layer.replacedMayReturn;
  if (typeof layer.noSubstituteInjury === 'string' && (NO_SUBSTITUTE_POLICIES as readonly string[]).includes(layer.noSubstituteInjury)) {
    out.noSubstituteInjury = layer.noSubstituteInjury as NoSubstitutePolicy;
  }
  return out;
}

// ===== 팀 명단 =====

export type Gender = 'male' | 'female';
/** 시각 등급: B1·B2·B3 = 시각장애, sighted = 비장애(어울림), unknown = 모름 */
export type VisualClass = 'B1' | 'B2' | 'B3' | 'sighted' | 'unknown';
export const VISUAL_CLASSES: readonly VisualClass[] = ['B1', 'B2', 'B3', 'sighted', 'unknown'];

export interface RosterEntry {
  playerId: string;
  name: string;
  /** '' = 모름 */
  gender?: Gender | '';
  visualClass?: VisualClass;
  /** 소속 (시도·학교·클럽) */
  affiliation?: string;
}

/** 관계자 역할: 코치(여러 명 가능), 가이드·보호자, 매니저 */
export type StaffRole = 'coach' | 'guide' | 'manager';
export const STAFF_ROLES: readonly StaffRole[] = ['coach', 'guide', 'manager'];

export interface StaffEntry {
  role: StaffRole;
  name: string;
  id?: string;
}

/** 팀 노드 중 명단 관련 필드 (클라이언트 Team과 서버 원시 데이터 모두 받는다) */
export interface TeamRosterLike {
  memberIds?: unknown;
  memberNames?: unknown;
  roster?: unknown;
  staff?: unknown;
  coachName?: unknown;
  coachId?: unknown;
}

/** 선수 정보 (Player: gender, class, club) — 옛 팀(memberIds만 있는 팀)의 성별·등급을 채우는 데 쓴다 */
export interface PlayerInfoLike {
  id: string;
  name?: unknown;
  gender?: unknown;
  class?: unknown;
  club?: unknown;
}

export function genderFrom(v: unknown): Gender | '' {
  if (typeof v !== 'string') return '';
  const s = v.trim().toLowerCase();
  if (s === 'male' || s === 'm' || s === '남' || s === '남자') return 'male';
  if (s === 'female' || s === 'f' || s === '여' || s === '여자') return 'female';
  return '';
}

/** Player.class 같은 자유 입력을 시각 등급으로 ('b1' → B1, '비장애'·'sighted' → sighted) */
export function visualClassFrom(v: unknown): VisualClass {
  if (typeof v !== 'string') return 'unknown';
  const s = v.trim().toUpperCase().replace(/\s+/g, '');
  if (s === 'B1' || s === 'B2' || s === 'B3') return s;
  if (s === 'SIGHTED' || s === 'S' || s === '비장애' || s === '비장애인' || s === '정안' || s === '정안인') return 'sighted';
  return 'unknown';
}

export function isVisuallyImpaired(c: VisualClass | undefined): boolean {
  return c === 'B1' || c === 'B2' || c === 'B3';
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * 팀의 선수 명단. 새 필드(roster)가 있으면 그것, 없으면 옛 필드(memberIds/memberNames).
 * 성별·등급·소속이 비어 있으면 선수 정보(players)에서 채운다.
 */
export function rosterOf(team: TeamRosterLike | null | undefined, players: ReadonlyArray<PlayerInfoLike> = []): RosterEntry[] {
  if (!team) return [];
  const byId = new Map(players.map(p => [p.id, p]));
  const fill = (e: RosterEntry): RosterEntry => {
    const p = byId.get(e.playerId);
    const gender = e.gender || genderFrom(p?.gender);
    const visualClass = e.visualClass && e.visualClass !== 'unknown' ? e.visualClass : visualClassFrom(p?.class);
    const affiliation = e.affiliation || str(p?.club);
    return {
      playerId: e.playerId,
      name: e.name || str(p?.name) || e.playerId,
      gender,
      visualClass,
      ...(affiliation ? { affiliation } : {}),
    };
  };
  const roster = toList<unknown>(team.roster).filter(isObject);
  if (roster.length > 0) {
    return roster
      .filter(r => str(r.playerId))
      .map(r => fill({
        playerId: str(r.playerId),
        name: str(r.name),
        gender: genderFrom(r.gender),
        visualClass: visualClassFrom(r.visualClass),
        affiliation: str(r.affiliation),
      }));
  }
  const ids = toList<unknown>(team.memberIds).map(str);
  const names = toList<unknown>(team.memberNames).map(str);
  return ids
    .map((id, i) => ({ id, name: names[i] ?? '' }))
    .filter(x => x.id)
    .map(x => fill({ playerId: x.id, name: x.name }));
}

/** 팀의 관계자 명단. 새 필드(staff)가 있으면 그것, 없으면 옛 coachName을 코치 한 명으로. */
export function staffOf(team: TeamRosterLike | null | undefined): StaffEntry[] {
  if (!team) return [];
  const staff = toList<unknown>(team.staff).filter(isObject)
    .map(s => ({
      role: (STAFF_ROLES as readonly string[]).includes(str(s.role)) ? str(s.role) as StaffRole : 'coach' as StaffRole,
      name: str(s.name),
      ...(str(s.id) ? { id: str(s.id) } : {}),
    }))
    .filter(s => s.name);
  if (staff.length > 0) return staff;
  const coach = str(team.coachName);
  return coach ? [{ role: 'coach', name: coach, ...(str(team.coachId) ? { id: str(team.coachId) } : {}) }] : [];
}

/** 첫 코치 이름 (옛 화면의 coachName) */
export function primaryCoachName(team: TeamRosterLike | null | undefined): string {
  return staffOf(team).find(s => s.role === 'coach')?.name ?? '';
}

/**
 * 새 명단을 저장할 때 같이 쓰는 옛 필드 (null = 삭제). 옛 화면·서버 코드가 memberIds/memberNames/coachName을 읽는다.
 */
export function legacyTeamFields(roster: ReadonlyArray<RosterEntry>, staff: ReadonlyArray<StaffEntry>): {
  memberIds: string[];
  memberNames: string[];
  coachName: string | null;
  coachId: string | null;
} {
  const coach = staff.find(s => s.role === 'coach');
  return {
    memberIds: roster.map(r => r.playerId),
    memberNames: roster.map(r => r.name),
    coachName: coach?.name || null,
    coachId: coach?.id || null,
  };
}

/** 저장용 명단 정리: 빈 값은 키를 빼고(Firebase undefined 거부), 등급 unknown·성별 ''도 뺀다 */
export function cleanRosterEntry(e: RosterEntry): RosterEntry {
  return {
    playerId: e.playerId,
    name: e.name.trim(),
    ...(e.gender ? { gender: e.gender } : {}),
    ...(e.visualClass && e.visualClass !== 'unknown' ? { visualClass: e.visualClass } : {}),
    ...(e.affiliation && e.affiliation.trim() ? { affiliation: e.affiliation.trim() } : {}),
  };
}

export function cleanStaffEntry(s: StaffEntry): StaffEntry {
  return { role: s.role, name: s.name.trim(), ...(s.id ? { id: s.id } : {}) };
}

/**
 * 팀 노드에 쓸 값 (새 필드 + 옛 필드). setTeamsBulk·챗봇 도구가 함께 쓴다.
 * 옛 coachName은 코치가 없으면 null(삭제)이다.
 */
export function teamRosterWrite(roster: ReadonlyArray<RosterEntry>, staff: ReadonlyArray<StaffEntry>) {
  const r = roster.map(cleanRosterEntry);
  const s = staff.map(cleanStaffEntry).filter(x => x.name);
  return { roster: r, staff: s, ...legacyTeamFields(r, s) };
}

// ===== 검증 =====

export type CompositionIssueCode =
  | 'rosterTooFew'
  | 'rosterTooMany'
  | 'delegationTooMany'
  | 'duplicatePlayer'
  | 'emptyName'
  | 'lineupSize'
  | 'notInRoster'
  | 'duplicateInLineup'
  | 'substituteOnCourt'
  | 'tooManySubstitutes'
  | 'captainNotInLineup'
  | 'mixedGenderRequired'
  | 'genderUnknown'
  | 'compositionMismatch'
  | 'classUnknown';

export interface CompositionIssue {
  code: CompositionIssueCode;
  /** error = 저장·확정을 막는다, warning = 확인을 받고 진행할 수 있다(정보가 없어 검사하지 못한 경우) */
  severity: 'error' | 'warning';
  params?: Record<string, string | number>;
}

export function hasBlockingIssue(issues: ReadonlyArray<CompositionIssue>): boolean {
  return issues.some(i => i.severity === 'error');
}

/** 팀 명단 검사 (등록 인원, 선수단 인원, 중복, 빈 이름) */
export function validateRoster(
  roster: ReadonlyArray<RosterEntry>,
  staff: ReadonlyArray<StaffEntry>,
  rules: TeamCompositionRules,
): CompositionIssue[] {
  const out: CompositionIssue[] = [];
  if (roster.length < rules.rosterMin) out.push({ code: 'rosterTooFew', severity: 'error', params: { min: rules.rosterMin, count: roster.length } });
  if (roster.length > rules.rosterMax) out.push({ code: 'rosterTooMany', severity: 'error', params: { max: rules.rosterMax, count: roster.length } });
  const total = roster.length + staff.length;
  if (rules.delegationMax > 0 && total > rules.delegationMax) out.push({ code: 'delegationTooMany', severity: 'error', params: { max: rules.delegationMax, count: total } });
  const seen = new Set<string>();
  for (const r of roster) {
    if (seen.has(r.playerId)) out.push({ code: 'duplicatePlayer', severity: 'error', params: { name: r.name } });
    seen.add(r.playerId);
    if (!r.name.trim()) out.push({ code: 'emptyName', severity: 'error' });
  }
  if (staff.some(s => !s.name.trim())) out.push({ code: 'emptyName', severity: 'error' });
  return out;
}

/**
 * 코트 위 선수 구성 검사 (라인업 확정과 교체 뒤에 쓴다): 혼성 의무, 정확한 구성(시각장애·비장애 수).
 * 성별·등급을 모르는 선수가 있어 검사할 수 없으면 경고(확인 후 진행)다.
 */
export function validateOnCourt(onCourt: ReadonlyArray<RosterEntry>, rules: TeamCompositionRules): CompositionIssue[] {
  const out: CompositionIssue[] = [];
  if (rules.lineupMixedGender && onCourt.length > 1) {
    const unknown = onCourt.filter(p => !p.gender);
    const males = onCourt.filter(p => p.gender === 'male').length;
    const females = onCourt.filter(p => p.gender === 'female').length;
    if (males > 0 && females > 0) { /* ok */ }
    else if (unknown.length > 0) out.push({ code: 'genderUnknown', severity: 'warning', params: { names: unknown.map(p => p.name).join(', ') } });
    else out.push({ code: 'mixedGenderRequired', severity: 'error' });
  }
  const c = rules.composition;
  if (c) {
    const unknown = onCourt.filter(p => !p.visualClass || p.visualClass === 'unknown');
    const vi = onCourt.filter(p => isVisuallyImpaired(p.visualClass)).length;
    const si = onCourt.filter(p => p.visualClass === 'sighted').length;
    if (unknown.length > 0) {
      // 아는 선수만으로도 이미 넘치면 오류
      if (vi > c.visuallyImpaired || si > c.sighted) out.push({ code: 'compositionMismatch', severity: 'error', params: { vi: c.visuallyImpaired, sighted: c.sighted, curVi: vi, curSighted: si } });
      else out.push({ code: 'classUnknown', severity: 'warning', params: { names: unknown.map(p => p.name).join(', ') } });
    } else if (vi !== c.visuallyImpaired || si !== c.sighted) {
      out.push({ code: 'compositionMismatch', severity: 'error', params: { vi: c.visuallyImpaired, sighted: c.sighted, curVi: vi, curSighted: si } });
    }
  }
  return out;
}

// ===== 라인업 =====

/** 한 팀의 출전 명단 */
export interface TeamLineup {
  /** 코트 위 선수 ID (서브·리시브 순서: 1번 = 그 팀 첫 서버) */
  order: string[];
  names: string[];
  captainId?: string;
  substituteIds: string[];
  substituteNames: string[];
  submittedAt: number;
  /** 낸 사람 역할 (admin/referee/chatbot) */
  submittedBy?: string;
  submittedByName?: string;
}

export interface LineupInput {
  order: ReadonlyArray<string>;
  captainId?: string | null;
  substituteIds?: ReadonlyArray<string>;
}

/** 저장된 라인업 정규화 (Firebase는 배열을 숫자 키 객체로 돌려줄 수 있다). 코트 위 선수가 없으면 null. */
export function lineupFrom(v: unknown): TeamLineup | null {
  if (!isObject(v)) return null;
  const order = toList<unknown>(v.order).map(str).filter(Boolean);
  if (order.length === 0) return null;
  const names = toList<unknown>(v.names).map(str);
  const substituteIds = toList<unknown>(v.substituteIds).map(str).filter(Boolean);
  const substituteNames = toList<unknown>(v.substituteNames).map(str);
  return {
    order,
    names: order.map((id, i) => names[i] || id),
    ...(str(v.captainId) ? { captainId: str(v.captainId) } : {}),
    substituteIds,
    substituteNames: substituteIds.map((id, i) => substituteNames[i] || id),
    submittedAt: finiteNum(v.submittedAt) ?? 0,
    ...(str(v.submittedBy) ? { submittedBy: str(v.submittedBy) } : {}),
    ...(str(v.submittedByName) ? { submittedByName: str(v.submittedByName) } : {}),
  };
}

/** 입력(ID 목록) → 저장할 라인업 (이름은 명단에서) */
export function buildLineup(
  input: LineupInput,
  roster: ReadonlyArray<RosterEntry>,
  meta: { now: number; submittedBy?: string; submittedByName?: string },
): TeamLineup {
  const nameOf = (id: string) => roster.find(r => r.playerId === id)?.name || id;
  const subs = [...(input.substituteIds ?? [])];
  return {
    order: [...input.order],
    names: input.order.map(nameOf),
    ...(input.captainId ? { captainId: input.captainId } : {}),
    substituteIds: subs,
    substituteNames: subs.map(nameOf),
    submittedAt: meta.now,
    ...(meta.submittedBy ? { submittedBy: meta.submittedBy } : {}),
    ...(meta.submittedByName ? { submittedByName: meta.submittedByName } : {}),
  };
}

/**
 * 라인업 검사: 코트 위 인원 = playersOnCourt, 모두 명단 안, 중복 없음, 교체 선수는 코트 위 선수가 아님,
 * 주장은 라인업 안, 코트 위 구성(혼성·정확한 구성).
 */
export function validateLineup(
  input: LineupInput,
  roster: ReadonlyArray<RosterEntry>,
  rules: TeamCompositionRules,
  playersOnCourt: number,
): CompositionIssue[] {
  const out: CompositionIssue[] = [];
  const byId = new Map(roster.map(r => [r.playerId, r]));
  const order = [...input.order];
  const subs = [...(input.substituteIds ?? [])];
  if (order.length !== playersOnCourt) out.push({ code: 'lineupSize', severity: 'error', params: { need: playersOnCourt, count: order.length } });
  const all = [...order, ...subs];
  const missing = all.filter(id => !byId.has(id));
  if (missing.length > 0) out.push({ code: 'notInRoster', severity: 'error', params: { names: missing.join(', ') } });
  if (new Set(order).size !== order.length) out.push({ code: 'duplicateInLineup', severity: 'error' });
  const onCourtSubs = subs.filter(id => order.includes(id));
  if (onCourtSubs.length > 0) out.push({ code: 'substituteOnCourt', severity: 'error', params: { names: onCourtSubs.map(id => byId.get(id)?.name || id).join(', ') } });
  if (new Set(subs).size !== subs.length) out.push({ code: 'duplicateInLineup', severity: 'error' });
  const maxSubs = Math.max(0, rules.rosterMax - playersOnCourt);
  if (subs.length > maxSubs) out.push({ code: 'tooManySubstitutes', severity: 'error', params: { max: maxSubs, count: subs.length } });
  if (input.captainId && !all.includes(input.captainId)) out.push({ code: 'captainNotInLineup', severity: 'error' });
  const onCourt = order.map(id => byId.get(id)).filter((r): r is RosterEntry => !!r);
  if (onCourt.length === order.length) out.push(...validateOnCourt(onCourt, rules));
  return out;
}

// ===== 비공개 =====

export type LineupSide = 'team1' | 'team2';
export const LINEUP_SIDES: readonly LineupSide[] = ['team1', 'team2'];
/** 비공개 라인업 DB 경로 루트 (database.rules.json의 lineups 노드와 같아야 한다) */
export const LINEUP_DB_ROOT = 'lineups';

export function lineupPath(tournamentId: string, matchId: string, side?: LineupSide): string {
  return side ? `${LINEUP_DB_ROOT}/${tournamentId}/${matchId}/${side}` : `${LINEUP_DB_ROOT}/${tournamentId}/${matchId}`;
}

/**
 * 비공개 라인업을 읽을 수 있는가 (database.rules.json lineups 노드의 .read와 같은 규칙):
 * 관리자·심판만. 상대 팀·관중은 동전 던지기 뒤 경기에 공개된 사본(match.team1Lineup/team2Lineup)을 읽는다.
 */
export function canReadSecretLineup(role: unknown): boolean {
  return role === 'admin' || role === 'referee';
}

/** 비공개 라인업을 쓸 수 있는가: 관리자·심판. 공개된 뒤(동전 던지기 뒤)에는 쓰지 않는다(경기 사본이 기준). */
export function canWriteSecretLineup(role: unknown, revealed: boolean): boolean {
  return canReadSecretLineup(role) && !revealed;
}

export interface RevealLike {
  lineupRevealedAt?: unknown;
  team1Lineup?: unknown;
  team2Lineup?: unknown;
}

/** 관중 화면에 보여 줄 공개 라인업 (공개 전이면 null) */
export function revealedLineupOf(match: RevealLike | null | undefined, side: LineupSide): TeamLineup | null {
  if (!match || !finiteNum(match.lineupRevealedAt)) return null;
  return lineupFrom(side === 'team1' ? match.team1Lineup : match.team2Lineup);
}
