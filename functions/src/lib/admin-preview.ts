/**
 * 챗봇 미리보기 (M0i): 결과를 바꾸는 쓰기가 무엇을 바꾸는지 실제로 쓰기 전에 계산한다. 순수 함수 (Firebase 없음).
 *
 * - dryRunAdvancement: 서버 진출 트리거와 같은 코드(lib/advancement.ts processMatchWrite)를 메모리 저장소로 돌려
 *   한 경기의 결과가 바뀌면 다음 경기 몇 개가 바뀌고(연쇄 포함), 몇 개가 충돌(이미 시작·관리자 수정)로 남는지 센다.
 * - 문장은 쉬운 한국어 (시각장애 관리자가 화면 낭독기로 듣는다). 기호(11-9) 대신 "11 대 9".
 */
import {
  processMatchWrite,
  type AdvancementStore,
  type ConflictRecord,
  type MatchData,
} from "./advancement";

type Data = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const clone = <T>(v: T): T => (v === undefined || v === null ? v : JSON.parse(JSON.stringify(v)));

/** "김OO 대 이OO" (팀전은 팀 이름) */
export function matchLabel(m: Data | null | undefined): string {
  if (!m) return "알 수 없는 경기";
  const a = str(m.team1Name) || str(m.player1Name) || "미정";
  const b = str(m.team2Name) || str(m.player2Name) || "미정";
  const round = str(m.roundLabel) || str(m.bracketRound);
  return `${round ? `${round} ` : ""}${a} 대 ${b}`;
}

/** 세트 점수를 말로: "11 대 5, 9 대 11" */
export function setsText(sets: unknown): string {
  const list = Array.isArray(sets) ? sets : sets && typeof sets === "object" ? Object.values(sets as Data) : [];
  const parts = list
    .filter((s): s is Data => !!s && typeof s === "object")
    .map(s => `${Number(s.player1Score) || 0} 대 ${Number(s.player2Score) || 0}`);
  return parts.length ? parts.join(", ") : "점수 없음";
}

/** 승자 이름 (없으면 "승자 없음") */
export function winnerName(m: Data | null | undefined): string {
  if (!m) return "승자 없음";
  const w = str(m.winnerId);
  if (!w) return m.status === "completed" ? "승자 없음" : "결과 없음";
  if (w === str(m.player1Id) || w === str(m.team1Id)) return str(m.team1Name) || str(m.player1Name) || w;
  if (w === str(m.player2Id) || w === str(m.team2Id)) return str(m.team2Name) || str(m.player2Name) || w;
  return w;
}

export interface AdvancementImpact {
  /** 자동으로 바뀌는 다음 경기 (연쇄 포함, 순서대로) */
  updated: Array<{ matchId: string; label: string }>;
  /** 바뀌지 않고 진출 충돌로 기록되는 자리 */
  conflicts: Array<{ matchId: string; side: 1 | 2; reason: string; label: string; currentName: string; expectedName: string }>;
}

/**
 * 한 경기를 before → after로 쓰면 진출 트리거가 무엇을 할지 (연쇄까지). 원본 matches는 바꾸지 않는다.
 * after가 null이면 경기 삭제.
 */
export async function dryRunAdvancement(
  matches: Record<string, MatchData>,
  matchId: string,
  after: MatchData | null,
  tournament: MatchData | null,
  now: number,
): Promise<AdvancementImpact> {
  const all: Record<string, MatchData> = clone(matches) ?? {};
  const original = clone(all);
  const conflicts = new Map<string, ConflictRecord>();
  const pending: Array<{ id: string; before: MatchData | null }> = [];
  const store: AdvancementStore = {
    async getTournament() { return tournament; },
    async getMatches() { return all; },
    async transactMatch(id, update) {
      const cur = all[id] ? clone(all[id]) : null;
      const next = update(cur);
      if (next === undefined) return;
      const before = all[id] ? clone(all[id]) : null;
      if (next === null) delete all[id];
      else all[id] = next;
      pending.push({ id, before });
    },
    async getConflict(d, s) { return conflicts.get(`${d}/${s}`) ?? null; },
    async setConflict(d, s, r) { if (r) conflicts.set(`${d}/${s}`, r); else conflicts.delete(`${d}/${s}`); },
  };
  const before = all[matchId] ? clone(all[matchId]) : null;
  if (after) all[matchId] = clone(after);
  else delete all[matchId];
  const queue: Array<{ id: string; before: MatchData | null; after: MatchData | null }> = [{ id: matchId, before, after }];
  const touched: string[] = [];
  for (let guard = 0; queue.length > 0 && guard < 500; guard++) {
    const job = queue.shift()!;
    pending.length = 0;
    await processMatchWrite(store, job.id, job.before, job.after, now);
    for (const p of pending) {
      if (!touched.includes(p.id) && p.id !== matchId) touched.push(p.id);
      queue.push({ id: p.id, before: p.before, after: all[p.id] ?? null });
    }
  }
  return {
    updated: touched.map(id => ({ matchId: id, label: matchLabel(original[id] ?? all[id]) })),
    conflicts: [...conflicts.values()].map(c => ({
      matchId: c.downstreamMatchId, side: c.side, reason: c.reason,
      label: matchLabel(all[c.downstreamMatchId]), currentName: c.currentName, expectedName: c.expectedName,
    })),
  };
}

/** 진출 영향 문장 (없으면 빈 문자열) */
export function impactText(impact: AdvancementImpact): string {
  const out: string[] = [];
  if (impact.updated.length > 0) {
    const names = impact.updated.slice(0, 5).map(u => u.label).join(", ");
    out.push(`다음 경기 ${impact.updated.length}개가 자동으로 바뀝니다(${names}${impact.updated.length > 5 ? " 외" : ""}).`);
  }
  if (impact.conflicts.length > 0) {
    const names = impact.conflicts.slice(0, 3).map(c => `${c.label}: 지금 ${c.currentName || "빈 자리"}, 와야 할 사람 ${c.expectedName || "빈 자리"}`).join("; ");
    out.push(`이미 시작했거나 관리자가 직접 바꾼 경기 ${impact.conflicts.length}개는 바뀌지 않고 진출 충돌로 기록됩니다(${names}). 충돌은 관리자 화면 또는 resolve_advancement_conflict로 처리합니다.`);
  }
  return out.join(" ");
}
