/**
 * 요강으로 대회 만들기 HTTP 함수 (M-AI1). 관리자·테스터만.
 *   POST { action: "interpret", text? , file?: { name, data(base64) } }  → 해석 초안·검증·모의 실행·interpretationId
 *   POST { action: "apply", interpretationId, draft?, choices?, tournamentId? } → 대회 만들기 / 기존 초안 대회에 적용
 * 테스터(T1): 모델은 저가 모델 하나, 해석 1회 = 챗봇 하루 한도 1회, 대회 수 한도, 자기 대회에만 적용.
 * 올린 파일은 요청 안에서만 읽고 저장하지 않는다.
 */
import { onRequest } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import * as admin from "firebase-admin";
import { ALLOWED_ORIGINS } from "./cors";
import { db } from "./db-helpers";
import { effectiveChatRole } from "./chatbot-request";
import { consumeTesterChatQuota, TESTER_MESSAGES } from "./chatbot-tester";
import { firebaseCounterStore } from "./chatbot-firebase-deps";
import { anthropicApiKey, anthropicRulebookClient, rulebookModelsFor } from "./lib/anthropic-client";
import { runAsActor } from "./lib/actor";
import { firebaseRulebookStore, type RulebookStore } from "./lib/rulebook-store";
import { applyRulebookDraft, runRulebookInterpretation } from "./handlers/rulebook";
import type { RulebookModelClient } from "./lib/rulebook-interpret";
import type { CounterStore } from "./chatbot-tester";
import { countOwnedTournaments, isOwnedBy, isTestItem, kstDateKey, parseTestMode, type TestModeConfig } from "./shared/rules/testMode";

type Data = Record<string, unknown>;

export interface RulebookRequestContext {
  role: "admin" | "tester" | "other";
  uid: string | null;
  testMode: TestModeConfig | null;
  client: () => RulebookModelClient;
  store: RulebookStore;
  counters: CounterStore;
  get(path: string): Promise<unknown>;
  now(): number;
}

/**
 * 요청 처리 (Firebase·모델은 ctx로 주입 — 테스트는 메모리·가짜 모델).
 */
export async function handleRulebookRequest(body: Data, ctx: RulebookRequestContext): Promise<{ status: number; body: Data }> {
  if (ctx.role === "other" || !ctx.uid) return { status: 403, body: { error: "관리자만 쓸 수 있습니다.", code: "forbidden" } };
  const tester = ctx.role === "tester";
  if (tester && !ctx.testMode?.enabled) return { status: 403, body: { error: "공개 테스트가 꺼져 있습니다.", code: "forbidden" } };
  const actor = { uid: ctx.uid, tester };
  const action = body.action;
  if (action === "interpret") {
    if (tester && ctx.testMode) {
      const q = await consumeTesterChatQuota(ctx.counters, { uid: ctx.uid, dateKey: kstDateKey(ctx.now()), userLimit: ctx.testMode.chatbotDailyLimit, globalLimit: ctx.testMode.chatbotGlobalDailyLimit });
      if (!q.ok) return { status: 429, body: { error: q.error, code: q.code, limit: q.limit } };
    }
    const { models, effort } = rulebookModelsFor(tester);
    const file = body.file && typeof body.file === "object" ? body.file as Data : null;
    const r = await runAsActor(actor, () => runRulebookInterpretation({ client: ctx.client(), models, effort, store: ctx.store, now: ctx.now }, { text: body.text, file, uid: ctx.uid! }));
    return { status: r.error && !r.draft ? 400 : 200, body: r };
  }
  if (action === "apply") {
    const tid = typeof body.tournamentId === "string" ? body.tournamentId.trim() : "";
    if (tester && ctx.testMode) {
      if (tid) {
        const tour = await ctx.get(`tournaments/${tid}`) as Data | null;
        if (!isTestItem(tour) || !isOwnedBy(tour, ctx.uid)) return { status: 403, body: { error: TESTER_MESSAGES.notOwner, code: "tester_not_owner" } };
      } else {
        const owned = countOwnedTournaments(await ctx.get("tournaments") as Record<string, object> | null, ctx.uid);
        if (owned >= ctx.testMode.maxTournamentsPerTester) return { status: 403, body: { error: TESTER_MESSAGES.quota(ctx.testMode.maxTournamentsPerTester), code: "tester_quota" } };
      }
    }
    const r = await runAsActor(actor, () => applyRulebookDraft({ interpretationId: body.interpretationId, draft: body.draft, choices: body.choices, ...(tid ? { tournamentId: tid } : {}) }, { uid: ctx.uid, store: ctx.store, now: ctx.now() }));
    return { status: r.success ? 200 : 400, body: r };
  }
  return { status: 400, body: { error: "action은 interpret 또는 apply입니다.", code: "invalid_input" } };
}

export const rulebook = onRequest(
  { cors: ALLOWED_ORIGINS, timeoutSeconds: 540, memory: "1GiB", secrets: [anthropicApiKey] },
  async (req, res) => {
    if (req.method === "OPTIONS") { res.status(204).send(""); return; }
    if (req.method !== "POST") { res.status(405).json({ error: "Method not allowed" }); return; }
    let tokenRole: unknown;
    let uid: string | null = null;
    const auth = req.headers.authorization;
    if (auth?.startsWith("Bearer ")) {
      try {
        const decoded = await admin.auth().verifyIdToken(auth.slice(7));
        uid = decoded.uid;
        tokenRole = decoded.role;
      } catch {
        // 검증 실패 = 권한 없음
      }
    }
    let testMode: TestModeConfig | null = null;
    if (tokenRole === "tester") {
      try { testMode = parseTestMode((await db.ref("config/testMode").once("value")).val()); } catch { testMode = null; }
    }
    const role = effectiveChatRole("admin", tokenRole, testMode?.enabled === true);
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Data;
    try {
      const out = await handleRulebookRequest(body, {
        role: role === "admin" || role === "tester" ? role : "other", uid, testMode,
        client: () => anthropicRulebookClient(anthropicApiKey.value()),
        store: firebaseRulebookStore(), counters: firebaseCounterStore(),
        get: async p => { const s = await db.ref(p).once("value"); return s.exists() ? s.val() : null; },
        now: () => Date.now(),
      });
      // 요강 글자·파일은 로그에 남기지 않는다
      logger.info("Rulebook request", { action: body.action, role, status: out.status, code: out.body.code });
      res.status(out.status).json(out.body);
    } catch (err: unknown) {
      logger.error("Rulebook request failed", { action: body.action, error: (err as Error).message });
      res.status(500).json({ error: "요강 처리 중 오류가 났습니다. 잠시 후 다시 시도해 주세요." });
    }
  },
);
