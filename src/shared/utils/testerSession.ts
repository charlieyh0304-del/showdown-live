/**
 * 지금 화면을 쓰는 사람이 공개 테스트 테스터인가(T1) — 새 대회·코트·심판에 주인 표시를 붙일 때 쓴다.
 * 세션(useAuth의 sessionStorage 'showdown_auth')과 Firebase 로그인 uid로 판단한다. DB 규칙이 최종 판정이다.
 */
import { auth } from '../config/firebase';
import { registryOwnerStamp, tournamentOwnerStamp, type Actor } from '../rules/testMode';

export const AUTH_SESSION_KEY = 'showdown_auth';

export function readSessionIsTester(): boolean {
  try {
    const raw = sessionStorage.getItem(AUTH_SESSION_KEY);
    return raw ? (JSON.parse(raw) as { tester?: unknown }).tester === true : false;
  } catch {
    return false;
  }
}

export function currentClientActor(): Actor | null {
  const uid = auth.currentUser?.uid;
  return uid ? { uid, tester: readSessionIsTester() } : null;
}

export const clientTournamentStamp = () => tournamentOwnerStamp(currentClientActor());
export const clientRegistryStamp = () => registryOwnerStamp(currentClientActor());
