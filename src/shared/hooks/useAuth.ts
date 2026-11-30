import { useState, useEffect, useCallback } from 'react';
import { ref, get } from 'firebase/database';
import { signInAnonymously, signInWithCustomToken, signOut } from 'firebase/auth';
import { database, auth, authReady } from '../config/firebase';
import type { AuthSession } from '../types';
import { AUTH_SESSION_KEY } from '../utils/testerSession';

const AUTH_KEY = AUTH_SESSION_KEY;
const LOGIN_TIMEOUT_MS = 15000;

// 서버 사이드 PIN 검증 엔드포인트 (functions/src/handlers/auth.ts)
// 프로젝트 ID 기반으로 자동 결정 — staging/production 자동 전환
const PROJECT_ID = import.meta.env.VITE_FIREBASE_PROJECT_ID || 'showdown-b5cc7';
const FUNCTIONS_BASE = `https://us-central1-${PROJECT_ID}.cloudfunctions.net`;
const VERIFY_ADMIN_URL = `${FUNCTIONS_BASE}/verifyAdminPin`;
const VERIFY_REFEREE_URL = `${FUNCTIONS_BASE}/verifyRefereePin`;
// 공개 테스트 시작 (T1, functions/src/handlers/tester.ts) — 익명 로그인 토큰에 role 'tester'를 받는다
const START_TESTER_URL = `${FUNCTIONS_BASE}/startTesterSession`;

export type StartTestingResult = { ok: true } | { ok: false; code: string; message: string };

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('NETWORK_TIMEOUT')), ms)
    ),
  ]);
}

async function postJson(url: string, body: unknown, idToken?: string): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}) },
    body: JSON.stringify(body),
  });
  let data: Record<string, unknown> = {};
  try { data = await res.json(); } catch { /* non-JSON */ }
  return { ok: res.ok, status: res.status, data };
}

export function useAuth() {
  const [session, setSession] = useState<AuthSession | null>(() => {
    try {
      const stored = sessionStorage.getItem(AUTH_KEY);
      return stored ? JSON.parse(stored) : null;
    } catch {
      return null;
    }
  });

  const saveSession = useCallback((s: AuthSession | null) => {
    setSession(s);
    if (s) {
      sessionStorage.setItem(AUTH_KEY, JSON.stringify(s));
    } else {
      sessionStorage.removeItem(AUTH_KEY);
    }
  }, []);

  // 관리자 인증 — 서버 엔드포인트로 PIN 검증 + Custom Token으로 Firebase Auth 로그인
  const loginAdmin = useCallback(async (pin: string): Promise<boolean> => {
    return withTimeout(async function doLogin() {
      const { ok, data } = await postJson(VERIFY_ADMIN_URL, { pin });
      if (!ok) return false;
      const customToken = data.customToken as string | undefined;
      const adminId = data.adminId as string | undefined;
      if (!customToken || !adminId) return false;
      try {
        await signInWithCustomToken(auth, customToken);
      } catch {
        return false;
      }
      // 서버가 adminName을 함께 반환 → 추가 DB 조회 불필요
      const adminName = (data.adminName as string | null) ?? '관리자';
      saveSession({
        mode: 'admin',
        adminId: adminId === 'legacy' ? undefined : adminId,
        adminName,
        authenticatedAt: Date.now(),
      });
      return true;
    }(), LOGIN_TIMEOUT_MS);
  }, [saveSession]);

  // 심판 인증 — 서버 엔드포인트로 PIN 검증 + Custom Token 로그인
  const loginReferee = useCallback(async (refereeId: string, pin: string, tournamentId?: string): Promise<boolean> => {
    return withTimeout(async function doLogin() {
      const { ok, data } = await postJson(VERIFY_REFEREE_URL, { refereeId, pin });
      if (!ok) return false;
      const customToken = data.customToken as string | undefined;
      if (!customToken) return false;
      try {
        await signInWithCustomToken(auth, customToken);
      } catch {
        return false;
      }
      const refereeName = (data.refereeName as string | null | undefined) ?? refereeId;
      saveSession({
        mode: 'referee',
        refereeId,
        refereeName,
        tournamentId,
        authenticatedAt: Date.now(),
      });
      return true;
    }(), LOGIN_TIMEOUT_MS);
  }, [saveSession]);

  // 공개 테스트 시작(T1): 지금 익명 로그인 사용자에게 테스터 권한을 받는다. PIN 없음.
  // 관리자·심판 토큰으로 로그인된 브라우저면 익명으로 다시 로그인한 뒤 한 번 더 시도한다.
  const startTesting = useCallback(async (): Promise<StartTestingResult> => {
    return withTimeout((async (): Promise<StartTestingResult> => {
      await authReady.catch(() => {});
      const call = async () => {
        const user = auth.currentUser;
        if (!user) return { ok: false, status: 401, data: { code: 'unauthenticated' } as Record<string, unknown> };
        return postJson(START_TESTER_URL, {}, await user.getIdToken());
      };
      let r = await call();
      if (!r.ok && (r.data.code === 'not_anonymous' || r.data.code === 'unauthenticated')) {
        try { await signOut(auth); } catch { /* 이미 로그아웃 */ }
        await signInAnonymously(auth);
        r = await call();
      }
      if (!r.ok) return { ok: false, code: String(r.data.code ?? r.status), message: String(r.data.error ?? '') };
      const user = auth.currentUser;
      if (!user) return { ok: false, code: 'unauthenticated', message: '' };
      await user.getIdToken(true); // 새 claim(role: tester)이 든 토큰으로 바꾼다
      saveSession({ mode: 'admin', tester: true, testerUid: user.uid, authenticatedAt: Date.now() });
      return { ok: true };
    })(), LOGIN_TIMEOUT_MS);
  }, [saveSession]);

  const logout = useCallback(async () => {
    // 테스터는 익명 로그인을 그대로 둔다: 로그아웃해도 다시 '테스트 시작'하면 같은 uid로 내 대회를 이어 관리한다
    if (session?.tester) { saveSession(null); return; }
    saveSession(null);
    try {
      await signOut(auth);
    } catch { /* 오프라인 등 실패 시 무시 — 세션은 이미 정리됨 */ }
  }, [saveSession, session?.tester]);

  const isAdmin = session?.mode === 'admin';
  const isReferee = session?.mode === 'referee';
  /** 공개 테스트 테스터 (isAdmin도 true — 관리자 화면을 쓰되 자기 대회만) */
  const isTester = isAdmin && session?.tester === true;
  const testerUid = isTester ? (session?.testerUid ?? auth.currentUser?.uid ?? null) : null;

  return { session, isAdmin, isReferee, isTester, testerUid, loginAdmin, loginReferee, startTesting, logout };
}

// 관리자 PIN 설정 여부 확인 (config/adminExists 플래그)
export function useAdminPinExists() {
  const [exists, setExists] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function check() {
      try {
        // config/adminExists는 공개 읽기 (DB 규칙: .read true) — authReady는 연결 안정화용으로만 대기
        // 전체 체크에 8초 타임아웃 — authReady pending 또는 get() 무응답 방어
        const result = await withTimeout((async () => {
          await authReady.catch(() => {});
          const snap = await get(ref(database, 'config/adminExists'));
          return snap.val() === true;
        })(), 8000);
        if (!cancelled) setExists(result);
      } catch (err) {
        // 실패 시 로그인 화면으로 폴백 — 이미 설정된 사용자가 PIN 재설정으로 잘못 유도되지 않도록
        if (import.meta.env.DEV) console.warn('[useAdminPinExists] check failed:', err);
        if (!cancelled) setExists(true);
      }
    }
    check();
    return () => { cancelled = true; };
  }, []);

  return exists;
}
