/**
 * 흐름 변경 기록 (M1b): 자리 수정·순위 이동·불참·조 편성 추첨을 tournaments/{tid}/flowAudit에 남긴다.
 * 화면 이벤트 처리기에서만 부른다(시간·난수를 쓰므로 렌더 중에 부르지 않는다).
 */
import { makeSeed } from '@shared/rules/rng';

/** updateTournament에 합칠 기록 한 줄 { 'flowAudit/{key}': {...} } */
export function auditWrite(kind: string, data: Record<string, unknown> = {}): Record<string, unknown> {
  const at = Date.now();
  const key = `a${at.toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  return { [`flowAudit/${key}`]: { kind, at, by: 'admin', ...data } };
}

export const nowMs = (): number => Date.now();

/** 새 추첨 seed (저장된 seed가 없을 때) */
export function newLotSeed(): string {
  return makeSeed(Date.now(), Math.random());
}
