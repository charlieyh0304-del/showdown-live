/**
 * Player CRUD 핸들러
 */
import { db } from "../db-helpers";
import { divisionScope } from "../lib/division-scope";
import { planSetEntries } from "../shared/rules/divisions";

/** 부(M1d): 부가 있는 대회면 고른 부(divisionId, 없으면 첫 부)의 참가자로도 넣는다 */
export async function addPlayersBulk(
  players: Array<{ name: string; club?: string; class?: string; gender?: string }>,
  tid?: string,
  divisionId?: string,
): Promise<string> {
  const basePath = tid ? `tournamentPlayers/${tid}` : "players";
  const now = Date.now();
  const bulk: Record<string, unknown> = {};
  const ids: string[] = [];
  for (const p of players) {
    const key = db.ref(basePath).push().key!;
    bulk[`${basePath}/${key}`] = { name: p.name, club: p.club || "", class: p.class || "", gender: p.gender || "", createdAt: now };
    ids.push(key);
  }
  let divisionName = "";
  if (tid) {
    const raw = (await db.ref(`tournaments/${tid}`).once("value")).val() as Record<string, unknown> | null;
    const scope = raw ? divisionScope(raw, divisionId) : null;
    if (scope?.multi) {
      const plan = planSetEntries(scope.raw, scope.did, ids);
      if (plan.ok) for (const [k, v] of Object.entries(plan.updates)) bulk[`tournaments/${tid}/${k}`] = v;
      divisionName = String((scope.raw.divisions as Record<string, { name?: string }>)[scope.did]?.name ?? scope.did);
    }
  }
  await db.ref().update(bulk);
  return JSON.stringify({ success: true, count: players.length, ids, ...(divisionName ? { divisionName } : {}), message: `${players.length}명 추가 완료${divisionName ? ` (${divisionName})` : ""}` });
}

export async function deletePlayer(playerId: string, tid?: string): Promise<string> {
  const path = tid ? `tournamentPlayers/${tid}/${playerId}` : `players/${playerId}`;
  await db.ref(path).remove();
  if (tid) {
    // 부(M1d): 모든 부의 참가자 목록에서도 뺀다
    const divs = (await db.ref(`tournaments/${tid}/divisions`).once("value")).val() as Record<string, unknown> | null;
    const bulk: Record<string, unknown> = {};
    for (const did of Object.keys(divs ?? {})) bulk[`tournaments/${tid}/divisions/${did}/entries/${playerId}`] = null;
    if (Object.keys(bulk).length > 0) await db.ref().update(bulk);
  }
  return JSON.stringify({ success: true, message: "선수 삭제 완료" });
}
