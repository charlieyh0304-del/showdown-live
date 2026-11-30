/**
 * 순위 조회 핸들러 — get_tournament_rankings
 * chatbot-tools.ts에서 분리됨 (모듈화의 첫 단계)
 */
import { db, asString } from "../db-helpers";
import { aggregateStandings, normalizeResults, resultContextFor } from "../shared/rules/standings";
import { finalPlacementsFor } from "../shared/rules/finalRanking";
import { divisionView, hasDivisionNodes, listDivisions, matchesOfDivision } from "../shared/rules/divisions";

export interface RankingEntry {
  rank: number;
  name: string;
  wins: number;
  losses: number;
  sets: string;
  /** 공동 순위 */
  joint?: boolean;
}

export interface TournamentRankingsResponse {
  tournamentName?: string;
  /** 부(M1d): 부를 골랐을 때 그 부 */
  divisionId?: string;
  divisionName?: string;
  /** 부가 여러 개인 대회에서 부를 고르지 않으면 부마다 순위 */
  divisions?: TournamentRankingsResponse[];
  tournamentType?: "team" | "individual";
  totalMatches?: number;
  completedMatches?: number;
  rankings?: RankingEntry[];
  error?: string;
  message?: string;
}

/**
 * 대회 순위 조회
 * - 본선이 있으면 대진 결과로 (shared/rules/finalRanking)
 * - 대진이 없으면 순위표 + 대회 동률 규칙
 */
export async function getTournamentRankings(
  tid: string,
  topN?: number,
  divisionId?: string,
): Promise<TournamentRankingsResponse> {
  // 대회 정보
  const tSnap = await db.ref(`tournaments/${tid}`).once("value");
  if (!tSnap.exists()) return { error: "대회를 찾을 수 없습니다." };
  const raw = tSnap.val() as Record<string, unknown>;
  const tName = asString(raw.name);

  // 모든 완료 경기
  const mSnap = await db.ref(`matches/${tid}`).once("value");
  if (!mSnap.exists()) return { tournamentName: tName, rankings: [], message: "경기 정보 없음" };
  const everyMatch = Object.values(mSnap.val() as Record<string, Record<string, unknown>>);
  if (!hasDivisionNodes(raw)) return rankingsOf(raw, everyMatch, tName, topN);
  // 부(M1d): 순위는 부마다 따로. 부를 고르지 않으면 모든 부.
  const ds = listDivisions(raw);
  const pick = divisionId ? ds.filter(d => d.id === divisionId || d.name === divisionId) : ds;
  if (divisionId && pick.length === 0) return { error: `부를 찾을 수 없습니다: ${divisionId}`, divisions: ds.map(d => ({ divisionId: d.id, divisionName: d.name })) };
  const per = pick.map(d => ({ ...rankingsOf(divisionView(raw, d.id), matchesOfDivision(raw, everyMatch, d.id), tName, topN), divisionId: d.id, divisionName: d.name }));
  return per.length === 1 ? per[0] : { tournamentName: tName, divisions: per };
}

function rankingsOf(tData: Record<string, unknown>, allMatches: Array<Record<string, unknown>>, tName: string, topN?: number): TournamentRankingsResponse {
  const isTeamT = tData.type === "team" || tData.type === "randomTeamLeague";

  // 최종 순위: 대진 결과(결승 → 3/4위전 → 순위결정전 → 라운드), 대진이 없으면 순위표 + 동률 규칙.
  // 순위표/통계는 대회 규칙(shared/rules)의 점수 규칙·부전승 집계 설정을 따른다.
  const ctx = resultContextFor(tData, "stats");
  const statRows = aggregateStandings(normalizeResults(allMatches, ctx), ctx.rules);
  const rankings: RankingEntry[] = finalPlacementsFor(allMatches, tData).map(p => {
    const st = statRows.get(p.id);
    return {
      rank: p.place,
      name: p.name,
      wins: st?.wins || 0,
      losses: st?.losses || 0,
      sets: st ? `${st.setsWon}-${st.setsLost}` : "",
      ...(p.joint ? { joint: true } : {}),
    };
  });

  const finalRankings = topN ? rankings.slice(0, topN) : rankings;
  return {
    tournamentName: tName,
    tournamentType: isTeamT ? "team" : "individual",
    totalMatches: allMatches.length,
    completedMatches: allMatches.filter(m => m.status === "completed").length,
    rankings: finalRankings,
  };
}
