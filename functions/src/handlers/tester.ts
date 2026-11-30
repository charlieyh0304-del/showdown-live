/**
 * 공개 테스트 모드(T1) 서버 함수.
 *
 * - startTesterSession: 관리자 입구의 '테스트 시작'. 앱이 이미 익명 로그인한 사용자(Authorization: Bearer idToken)에게
 *   config/testMode.enabled일 때만 custom claim { role: 'tester' }를 준다(PIN 없음). 새로 주는 경우만 IP별 1시간 10명.
 *   클라이언트는 받은 뒤 토큰을 새로 고친다(getIdToken(true)). 테스트 모드를 끄면 DB 규칙과 서버가 이 claim을 무시한다.
 * - enforceTesterQuota: 테스트 대회가 생기면 그 테스터의 대회 수를 세어 한도(maxTournamentsPerTester)를 넘으면 새 대회를
 *   하위 노드와 함께 지운다(DB 규칙은 개수를 셀 수 없어 서버가 막는다. 챗봇은 만들기 전에 거절한다).
 */
import { onRequest } from "firebase-functions/v2/https";
import { onValueCreated } from "firebase-functions/v2/database";
import * as logger from "firebase-functions/logger";
import * as admin from "firebase-admin";
import * as crypto from "crypto";
import { db } from "../db-helpers";
import { ALLOWED_ORIGINS } from "../cors";
import { grantWindowStep, testerGrantDecision, type GrantWindow } from "../lib/tester-session";
import { isOwnedBy, isTestItem, parseTestMode, tournamentDeletePaths } from "../shared/rules/testMode";

export const startTesterSession = onRequest(
  { cors: ALLOWED_ORIGINS, timeoutSeconds: 30, memory: "256MiB" },
  async (req, res) => {
    const origin = req.headers.origin;
    if (typeof origin === "string" && ALLOWED_ORIGINS.includes(origin)) {
      res.set("Access-Control-Allow-Origin", origin);
      res.set("Vary", "Origin");
    }
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    if (req.method === "OPTIONS") { res.status(204).send(""); return; }
    if (req.method !== "POST") { res.status(405).json({ error: "Method not allowed" }); return; }

    try {
      const header = req.headers.authorization;
      let decoded: admin.auth.DecodedIdToken | null = null;
      if (header?.startsWith("Bearer ")) {
        try { decoded = await admin.auth().verifyIdToken(header.slice(7)); } catch { decoded = null; }
      }
      const testMode = parseTestMode((await db.ref("config/testMode").once("value")).val());
      const d = testerGrantDecision({ testMode, uid: decoded?.uid ?? null, provider: decoded?.firebase?.sign_in_provider, role: decoded?.role });
      if (!d.ok) { res.status(d.status).json({ error: d.error, code: d.code }); return; }
      if (d.alreadyTester) { res.json({ ok: true, uid: decoded!.uid, alreadyTester: true }); return; }

      // IP별 새 테스터 수 제한 (IP는 해시로만 저장)
      const ipKey = crypto.createHash("sha256").update(String(req.ip || "unknown")).digest("hex").slice(0, 32);
      let retryAfterMs = 0;
      const tx = await db.ref(`auth/testerRateLimits/${ipKey}`).transaction((cur: GrantWindow | null) => {
        const step = grantWindowStep(cur, Date.now());
        if (!step.allowed) { retryAfterMs = step.retryAfterMs; return undefined; }
        return step.next;
      }, undefined, false);
      if (!tx.committed) {
        res.status(429).json({ error: `잠시 후 다시 시도하세요 (${Math.ceil(retryAfterMs / 60000)}분).`, code: "rate_limited" });
        return;
      }

      await admin.auth().setCustomUserClaims(decoded!.uid, { role: "tester" });
      logger.info("Tester session granted", { uid: decoded!.uid });
      res.json({ ok: true, uid: decoded!.uid, alreadyTester: false });
    } catch (err: unknown) {
      logger.error("startTesterSession failed", { error: (err as Error).message });
      res.status(500).json({ error: "서버 오류" });
    }
  },
);

/**
 * 새 테스트 대회 하나에 대한 한도 검사. 그 테스터의 테스트 대회 수가 한도를 넘으면 **방금 만든 이 대회**를 지운다.
 * createdAt은 클라이언트가 쓰는 값이라(규칙이 보지 않는다) 순서 판단에 쓰지 않는다 — 옛 값으로 꾸며도 새 대회가 지워진다.
 * 동시에 여러 개를 만들면 한도보다 적게 남을 수 있다(안전한 쪽). 지웠으면 true.
 */
export async function removeTournamentIfOverQuota(tournamentId: string, t: Record<string, unknown> | null): Promise<boolean> {
  if (!isTestItem(t) || typeof t?.ownerUid !== "string") return false;
  const owner = t.ownerUid;
  const testMode = parseTestMode((await db.ref("config/testMode").once("value")).val());
  const snap = await db.ref("tournaments").orderByChild("ownerUid").equalTo(owner).once("value");
  const owned = Object.entries((snap.val() ?? {}) as Record<string, object>).filter(([, v]) => isTestItem(v) && isOwnedBy(v, owner));
  if (!owned.some(([id]) => id === tournamentId)) return false; // 이미 지워짐
  // 테스트 모드가 꺼져 있으면 새 테스트 대회는 생기면 안 된다(규칙이 막는다) — 생겼다면 넘친 것으로 본다
  const max = testMode.enabled ? testMode.maxTournamentsPerTester : 0;
  if (owned.length <= max) return false;
  const updates: Record<string, null> = {};
  for (const p of tournamentDeletePaths(tournamentId)) updates[p] = null;
  await db.ref().update(updates);
  logger.warn("Tester tournament over quota removed", { tournamentId, owner, count: owned.length });
  return true;
}

export const enforceTesterQuota = onValueCreated(
  { ref: "/tournaments/{tournamentId}" },
  async (event) => {
    await removeTournamentIfOverQuota(event.params.tournamentId, event.data.val() as Record<string, unknown> | null);
  },
);
