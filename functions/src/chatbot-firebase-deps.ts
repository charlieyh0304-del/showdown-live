/**
 * chatbot-dispatch.ts의 Firebase 연결 (M0i): 확인 토큰은 chatbotConfirmations/{token},
 * 감사 기록은 auditLog/{tid}/{pushId}. 두 노드 모두 DB 규칙상 클라이언트 쓰기 금지(서버 admin SDK만).
 */
import { db } from "./db-helpers";
import { executeTool } from "./chatbot-tools";
import type { DispatchDeps } from "./chatbot-dispatch";
import type { ConfirmRecord } from "./chatbot-safety";

export function firebaseDispatchDeps(): DispatchDeps {
  return {
    execute: executeTool,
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
