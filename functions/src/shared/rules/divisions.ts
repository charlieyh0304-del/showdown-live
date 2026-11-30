// 자동 생성 사본: 원본은 src/shared/rules/. 직접 고치지 말고 node scripts/sync-shared-rules.mjs를 실행하세요.
/**
 * 부(部, division) 모델 (M1d, docs/05 부록 5·D6).
 *
 * 한 대회 안에 여러 부(남자부·여자부·시니어부·학생부·혼성 단체·어울림 …)를 둔다. 부마다 참가자·형식(단계 흐름)·규칙·
 * 순위·최종 순위가 따로 있고, 코트·심판·일정·선수 명부(tournamentPlayers)는 대회 전체가 함께 쓴다.
 *
 * 저장 위치
 * - tournaments/{tid}/divisions/{did} = { name, kind, eligibility, rules, order, entries{id:true}, subRankings,
 *   + 부 범위 필드(DIVISION_SCOPED_KEYS: stages, seeds, placeOverrides, dnp, drawSeed, 레거시 본선/예선 설정 …) }
 * - 대회 규칙(tournament.rules)은 모든 부에 공통이고, 부 규칙(divisions/{did}/rules)이 그 위에 덮인다:
 *   기본값 → 프리셋 → 대회 → 부 → 단계 → 라운드 → 경기 (resolveCompetitionRules(t, { divisionId, stageId })).
 * - 단계 ID는 대회 전체에서 하나뿐이어야 한다(경기의 stageId로 부를 찾고, flowGenerated/flowOverrides는 단계 ID 키로 대회에 둔다).
 * - 경기에는 divisionId를 적는다. 적지 않은 옛 경기는 단계로 부를 찾고, 그래도 없으면 기본(첫) 부로 본다.
 *
 * 기존 대회(divisions 노드 없음) = 보이지 않는 기본 부 하나(DEFAULT_DIVISION_ID). 대회의 최상위 필드(stages·seeds …)가
 * 그대로 그 부의 필드다. DB를 이전하지 않는다(읽을 때 어댑터). 두 번째 부를 추가할 때만(planAddDivision)
 * 최상위 부 범위 필드를 divisions/default로 옮기고 기본 부의 참가자를 지금 참가자 전원으로 채운다(지연 변환, 한 번의 다중 경로 쓰기).
 *
 * 화면·서버는 divisionView(t, did)로 '그 부만 있는 대회'처럼 읽고, 쓰기 경로는 divisionWritePath / scopeTournamentUpdate로 바꾼다.
 * 기본 부 하나뿐인 기존 대회에서는 divisionView가 대회 그대로를 돌려주어 결과가 바뀌지 않는다.
 *
 * 순수 모듈 (Firebase 의존 없음). functions/src/shared/rules/divisions.ts는 이 파일의 사본이다.
 * competitionRules.ts가 이 모듈을 쓰므로 여기서는 competitionRules를 실행 시점에 import하지 않는다(순환 방지).
 */
import type { CompetitionRulesInput } from './competitionRules';

type Data = Record<string, unknown>;

const isObj = (v: unknown): v is Data => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
function list(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (isObj(v)) return Object.values(v);
  return [];
}

export const DEFAULT_DIVISION_ID = 'default';

export type DivisionKind = 'individual' | 'team';
export const DIVISION_KINDS: readonly DivisionKind[] = ['individual', 'team'];
/** 성별 자격: any = 성별 제한 없음(혼성 부의 기본) */
export type DivisionGender = 'any' | 'male' | 'female';
export const DIVISION_GENDERS: readonly DivisionGender[] = ['any', 'male', 'female'];

export interface DivisionEligibility {
  gender: DivisionGender;
  /** 허용 시각 등급(B1·B2·B3·비장애 등). 비어 있으면 제한 없음 */
  classes: string[];
  /** 나이 범위 (대회 연도 기준 만 나이가 아니라 '대회 연도 − 출생 연도'). 0 = 제한 없음 */
  minAge: number;
  maxAge: number;
  /** 사람이 읽는 자격 설명 (학교급 등 고정 분류로 담지 못하는 것) */
  note: string;
}

/**
 * 부 범위 필드: 부마다 따로 있는 대회 필드. 기존 대회(부 노드 없음)에서는 최상위에, 부가 있으면 divisions/{did}/에 있다.
 * (flowOverrides·flowGenerated는 단계 ID 키라 대회에 그대로 둔다.)
 */
export const DIVISION_SCOPED_KEYS = [
  'stages', 'seeds', 'formatType', 'qualifyingConfig', 'finalsConfig', 'rankingMatchConfig', 'currentStageId',
  'drawSeed', 'placeOverrides', 'dnp', 'randomTeamDraw',
] as const;
export type DivisionScopedKey = (typeof DIVISION_SCOPED_KEYS)[number];
const SCOPED = new Set<string>(DIVISION_SCOPED_KEYS);

/** DB에 저장하는 부 노드 */
export interface DivisionNode {
  name: string;
  kind?: DivisionKind;
  eligibility?: Partial<DivisionEligibility>;
  rules?: CompetitionRulesInput;
  order?: number;
  /** 참가자(선수 또는 팀 ID) → true */
  entries?: Record<string, boolean>;
  /** 부 안 보조 순위 (혼성 부의 성별 최고 순위 등, finalRanking.genderAwards) */
  subRankings?: { gender?: boolean };
  createdAt?: number;
  [key: string]: unknown;
}

/** 읽기용 부 정보 */
export interface DivisionInfo {
  id: string;
  name: string;
  kind: DivisionKind;
  eligibility: DivisionEligibility;
  order: number;
  /** 참가자 ID. null = 대회 참가자 전원 (기존 대회의 보이지 않는 기본 부) */
  entries: string[] | null;
  /** 이 부의 단계 ID */
  stageIds: string[];
  /** 기존 대회의 보이지 않는 기본 부 (DB에 노드가 없다) */
  implicit: boolean;
  subRankingByGender: boolean;
}

export interface DivisionTournamentLike {
  type?: unknown;
  stages?: unknown;
  divisions?: unknown;
  /** divisionView가 붙인다: 이 객체가 어느 부의 보기인지 */
  activeDivisionId?: unknown;
}

const asData = (t: DivisionTournamentLike): Data => t as unknown as Data;

const DEFAULT_ELIGIBILITY: DivisionEligibility = { gender: 'any', classes: [], minAge: 0, maxAge: 0, note: '' };

export function divisionKindOfType(type: unknown): DivisionKind {
  return type === 'team' || type === 'randomTeamLeague' ? 'team' : 'individual';
}

/** 부 종류에 맞는 대회 type (부 보기에서 isTeamType이 부를 따르게 한다) */
export function tournamentTypeForKind(baseType: unknown, kind: DivisionKind): string {
  if (kind === 'team') return baseType === 'randomTeamLeague' ? 'randomTeamLeague' : 'team';
  return 'individual';
}

export function normalizeEligibility(v: unknown): DivisionEligibility {
  if (!isObj(v)) return { ...DEFAULT_ELIGIBILITY, classes: [] };
  const gender = (DIVISION_GENDERS as readonly string[]).includes(str(v.gender)) ? (v.gender as DivisionGender) : 'any';
  const classes = [...new Set(list(v.classes).map(c => str(c).trim()).filter(Boolean))];
  const age = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? Math.floor(x) : 0);
  return { gender, classes, minAge: age(v.minAge), maxAge: age(v.maxAge), note: str(v.note).trim() };
}

/** 부 노드가 있는 대회인가 (없으면 기존 대회 = 보이지 않는 기본 부 하나) */
export function hasDivisionNodes(t: DivisionTournamentLike | null | undefined): boolean {
  return !!t && isObj(t.divisions) && Object.values(t.divisions).some(isObj);
}

function nodesOf(t: DivisionTournamentLike | null | undefined): Array<[string, Data]> {
  if (!t || !isObj(t.divisions)) return [];
  return Object.entries(t.divisions).filter((e): e is [string, Data] => isObj(e[1]));
}

function stageIdsOf(stages: unknown): string[] {
  return list(stages).filter(isObj).map(s => str(s.id)).filter(Boolean);
}

function entriesOf(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(str).filter(Boolean);
  if (!isObj(v)) return [];
  return Object.entries(v).filter(([, on]) => on === true || isObj(on)).map(([id]) => id);
}

function infoOf(id: string, node: Data, baseType: unknown): DivisionInfo {
  const kind = (DIVISION_KINDS as readonly string[]).includes(str(node.kind)) ? (node.kind as DivisionKind) : divisionKindOfType(baseType);
  return {
    id,
    name: str(node.name) || id,
    kind,
    eligibility: normalizeEligibility(node.eligibility),
    order: typeof node.order === 'number' && Number.isFinite(node.order) ? node.order : 0,
    entries: entriesOf(node.entries),
    stageIds: stageIdsOf(node.stages),
    implicit: false,
    subRankingByGender: isObj(node.subRankings) && node.subRankings.gender === true,
  };
}

/** 대회의 부 목록 (순서 → ID). 기존 대회는 보이지 않는 기본 부 하나. */
export function listDivisions(t: DivisionTournamentLike | null | undefined): DivisionInfo[] {
  if (!hasDivisionNodes(t)) {
    return [{
      id: DEFAULT_DIVISION_ID, name: '', kind: divisionKindOfType(t?.type), eligibility: { ...DEFAULT_ELIGIBILITY, classes: [] },
      order: 0, entries: null, stageIds: stageIdsOf(t?.stages), implicit: true, subRankingByGender: false,
    }];
  }
  return nodesOf(t)
    .map(([id, node]) => infoOf(id, node, t!.type))
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

export function findDivision(t: DivisionTournamentLike | null | undefined, divisionId: unknown): DivisionInfo | null {
  return listDivisions(t).find(d => d.id === divisionId) ?? null;
}

/** 부 노드 (기존 대회의 기본 부는 노드가 없어 null) */
export function divisionNode(t: DivisionTournamentLike | null | undefined, divisionId: unknown): Data | null {
  if (!t || !isObj(t.divisions) || typeof divisionId !== 'string') return null;
  const n = t.divisions[divisionId];
  return isObj(n) ? n : null;
}

/** 첫 부 ID (기본 부가 있으면 그것) */
export function primaryDivisionId(t: DivisionTournamentLike | null | undefined): string {
  if (!hasDivisionNodes(t)) return DEFAULT_DIVISION_ID;
  const ds = listDivisions(t);
  return ds.find(d => d.id === DEFAULT_DIVISION_ID)?.id ?? ds[0].id;
}

/**
 * 부 보기: 그 부만 있는 대회처럼 읽는다. 부 범위 필드(stages 등)는 그 부의 값, type은 부 종류, activeDivisionId = 부.
 * 기존 대회(부 노드 없음)는 대회 그대로(같은 객체)를 돌려준다. 없는 부 ID면 첫 부의 보기.
 */
export function divisionView<T extends DivisionTournamentLike>(t: T, divisionId: string | null | undefined): T {
  if (!hasDivisionNodes(t)) return t;
  const did = divisionId && divisionNode(t, divisionId) ? divisionId : primaryDivisionId(t);
  if (t.activeDivisionId === did) return t;
  const node = divisionNode(t, did)!;
  const view: Data = { ...asData(t) };
  for (const k of DIVISION_SCOPED_KEYS) {
    if (node[k] !== undefined) view[k] = node[k];
    else delete view[k];
  }
  view.type = tournamentTypeForKind(t.type, infoOf(did, node, t.type).kind);
  view.activeDivisionId = did;
  return view as unknown as T;
}

/** 모든 부의 단계 (최상위 + 부 노드). 단계 ID는 대회 전체에서 하나뿐이다. */
export function allStagesOf(t: DivisionTournamentLike | null | undefined): Data[] {
  if (!t) return [];
  const out: Data[] = [];
  const seen = new Set<string>();
  const add = (stages: unknown) => {
    for (const s of list(stages)) {
      if (!isObj(s)) continue;
      const id = str(s.id);
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      out.push(s);
    }
  };
  add(t.stages);
  for (const [, node] of nodesOf(t)) add(node.stages);
  return out;
}

function stageMatchesId(stageId: string, id: string): boolean {
  return stageId === id || stageId.startsWith(`${id}_`);
}

/** 단계 ID(또는 '{단계}_3rd' 같은 파생 ID)가 속한 부. 부가 없는 대회는 기본 부, 못 찾으면 null. */
export function divisionOfStageId(t: DivisionTournamentLike | null | undefined, stageId: unknown): string | null {
  if (!hasDivisionNodes(t)) return DEFAULT_DIVISION_ID;
  if (typeof stageId !== 'string' || !stageId) return null;
  let best: { did: string; len: number } | null = null;
  for (const [did, node] of nodesOf(t)) {
    for (const id of stageIdsOf(node.stages)) {
      if (id === stageId) return did;
      if (stageMatchesId(stageId, id) && (!best || id.length > best.len)) best = { did, len: id.length };
    }
  }
  return best?.did ?? null;
}

/** 경기의 부: match.divisionId(있는 부일 때) → 단계의 부 → 기본(첫) 부 */
export function divisionIdOfMatch(t: DivisionTournamentLike | null | undefined, m: { divisionId?: unknown; stageId?: unknown }): string {
  if (!hasDivisionNodes(t)) return DEFAULT_DIVISION_ID;
  const own = str(m.divisionId);
  if (own && divisionNode(t, own)) return own;
  return divisionOfStageId(t, m.stageId) ?? primaryDivisionId(t);
}

/** 부의 경기만 (부가 없는 대회는 전부) */
export function matchesOfDivision<M extends { divisionId?: unknown; stageId?: unknown }>(
  t: DivisionTournamentLike | null | undefined,
  matches: ReadonlyArray<M>,
  divisionId: string,
): M[] {
  if (!hasDivisionNodes(t)) return [...matches];
  return matches.filter(m => divisionIdOfMatch(t, m) === divisionId);
}

/** 부의 참가자 ID. null = 대회 참가자 전원(부가 없는 대회) */
export function divisionEntryIds(t: DivisionTournamentLike | null | undefined, divisionId: string): string[] | null {
  if (!hasDivisionNodes(t)) return null;
  return findDivision(t, divisionId)?.entries ?? [];
}

/** 부의 참가자만 거른다 */
export function entrantsOfDivision<P extends { id: string }>(t: DivisionTournamentLike | null | undefined, people: ReadonlyArray<P>, divisionId: string): P[] {
  const ids = divisionEntryIds(t, divisionId);
  if (ids === null) return [...people];
  const set = new Set(ids);
  return people.filter(p => set.has(p.id));
}

/**
 * 선수(또는 팀)가 나가는 부: 그 ID가 참가자인 부 + (선수면) 그 선수가 명단에 있는 팀이 참가자인 부.
 * 부가 없는 대회는 기본 부 하나.
 */
export function divisionsOfParticipant(
  t: DivisionTournamentLike | null | undefined,
  id: string,
  teams: ReadonlyArray<{ id: string; memberIds?: unknown; roster?: unknown }> = [],
): DivisionInfo[] {
  const ds = listDivisions(t);
  if (!hasDivisionNodes(t)) return ds;
  const teamIds = new Set(teams.filter(tm => list(tm.memberIds).includes(id) || list(tm.roster).some(r => isObj(r) && r.playerId === id)).map(tm => tm.id));
  return ds.filter(d => (d.entries ?? []).some(e => e === id || teamIds.has(e)));
}

// ===== 쓰기 경로 =====

/**
 * 대회 노드 기준 상대 경로를 부에 맞춘다: 부 범위 필드(stages/…, placeOverrides/…)와 부의 동률 결정(rules/tiebreakDecisions/…)은
 * 부가 있는 대회면 divisions/{did}/ 아래로. 그 밖의 경로(name, status, rules 등 대회 공통)는 그대로.
 */
export function divisionWritePath(t: DivisionTournamentLike | null | undefined, divisionId: string | null | undefined, path: string): string {
  if (!hasDivisionNodes(t)) return path;
  const did = divisionId && divisionNode(t, divisionId) ? divisionId : primaryDivisionId(t);
  const first = path.split('/')[0];
  if (SCOPED.has(first) || path.startsWith('rules/tiebreakDecisions')) return `divisions/${did}/${path}`;
  return path;
}

/**
 * updateTournament에 넘길 갱신 객체를 부에 맞춘다 (키는 경로 가능: 'placeOverrides/p1').
 * opts.rulesLayer === 'division'이면 'rules'·'rules/…'도 부 규칙으로 간다(규칙 편집기의 부 층).
 * 보기 전용 필드(activeDivisionId, type, divisions 전체)는 버린다.
 */
export function scopeTournamentUpdate(
  t: DivisionTournamentLike | null | undefined,
  divisionId: string | null | undefined,
  updates: Record<string, unknown>,
  opts: { rulesLayer?: 'tournament' | 'division' } = {},
): Record<string, unknown> {
  if (!hasDivisionNodes(t)) return updates;
  const did = divisionId && divisionNode(t, divisionId) ? divisionId : primaryDivisionId(t);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(updates)) {
    if (k === 'activeDivisionId' || k === 'type' || k === 'divisions') continue;
    if (opts.rulesLayer === 'division' && (k === 'rules' || k.startsWith('rules/'))) {
      out[`divisions/${did}/${k}`] = v;
      continue;
    }
    out[divisionWritePath(t, did, k)] = v;
  }
  return out;
}

// ===== 부 추가·수정·삭제 =====

export interface DivisionInput {
  id?: string;
  name?: string;
  kind?: DivisionKind;
  eligibility?: Partial<DivisionEligibility>;
  rules?: CompetitionRulesInput;
  subRankings?: { gender?: boolean };
  /** 이 부의 단계 (마법사가 부마다 형식을 정할 때). 단계 ID는 대회 전체에서 하나뿐이어야 한다. */
  stages?: Data[];
  /** 처음 참가자 (선수 또는 팀 ID) */
  entries?: string[];
}

export type DivisionPlan =
  | { ok: true; divisionId: string; updates: Record<string, unknown>; converted: boolean }
  | { ok: false; code: 'name_required' | 'duplicate_name' | 'duplicate_id' | 'invalid_id' | 'stage_id_conflict' | 'not_found' | 'division_has_matches' | 'last_division' | 'kind_locked' | 'invalid_entry'; error: string; stageId?: string };

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

function cleanNode(d: DivisionInput, order: number, now: number, fallbackKind: DivisionKind): Data {
  const elig = normalizeEligibility(d.eligibility);
  const node: Data = {
    name: (d.name ?? '').trim(),
    kind: d.kind && (DIVISION_KINDS as readonly string[]).includes(d.kind) ? d.kind : fallbackKind,
    eligibility: { gender: elig.gender, ...(elig.classes.length ? { classes: elig.classes } : {}), ...(elig.minAge ? { minAge: elig.minAge } : {}), ...(elig.maxAge ? { maxAge: elig.maxAge } : {}), ...(elig.note ? { note: elig.note } : {}) },
    order,
    createdAt: now,
  };
  if (d.rules && isObj(d.rules) && Object.keys(d.rules).length > 0) node.rules = d.rules;
  if (d.subRankings?.gender) node.subRankings = { gender: true };
  if (d.stages && d.stages.length > 0) node.stages = d.stages;
  if (d.entries && d.entries.length > 0) node.entries = Object.fromEntries([...new Set(d.entries)].map(id => [id, true]));
  return node;
}

/** 이름 비교용 (대소문자·공백 무시) */
const nameKey = (s: string) => s.replace(/\s+/g, '').toLowerCase();

/** 다른 부의 단계와 겹치는 단계 ID (없으면 null) */
export function stageIdConflict(t: DivisionTournamentLike | null | undefined, divisionId: string | null, stages: ReadonlyArray<unknown>): string | null {
  const mine = new Set(stageIdsOf(stages));
  for (const d of listDivisions(t)) {
    if (d.id === divisionId) continue;
    for (const id of d.stageIds) if (mine.has(id)) return id;
  }
  return null;
}

export function newDivisionId(now: number, existing: ReadonlyArray<string>): string {
  let id = `d${now.toString(36)}`;
  for (let i = 2; existing.includes(id); i++) id = `d${now.toString(36)}${i}`;
  return id;
}

/**
 * 지연 변환 때 기본 부에 넣을 지금 참가자 ID (순수).
 * 개인전 = 대회 선수 전원. 단체전 = 팀 전원 + 아직 어느 팀에도 없는 선수(랜덤 팀 추첨 전 선수, 팀에 배정 전 선수).
 * 단체 부의 선수 참가자는 그 부의 추첨 대상이라(divisionPlayers) 빠뜨리면 선수 탭과 추첨에서 사라진다.
 */
export function conversionEntrantIds(
  type: unknown,
  playerIds: ReadonlyArray<string>,
  teams: ReadonlyArray<{ id: string; memberIds?: unknown; roster?: unknown }>,
): string[] {
  if (divisionKindOfType(type) === 'individual') return [...playerIds];
  const inTeam = new Set<string>();
  for (const tm of teams) {
    for (const id of list(tm.memberIds)) if (typeof id === 'string') inTeam.add(id);
    for (const r of list(tm.roster)) if (isObj(r) && typeof r.playerId === 'string') inTeam.add(r.playerId);
  }
  return [...teams.map(tm => tm.id), ...playerIds.filter(id => !inTeam.has(id))];
}

/**
 * 부 추가 (대회 노드 기준 다중 경로 갱신).
 * 기존 대회(부 노드 없음)면 먼저 기본 부를 만든다(지연 변환): 최상위 부 범위 필드를 divisions/default로 옮기고(최상위는 지움)
 * 기본 부의 참가자를 지금 참가자 전원(ctx.currentEntrantIds)으로 채운다. 대회 규칙(rules)은 대회 층에 그대로 두되,
 * 동률 결정(rules/tiebreakDecisions)은 기본 부의 규칙 층으로 옮긴다(변환 뒤 쓰기·지우기가 부 층으로 가므로).
 */
export function planAddDivision(
  t: DivisionTournamentLike,
  input: DivisionInput,
  ctx: { now: number; currentEntrantIds?: ReadonlyArray<string>; defaultName?: string },
): DivisionPlan {
  const name = (input.name ?? '').trim();
  if (!name) return { ok: false, code: 'name_required', error: '부 이름을 입력하세요.' };
  const converted = !hasDivisionNodes(t);
  const existing = converted ? [] : listDivisions(t);
  const defaultName = (ctx.defaultName ?? '').trim() || '기본 부';
  const names = converted ? [defaultName] : existing.map(d => d.name);
  if (names.some(n => nameKey(n) === nameKey(name))) return { ok: false, code: 'duplicate_name', error: `같은 이름의 부(${name})가 이미 있습니다.` };
  const ids = converted ? [DEFAULT_DIVISION_ID] : existing.map(d => d.id);
  if (input.id !== undefined && !ID_RE.test(input.id)) return { ok: false, code: 'invalid_id', error: '부 ID는 영문·숫자·_·-만 쓸 수 있습니다.' };
  if (input.id && ids.includes(input.id)) return { ok: false, code: 'duplicate_id', error: `부 ID ${input.id}가 이미 있습니다.` };
  const did = input.id || newDivisionId(ctx.now, ids);
  if (input.stages?.length) {
    const own = stageIdsOf(input.stages);
    const others = converted ? stageIdsOf(t.stages) : existing.flatMap(d => d.stageIds);
    const clash = own.find(id => others.includes(id)) ?? own.find((id, i) => own.indexOf(id) !== i);
    if (clash) return { ok: false, code: 'stage_id_conflict', error: `단계 ID ${clash}가 다른 부와 겹칩니다.`, stageId: clash };
  }
  const updates: Record<string, unknown> = {};
  const baseKind = divisionKindOfType(t.type);
  let order = 0;
  if (converted) {
    const node = cleanNode({ name: defaultName, kind: baseKind, eligibility: { gender: 'any' }, entries: [...(ctx.currentEntrantIds ?? [])] }, 0, ctx.now, baseKind);
    const top = asData(t);
    for (const k of DIVISION_SCOPED_KEYS) {
      if (top[k] !== undefined && top[k] !== null) {
        node[k] = top[k];
        updates[k] = null;
      }
    }
    // 동률 결정은 부의 규칙 층에 쓰고 지운다(divisionWritePath). 변환 전 결정도 기본 부로 옮겨야 나중에 지울 수 있다.
    const rules = isObj(top.rules) ? top.rules : null;
    if (rules && isObj(rules.tiebreakDecisions) && Object.keys(rules.tiebreakDecisions).length > 0) {
      node.rules = { ...(isObj(node.rules) ? node.rules : {}), tiebreakDecisions: rules.tiebreakDecisions };
      updates['rules/tiebreakDecisions'] = null;
    }
    updates[`divisions/${DEFAULT_DIVISION_ID}`] = node;
    order = 1;
  } else {
    order = existing.reduce((mx, d) => Math.max(mx, d.order), -1) + 1;
  }
  updates[`divisions/${did}`] = cleanNode({ ...input, name }, order, ctx.now, input.kind ?? baseKind);
  return { ok: true, divisionId: did, updates, converted };
}

/** 부 정보 수정 (이름·종류·자격·보조 순위·규칙). 경기가 있으면 종류는 바꾸지 않는다. */
export function planUpdateDivision(
  t: DivisionTournamentLike,
  divisionId: string,
  patch: Omit<DivisionInput, 'id' | 'stages' | 'entries'>,
  matches: ReadonlyArray<{ divisionId?: unknown; stageId?: unknown }> = [],
): DivisionPlan {
  const d = findDivision(t, divisionId);
  if (!d || d.implicit) return { ok: false, code: 'not_found', error: '부를 찾을 수 없습니다.' };
  const updates: Record<string, unknown> = {};
  const base = `divisions/${divisionId}`;
  if (patch.name !== undefined) {
    const name = patch.name.trim();
    if (!name) return { ok: false, code: 'name_required', error: '부 이름을 입력하세요.' };
    if (listDivisions(t).some(x => x.id !== divisionId && nameKey(x.name) === nameKey(name))) return { ok: false, code: 'duplicate_name', error: `같은 이름의 부(${name})가 이미 있습니다.` };
    updates[`${base}/name`] = name;
  }
  if (patch.kind !== undefined && patch.kind !== d.kind) {
    if (matchesOfDivision(t, matches, divisionId).length > 0) return { ok: false, code: 'kind_locked', error: '경기가 있는 부는 개인전/단체전을 바꿀 수 없습니다.' };
    updates[`${base}/kind`] = patch.kind;
  }
  if (patch.eligibility !== undefined) {
    const e = normalizeEligibility({ ...d.eligibility, ...patch.eligibility });
    updates[`${base}/eligibility`] = { gender: e.gender, ...(e.classes.length ? { classes: e.classes } : {}), ...(e.minAge ? { minAge: e.minAge } : {}), ...(e.maxAge ? { maxAge: e.maxAge } : {}), ...(e.note ? { note: e.note } : {}) };
  }
  if (patch.subRankings !== undefined) updates[`${base}/subRankings`] = patch.subRankings.gender ? { gender: true } : null;
  if (patch.rules !== undefined) updates[`${base}/rules`] = isObj(patch.rules) && Object.keys(patch.rules).length > 0 ? patch.rules : null;
  return { ok: true, divisionId, updates, converted: false };
}

/** 부 삭제: 경기가 있으면 거절, 마지막 부도 거절 */
export function planRemoveDivision(
  t: DivisionTournamentLike,
  divisionId: string,
  matches: ReadonlyArray<{ divisionId?: unknown; stageId?: unknown }>,
): DivisionPlan {
  const d = findDivision(t, divisionId);
  if (!d || d.implicit) return { ok: false, code: 'not_found', error: '부를 찾을 수 없습니다.' };
  if (listDivisions(t).length <= 1) return { ok: false, code: 'last_division', error: '마지막 부는 지울 수 없습니다.' };
  const n = matchesOfDivision(t, matches, divisionId).length;
  if (n > 0) return { ok: false, code: 'division_has_matches', error: `${d.name}에 경기 ${n}개가 있어 지울 수 없습니다. 경기를 먼저 지우세요.` };
  return { ok: true, divisionId, updates: { [`divisions/${divisionId}`]: null }, converted: false };
}

/** 부 순서 위/아래 (이웃과 맞바꾼다). 순서 값을 0부터 다시 매긴다. */
export function planMoveDivision(t: DivisionTournamentLike, divisionId: string, direction: -1 | 1): DivisionPlan {
  const ds = listDivisions(t);
  const i = ds.findIndex(d => d.id === divisionId);
  if (i < 0 || ds[i].implicit) return { ok: false, code: 'not_found', error: '부를 찾을 수 없습니다.' };
  const j = i + direction;
  const order = ds.map(d => d.id);
  if (j >= 0 && j < ds.length) [order[i], order[j]] = [order[j], order[i]];
  const updates: Record<string, unknown> = {};
  order.forEach((id, k) => { if (ds.find(d => d.id === id)!.order !== k) updates[`divisions/${id}/order`] = k; });
  return { ok: true, divisionId, updates, converted: false };
}

/** 부 참가자 추가·빼기 */
export function planSetEntries(t: DivisionTournamentLike, divisionId: string, add: ReadonlyArray<string>, remove: ReadonlyArray<string> = []): DivisionPlan {
  const d = findDivision(t, divisionId);
  if (!d || d.implicit) return { ok: false, code: 'not_found', error: '부를 찾을 수 없습니다.' };
  const updates: Record<string, unknown> = {};
  for (const id of add) {
    if (!id || /[.#$/[\]]/.test(id)) return { ok: false, code: 'invalid_entry', error: `참가자 ID가 올바르지 않습니다: ${id}` };
    updates[`divisions/${divisionId}/entries/${id}`] = true;
  }
  for (const id of remove) if (id && !/[.#$/[\]]/.test(id)) updates[`divisions/${divisionId}/entries/${id}`] = null;
  return { ok: true, divisionId, updates, converted: false };
}

// ===== 참가 자격 =====

export interface EligibilityPerson {
  name?: string;
  gender?: unknown;
  class?: unknown;
  birthYear?: unknown;
}

export type EligibilityIssue =
  | { code: 'gender'; expected: 'male' | 'female'; actual: string; name: string }
  | { code: 'class'; expected: string[]; actual: string; name: string }
  | { code: 'age'; minAge: number; maxAge: number; age: number; name: string };

/**
 * 참가 자격 검사 (경고용: 관리자가 확인하면 그대로 넣을 수 있다). 모르는 값(성별·등급·출생 연도 없음)은 문제로 보지 않는다.
 * 팀은 명단 선수마다 본다(members).
 */
export function eligibilityIssues(
  eligibility: DivisionEligibility,
  people: ReadonlyArray<EligibilityPerson>,
  refYear?: number,
): EligibilityIssue[] {
  const out: EligibilityIssue[] = [];
  for (const p of people) {
    const name = str(p.name);
    const g = str(p.gender);
    if (eligibility.gender !== 'any' && (g === 'male' || g === 'female') && g !== eligibility.gender) out.push({ code: 'gender', expected: eligibility.gender, actual: g, name });
    const c = str(p.class).trim();
    if (eligibility.classes.length > 0 && c && !eligibility.classes.some(x => x.toLowerCase() === c.toLowerCase())) out.push({ code: 'class', expected: eligibility.classes, actual: c, name });
    const by = typeof p.birthYear === 'number' ? p.birthYear : Number(p.birthYear);
    if (refYear && Number.isFinite(by) && by > 1900 && (eligibility.minAge || eligibility.maxAge)) {
      const age = refYear - by;
      if ((eligibility.minAge && age < eligibility.minAge) || (eligibility.maxAge && age > eligibility.maxAge)) out.push({ code: 'age', minAge: eligibility.minAge, maxAge: eligibility.maxAge, age, name });
    }
  }
  return out;
}

/** 부 선택 해석: 지정한 부(있을 때) → 부가 하나면 그 부 → 모호(null) */
export function resolveDivisionArg(
  t: DivisionTournamentLike | null | undefined,
  arg: unknown,
): { ok: true; divisionId: string } | { ok: false; code: 'division_not_found' | 'division_required'; divisions: Array<{ id: string; name: string }> } {
  const ds = listDivisions(t);
  const summary = ds.map(d => ({ id: d.id, name: d.name }));
  const a = str(arg).trim();
  if (a) {
    const hit = ds.find(d => d.id === a) ?? ds.find(d => nameKey(d.name) === nameKey(a));
    if (hit) return { ok: true, divisionId: hit.id };
    if (!hasDivisionNodes(t) && a === DEFAULT_DIVISION_ID) return { ok: true, divisionId: DEFAULT_DIVISION_ID };
    return { ok: false, code: 'division_not_found', divisions: summary };
  }
  if (ds.length === 1) return { ok: true, divisionId: ds[0].id };
  return { ok: false, code: 'division_required', divisions: summary };
}

/** 경기의 부 이름 (부가 하나뿐인 대회는 '': 화면에 표시하지 않는다) */
export function matchDivisionName(t: DivisionTournamentLike | null | undefined, m: { divisionId?: unknown; stageId?: unknown }): string {
  if (!hasDivisionNodes(t) || listDivisions(t).length < 2) return '';
  return findDivision(t, divisionIdOfMatch(t, m))?.name ?? '';
}

// ===== 대회 만들기(마법사)에서 부 정하기 =====

export interface InitialDivisionInput {
  name: string;
  kind?: DivisionKind;
  eligibility?: Partial<DivisionEligibility>;
  subRankings?: { gender?: boolean };
}

/** 단계 목록을 복사하며 단계 ID를 바꾼다 (흐름 원천 sourceStageId 등 같은 문자열 값도 함께) */
function cloneStagesWithIds(stages: unknown, idMap: ReadonlyMap<string, string>): Data[] {
  const json = JSON.stringify(list(stages).filter(isObj));
  return JSON.parse(json, (_k, v) => (typeof v === 'string' && idMap.has(v) ? idMap.get(v) : v)) as Data[];
}

/**
 * 새 대회 문서(부 없는 모양)를 부가 있는 문서로 바꾼다 (마법사 저장 직전, 순수).
 * 부마다 마법사에서 고른 형식(부 범위 필드: 단계·본선 설정 …)을 복사해 시작한다. 단계 ID는 대회 전체에서 하나뿐이어야 하므로
 * 첫 부는 원래 ID, 다음 부는 '{부ID}_{원래ID}'를 쓴다. 대회 규칙(rules)은 대회 층에 그대로 둔다(모든 부 공통).
 * inputs가 비었거나 이름이 모두 비면 문서를 그대로 돌려준다(부 하나 = 기존 대회 모양).
 */
export function withInitialDivisions<T extends Data>(doc: T, inputs: ReadonlyArray<InitialDivisionInput>, now: number): T {
  const named = inputs.filter(d => d.name.trim());
  if (named.length === 0) return doc;
  const out: Data = { ...doc };
  const scoped: Data = {};
  for (const k of DIVISION_SCOPED_KEYS) {
    if (out[k] !== undefined) scoped[k] = out[k];
    delete out[k];
  }
  const baseKind = divisionKindOfType(doc.type);
  const baseIds = stageIdsOf(scoped.stages);
  const divisions: Record<string, Data> = {};
  const used: string[] = [];
  named.forEach((d, i) => {
    const did = i === 0 ? DEFAULT_DIVISION_ID : newDivisionId(now + i, used);
    used.push(did);
    const idMap = new Map(baseIds.map(id => [id, i === 0 ? id : `${did}_${id}`]));
    const node = cleanNode({ name: d.name, kind: d.kind ?? baseKind, eligibility: d.eligibility, subRankings: d.subRankings }, i, now, baseKind);
    for (const [k, v] of Object.entries(scoped)) {
      node[k] = k === 'stages' ? cloneStagesWithIds(v, idMap) : JSON.parse(JSON.stringify(v));
    }
    divisions[did] = node;
  });
  out.divisions = divisions;
  return out as T;
}
