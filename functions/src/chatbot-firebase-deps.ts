/**
 * chatbot-dispatch.ts의 Firebase 연결 (M0i): 확인 토큰은 chatbotConfirmations/{token},
 * 감사 기록은 auditLog/{tid}/{pushId}. 두 노드 모두 DB 규칙상 클라이언트 쓰기 금지(서버 admin SDK만).
 */
import { db } from "./db-helpers";
import { executeTool } from "./chatbot-tools";
import type { DispatchDeps } from "./chatbot-dispatch";
import type { ConfirmRecord } from "./chatbot-safety";
import type { CounterStore } from "./chatbot-tester";
import { runAsActor } from "./lib/actor";

export function firebaseDispatchDeps(): DispatchDeps {
  return {
    // 부른 사람과 함께 실행: 워크플로 안의 내부 도구 호출까지 주인 표시·테스터 명부 범위가 이어진다 (lib/actor.ts)
    execute: (name, input, actor) => runAsActor(actor, () => executeTool(name, input)),
    confirmStore: {
      async get(token) {
        const snap = await db.ref(`chatbotConfirmations/${token}`).once("value");
        return snap.exists() ? snap.val() as ConfirmRecord : null;
      },
      async set(token, rec) { await db.ref(`chatbotConfirmations/${token}`).set(rec); },
      async remove(token) { await db.ref(`chatbotConfirmations/${token}`).remove(); },
    },
    async audit(tid, entry) { await db.ref(`auditLog/${tid}`).push(entry); },
    async get(path) {
      const snap = await db.ref(path).once("value");
      return snap.exists() ? snap.val() : null;
    },
    now: () => Date.now(),
  };
}

/** 챗봇 하루 사용량 카운터 (chatbotUsage/{날짜}/…, DB 규칙상 클라이언트 읽기·쓰기 금지) */
export function firebaseCounterStore(): CounterStore {
  return {
    async incrementIfBelow(path, limit) {
      const r = await db.ref(path).transaction((cur: unknown) => {
        const n = typeof cur === "number" ? cur : 0;
        return n >= limit ? undefined : n + 1;
      }, undefined, false);
      return r.committed;
    },
    async decrement(path) {
      await db.ref(path).transaction((cur: unknown) => Math.max(0, (typeof cur === "number" ? cur : 0) - 1), undefined, false);
    },
  };
}
