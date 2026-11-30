/**
 * 서버 도구의 부(division) 범위 (M1d). 대회 하나를 '그 부만 있는 대회'처럼 읽고, 부 범위 필드의 쓰기 경로를 바꾼다.
 * 부 노드가 없는 기존 대회는 대회 그대로(경로도 그대로)라 결과가 바뀌지 않는다.
 * Firebase에 의존하지 않는다(순수). 모델은 shared/rules/divisions.ts.
 */
import {
  divisionNode, divisionView, divisionWritePath, entrantsOfDivision, hasDivisionNodes, matchesOfDivision, primaryDivisionId, scopeTournamentUpdate,
} from "../shared/rules/divisions";

type Data = Record<string, unknown>;

export interface DivisionScope {
  /** DB 원본 */
  raw: Data;
  /** 부 보기 (기존 대회는 raw 그대로) */
  tour: Data;
  /** 부 ID (기존 대회는 'default') */
  did: string;
  /** 부 노드가 있는 대회 */
  multi: boolean;
  /** tournaments/{tid}/ 기준 상대 경로 → 부에 맞춘 상대 경로 (stages, seeds, placeOverrides/…, rules/tiebreakDecisions/…) */
  rel(sub: string): string;
  /** 이 부의 규칙 층 경로 (부가 있으면 divisions/{did}/rules/…, 없으면 rules/…) */
  rulesRel(sub?: string): string;
  /** 대회 노드 갱신 객체를 부에 맞춘다 */
  update(updates: Record<string, unknown>): Record<string, unknown>;
  /** 부의 경기만 */
  matchesOf<M extends { divisionId?: unknown; stageId?: unknown }>(all: ReadonlyArray<M>): M[];
  /** 부의 참가자만 */
  entrantsOf<P extends { id: string }>(people: ReadonlyArray<P>): P[];
}

export function divisionScope(raw: Data, divisionId?: unknown): DivisionScope {
  const multi = hasDivisionNodes(raw);
  const want = typeof divisionId === "string" ? divisionId : "";
  const did = multi ? (want && divisionNode(raw, want) ? want : primaryDivisionId(raw)) : "default";
  const tour = multi ? divisionView(raw, did) : raw;
  return {
    raw, tour, did, multi,
    rel: sub => divisionWritePath(raw, did, sub),
    rulesRel: sub => (multi ? `divisions/${did}/rules${sub ? `/${sub}` : ""}` : `rules${sub ? `/${sub}` : ""}`),
    update: u => scopeTournamentUpdate(raw, did, u),
    matchesOf: all => matchesOfDivision(raw, all, did),
    entrantsOf: people => entrantsOfDivision(raw, people, did),
  };
}
