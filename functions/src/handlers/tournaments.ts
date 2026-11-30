/**
 * Tournament CRUD 핸들러
 */
import { db, hashPinSHA256, hashPinPBKDF2 } from "../db-helpers";
import { currentTesterScope, ownerStampForTournament, stripOwnershipForTester } from "../lib/actor";
import { isOwnedBy, isTestItem, registryScopeOf, TOURNAMENT_CHILD_ROOTS } from "../shared/rules/testMode";
import { DEFAULT_INDIVIDUAL_SCORING, DEFAULT_TEAM_SCORING, isTeamType } from "../shared/rules/competitionRules";
import { rankingConfigUpdate, timeLimitRuleUpdate } from "../lib/tournament-update";
import { teamCompositionRuleUpdate } from "../lib/team-ops";
import { rulesLayerUpdate } from "../lib/rules-update";
import { resolveCompetitionRules } from "../shared/rules/competitionRules";
import { DIVISION_SCOPED_KEYS, divisionNode, divisionOfStageId, divisionView, hasDivisionNodes, listDivisions, scopeTournamentUpdate } from "../shared/rules/divisions";

const str = (v: unknown): string => (typeof v === "string" ? v : "");

// ===== PIN brute force 방어: RTDB 기반 rate limiter =====
const RL_WINDOW_MS = 10 * 60 * 1000;   // 10분 윈도우
const RL_MAX_FAILS = 5;                 // 윈도우 내 최대 실패
const RL_LOCKOUT_MS = 15 * 60 * 1000;   // 잠금 15분

interface RateLimitState {
  failures: number;
  firstFailAt: number;
  lockedUntil: number;
}

/** 잠겨있으면 남은 ms 반환, 아니면 0 */
async function checkRateLimit(tid: string): Promise<number> {
  const snap = await db.ref(`auth/rateLimits/${tid}`).once("value");
  if (!snap.exists()) return 0;
  const state = snap.val() as RateLimitState;
  const now = Date.now();
  if (state.lockedUntil && state.lockedUntil > now) {
    return state.lockedUntil - now;
  }
  // 잠금 만료 → lazy 정리
  if (state.lockedUntil && state.lockedUntil <= now) {
    await db.ref(`auth/rateLimits/${tid}`).remove();
  }
  return 0;
}

async function recordFailure(tid: string): Promise<void> {
  const ref = db.ref(`auth/rateLimits/${tid}`);
  const snap = await ref.once("value");
  const now = Date.now();
  const prev = snap.exists() ? (snap.val() as RateLimitState) : null;
  // 윈도우가 만료됐으면 카운터 리셋
  if (!prev || now - prev.firstFailAt > RL_WINDOW_MS) {
    await ref.set({ failures: 1, firstFailAt: now, lockedUntil: 0 });
    return;
  }
  const failures = prev.failures + 1;
  const lockedUntil = failures >= RL_MAX_FAILS ? now + RL_LOCKOUT_MS : 0;
  await ref.set({ failures, firstFailAt: prev.firstFailAt, lockedUntil });
}

async function clearRateLimit(tid: string): Promise<void> {
  await db.ref(`auth/rateLimits/${tid}`).remove();
}

export async function createTournament(input: Record<string, unknown>): Promise<string> {
  const now = Date.now();
  if (input.name) {
    const ctExisting = await db.ref("tournaments").once("value");
    if (ctExisting.exists()) {
      // 같은 이름 검사는 같은 범위 안에서만 (테스터: 자기 대회, 그 밖: 실제 대회) — 다른 테스터 대회 ID를 알려 주지 않는다
      const scope = currentTesterScope();
      for (const [eid, ev] of Object.entries(ctExisting.val() as Record<string, { name?: string; ownerUid?: unknown; isTest?: unknown }>)) {
        if (ev.name === input.name && registryScopeOf(ev) === scope) {
          return JSON.stringify({ error: `"${input.name}" 대회가 이미 존재합니다 (ID: ${eid}). 삭제 후 다시 생성하거나 다른 이름을 사용하세요.` });
        }
      }
    }
  }
  const newRef = db.ref("tournaments").push();
  const type = typeof input.type === "string" && input.type ? input.type : "individual";
  const isTeam = isTeamType(type);
  // 기본값은 대회 규칙 단일 설정원의 기본값 (개인 11점 3세트제 = 2선승, 단체 31점 단판)
  const defaults = isTeam ? DEFAULT_TEAM_SCORING : DEFAULT_INDIVIDUAL_SCORING;
  const winScore = typeof input.winScore === "number" && input.winScore > 0 ? input.winScore : defaults.winScore;
  const setsToWin = typeof input.setsToWin === "number" && input.setsToWin > 0 ? input.setsToWin : defaults.setsToWin;
  const data = {
    name: input.name || "새 대회",
    date: input.date || new Date().toISOString().split("T")[0],
    ...(input.endDate ? { endDate: input.endDate } : {}),
    type,
    format: "full_league",
    formatType: input.formatType || "round_robin",
    status: "draft",
    // resolver가 읽는 규칙 층 (단체전 점수도 rules.scoring.team에)
    rules: { scoring: { [isTeam ? "team" : "individual"]: { winScore, setsToWin, maxSets: setsToWin * 2 - 1 } } },
    // 옛 화면 호환 (개인전 gameConfig, 단체전 teamMatchSettings)
    ...(isTeam ? { teamMatchSettings: { winScore, setsToWin, minLead: 2 } } : { gameConfig: { winScore, setsToWin } }),
    ...ownerStampForTournament(),
    createdAt: now,
    updatedAt: now,
  };
  await newRef.set(data);
  return JSON.stringify({ success: true, tournamentId: newRef.key, message: `대회 "${data.name}" 생성 완료` });
}

export async function updateTournament(input: Record<string, unknown>): Promise<string> {
  const { tournamentId, rankingUpTo, outOfRange, thirdPlace, fifthToEighth, classificationGroups, timeLimitMinutes, timeLimitUnit, goldenGoalMode, ibsaSanctioned, stageId, teamComposition, divisionId, ...fields } = input;
  const updates: Record<string, unknown> = { ...stripOwnershipForTester(fields), updatedAt: Date.now() };
  delete updates.tournamentId;
  delete updates.divisions;
  delete updates.activeDivisionId;
  // 부(M1d): 부 범위 필드(stages·seeds·qualifyingConfig …)·부 규칙은 그 부에 쓴다. 부가 여럿인데 부를 정하지 않으면 묻는다.
  const rawSnap = await db.ref(`tournaments/${tournamentId}`).once("value");
  const raw = rawSnap.exists() ? rawSnap.val() as Record<string, unknown> : {};
  const multi = hasDivisionNodes(raw);
  const did = multi ? (str(divisionId) || divisionOfStageId(raw, stageId) || "") : "";
  if (multi && !did && Object.keys(fields).some(k => (DIVISION_SCOPED_KEYS as readonly string[]).includes(k.split("/")[0]))) {
    return JSON.stringify({ error: "부가 여러 개인 대회입니다. 어느 부의 설정인지 divisionId를 주세요.", code: "division_required", divisions: listDivisions(raw).map(d => ({ id: d.id, name: d.name })) });
  }
  const view = did ? divisionView(raw, did) : raw;

  // 시간 제한·골든골·IBSA 승인 (M0f): 규칙 층(rules/scoring, 스테이지면 stages/{키}/rules/scoring)에 쓴다
  if (timeLimitMinutes !== undefined || timeLimitUnit !== undefined || goldenGoalMode !== undefined || ibsaSanctioned !== undefined) {
    const curData = view;
    const tl = timeLimitRuleUpdate(curData, { timeLimitMinutes, timeLimitUnit, goldenGoalMode, ibsaSanctioned, stageId }, "rules" in fields);
    if ("error" in tl) return JSON.stringify({ error: tl.error });
    Object.assign(updates, tl.updates);
  }

  // 단체전 명단·교체 규칙 (M0h): 규칙 층 rules/teamComposition (스테이지면 stages/{키}/rules/teamComposition)
  if (teamComposition !== undefined) {
    const curData = view;
    const tc = teamCompositionRuleUpdate(curData, teamComposition, stageId, "rules" in fields);
    if ("error" in tc) return JSON.stringify({ error: tc.error });
    Object.assign(updates, tc.updates);
  }

  // 순위결정전 설정: 레거시 rankingMatchConfig와 규칙 층 rules.finalRanking을 함께 쓴다
  // (rules.finalRanking이 레거시 값보다 우선하므로, 레거시만 쓰면 바뀌지 않는다)
  if (rankingUpTo !== undefined || outOfRange !== undefined || thirdPlace !== undefined || fifthToEighth !== undefined || classificationGroups !== undefined) {
    const curData = view;
    Object.assign(updates, rankingConfigUpdate(curData, { rankingUpTo, outOfRange, thirdPlace, fifthToEighth, classificationGroups }, "rules" in fields));
  }

  // 부를 고르면 규칙 층도 부 규칙(divisions/{did}/rules)으로
  const scoped = did ? scopeTournamentUpdate(raw, did, updates, { rulesLayer: str(divisionId) ? "division" : "tournament" }) : updates;
  await db.ref(`tournaments/${tournamentId}`).update(scoped);
  return JSON.stringify({ success: true, message: "대회 정보 수정 완료" });
}

/**
 * 경기 규칙 바꾸기 (M1c): 승점 체계·동률 기준·기권·불참·시간 종료 처리·경기별 점수 규칙.
 * 대회 전체(rules/…) 또는 stageId 스테이지(stages/{키}/rules/…)에 쓴다. 결과로 바뀐 유효 규칙을 요약해 돌려준다.
 */
export async function updateRules(input: Record<string, unknown>): Promise<string> {
  const tid = typeof input.tournamentId === "string" ? input.tournamentId : "";
  const snap = await db.ref(`tournaments/${tid}`).once("value");
  if (!tid || !snap.exists()) return JSON.stringify({ error: "대회를 찾을 수 없습니다." });
  const raw = snap.val() as Record<string, unknown>;
  // 부(M1d): divisionId를 주면 부 규칙 층(divisions/{did}/rules), 부의 단계면 그 부의 단계 규칙. 없으면 대회 전체 규칙.
  const multi = hasDivisionNodes(raw);
  const did = multi ? (str(input.divisionId) || divisionOfStageId(raw, input.stageId) || "") : "";
  if (multi && str(input.divisionId) && !divisionNode(raw, input.divisionId)) {
    return JSON.stringify({ error: `부를 찾을 수 없습니다: ${str(input.divisionId)}`, code: "division_not_found", divisions: listDivisions(raw).map(d => ({ id: d.id, name: d.name })) });
  }
  const cur = did ? divisionView(raw, did) : raw;
  const r = rulesLayerUpdate(cur, input);
  if ("error" in r) return JSON.stringify({ error: r.error });
  const writes = did ? scopeTournamentUpdate(raw, did, r.updates, { rulesLayer: "division" }) : r.updates;
  await db.ref(`tournaments/${tid}`).update({ ...writes, updatedAt: Date.now() });
  const fresh = (await db.ref(`tournaments/${tid}`).once("value")).val() as Record<string, unknown>;
  const eff = resolveCompetitionRules(fresh, { divisionId: did || undefined, stageId: typeof input.stageId === "string" ? input.stageId : undefined });
  return JSON.stringify({
    success: true,
    ...(did ? { layer: str(input.stageId) ? "stage" : "division", divisionId: did } : {}),
    changed: r.summary,
    rules: {
      standingsPoints: eff.standingsPoints,
      tiebreak: { criteria: eff.tiebreak.criteria, restartForRemaining: eff.tiebreak.headToHeadMode === "recursive", unresolved: eff.tiebreak.unresolved },
      retirementMode: eff.retirement.mode,
      dnpGroupPolicy: eff.dnp.groupPolicy,
      matchScoring: eff.matchScoring,
    },
  });
}

export async function deleteTournament(tid: string, pin: string): Promise<string> {
  const tourCheck = await db.ref(`tournaments/${tid}`).once("value");
  if (!tourCheck.exists()) return JSON.stringify({ error: "대회를 찾을 수 없습니다." });

  // T1 테스터: 관리자 PIN을 모르므로 PIN을 받지도, 관리자 PIN과 비교하지도 않는다(비교하면 PIN 추측 통로가 된다).
  // 자기 테스트 대회만 지운다(챗봇 관문이 먼저 보지만 여기서도 확인). 안전장치는 확인 미리보기다.
  const scope = currentTesterScope();
  if (scope) {
    const t = tourCheck.val() as Record<string, unknown>;
    if (!isTestItem(t) || !isOwnedBy(t, scope)) return JSON.stringify({ error: "내가 만든 대회만 지울 수 있습니다.", code: "tester_not_owner" });
    return removeTournamentData(tid, t.name, true);
  }

  // Brute force 방어: 잠금 상태 먼저 확인
  const lockedFor = await checkRateLimit(tid);
  if (lockedFor > 0) {
    const minutes = Math.ceil(lockedFor / 60000);
    return JSON.stringify({ error: `PIN 시도가 너무 많습니다. ${minutes}분 후 다시 시도하세요.` });
  }

  // PIN 검증
  const adminsSnap = await db.ref("admins").once("value");
  const configSnap = await db.ref("config/adminPin").once("value");
  let pinValid = false;

  if (adminsSnap.exists()) {
    for (const child of Object.values(adminsSnap.val() as Record<string, { pinHash: string }>)) {
      if (child.pinHash) {
        if (child.pinHash.includes(":")) {
          const parts = child.pinHash.split(":");
          if (parts.length !== 2) continue;
          const [salt, storedHash] = parts;
          const derived = await hashPinPBKDF2(pin, salt);
          if (derived === `${salt}:${storedHash}`) { pinValid = true; break; }
        } else {
          const hash = await hashPinSHA256(pin);
          if (hash === child.pinHash) { pinValid = true; break; }
        }
      }
    }
  }
  if (!pinValid && configSnap.exists()) {
    const storedHash = configSnap.val() as string;
    const hash = await hashPinSHA256(pin);
    if (hash === storedHash) pinValid = true;
  }

  if (!pinValid) {
    await recordFailure(tid);
    return JSON.stringify({ error: "관리자 PIN이 올바르지 않습니다." });
  }
  // 성공 → 카운터 정리
  await clearRateLimit(tid);

  return removeTournamentData(tid, (tourCheck.val() as Record<string, unknown>).name, false);
}

/**
 * 대회와 대회별 하위 노드를 모두 지운다(남은 하위 노드는 같은 ID로 다시 만든 대회에 넘어갈 수 있다).
 * 실제 대회의 변경 기록(auditLog)은 감사 근거로 남긴다 — DB 규칙이 기록이 남은 ID로 테스터가 대회를 만들지 못하게 막는다.
 */
async function removeTournamentData(tid: string, name: unknown, isTest: boolean): Promise<string> {
  const tourName = typeof name === "string" && name ? name : tid;
  const deletePaths: Record<string, null> = { [`tournaments/${tid}`]: null };
  for (const r of TOURNAMENT_CHILD_ROOTS) if (isTest || r !== "auditLog") deletePaths[`${r}/${tid}`] = null;
  await db.ref().update(deletePaths);
  return JSON.stringify({ success: true, message: `대회 "${tourName}" 및 관련 데이터(경기, 선수, 스케줄, 팀) 삭제 완료` });
}
