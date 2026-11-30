/**
 * 관리자 화면의 부(division) 범위 (M1d). 대회 상세는 고른 부 하나를 '그 부만 있는 대회'처럼 탭에 넘긴다:
 * - 읽기: divisionView(대회) · 그 부의 경기 · 그 부의 참가자(개인 부 = 선수, 단체 부 = 팀).
 * - 쓰기: 대회 갱신은 부 경로로(scopeTournamentUpdate, 규칙 쓰기는 부 규칙 층), 새 경기에 divisionId,
 *   경기 일괄 교체는 그 부의 경기만, 팀 일괄 교체는 그 부의 팀만, 선수 추가는 부 참가자로도.
 * 부 노드가 없는 기존 대회는 모든 함수가 그대로 통과한다(결과가 바뀌지 않는다).
 * 순수 함수 (Firebase 의존 없음). 모델은 shared/rules/divisions.ts.
 */
import {
  DIVISION_SCOPED_KEYS, divisionIdOfMatch, divisionsOfParticipant, divisionView, eligibilityIssues, entrantsOfDivision, findDivision,
  hasDivisionNodes, matchesOfDivision, primaryDivisionId, scopeTournamentUpdate, type DivisionInfo, type EligibilityIssue,
} from '../rules/divisions';
import type { Match, Player, Team, Tournament } from '../types';

type MatchRef = { divisionId?: unknown; stageId?: unknown };

export interface AdminDivisionScope {
  multi: boolean;
  /** 고른 부 ID (기존 대회는 'default') */
  did: string;
  division: DivisionInfo | null;
  /** 부 보기 */
  view: Tournament;
  matchesOf<M extends MatchRef>(all: ReadonlyArray<M>): M[];
  entrantsOf<P extends { id: string }>(all: ReadonlyArray<P>): P[];
  /** 대회 노드 갱신 객체 → 부 경로 (rules/… 쓰기는 부 규칙 층) */
  scopeUpdate(updates: Record<string, unknown>): Record<string, unknown>;
  /** 새 경기에 부를 적는다 */
  stamp<M extends object>(m: M): M & { divisionId?: string };
  /** 경기 일괄 교체에서 지워도 되는 기존 경기 (그 부의 경기만) */
  inScope(m: Partial<Match>): boolean;
}

export function adminDivisionScope(tournament: Tournament, divisionId: string | null | undefined): AdminDivisionScope {
  const multi = hasDivisionNodes(tournament);
  const did = multi ? (divisionId && findDivision(tournament, divisionId) ? divisionId : primaryDivisionId(tournament)) : 'default';
  const view = multi ? divisionView(tournament, did) : tournament;
  return {
    multi, did, view,
    division: findDivision(tournament, did),
    matchesOf: all => (multi ? matchesOfDivision(tournament, all, did) : [...all]),
    entrantsOf: all => (multi ? entrantsOfDivision(tournament, all, did) : [...all]),
    scopeUpdate: u => (multi ? scopeTournamentUpdate(tournament, did, u, { rulesLayer: 'division' }) : u),
    stamp: m => (multi ? { ...m, divisionId: did } : m),
    inScope: m => !multi || divisionIdOfMatch(tournament, m as MatchRef) === did,
  };
}

/** 부 참가자 넣기·빼기 (루트 기준 경로) */
export function entryPaths(tid: string, did: string, add: ReadonlyArray<string>, remove: ReadonlyArray<string> = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const id of add) if (id) out[`tournaments/${tid}/divisions/${did}/entries/${id}`] = true;
  for (const id of remove) if (id) out[`tournaments/${tid}/divisions/${did}/entries/${id}`] = null;
  return out;
}

/**
 * 부의 팀을 주어진 목록으로 바꾸는 루트 기준 다중 경로 갱신 (랜덤 팀 추첨·팀 추가/삭제).
 * 다른 부의 팀은 건드리지 않는다. 다른 부의 팀과 ID가 겹치는 새 팀은 부 ID를 붙여 새 ID를 준다.
 */
export function divisionTeamsWrite(
  tid: string,
  tournament: Tournament,
  did: string,
  allTeams: ReadonlyArray<Team>,
  next: ReadonlyArray<Team>,
): { updates: Record<string, unknown>; teams: Team[] } {
  const mine = new Set(entrantsOfDivision(tournament, allTeams, did).map(t => t.id));
  const others = new Set(allTeams.filter(t => !mine.has(t.id)).map(t => t.id));
  const teams = next.map(t => (others.has(t.id) ? { ...t, id: `${did}_${t.id}` } : t));
  const keep = new Set(teams.map(t => t.id));
  const updates: Record<string, unknown> = {};
  for (const id of mine) {
    if (keep.has(id)) continue;
    updates[`teams/${tid}/${id}`] = null;
    updates[`tournaments/${tid}/divisions/${did}/entries/${id}`] = null;
  }
  for (const t of teams) {
    updates[`teams/${tid}/${t.id}`] = JSON.parse(JSON.stringify(t));
    updates[`tournaments/${tid}/divisions/${did}/entries/${t.id}`] = true;
  }
  return { updates, teams };
}

/**
 * 부에서 선수 빼기: 부 참가자 목록에서 빼고, 다른 부에도 팀에도 없는 선수만 대회 명부에서 지운다.
 * 반환: 루트 기준 경로 + 명부에서도 지웠는지.
 */
export function removePlayerFromDivision(
  tid: string,
  tournament: Tournament,
  did: string,
  playerId: string,
  teams: ReadonlyArray<Team>,
): { updates: Record<string, unknown>; deletedFromRoster: boolean } {
  const updates = entryPaths(tid, did, [], [playerId]);
  const elsewhere = divisionsOfParticipant(tournament, playerId, teams).some(d => d.id !== did);
  if (!elsewhere) updates[`tournamentPlayers/${tid}/${playerId}`] = null;
  return { updates, deletedFromRoster: !elsewhere };
}

/** 대회 연도 (나이 자격 계산용) */
export function tournamentYear(t: Pick<Tournament, 'date'> | null | undefined): number {
  const y = Number(String(t?.date ?? '').slice(0, 4));
  return Number.isFinite(y) && y > 1900 ? y : new Date().getFullYear();
}

/** 참가자(선수 또는 팀) 하나의 자격 문제. 팀은 명단 선수마다 본다. */
export function entrantEligibilityIssues(
  division: DivisionInfo,
  entrant: { id: string; name?: string } & Partial<Pick<Player, 'gender' | 'class'>> & { memberIds?: unknown; roster?: unknown },
  players: ReadonlyArray<Pick<Player, 'id' | 'name' | 'gender' | 'class'>>,
  refYear: number,
  birthYears: Readonly<Record<string, number | undefined>> = {},
): EligibilityIssue[] {
  if (division.kind === 'team') {
    const ids = new Set<string>([
      ...(Array.isArray(entrant.memberIds) ? entrant.memberIds.map(String) : []),
      ...(Array.isArray(entrant.roster) ? (entrant.roster as Array<{ playerId?: unknown }>).map(r => String(r?.playerId ?? '')).filter(Boolean) : []),
    ]);
    const members = players.filter(p => ids.has(p.id)).map(p => ({ name: p.name, gender: p.gender, class: p.class, birthYear: birthYears[p.id] }));
    return eligibilityIssues(division.eligibility, members, refYear);
  }
  return eligibilityIssues(division.eligibility, [{ name: entrant.name, gender: entrant.gender, class: entrant.class, birthYear: birthYears[entrant.id] }], refYear);
}

// ===== 규칙 편집기의 층 (M1d) =====

/** 규칙 탭의 편집 층: 대회 전체(모든 부 공통) 또는 고른 부 */
export type RulesLayer = 'tournament' | 'division';

/**
 * 규칙 편집기에 넘길 대회 모양 (순수).
 * - 부가 없는 대회: 대회 그대로.
 * - 대회 층: 부 노드를 뺀 대회 (단계는 부에 있으므로 단계별 덮어쓰기는 부 층에서 한다).
 * - 부 층: 부 보기에서 rules = 부 규칙, inheritedRules = 대회 규칙(그 아래 층). 단계는 그 부의 단계.
 *   resolveCompetitionRules가 inheritedRules를 대회 층으로 풀어서 유효 값 미리보기가 실제 해석과 같다.
 */
export function rulesEditorSubject(tournament: Tournament, divisionId: string | null | undefined, layer: RulesLayer): Tournament {
  if (!hasDivisionNodes(tournament)) return tournament;
  if (layer === 'tournament') {
    const { divisions: _d, activeDivisionId: _a, ...rest } = tournament;
    void _d; void _a;
    return { ...rest, stages: [] } as Tournament;
  }
  const did = divisionId && findDivision(tournament, divisionId) ? divisionId : primaryDivisionId(tournament);
  const view = divisionView(tournament, did);
  const node = (tournament.divisions?.[did] ?? {}) as { rules?: unknown };
  const { divisions: _d, activeDivisionId: _a, ...rest } = view;
  void _d; void _a;
  return { ...rest, rules: (node.rules && typeof node.rules === 'object' ? node.rules : {}) as Tournament['rules'], inheritedRules: tournament.rules ?? {} } as Tournament;
}

/** 부 층으로 저장할 수 있는 키 (규칙·단계·부의 레거시 본선/예선 설정). 그 밖(gameConfig 등 대회 전체 레거시)은 버린다. */
const DIVISION_RULE_KEYS = ['rules', 'stages', 'finalsConfig', 'qualifyingConfig', 'rankingMatchConfig'];

/**
 * 규칙 편집기 저장 객체 → 대회 노드 갱신 객체 (순수).
 * 부 층: 'rules/…' → 'divisions/{did}/rules/…', 'stages/…'·'finalsConfig/…' → 'divisions/{did}/…'. 대회 전체 레거시 필드는 쓰지 않는다
 * (부 규칙이 대회의 gameConfig를 바꾸면 다른 부까지 바뀐다). 대회 층: 부가 있는 대회에서는 단계·부 범위 필드를 쓰지 않는다.
 */
export function rulesLayerPayload(tournament: Tournament, divisionId: string | null | undefined, layer: RulesLayer, payload: Record<string, unknown>): Record<string, unknown> {
  if (!hasDivisionNodes(tournament)) return payload;
  const out: Record<string, unknown> = {};
  if (layer === 'tournament') {
    const scoped = new Set<string>(DIVISION_SCOPED_KEYS);
    for (const [k, v] of Object.entries(payload)) if (!scoped.has(k.split('/')[0])) out[k] = v;
    return out;
  }
  const did = divisionId && findDivision(tournament, divisionId) ? divisionId : primaryDivisionId(tournament);
  for (const [k, v] of Object.entries(payload)) {
    if (DIVISION_RULE_KEYS.includes(k.split('/')[0])) out[`divisions/${did}/${k}`] = v;
  }
  return out;
}

/**
 * 부 탭에 보일 선수 (순수). 개인 부 = 부 참가자인 선수. 단체 부 = 부 팀의 명단 선수 + 부 참가자로 적힌 선수(랜덤 팀 추첨 대상).
 * 부가 없는 대회는 전원.
 */
export function divisionPlayers(tournament: Tournament, did: string, players: ReadonlyArray<Player>, teams: ReadonlyArray<Team>): Player[] {
  if (!hasDivisionNodes(tournament)) return [...players];
  const d = findDivision(tournament, did);
  if (!d) return [];
  const ids = new Set(d.entries ?? []);
  if (d.kind === 'team') {
    for (const tm of teams) {
      if (!ids.has(tm.id)) continue;
      for (const id of tm.memberIds ?? []) ids.add(id);
      for (const r of (Array.isArray(tm.roster) ? tm.roster : [])) if (r?.playerId) ids.add(r.playerId);
    }
  }
  return players.filter(p => ids.has(p.id));
}

/** 참가자(선수·팀)가 나가는 다른 부 이름 (지금 부 제외). 화면에 '다른 부: 여자부'로 보인다. */
export function otherDivisionNames(tournament: Tournament, did: string, id: string, teams: ReadonlyArray<Team>): string[] {
  if (!hasDivisionNodes(tournament)) return [];
  return divisionsOfParticipant(tournament, id, teams).filter(d => d.id !== did).map(d => d.name);
}

/** 번역 함수 (i18next t와 같은 모양) */
type Translate = (key: string, opts?: Record<string, unknown>) => string;

/** 자격 문제 한 줄 (관리자 화면·확인 창) */
export function eligibilityIssueText(i: EligibilityIssue, t: Translate): string {
  if (i.code === 'gender') return t('admin.divisions.issue.gender', { name: i.name, expected: t(`admin.divisions.gender.${i.expected}`), actual: t(`admin.divisions.gender.${i.actual}`) });
  if (i.code === 'class') return t('admin.divisions.issue.class', { name: i.name, expected: i.expected.join('·'), actual: i.actual });
  return t('admin.divisions.issue.age', { name: i.name, age: i.age, min: i.minAge || '-', max: i.maxAge || '-' });
}

// ===== 부 안 성별 보조 순위 (혼성 부, 부록 5) =====

export interface GenderSubRank {
  gender: 'male' | 'female';
  /** 그 성별 안의 순위 (1 = 그 성별 최고 순위) */
  subPlace: number;
  /** 부 최종 순위 */
  place: number;
  id: string;
  name: string;
}

/**
 * 부 최종 순위 → 성별마다 순위(여자 최고 순위 등). 성별을 모르는 참가자는 빼고, 공동 순위는 같은 보조 순위.
 * 순수 함수. 부가 subRankings.gender를 켰을 때 관리자·관전 화면이 보인다.
 */
export function genderSubRankings(
  placements: ReadonlyArray<{ id: string; name: string; place: number }>,
  genderOf: (id: string) => string | undefined,
): GenderSubRank[] {
  const out: GenderSubRank[] = [];
  for (const g of ['female', 'male'] as const) {
    const mine = [...placements].filter(p => genderOf(p.id) === g).sort((a, b) => a.place - b.place);
    mine.forEach((p, i) => {
      const prev = out[out.length - 1];
      const subPlace = i > 0 && prev && prev.gender === g && prev.place === p.place ? prev.subPlace : i + 1;
      out.push({ gender: g, subPlace, place: p.place, id: p.id, name: p.name });
    });
  }
  return out;
}
