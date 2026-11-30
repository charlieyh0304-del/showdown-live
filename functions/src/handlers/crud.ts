/**
 * 단순 CRUD 핸들러 — courts, referees, players, teams
 */
import { db, hashPinPBKDF2 } from "../db-helpers";
import { cleanRosterEntry, staffOf } from "../shared/rules/teamComposition";
import { rosterForLegacyMembers } from "../lib/team-ops";
import { divisionScope } from "../lib/division-scope";
import { hasDivisionNodes, listDivisions, planSetEntries } from "../shared/rules/divisions";
import { currentTesterScope, ownerStampForRegistry, stripOwnershipForTester } from "../lib/actor";
import { filterRegistry, inRegistryScope, registryScopeOf } from "../shared/rules/testMode";

// ===== Courts =====
export async function addCourt(name: string, location?: string): Promise<string> {
  const existing = await db.ref("courts").once("value");
  if (existing.exists()) {
    // 같은 이름 재사용은 같은 명부 범위(테스터: 자기 코트, 그 밖: 실제 코트) 안에서만
    for (const [cid, cv] of Object.entries(existing.val() as Record<string, { name: string; ownerUid?: unknown; isTest?: unknown }>)) {
      if (cv.name === name && inRegistryScope(cv, currentTesterScope())) {
        return JSON.stringify({ success: true, courtId: cid, message: `코트 "${name}"은(는) 이미 등록되어 있습니다. (기존 ID: ${cid})`, existing: true });
      }
    }
  }
  const newRef = db.ref("courts").push();
  await newRef.set({ name, location: location || "", assignedReferees: [], ...ownerStampForRegistry(), createdAt: Date.now() });
  return JSON.stringify({ success: true, courtId: newRef.key, message: `코트 "${name}" 추가 완료` });
}

export async function deleteCourt(cid: string): Promise<string> {
  await db.ref(`courts/${cid}`).remove();
  return JSON.stringify({ success: true, message: "코트 삭제 완료" });
}

export async function updateCourt(cid: string, fields: Record<string, unknown>): Promise<string> {
  await db.ref(`courts/${cid}`).update(stripOwnershipForTester(fields));
  return JSON.stringify({ success: true, message: "코트 정보 수정 완료" });
}

// ===== Referees =====
export async function addReferee(name: string, role?: string, pin?: string): Promise<string> {
  const existing = await db.ref("referees").once("value");
  if (existing.exists()) {
    for (const [rid, rv] of Object.entries(existing.val() as Record<string, { name: string; ownerUid?: unknown; isTest?: unknown }>)) {
      if (rv.name === name && inRegistryScope(rv, currentTesterScope())) {
        return JSON.stringify({ success: true, refereeId: rid, message: `심판 "${name}"은(는) 이미 등록되어 있습니다. (기존 ID: ${rid})`, existing: true });
      }
    }
  }
  // PIN 입력 시 PBKDF2 (salt:hash 형식) 로 해싱하여 저장. 클라이언트와 동일 포맷.
  let pinHashed: string | undefined;
  if (typeof pin === "string" && pin.length > 0) {
    const crypto = await import("crypto");
    const salt = crypto.randomBytes(16).toString("hex");
    pinHashed = await hashPinPBKDF2(pin, salt);
  }
  const newRef = db.ref("referees").push();
  const data: Record<string, unknown> = { name, role: role || "main", ...ownerStampForRegistry(), createdAt: Date.now() };
  if (pinHashed) data.pin = pinHashed;
  await newRef.set(data);
  return JSON.stringify({ success: true, refereeId: newRef.key, message: `심판 "${name}" 추가 완료${pinHashed ? " (PIN 설정됨)" : ""}` });
}

export async function deleteReferee(rid: string): Promise<string> {
  await db.ref(`referees/${rid}`).remove();
  return JSON.stringify({ success: true, message: "심판 삭제 완료" });
}

export async function updateReferee(rid: string, fields: Record<string, unknown>): Promise<string> {
  const data: Record<string, unknown> = { ...stripOwnershipForTester(fields) };
  // PIN은 관리자 화면처럼 PBKDF2(salt:hash)로만 저장한다 (평문 저장 금지)
  if ("pin" in data) {
    const pin = data.pin;
    delete data.pin;
    if (typeof pin === "string" && pin.length > 0) {
      if (pin.length < 4) return JSON.stringify({ error: "PIN은 4자리 이상입니다." });
      const crypto = await import("crypto");
      data.pin = await hashPinPBKDF2(pin, crypto.randomBytes(16).toString("hex"));
    }
  }
  await db.ref(`referees/${rid}`).update(data);
  return JSON.stringify({ success: true, message: "심판 정보 수정 완료" });
}

export async function bulkAssignReferees(btid: string): Promise<string> {
  const mSnap = await db.ref(`matches/${btid}`).once("value");
  const rSnap = await db.ref("referees").once("value");
  const tSnap = await db.ref(`tournaments/${btid}`).once("value");
  if (!mSnap.exists()) return JSON.stringify({ error: "경기가 없습니다." });
  // 대회의 명부 범위 안 심판만 (테스트 대회 = 그 테스터의 심판, 실제 대회 = 실제 심판)
  const refList = Object.entries(filterRegistry(rSnap.exists() ? rSnap.val() as Record<string, { name: string }> : {}, registryScopeOf(tSnap.val())));
  if (refList.length === 0) return JSON.stringify({ error: "심판이 없습니다." });
  const bulkR: Record<string, unknown> = {};
  let rIdx = 0;
  let cnt = 0;
  for (const [mid, mv] of Object.entries(mSnap.val() as Record<string, Record<string, unknown>>)) {
    if (mv.refereeId || mv.status === "completed") continue;
    const [refId, refData] = refList[rIdx % refList.length];
    bulkR[`matches/${btid}/${mid}/refereeId`] = refId;
    bulkR[`matches/${btid}/${mid}/refereeName`] = refData.name;
    rIdx++;
    cnt++;
  }
  if (cnt > 0) await db.ref().update(bulkR);
  return JSON.stringify({ success: true, count: cnt, message: `${cnt}경기에 심판 자동 배정 완료` });
}

// ===== Players =====
export async function updatePlayer(pid: string, ptid: string | undefined, fields: Record<string, unknown>): Promise<string> {
  const pPath = ptid ? `tournamentPlayers/${ptid}/${pid}` : `players/${pid}`;
  await db.ref(pPath).update(fields);
  return JSON.stringify({ success: true, message: "선수 정보 수정 완료" });
}

// ===== Teams =====
/** 부(M1d): 부가 있는 대회면 고른 부(divisionId, 없으면 첫 단체 부)의 참가자로도 넣는다 */
export async function addTeam(ttid: string, name: string, memberIds: string[], memberNames: string[], coachName?: string, divisionId?: string): Promise<string> {
  const ids = memberIds || [];
  const names = memberNames || [];
  if (ids.length === 0 && names.length === 0) {
    return JSON.stringify({ error: "팀에 최소 1명의 선수가 있어야 합니다." });
  }
  const tRef = db.ref(`teams/${ttid}`).push();
  const teamPayload: Record<string, unknown> = {
    name,
    memberIds: memberIds || [],
    memberNames: memberNames || [],
    createdAt: Date.now(),
  };
  if (coachName) teamPayload.coachName = coachName;
  await tRef.set(teamPayload);
  const raw = (await db.ref(`tournaments/${ttid}`).once("value")).val() as Record<string, unknown> | null;
  if (raw && hasDivisionNodes(raw)) {
    const teamDivision = divisionId || listDivisions(raw).find(d => d.kind === "team")?.id || "";
    const scope = divisionScope(raw, teamDivision);
    const plan = planSetEntries(scope.raw, scope.did, [tRef.key!]);
    if (plan.ok) await db.ref(`tournaments/${ttid}`).update(plan.updates);
  }
  return JSON.stringify({ success: true, teamId: tRef.key, message: `팀 "${name}" 추가 완료${coachName ? ` (코치: ${coachName})` : ""}` });
}

export async function updateTeam(tid: string, teamId: string, fields: Record<string, unknown>): Promise<string> {
  // 옛 필드(memberIds/memberNames/coachName)만 바꾸면 새 명단(roster/staff)도 맞춘다 (M0h: 화면은 roster를 먼저 읽는다)
  const out: Record<string, unknown> = { ...fields };
  if (Array.isArray(fields.memberIds) && fields.roster === undefined) {
    const snap = await db.ref(`teams/${tid}/${teamId}`).once("value");
    const roster = rosterForLegacyMembers((snap.val() ?? {}) as Record<string, unknown>, fields.memberIds, fields.memberNames as unknown[] | undefined);
    if (roster) out.roster = roster.map(cleanRosterEntry);
  }
  if (typeof fields.coachName === "string" && fields.staff === undefined) {
    const snap = await db.ref(`teams/${tid}/${teamId}/staff`).once("value");
    if (snap.exists()) {
      const others = staffOf({ staff: snap.val() }).filter((s, i, all) => !(s.role === "coach" && all.findIndex(x => x.role === "coach") === i));
      out.staff = fields.coachName ? [{ role: "coach", name: fields.coachName }, ...others] : others;
    }
  }
  await db.ref(`teams/${tid}/${teamId}`).update(out);
  return JSON.stringify({ success: true, message: "팀 정보 수정 완료" });
}

export async function deleteTeam(tid: string, teamId: string): Promise<string> {
  await db.ref(`teams/${tid}/${teamId}`).remove();
  // 부(M1d): 부 참가자 목록에서도 뺀다
  const divs = (await db.ref(`tournaments/${tid}/divisions`).once("value")).val() as Record<string, unknown> | null;
  const bulk: Record<string, unknown> = {};
  for (const did of Object.keys(divs ?? {})) bulk[`tournaments/${tid}/divisions/${did}/entries/${teamId}`] = null;
  if (Object.keys(bulk).length > 0) await db.ref().update(bulk);
  return JSON.stringify({ success: true, message: "팀 삭제 완료" });
}

// ===== Schedule =====
export async function resetSchedule(rstid: string): Promise<string> {
  const rstSnap = await db.ref(`matches/${rstid}`).once("value");
  if (rstSnap.exists()) {
    const rstBulk: Record<string, unknown> = {};
    for (const mid of Object.keys(rstSnap.val() as Record<string, unknown>)) {
      rstBulk[`matches/${rstid}/${mid}/scheduledTime`] = null;
      rstBulk[`matches/${rstid}/${mid}/scheduledDate`] = null;
      rstBulk[`matches/${rstid}/${mid}/courtId`] = null;
      rstBulk[`matches/${rstid}/${mid}/courtName`] = null;
    }
    await db.ref().update(rstBulk);
  }
  await db.ref(`schedule/${rstid}`).remove();
  return JSON.stringify({ success: true, message: "스케줄 초기화 완료" });
}
