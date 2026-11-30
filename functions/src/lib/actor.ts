/**
 * 챗봇 도구를 부른 사람(T1). 도구 실행 하나(워크플로 안의 내부 도구 호출 포함) 동안 AsyncLocalStorage로 전달한다.
 * 대회·코트·심판을 만드는 핸들러가 주인 표시(ownerUid, 테스터는 isTest)를 붙이고,
 * 명부 읽기·중복 확인을 테스터 몫으로 좁힐 때 쓴다. 실행 밖(트리거 등)에서는 undefined.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { registryOwnerStamp, tournamentOwnerStamp, type Actor } from "../shared/rules/testMode";

export type { Actor };

const store = new AsyncLocalStorage<Actor>();

export function runAsActor<T>(actor: Actor | undefined, fn: () => Promise<T>): Promise<T> {
  return actor ? store.run(actor, fn) : fn();
}

export function currentActor(): Actor | undefined {
  return store.getStore();
}

/** 지금 실행 중인 사람이 테스터면 그 uid (명부 범위), 아니면 null */
export function currentTesterScope(): string | null {
  const a = currentActor();
  return a?.tester && a.uid ? a.uid : null;
}

export const ownerStampForTournament = () => tournamentOwnerStamp(currentActor());
export const ownerStampForRegistry = () => registryOwnerStamp(currentActor());

/** 주인 표시 필드(ownerUid·isTest)를 건드리는 키인가 ("ownerUid", "isTest/x" 같은 경로 키 포함) */
export function isOwnershipKey(key: string): boolean {
  const first = key.split("/").filter(Boolean)[0];
  return first === "ownerUid" || first === "isTest";
}

/**
 * 테스터가 부른 수정 핸들러에서 주인 표시 필드를 지운다. Admin SDK는 DB 규칙을 거치지 않으므로
 * 테스터가 도구 인자로 자기 대회·코트·심판의 ownerUid를 넘기거나 isTest를 끄지 못하게 한다(관리자는 그대로).
 */
export function stripOwnershipForTester<T extends Record<string, unknown>>(fields: T): T {
  if (!currentTesterScope()) return fields;
  return Object.fromEntries(Object.entries(fields).filter(([k]) => !isOwnershipKey(k))) as T;
}
