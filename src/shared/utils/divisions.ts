/**
 * 부(部, division: 남자부·여자부·시니어부·혼성 단체 등) 접근 단일 창구.
 *
 * 한 대회에 여러 부가 있을 수 있다(각자 참가자·형식·규칙·순위, 코트·심판·일정은 공유, 한 선수가 여러 부에 출전 가능).
 * 부 데이터 모델은 shared/rules/divisions.ts(M1d)에 있다. 이 모듈은 관전 화면의 부 고르기·거르기 도우미다.
 * 부 노드가 없는 기존 대회는 기본 부 하나(선택창 없음)로 L1 동작 그대로다.
 */
import type { Match, Tournament } from '../types';
import { divisionView, hasDivisionNodes, listDivisions, primaryDivisionId } from '../rules/divisions';

export interface Division {
  id: string;
  /** 표시 이름 (기본 부는 '' → 화면이 '전체'로 표시) */
  label: string;
  /**
   * 이 부에 속한 스테이지 ID. null이면 대회의 모든 경기.
   * 경기의 stageId가 이 목록의 ID와 같거나 'ID_'로 시작하면 이 부의 경기다.
   */
  stageIds: string[] | null;
  /** 이 부의 순위 규칙을 읽을 스테이지 (규칙 문장·순위 계산 범위) */
  rulesStageId?: string;
  /** 부를 적지 않았고 단계로도 찾지 못한 옛 경기가 속하는 부 (기본 부) */
  primary?: boolean;
}

/** '전체' 선택 값 */
export const ALL_DIVISIONS = '';
export const DEFAULT_DIVISION_ID = 'default';

type TournamentInput = Pick<Tournament, 'id'> & Partial<Tournament>;

/**
 * 대회의 부 목록. 부 노드가 없는 기존 대회는 기본 부 하나(모든 경기).
 * 부가 있으면 부마다 그 부의 단계 ID와 규칙 범위(부 ID)를 준다.
 */
export function getDivisions(tournament: TournamentInput | null | undefined, matches: ReadonlyArray<Pick<Match, 'stageId'>> = []): Division[] {
  void matches;
  if (!tournament || !hasDivisionNodes(tournament as Record<string, unknown>)) return [{ id: DEFAULT_DIVISION_ID, label: '', stageIds: null }];
  const t = tournament as Record<string, unknown>;
  const primary = primaryDivisionId(t);
  return listDivisions(t).map(d => ({ id: d.id, label: d.name, stageIds: d.stageIds, ...(d.id === primary ? { primary: true } : {}) }));
}

function stageMatches(stageId: string | undefined, ids: readonly string[]): boolean {
  if (!stageId) return false;
  return ids.some(id => stageId === id || stageId.startsWith(`${id}_`));
}

type MatchDivisionLike = Pick<Match, 'stageId'> & { divisionId?: string };

/** 경기가 속한 부 ID: 경기의 divisionId → 단계 → 기본 부 (어느 부에도 없으면 null) */
export function divisionOfMatch(m: MatchDivisionLike, divisions: ReadonlyArray<Division>): string | null {
  if (m.divisionId && divisions.some(d => d.id === m.divisionId)) return m.divisionId;
  for (const d of divisions) {
    if (d.stageIds === null || stageMatches(m.stageId, d.stageIds)) return d.id;
  }
  return divisions.find(d => d.primary)?.id ?? null;
}

export function matchInDivision(m: MatchDivisionLike, divisionId: string, divisions: ReadonlyArray<Division>): boolean {
  if (divisionId === ALL_DIVISIONS) return true;
  const d = divisions.find(x => x.id === divisionId);
  if (!d) return true; // 사라진 부를 기억하고 있으면 전체로 본다
  if (d.stageIds === null) return true;
  return divisionOfMatch(m, divisions) === d.id;
}

/** 부로 경기 거르기 ('' = 전체) */
export function filterByDivision<M extends MatchDivisionLike>(matches: ReadonlyArray<M>, divisionId: string, divisions: ReadonlyArray<Division>): M[] {
  if (divisionId === ALL_DIVISIONS) return [...matches];
  return matches.filter(m => matchInDivision(m, divisionId, divisions));
}

/** 선택 UI가 필요한가 (부가 둘 이상일 때만) */
export function hasDivisionChoice(divisions: ReadonlyArray<Division>): boolean {
  return divisions.length > 1;
}

/** 저장된 선택을 지금 목록에 맞춘다 (없어진 부 → 전체). 부가 하나면 항상 전체. */
export function resolveDivisionChoice(saved: string | null | undefined, divisions: ReadonlyArray<Division>): string {
  if (!hasDivisionChoice(divisions)) return ALL_DIVISIONS;
  return saved && divisions.some(d => d.id === saved) ? saved : ALL_DIVISIONS;
}

/** 선수가 출전한 부 (여러 부 가능) */
export function divisionsOfPlayer(playerMatches: ReadonlyArray<MatchDivisionLike>, divisions: ReadonlyArray<Division>): Division[] {
  const ids = new Set<string>();
  for (const m of playerMatches) {
    const id = divisionOfMatch(m, divisions);
    if (id) ids.add(id);
  }
  return divisions.filter(d => ids.has(d.id));
}

/** 규칙을 읽을 스테이지: 지정한 스테이지 → 부의 규칙 스테이지 → 없음(대회 규칙). 부 규칙 층은 부 보기(divisionView)가 더한다. */
export function rulesScopeStageId(divisionId: string, divisions: ReadonlyArray<Division>, stageId?: string): string | undefined {
  if (stageId) return stageId;
  return divisions.find(d => d.id === divisionId)?.rulesStageId;
}

export interface DivisionSlice<T, M> {
  /** 부 ID (부가 없는 대회는 기본 부) */
  id: string;
  /** 부 이름 (부가 하나면 '': 제목을 보이지 않는다) */
  label: string;
  /** 부 보기: 그 부의 단계·규칙·순위 설정 (divisionView). 부가 없는 대회는 대회 그대로 */
  tournament: T;
  matches: M[];
}

/**
 * 순위표·대진·최종 순위처럼 부마다 따로 계산해야 하는 구역의 범위 (M1d).
 * - 부 노드가 없는 기존 대회: 대회 그대로 + 고른 경기 그대로 → L1 동작과 같다.
 * - 부 노드가 하나뿐: 제목 없이 그 부의 보기 하나.
 * - 부를 골랐으면 그 부 하나.
 * - '전체'면 부마다 하나씩(부 순서). 부를 섞어 순위를 내지 않는다.
 */
export function divisionSlices<T extends TournamentInput, M extends MatchDivisionLike>(
  tournament: T,
  matches: ReadonlyArray<M>,
  choice: string,
  divisions: ReadonlyArray<Division>,
): Array<DivisionSlice<T, M>> {
  if (!hasDivisionNodes(tournament as Record<string, unknown>)) {
    return [{ id: divisions[0]?.id ?? DEFAULT_DIVISION_ID, label: '', tournament, matches: filterByDivision(matches, choice, divisions) }];
  }
  // 부 노드가 하나뿐인 대회: 제목 없이 그 부의 보기 하나 (부 범위 필드는 부 노드에 있다)
  if (!hasDivisionChoice(divisions)) {
    const only = divisions[0]?.id ?? DEFAULT_DIVISION_ID;
    return [{ id: only, label: '', tournament: divisionView(tournament as T & Record<string, unknown>, only), matches: [...matches] }];
  }
  const picked = choice === ALL_DIVISIONS ? divisions : divisions.filter(d => d.id === choice);
  return (picked.length ? picked : divisions).map(d => ({
    id: d.id,
    label: d.label || d.id,
    tournament: divisionView(tournament as T & Record<string, unknown>, d.id),
    matches: matches.filter(m => divisionOfMatch(m, divisions) === d.id),
  }));
}

const STORAGE_PREFIX = 'showdown_division_';

/** 대회별로 고른 부 기억 (기기별, 실패해도 무시) */
export function loadDivisionChoice(tournamentId: string): string | null {
  try { return localStorage.getItem(`${STORAGE_PREFIX}${tournamentId}`); } catch { return null; }
}

export function saveDivisionChoice(tournamentId: string, divisionId: string): void {
  try {
    if (divisionId) localStorage.setItem(`${STORAGE_PREFIX}${tournamentId}`, divisionId);
    else localStorage.removeItem(`${STORAGE_PREFIX}${tournamentId}`);
  } catch { /* ignored */ }
}
