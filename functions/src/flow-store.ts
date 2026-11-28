/**
 * 다단계 흐름 저장소 (Firebase 구현): lib/flow-advance.ts의 FlowStore.
 * 진출 트리거와 챗봇 도구(generate_next_stage)가 함께 쓴다.
 */
import * as admin from "firebase-admin";
import type { FlowStore } from "./lib/flow-advance";

type MatchData = Record<string, unknown>;

export function createFlowStore(tid: string): FlowStore {
  const db = admin.database();
  const markRef = (stageId: string, destKey: string) => db.ref(`tournaments/${tid}/flowGenerated/${stageId}/${destKey}`);
  return {
    async getTournament() {
      const snap = await db.ref(`tournaments/${tid}`).once("value");
      return snap.exists() ? snap.val() as MatchData : null;
    },
    async getMatches() {
      const snap = await db.ref(`matches/${tid}`).once("value");
      return snap.exists() ? snap.val() as Record<string, MatchData> : {};
    },
    async getTeams() {
      const snap = await db.ref(`teams/${tid}`).once("value");
      return snap.exists() ? snap.val() : {};
    },
    async claim(stageId, destKey, now) {
      const res = await markRef(stageId, destKey).transaction(cur => (cur ? undefined : now), undefined, false);
      return res.committed;
    },
    async release(stageId, destKey) {
      await markRef(stageId, destKey).remove();
    },
    async writeMatches(entries) {
      const bulk: Record<string, unknown> = {};
      for (const { key, match } of entries) bulk[`matches/${tid}/${key}`] = match;
      await db.ref().update(bulk);
    },
    makeKey() {
      return db.ref(`matches/${tid}`).push().key!;
    },
  };
}
