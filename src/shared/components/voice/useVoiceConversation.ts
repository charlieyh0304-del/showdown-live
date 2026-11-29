import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChatMessage } from '../../hooks/useChatbot';
import {
  INITIAL_VOICE_STATE, collectTranscript, estimateSpeechMs, pickVoice, recognitionEndEvent, recognitionErrorEvent, splitForSpeech, voiceReducer,
  type AwaitingConfirmation, type VoiceContext, type VoiceEffect, type VoiceEvent, type VoicePhrases, type VoiceSettings, type VoiceState,
} from './voiceLoop';

/**
 * 음성 대화 모드 (M-V1 1단계): 기기 음성 인식 + 기존 챗봇 + 기기 음성 합성.
 * 이 파일과 AiChatPanel만 음성 합성을 쓴다(noVoiceAnnouncements 가드). 녹음은 저장하지 않고,
 * 소리는 브라우저 내장 인식기로만 간다(브라우저에 따라 그 회사 서버로 갈 수 있음 — 화면에 안내).
 */

/** 말이 끝났다고 보는 조용한 시간 */
export const SILENCE_MS = 1400;
/** 듣기가 너무 자주 다시 시작되면(브라우저가 곧바로 끝냄) 멈춘다 */
const RESTART_LIMIT = 8;
const RESTART_WINDOW_MS = 15_000;

type SRConstructor = new () => SpeechRecognition;

export function getRecognitionCtor(): SRConstructor | null {
  if (typeof window === 'undefined') return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

export function ttsAvailable(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof window.SpeechSynthesisUtterance === 'function';
}

/** 마지막 답의 열린 확인 (처리 안 됨, 시간 남음) */
export function openConfirmationOf(msg: ChatMessage | undefined, now: number): AwaitingConfirmation | null {
  if (!msg || msg.role !== 'assistant') return null;
  const p = msg.pendingConfirmations?.find(x => !x.resolved && now <= x.expiresAt);
  return p ? { token: p.token, tool: p.tool, preview: p.preview, expiresAt: p.expiresAt } : null;
}

interface Options {
  settings: VoiceSettings;
  lang: 'ko-KR' | 'en-US';
  phrases: VoicePhrases;
  echoRefs: readonly string[];
  /** 패널이 열려 있음 — 닫으면 모두 멈춘다 */
  panelOpen: boolean;
  /** 화면 경로 — 바뀌면 일시정지 */
  routeKey: string;
  messages: readonly ChatMessage[];
  /** 챗봇이 답을 기다리는 중 (글자로 보낸 질문 포함) — 그동안은 말로 새 요청을 보내지 않는다 */
  busy: boolean;
  sendMessage: (text: string) => unknown;
  resolveConfirmation: (token: string, decision: 'apply' | 'cancel') => unknown;
  /** 설정의 '음성 대화'를 끈다 (말로 종료, 마이크 권한 거부) */
  onDisable: () => void;
}

export function useVoiceConversation(o: Options) {
  const supported = getRecognitionCtor() !== null;
  const tts = ttsAvailable();
  const [state, setState] = useState<VoiceState>(INITIAL_VOICE_STATE);
  const [interim, setInterim] = useState('');
  const stateRef = useRef(state);
  const optsRef = useRef(o);
  // 최신 옵션 (콜백 안에서 읽는다)
  useLayoutEffect(() => { optsRef.current = o; });

  const recRef = useRef<SpeechRecognition | null>(null);
  const silenceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 들었지만 아직 보내지 않은 말 (조용함 타이머 전에 인식기가 끝나도 잃지 않게) */
  const pendingText = useRef('');
  const startTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const watchdog = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restarts = useRef<number[]>([]);
  const dispatchRef = useRef<(e: VoiceEvent) => void>(() => {});

  const clearTimer = (r: { current: ReturnType<typeof setTimeout> | null }) => { if (r.current) { clearTimeout(r.current); r.current = null; } };

  const stopRecognition = useCallback(() => {
    clearTimer(silenceTimer);
    pendingText.current = '';
    clearTimer(startTimer);
    const r = recRef.current;
    recRef.current = null;
    if (r) {
      r.onresult = null; r.onerror = null; r.onend = null;
      try { r.abort(); } catch { /* 이미 끝남 */ }
    }
    setInterim('');
  }, []);

  const cancelSpeech = useCallback(() => {
    clearTimer(watchdog);
    if (ttsAvailable()) { try { window.speechSynthesis.cancel(); } catch { /* 무시 */ } }
  }, []);

  const startRecognition = useCallback((mode: 'utterance' | 'stopWords', delayMs = 0) => {
    stopRecognition();
    const run = () => {
      startTimer.current = null;
      const SR = getRecognitionCtor();
      if (!SR) return;
      const now = Date.now();
      restarts.current = [...restarts.current.filter(t => now - t < RESTART_WINDOW_MS), now];
      if (restarts.current.length > RESTART_LIMIT) { restarts.current = []; dispatchRef.current({ type: 'error', error: 'restart-loop' }); return; }
      const r = new SR();
      r.lang = optsRef.current.lang;
      r.continuous = true;
      r.interimResults = true;
      r.onresult = (event: SpeechRecognitionEvent) => {
        if (recRef.current !== r) return;
        const { final, interim: live, last } = collectTranscript(event.results);
        if (mode === 'stopWords') { if (last) dispatchRef.current({ type: 'heardWhileSpeaking', text: last }); return; }
        const text = `${final} ${live}`.trim();
        setInterim(text);
        pendingText.current = text;
        clearTimer(silenceTimer);
        // 조용해지면 말이 끝난 것으로 보고 보낸다
        silenceTimer.current = setTimeout(() => {
          if (recRef.current !== r) return;
          pendingText.current = '';
          dispatchRef.current({ type: 'utterance', text });
        }, SILENCE_MS);
      };
      // 보내지 않은 말을 꺼낸다 (조용함 타이머도 끈다)
      const takePending = () => { clearTimer(silenceTimer); const t = pendingText.current; pendingText.current = ''; return t; };
      r.onerror = (event: Event) => {
        if (recRef.current !== r) return;
        const error = String((event as Event & { error?: string }).error ?? 'generic');
        dispatchRef.current(recognitionErrorEvent(error, mode === 'utterance' ? takePending() : ''));
      };
      r.onend = () => {
        if (recRef.current !== r) return;
        recRef.current = null;
        // 모바일 Chrome은 말이 끝나자마자 인식을 끝낸다 → 들은 말이 있으면 그대로 보낸다
        dispatchRef.current(recognitionEndEvent(mode === 'utterance' ? takePending() : ''));
      };
      recRef.current = r;
      try { r.start(); } catch {
        recRef.current = null;
        dispatchRef.current({ type: 'error', error: mode === 'stopWords' ? 'start-failed' : 'aborted' });
      }
    };
    if (delayMs > 0) startTimer.current = setTimeout(run, delayMs);
    else run();
  }, [stopRecognition]);

  const speak = useCallback((text: string, seq: number) => {
    cancelSpeech();
    const done = () => { clearTimer(watchdog); dispatchRef.current({ type: 'speechEnd', seq }); };
    if (!ttsAvailable()) { done(); return; }
    const synth = window.speechSynthesis;
    const { lang, settings } = optsRef.current;
    const voice = pickVoice(synth.getVoices(), lang);
    const chunks = splitForSpeech(text);
    if (chunks.length === 0) { done(); return; }
    chunks.forEach((chunk, i) => {
      const u = new SpeechSynthesisUtterance(chunk);
      u.lang = lang;
      u.rate = settings.rate;
      if (voice) u.voice = voice;
      if (i === chunks.length - 1) u.onend = done;
      u.onerror = (e: SpeechSynthesisErrorEvent) => { if (e.error !== 'interrupted' && e.error !== 'canceled') done(); };
      synth.speak(u);
    });
    // 일부 브라우저는 '다 읽음'을 알리지 않는다 → 예상 시간이 지나면 듣기로 넘어간다
    watchdog.current = setTimeout(done, estimateSpeechMs(text, settings.rate) + 5000);
  }, [cancelSpeech]);

  const run = useCallback((effects: VoiceEffect[]) => {
    for (const e of effects) {
      switch (e.type) {
        case 'listen': startRecognition(e.mode, e.delayMs); break;
        case 'stopListen': stopRecognition(); break;
        case 'speak': speak(e.text, e.seq); break;
        case 'cancelSpeech': cancelSpeech(); break;
        // 이미 다른 요청을 기다리는 중이면 겹쳐 보내지 않는다(생각 중으로 두고 그 답을 읽는다)
        case 'send': if (!optsRef.current.busy) void optsRef.current.sendMessage(e.text); break;
        case 'resolve': if (!optsRef.current.busy) void optsRef.current.resolveConfirmation(e.token, e.decision); break;
        case 'disable': optsRef.current.onDisable(); break;
      }
    }
  }, [startRecognition, stopRecognition, speak, cancelSpeech]);

  const dispatch = useCallback((event: VoiceEvent) => {
    const cur = optsRef.current;
    const ctx: VoiceContext = {
      now: Date.now(), phrases: cur.phrases, output: cur.settings.output && ttsAvailable(), readFull: cur.settings.readFull,
      keywordBargeIn: cur.settings.keywordBargeIn, extraApply: cur.settings.extraApply, extraCancel: cur.settings.extraCancel, echoRefs: cur.echoRefs,
    };
    const step = voiceReducer(stateRef.current, event, ctx);
    stateRef.current = step.state;
    setState(step.state);
    run(step.effects);
  }, [run]);
  useLayoutEffect(() => { dispatchRef.current = dispatch; }, [dispatch]);

  // 이미 있던 대화는 읽지 않는다: 시작할 때 마지막 답을 '처리함'으로 둔다
  const handledRef = useRef<ChatMessage | undefined>(o.messages[o.messages.length - 1]);
  const markHandled = useCallback(() => { const m = optsRef.current.messages; handledRef.current = m[m.length - 1]; }, []);

  // 패널 열림 + 설정 켬 → 시작, 닫힘·설정 끔 → 모두 멈춤
  const { panelOpen } = o;
  const enabled = o.settings.enabled;
  useEffect(() => {
    const phase = stateRef.current.phase;
    if (panelOpen && enabled && supported && phase === 'off') { markHandled(); dispatch({ type: 'start' }); }
    else if ((!panelOpen || !enabled) && phase !== 'off') dispatch({ type: 'suspend', reason: 'closed' });
  }, [panelOpen, enabled, supported, dispatch, markHandled]);

  // 새 답 → 읽기 (입력창으로 보낸 질문, 확인 버튼의 결과도 포함)
  const last = o.messages[o.messages.length - 1];
  useEffect(() => {
    if (last === handledRef.current) return;
    handledRef.current = last;
    if (!last || last.role !== 'assistant' || stateRef.current.phase === 'off') return;
    dispatch({ type: 'reply', content: last.content, confirmation: openConfirmationOf(last, Date.now()) });
  }, [last, dispatch]);

  // 화면 숨김 → 일시정지
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'hidden') dispatchRef.current({ type: 'suspend', reason: 'hidden' }); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  // 화면 이동 → 일시정지
  const firstRoute = useRef(true);
  useEffect(() => {
    if (firstRoute.current) { firstRoute.current = false; return; }
    dispatchRef.current({ type: 'suspend', reason: 'route' });
  }, [o.routeKey]);

  // 사라질 때 마이크·소리 모두 끔 (개발 모드의 재실행에서도 다시 시작되도록 상태도 꺼짐으로)
  useEffect(() => () => {
    stopRecognition();
    cancelSpeech();
    clearTimer(watchdog);
    stateRef.current = INITIAL_VOICE_STATE;
  }, [stopRecognition, cancelSpeech]);

  return {
    state,
    interim,
    supported,
    ttsSupported: tts,
    /** 큰 버튼: 듣는 중·생각 중 → 일시정지, 말하는 중 → 끊고 듣기, 일시정지 → 다시 듣기 */
    main: useCallback(() => {
      const phase = stateRef.current.phase;
      if (phase === 'speaking') dispatch({ type: 'bargeIn' });
      else if (phase === 'paused') { markHandled(); dispatch({ type: 'resume' }); }
      else if (phase === 'off') { markHandled(); dispatch({ type: 'start' }); }
      else dispatch({ type: 'pause' });
    }, [dispatch, markHandled]),
    exit: useCallback(() => dispatch({ type: 'exit' }), [dispatch]),
    readFull: useCallback(() => dispatch({ type: 'readFull' }), [dispatch]),
  };
}
