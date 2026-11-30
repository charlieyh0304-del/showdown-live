/**
 * 조회(read-only) 핸들러 모음
 * - list_tournaments, get_tournament
 * - list_players, list_matches, list_courts, list_referees
 * - get_schedule, list_teams
 */
import { db } from "../db-helpers";
import { currentTesterScope } from "../lib/actor";
import { filterRegistry } from "../shared/rules/testMode";
import { divisionIdOfMatch, divisionsOfParticipant, hasDivisionNodes, listDivisions, matchesOfDivision, resolveDivisionArg } from "../shared/rules/divisions";

type Data = Record<string, unknown>;

/** 부(M1d) 요약: 이름·종류·자격·참가자 수·단계 수 (부가 없는 대회는 빈 배열) */
export function divisionSummary(t: Data): Array<Data> {
  if (!hasDivisionNodes(t)) return [];
  return listDivisions(t).map(d => ({ id: d.id, name: d.name, kind: d.kind, order: d.order, eligibility: d.eligibility, entryCount: d.entries?.length ?? 0, stageIds: d.stageIds }));
}

export async function listTournaments(): Promise<string> {
  const snap = await db.ref("tournaments").once("value");
  if (!snap.exists()) return JSON.stringify([]);
  const list = Object.entries(snap.val()).map(([id, v]) => {
    const t = v as Record<string, unknown>;
    return { id, name: t.name, date: t.date, status: t.status, type: t.type, formatType: t.formatType };
  });
  return JSON.stringify(list);
}

export async function getTournament(tid: string): Promise<string> {
  const snap = await db.ref(`tournaments/${tid}`).once("value");
  if (!snap.exists()) return JSON.stringify({ error: "대회를 찾을 수 없습니다." });
  const t = snap.val() as Data;
  const divs = divisionSummary(t);
  return JSON.stringify({ id: tid, ...t, ...(divs.length ? { divisionList: divs } : {}) });
}

/** 부(M1d): 부가 있는 대회는 선수마다 나가는 부(divisions)를 붙이고, divisionId를 주면 그 부의 참가자만 */
export async function listPlayers(tid?: string, divisionId?: string): Promise<string> {
  const path = tid ? `tournamentPlayers/${tid}` : "players";
  const snap = await db.ref(path).once("value");
  if (!snap.exists()) return JSON.stringify([]);
  let list: Array<Data & { id: string }> = Object.entries(snap.val()).map(([id, v]) => ({ id, ...(v as object) }));
  if (tid) {
    const t = ((await db.ref(`tournaments/${tid}`).once("value")).val() ?? {}) as Data;
    if (hasDivisionNodes(t)) {
      const teams = Object.entries(((await db.ref(`teams/${tid}`).once("value")).val() ?? {}) as Record<string, Data>).map(([id, tm]) => ({ ...tm, id }));
      list = list.map(p => ({ ...p, divisions: divisionsOfParticipant(t, p.id, teams).map(d => d.name) }));
      if (divisionId) {
        const r = resolveDivisionArg(t, divisionId);
        if (!r.ok) return JSON.stringify({ error: `부를 찾을 수 없습니다: ${divisionId}`, code: r.code, divisions: r.divisions });
        const ids = new Set(listDivisions(t).find(d => d.id === r.divisionId)?.entries ?? []);
        list = list.filter(p => ids.has(p.id));
      }
    }
  }
  return JSON.stringify(list.slice(0, 100));
}

export async function listMatches(tid: string, statusFilter?: string, divisionId?: string): Promise<string> {
  const snap = await db.ref(`matches/${tid}`).once("value");
  if (!snap.exists()) return JSON.stringify({ matches: [], summary: "경기 없음" });
  type ME = Record<string, unknown> & { id: string };
  let rawList: ME[] = Object.entries(snap.val()).map(([id, v]) => ({ id, ...(v as Record<string, unknown>) }));
  // 부(M1d): 경기마다 부 이름, divisionId를 주면 그 부만
  const tour = ((await db.ref(`tournaments/${tid}`).once("value")).val() ?? {}) as Data;
  const multi = hasDivisionNodes(tour);
  const divName = new Map(listDivisions(tour).map(d => [d.id, d.name]));
  if (multi && divisionId) {
    const r = resolveDivisionArg(tour, divisionId);
    if (!r.ok) return JSON.stringify({ error: `부를 찾을 수 없습니다: ${divisionId}`, code: r.code, divisions: r.divisions });
    rawList = matchesOfDivision(tour, rawList as Array<ME & { divisionId?: unknown; stageId?: unknown }>, r.divisionId);
  }
  let filtered = rawList;
  if (statusFilter) filtered = filtered.filter(m => m.status === statusFilter);

  const total = rawList.length;
  const pending = rawList.filter(m => m.status === "pending").length;
  const completed = rawList.filter(m => m.status === "completed").length;
  const inProgress = rawList.filter(m => m.status === "in_progress").length;

  const compact = filtered.map(m => {
    const sets = (m.sets || []) as Array<{ player1Score: number; player2Score: number }>;
    const score = sets.map(s => `${s.player1Score}-${s.player2Score}`).join(", ");
    const winner = m.winnerId ? (m.winnerId === (m.player1Id || m.team1Id) ? (m.player1Name || m.team1Name) : (m.player2Name || m.team2Name)) : null;
    return {
      id: m.id, status: m.status,
      p1: m.player1Name || m.team1Name || "", p2: m.player2Name || m.team2Name || "",
      score, winner: winner || "",
      groupId: m.groupId, stageId: m.stageId,
      ...(multi ? { division: divName.get(divisionIdOfMatch(tour, m as { divisionId?: unknown; stageId?: unknown })) } : {}),
      bracketRound: m.bracketRound, roundLabel: m.roundLabel,
    };
  });

  const groups: Record<string, typeof compact> = {};
  const finals: typeof compact = [];
  const classification: typeof compact = [];
  for (const m of compact) {
    const sid = (m.stageId as string) || "";
    if (sid.includes("finals") || sid.includes("3rd")) {
      finals.push(m);
    } else if (sid.includes("class") || sid.includes("ranking")) {
      classification.push(m);
    } else if (m.groupId) {
      if (!groups[m.groupId as string]) groups[m.groupId as string] = [];
      groups[m.groupId as string].push(m);
    } else {
      finals.push(m);
    }
  }

  return JSON.stringify({
    summary: `전체 ${total}경기 (완료 ${completed}, 진행 ${inProgress}, 대기 ${pending})`,
    groups, finals, classification,
  });
}

/** 테스터가 부르면 자기 몫(isTest + ownerUid)만, 그 밖에는 전부 (T1) */
function scopedRegistry(all: Record<string, object>): Record<string, object> {
  const scope = currentTesterScope();
  return scope ? filterRegistry(all, scope) : all;
}

export async function listCourts(): Promise<string> {
  const snap = await db.ref("courts").once("value");
  if (!snap.exists()) return JSON.stringify([]);
  return JSON.stringify(Object.entries(scopedRegistry(snap.val())).map(([id, v]) => ({ id, ...(v as object) })));
}

export async function listReferees(): Promise<string> {
  const snap = await db.ref("referees").once("value");
  if (!snap.exists()) return JSON.stringify([]);
  // PIN(해시)은 모델·대화에 내보내지 않는다 — 설정 여부만
  return JSON.stringify(Object.entries(scopedRegistry(snap.val())).map(([id, v]) => {
    const { pin, ...rest } = v as Record<string, unknown>;
    return { id, ...rest, hasPin: typeof pin === "string" && pin.length > 0 };
  }));
}

export async function getSchedule(tid: string): Promise<string> {
  const snap = await db.ref(`schedule/${tid}`).once("value");
  if (!snap.exists()) return JSON.stringify([]);
  return JSON.stringify(Object.entries(snap.val()).map(([id, v]) => ({ id, ...(v as object) })));
}

export async function listTeams(tid: string): Promise<string> {
  const snap = await db.ref(`teams/${tid}`).once("value");
  if (!snap.exists()) return JSON.stringify([]);
  return JSON.stringify(Object.entries(snap.val()).map(([id, v]) => ({ id, ...(v as object) })));
}
