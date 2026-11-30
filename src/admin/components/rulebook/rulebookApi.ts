/**
 * 요강 해석 서버 함수(functions/src/rulebook.ts) 호출. 로그인 토큰으로 관리자·테스터를 서버가 확인한다.
 */
import { auth } from '@shared/config/firebase';

const PROJECT_ID = import.meta.env.VITE_FIREBASE_PROJECT_ID || 'showdown-b5cc7';
export const RULEBOOK_URL = `https://us-central1-${PROJECT_ID}.cloudfunctions.net/rulebook`;

export interface RulebookResponse { status: number; body: Record<string, unknown> }

export async function callRulebook(payload: Record<string, unknown>, signal?: AbortSignal): Promise<RulebookResponse> {
  const idToken = await auth.currentUser?.getIdToken().catch(() => null);
  const res = await fetch(RULEBOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}) },
    body: JSON.stringify(payload),
    signal,
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

/** 파일 → base64 (data URL 머리 없이) */
export function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result ?? '');
      resolve(s.slice(s.indexOf(',') + 1));
    };
    r.onerror = () => reject(r.error ?? new Error('read failed'));
    r.readAsDataURL(file);
  });
}
