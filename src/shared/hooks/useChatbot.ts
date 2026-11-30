import { useState, useCallback, useRef } from 'react';
import { auth } from '@shared/config/firebase';
// 앱이 초기화한 기본 i18next 인스턴스 (@shared/i18n은 브라우저 저장소를 읽어 테스트에서 불러오지 않는다)
import i18n from 'i18next';

export type ChatRole = 'admin' | 'referee' | 'spectator';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  actions?: ChatAction[];
  /** 서버가 적용 전에 확인을 요구한 변경 (미리보기·확인 토큰). 처리하면 resolved가 생긴다 */
  pendingConfirmations?: PendingConfirmation[];
}

export interface PendingConfirmation {
  token: string;
  tool: string;
  preview: string;
  expiresAt: number;
  resolved?: 'applied' | 'cancelled' | 'failed';
}

export interface ChatAction {
  tool: string;
  input: Record<string, unknown>;
  result: string;
}

/** 서버 오류 → 화면 문구. 공개 테스트 하루 한도(T1)는 화면 언어로 알린다 */
export function chatErrorMessage(data: { error?: unknown; code?: unknown; limit?: unknown }, status: number, t: (key: string, opts?: Record<string, unknown>) => string): string {
  if (data.code === 'tester_daily_limit') return t('common.testMode.chatbotDailyLimit', { limit: typeof data.limit === 'number' ? data.limit : '' });
  if (data.code === 'test_global_daily_limit') return t('common.testMode.chatbotGlobalLimit');
  return typeof data.error === 'string' && data.error ? data.error : `HTTP ${status}`;
}

const PROJECT_ID = import.meta.env.VITE_FIREBASE_PROJECT_ID || 'showdown-b5cc7';
const FUNCTION_URL = `https://us-central1-${PROJECT_ID}.cloudfunctions.net/chatbot`;

function getChatStorageKey(role: ChatRole, tid?: string): string {
  return `showdown_chat_${role}_${tid || 'global'}`;
}

function loadMessages(key: string): ChatMessage[] {
  try {
    const stored = localStorage.getItem(key);
    return stored ? JSON.parse(stored) : [];
  } catch (err) {
    console.warn('[Chat] 채팅 기록 로드 실패:', err);
    return [];
  }
}

function saveMessages(key: string, msgs: ChatMessage[]) {
  try {
    localStorage.setItem(key, JSON.stringify(msgs.slice(-50))); // 최근 50개만
  } catch (err) {
    console.warn('[Chat] 채팅 기록 저장 실패 (저장소 부족 가능):', err);
  }
}

/** 확인 카드의 미리보기 문장 요소 id (응답 도착 시 AiChatPanel이 이 요소로 초점을 옮긴다) */
export const confirmPreviewId = (token: string) => `confirm-preview-${token}`;

/** 아직 처리하지 않았고 시간이 남은 확인 토큰 (다음 메시지와 함께 보내 입력창에 "적용"이라고 써도 적용되게 한다) */
export function openConfirmationTokens(msgs: readonly ChatMessage[], now: number): string[] {
  return msgs.flatMap(m => (m.pendingConfirmations ?? []).filter(p => !p.resolved && now <= p.expiresAt).map(p => p.token)).slice(-5);
}

/** 확인 카드 상태 바꾸기 (token → resolved) */
export function markConfirmations(msgs: ChatMessage[], marks: ReadonlyArray<{ token: string; outcome: NonNullable<PendingConfirmation['resolved']> }>): ChatMessage[] {
  if (marks.length === 0) return msgs;
  const byToken = new Map(marks.map(x => [x.token, x.outcome]));
  return msgs.map(m => m.pendingConfirmations?.some(p => byToken.has(p.token))
    ? { ...m, pendingConfirmations: m.pendingConfirmations.map(p => byToken.has(p.token) ? { ...p, resolved: byToken.get(p.token) } : p) }
    : m);
}

/** 서버 resolvedConfirmations 응답 → 카드 상태 (모르는 값은 버린다) */
export function parseResolved(v: unknown): Array<{ token: string; outcome: NonNullable<PendingConfirmation['resolved']> }> {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is { token: string; outcome: NonNullable<PendingConfirmation['resolved']> } =>
    !!x && typeof x.token === 'string' && (x.outcome === 'applied' || x.outcome === 'failed' || x.outcome === 'cancelled'));
}

/** '적용'/'취소' 버튼 응답 → 카드 상태. 서버가 돌려준 applied 값으로만 판정한다(답 문장에 기대지 않는다) */
export function buttonOutcome(decision: 'apply' | 'cancel', data: { applied?: unknown }): NonNullable<PendingConfirmation['resolved']> {
  if (decision === 'cancel') return 'cancelled';
  return data.applied === true ? 'applied' : 'failed';
}

/** 기기 안 응답기 (관전 도우미): 설정 명령은 바로 실행, 정보 질문은 서버에 닿지 않을 때 대신 답한다 */
export interface LocalChatResponder {
  command: (text: string) => string | null;
  answer: (text: string) => string | null;
  /** 서버 대신 기기 안 정보로 답했다는 안내 문장 */
  offlineNote?: string;
}

export function useChatbot(userRole: ChatRole, tournamentId?: string, contextInfo?: string, local?: LocalChatResponder) {
  const storageKey = getChatStorageKey(userRole, tournamentId);
  const [messages, setMessages] = useState<ChatMessage[]>(() => loadMessages(storageKey));
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const sendMessage = useCallback(async (text: string) => {
    const userMsg: ChatMessage = { role: 'user', content: text, timestamp: Date.now() };
    const updatedMessages = [...messagesRef.current, userMsg];
    setMessages(updatedMessages);
    saveMessages(storageKey, updatedMessages);
    const appendAssistant = (content: string) => setMessages(prev => {
      const updated = [...prev, { role: 'assistant' as const, content, timestamp: Date.now() }];
      saveMessages(storageKey, updated);
      return updated;
    });
    // 설정 명령(글씨 크게·고대비·즐겨찾기·알림)은 서버 없이 바로 실행한다
    const commandReply = local?.command(text);
    if (commandReply) { appendAssistant(commandReply); return; }
    const offlineAnswer = () => {
      const a = local?.answer(text);
      return a ? (local?.offlineNote ? `${local.offlineNote} ${a}` : a) : null;
    };
    if (local && typeof navigator !== 'undefined' && navigator.onLine === false) {
      const a = offlineAnswer();
      if (a) { appendAssistant(a); return; }
    }
    setIsLoading(true);
    setError(null);
    setElapsedSec(0);

    const start = Date.now();
    timerRef.current = setInterval(() => setElapsedSec(Math.floor((Date.now() - start) / 1000)), 1000);
    abortRef.current = new AbortController();

    try {
      // Firebase Auth 토큰을 Authorization 헤더에 포함 (서버 사이드 역할 검증용)
      const idToken = await auth.currentUser?.getIdToken().catch(() => null);
      const res = await fetch(FUNCTION_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(idToken ? { 'Authorization': `Bearer ${idToken}` } : {}),
        },
        body: JSON.stringify({
          messages: updatedMessages.map(m => ({ role: m.role, content: m.content })),
          pendingConfirmationTokens: openConfirmationTokens(updatedMessages, Date.now()),
          tournamentId,
          userRole,
          contextInfo,
        }),
        signal: abortRef.current.signal,
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(chatErrorMessage(errData, res.status, (k, o) => String(i18n.t(k, o))));
      }

      const data = await res.json();
      setMessages(prev => {
        // 입력창 확인으로 처리된 앞 턴 미리보기는 카드 버튼을 거둔다
        const updated = [...markConfirmations(prev, parseResolved(data.resolvedConfirmations)), {
          role: 'assistant' as const, content: data.reply as string, timestamp: Date.now(), actions: data.actions || [],
          ...(Array.isArray(data.pendingConfirmations) && data.pendingConfirmations.length > 0 ? { pendingConfirmations: data.pendingConfirmations as PendingConfirmation[] } : {}),
        }];
        saveMessages(storageKey, updated);
        return updated;
      });
    } catch (err: unknown) {
      if ((err as Error).name === 'AbortError') return;
      const fallback = offlineAnswer();
      if (fallback) { appendAssistant(fallback); return; }
      const msg = (err as Error).message || 'AI 요청 실패';
      setError(msg);
      setMessages(prev => [...prev, { role: 'assistant', content: `⚠️ 오류: ${msg}`, timestamp: Date.now() }]);
    } finally {
      setIsLoading(false);
      if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    }
  }, [tournamentId, userRole, contextInfo, storageKey, local]);

  /**
   * 미리보기의 '적용'/'취소' 버튼: 모델을 거치지 않고 서버가 저장한 인자를 그대로 실행(또는 토큰 삭제)한다.
   * 결과 문장은 새 답변으로 붙인다(스크린리더 알림 영역이 읽는다).
   */
  const resolveConfirmation = useCallback(async (token: string, decision: 'apply' | 'cancel') => {
    const mark = (outcome: NonNullable<PendingConfirmation['resolved']>) => setMessages(prev => {
      const updated = markConfirmations(prev, [{ token, outcome }]);
      saveMessages(storageKey, updated);
      return updated;
    });
    setIsLoading(true);
    setError(null);
    try {
      const idToken = await auth.currentUser?.getIdToken().catch(() => null);
      const res = await fetch(FUNCTION_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(idToken ? { 'Authorization': `Bearer ${idToken}` } : {}) },
        body: JSON.stringify({ confirmAction: { token, decision }, tournamentId, userRole }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      const reply = String(data.reply || '');
      mark(buttonOutcome(decision, data));
      setMessages(prev => {
        const updated = [...prev, { role: 'assistant' as const, content: reply, timestamp: Date.now(), actions: data.actions || [] }];
        saveMessages(storageKey, updated);
        return updated;
      });
    } catch (err: unknown) {
      const msg = (err as Error).message || 'AI 요청 실패';
      setError(msg);
      setMessages(prev => [...prev, { role: 'assistant', content: `⚠️ 오류: ${msg}`, timestamp: Date.now() }]);
    } finally {
      setIsLoading(false);
    }
  }, [tournamentId, userRole, storageKey]);

  const cancelRequest = useCallback(() => {
    abortRef.current?.abort();
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    setIsLoading(false);
    setElapsedSec(0);
    setMessages(prev => [...prev, { role: 'assistant', content: '⛔ 요청이 취소되었습니다.', timestamp: Date.now() }]);
  }, []);

  const clearChat = useCallback(() => {
    abortRef.current?.abort();
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    setMessages([]);
    setError(null);
    setElapsedSec(0);
    saveMessages(storageKey, []);
  }, [storageKey]);

  return { messages, isLoading, error, elapsedSec, sendMessage, cancelRequest, clearChat, resolveConfirmation };
}
