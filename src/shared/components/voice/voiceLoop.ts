/**
 * 음성 대화 모드 (M-V1, 1단계) — 순수 논리.
 * 기기 음성 인식 → 챗봇 → 기기 음성 출력 → 다시 듣기 를 상태 기계로 둔다.
 * 브라우저 API(음성 인식·합성)는 useVoiceConversation 훅만 만지고, 여기는 Firebase·DOM 없이 테스트한다.
 */

// ───────────────────────── 설정 (기기별 저장) ─────────────────────────

export const VOICE_SETTINGS_KEY = 'showdown_voice_chat_v1';
export const VOICE_RATES = [0.8, 1, 1.2, 1.5] as const;
const MAX_EXTRA_WORDS = 10;
const MAX_WORD_LEN = 20;

export interface VoiceSettings {
  /** 음성 대화 켜짐 (명시적 선택, 기본 꺼짐) */
  enabled: boolean;
  /** 답을 기기 음성으로 읽기. 끄면 화면낭독기가 답을 읽고 음성 입력만 쓴다 */
  output: boolean;
  /** 말 빠르기 */
  rate: number;
  /** 긴 답도 전부 읽기 (기본: 앞부분만 읽고 '자세한 내용은 화면에') */
  readFull: boolean;
  /** 말하는 중에도 '그만'·'멈춰'를 듣는다 (브라우저가 동시에 들을 수 있을 때만) */
  keywordBargeIn: boolean;
  /** '적용'으로 알아들을 말 추가 */
  extraApply: string[];
  /** '취소'로 알아들을 말 추가 */
  extraCancel: string[];
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  enabled: false, output: true, rate: 1, readFull: false, keywordBargeIn: true, extraApply: [], extraCancel: [],
};

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function cleanWords(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((w): w is string => typeof w === 'string').map(w => w.trim().slice(0, MAX_WORD_LEN)).filter(Boolean).slice(0, MAX_EXTRA_WORDS);
}

/** 저장된 값 → 설정 (모르는 값·잘못된 값은 기본값으로) */
export function sanitizeVoiceSettings(raw: unknown): VoiceSettings {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const bool = (k: keyof VoiceSettings) => (typeof o[k] === 'boolean' ? (o[k] as boolean) : (DEFAULT_VOICE_SETTINGS[k] as boolean));
  const rate = typeof o.rate === 'number' && (VOICE_RATES as readonly number[]).includes(o.rate) ? o.rate : DEFAULT_VOICE_SETTINGS.rate;
  return {
    enabled: bool('enabled'), output: bool('output'), rate, readFull: bool('readFull'), keywordBargeIn: bool('keywordBargeIn'),
    extraApply: cleanWords(o.extraApply), extraCancel: cleanWords(o.extraCancel),
  };
}

/** 브라우저 저장소 (접근만으로 예외가 나는 환경이면 null) */
export function browserStorage(): StorageLike | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** 저장소를 못 쓰면(사생활 보호 창 등) 기본값 */
export function loadVoiceSettings(storage: StorageLike | null | undefined): VoiceSettings {
  try {
    const s = storage?.getItem(VOICE_SETTINGS_KEY);
    return s ? sanitizeVoiceSettings(JSON.parse(s)) : { ...DEFAULT_VOICE_SETTINGS };
  } catch {
    return { ...DEFAULT_VOICE_SETTINGS };
  }
}

export function saveVoiceSettings(storage: StorageLike | null | undefined, s: VoiceSettings): void {
  try { storage?.setItem(VOICE_SETTINGS_KEY, JSON.stringify(sanitizeVoiceSettings(s))); } catch { /* 저장 못 해도 이번 화면에서는 쓴다 */ }
}

/** '가, 나, 다' → ['가','나','다'] (설정 입력칸) */
export function parseWordList(text: string): string[] {
  return cleanWords(text.split(/[,，、\n]/));
}

// ───────────────────────── 말 알아듣기 ─────────────────────────

/** 비교용: 소문자, 공백·문장부호·기호 제거 ("네, 적용!" → "네적용") */
export function normalizeSpeech(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

const KO_DO = ['', '해', '해요', '해줘', '해줘요', '해주세요', '할게', '할게요', '합니다', '하세요', '하기'];

function phraseSet(bases: readonly string[], suffixes: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const b of bases) for (const s of suffixes) out.add(normalizeSpeech(b) + s);
  return out;
}

const APPLY = phraseSet(['적용', '네 적용', '예 적용', '응 적용', '네 적용해 주세요'], KO_DO);
const APPLY_EN = new Set(['apply', 'yes apply', 'apply it', 'yes apply it', 'please apply', 'apply please'].map(normalizeSpeech));
const CANCEL = phraseSet(['취소', '아니 취소', '아니요 취소', '아니오 취소', '아뇨 취소'], KO_DO);
const CANCEL_EN = new Set(['cancel', 'no cancel', 'cancel it', 'please cancel', "don't apply", 'do not apply'].map(normalizeSpeech));
const REPEAT = phraseSet(['다시', '다시 말해', '다시 읽어', '다시 한번', '한번 더', '뭐라고'], ['', '요', '줘', '줘요', '주세요']);
const REPEAT_EN = new Set(['repeat', 'again', 'say again', 'say that again', 'repeat that', 'pardon', 'one more time'].map(normalizeSpeech));
const STOP = new Set(['그만', '그만해', '그만해요', '그만해줘', '멈춰', '멈춰요', '멈춰줘', '정지', '중지', '조용', '조용히', 'stop', 'stop it', 'stop talking', 'stop speaking', 'quiet', 'be quiet'].map(normalizeSpeech));
const EXIT = phraseSet(['음성 대화 종료', '음성 대화 끝', '음성 대화 그만', '음성 대화 꺼', '음성 모드 종료', '음성 모드 끝'], ['', ...KO_DO.slice(1), '줘', '내']);
const EXIT_EN = new Set(['end voice chat', 'exit voice chat', 'stop voice chat', 'voice chat off', 'end voice mode', 'exit voice mode', 'voice mode off'].map(normalizeSpeech));

export type ConfirmIntent = 'apply' | 'cancel' | 'repeat' | 'ambiguous';

/**
 * 확인 질문('적용할까요?')에 대한 대답. 정해진 말과 '통째로' 같을 때만 인정한다.
 * '네', '좋아요', '적용하지 마', '적용 취소'처럼 애매하거나 두 뜻이 섞이면 ambiguous → 절대 적용하지 않는다.
 */
export function parseConfirmIntent(text: string, extra: { apply?: readonly string[]; cancel?: readonly string[] } = {}): ConfirmIntent {
  const n = normalizeSpeech(text);
  if (!n) return 'ambiguous';
  const extraApply = new Set((extra.apply ?? []).map(normalizeSpeech).filter(Boolean));
  const extraCancel = new Set((extra.cancel ?? []).map(normalizeSpeech).filter(Boolean));
  const isApply = APPLY.has(n) || APPLY_EN.has(n) || extraApply.has(n);
  const isCancel = CANCEL.has(n) || CANCEL_EN.has(n) || extraCancel.has(n);
  const isRepeat = REPEAT.has(n) || REPEAT_EN.has(n);
  const hits = [isApply, isCancel, isRepeat].filter(Boolean).length;
  if (hits !== 1) return 'ambiguous';
  return isApply ? 'apply' : isCancel ? 'cancel' : 'repeat';
}

export function isExitCommand(text: string): boolean {
  const n = normalizeSpeech(text);
  return EXIT.has(n) || EXIT_EN.has(n);
}

/** 듣는 중에 '그만' 한 마디 → 일시정지 */
export function isStopCommand(text: string): boolean {
  return STOP.has(normalizeSpeech(text));
}

/**
 * 말하는 중에 들린 마지막 조각에 '그만'이 있는지. 기기 소리가 다시 들어온 것(되울림)과 섞일 수 있어
 * 끝의 한두 낱말만 본다. 지금 읽는 문장에 같은 말이 있으면 되울림일 수 있으니 인정하지 않는다(버튼은 된다).
 */
export function heardStopWhileSpeaking(segment: string, spokenText: string): boolean {
  const words = segment.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  const candidates = [words.slice(-1).join(' '), words.slice(-2).join(' ')];
  const spoken = normalizeSpeech(spokenText);
  return candidates.some(c => { const n = normalizeSpeech(c); return STOP.has(n) && !spoken.includes(n); });
}

/**
 * 방금 기기·화면낭독기가 읽은 소리가 마이크로 다시 들어온 것인지.
 * 상태 문구와 똑같거나, 8글자 이상이 방금 읽은 답 안에 그대로 있으면 되울림으로 보고 버린다.
 */
export function isEcho(text: string, refs: readonly string[]): boolean {
  const n = normalizeSpeech(text);
  if (!n) return false;
  return refs.some(r => { const rn = normalizeSpeech(r); return !!rn && (n === rn || (n.length >= 8 && rn.includes(n))); });
}

/** 인식 결과 목록 → 확정된 말 + 아직 바뀌는 말 */
export function collectTranscript(results: { length: number; [i: number]: { isFinal: boolean; [j: number]: { transcript: string } } }): { final: string; interim: string; last: string } {
  let final = '';
  let interim = '';
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.isFinal) final += r[0].transcript;
    else interim += r[0].transcript;
  }
  const last = results.length > 0 ? results[results.length - 1][0].transcript : '';
  return { final: final.trim(), interim: interim.trim(), last: last.trim() };
}

// ───────────────────────── 읽을 문장 만들기 ─────────────────────────

/** 마크다운·표·그림 문자 → 읽기 좋은 문장 */
export function toSpeakable(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .split('\n')
    .map(line => {
      const l = line.trim();
      if (/^\|?[\s:|-]+\|?$/.test(l) && l.includes('-')) return '';           // 표 구분선, ---
      if (l.startsWith('|')) return l.split('|').map(c => c.trim()).filter(Boolean).join(', ') + '.';
      return l.replace(/^#{1,6}\s+/, '').replace(/^[-*]\s+/, '').replace(/^\d+\.\s+/, '');
    })
    .filter(Boolean)
    .join('\n')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{20E3}]/gu, '')
    .replace(/[ \t]+/g, ' ')
    .split('\n').map(l => l.trim()).filter(Boolean).join('\n');
}

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?。])\s+|\n+/).map(s => s.trim()).filter(Boolean);
}

/**
 * 긴 답은 앞 문장 몇 개만 읽고 '자세한 내용은 화면에'를 붙인다. readFull이면 전부.
 * 첫 문장이 너무 길면 글자 수로 자른다.
 */
export function shortenForSpeech(text: string, opts: { readFull: boolean; moreSuffix: string; maxSentences?: number; maxChars?: number }): { text: string; shortened: boolean } {
  const all = toSpeakable(text);
  if (opts.readFull) return { text: all, shortened: false };
  const maxSentences = opts.maxSentences ?? 2;
  const maxChars = opts.maxChars ?? 220;
  const ss = sentences(all);
  let out = '';
  let used = 0;
  for (const s of ss) {
    if (used >= maxSentences) break;
    const next = out ? `${out} ${s}` : s;
    if (next.length > maxChars) {
      if (!out) out = s.slice(0, maxChars).trim() + '…';
      break;
    }
    out = next;
    used++;
  }
  const full = ss.join(' ');
  if (out.length >= full.length) return { text: full, shortened: false };
  return { text: `${out} ${opts.moreSuffix}`.trim(), shortened: true };
}

/** 일부 브라우저가 긴 한 덩어리를 중간에 끊어서, 문장 단위(최대 maxLen자)로 나눠 차례로 읽는다 */
export function splitForSpeech(text: string, maxLen = 180): string[] {
  const out: string[] = [];
  for (const s of sentences(text)) {
    let rest = s;
    while (rest.length > maxLen) {
      const cut = rest.lastIndexOf(' ', maxLen);
      const at = cut > maxLen / 2 ? cut : maxLen;
      out.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    if (rest) out.push(rest);
  }
  return out;
}

/** 읽는 데 걸릴 대략의 시간 (멈춤 감시용, 화면낭독기가 읽는 동안 듣기 미루기용) */
export function estimateSpeechMs(text: string, rate = 1): number {
  return Math.round((text.length * 110) / Math.max(0.5, rate));
}

/**
 * 챗봇 패널의 화면낭독기 알림 영역에 넣을 문장. 기기 음성이 답을 읽는 중이면 비운다(같은 답을 두 번 듣지 않게).
 * 음성 출력을 끈 '화면낭독기가 읽기' 설정에서는 예전처럼 마지막 답을 알린다.
 */
export function replyAnnouncement(last: { role: string; content: string } | undefined, isLoading: boolean, voiceSpeaksReplies: boolean, processing: string, alreadyPresented = false): string {
  if (voiceSpeaksReplies) return '';
  if (isLoading) return processing;
  // 일시정지 전에 이미 기기 음성이 읽은 답은 다시 알리지 않는다
  if (alreadyPresented) return '';
  return last?.role === 'assistant' ? last.content.slice(0, 200) : '';
}

/**
 * 기기 음성이 새 답을 실제로 읽는 단계인지. 일시정지 중에는 답을 읽지 않으므로(상태 기계 'reply')
 * 알림 영역·초점 이동이 답을 전해야 한다.
 */
export function deviceVoiceSpeaksReplies(phase: VoicePhase, output: boolean): boolean {
  return output && (phase === 'listening' || phase === 'thinking' || phase === 'speaking');
}

/**
 * 인식기가 스스로 끝났을 때(모바일 Chrome은 말이 끝나자마자 끝낸다) 아직 보내지 않은 말이 있으면 그 말을 보낸다.
 * 없으면 '듣기 끝남'(다시 켜기).
 */
export function recognitionEndEvent(pending: string): VoiceEvent {
  const text = pending.trim();
  return text ? { type: 'utterance', text } : { type: 'recognitionEnded' };
}

/** 인식 오류: 조용함·중단 오류인데 보내지 않은 말이 있으면 그 말을 먼저 보낸다 */
export function recognitionErrorEvent(error: string, pending: string): VoiceEvent {
  const text = pending.trim();
  if (text && (error === 'no-speech' || error === 'aborted')) return { type: 'utterance', text };
  return { type: 'error', error };
}

// ───────────────────────── 언어·목소리 ─────────────────────────

/** 화면 언어 → 인식·합성 언어 */
export function speechLang(i18nLang: string | undefined): 'ko-KR' | 'en-US' {
  return (i18nLang ?? '').toLowerCase().startsWith('en') ? 'en-US' : 'ko-KR';
}

export interface VoiceLike { lang: string; name: string; localService?: boolean; default?: boolean }

/**
 * 목소리 고르기: 언어가 정확히 같은 것 → 언어 앞부분(ko)만 같은 것. 같은 단계에서는 기기 안 목소리(localService)를
 * 먼저 고른다(소리가 밖으로 나가지 않음). 맞는 목소리가 없으면 null(브라우저가 lang으로 고른다).
 */
export function pickVoice<V extends VoiceLike>(voices: readonly V[], lang: string): V | null {
  const want = lang.toLowerCase().replace('_', '-');
  const base = want.split('-')[0];
  const norm = (v: V) => v.lang.toLowerCase().replace('_', '-');
  const rank = (v: V) => (v.localService ? 0 : 2) + (v.default ? 0 : 1);
  const best = (list: V[]) => list.slice().sort((a, b) => rank(a) - rank(b))[0] ?? null;
  return best(voices.filter(v => norm(v) === want)) ?? best(voices.filter(v => norm(v).split('-')[0] === base));
}

// ───────────────────────── 상태 기계 ─────────────────────────

export type VoicePhase = 'off' | 'listening' | 'thinking' | 'speaking' | 'paused';
export type VoiceError = 'permission' | 'noMic' | 'network' | 'generic';

export interface AwaitingConfirmation { token: string; tool: string; preview: string; expiresAt: number }

export interface VoiceState {
  phase: VoicePhase;
  /** 음성으로 '적용/취소'를 기다리는 미리보기 */
  awaiting: AwaitingConfirmation | null;
  /** 지금(또는 방금) 읽은 문장 — 되울림 판단, '그만' 판단 */
  lastSpoken: string;
  /** 마지막 답 전체 (전체 읽기) */
  lastReplyFull: string;
  /** 마지막 답을 줄여 읽었는지 */
  shortened: boolean;
  /** 읽기 순번 — 끊은 뒤 늦게 오는 '다 읽음' 신호를 버린다 */
  speakSeq: number;
  /** 말하는 중 듣기를 브라우저가 허락하지 않음 → 버튼으로만 끊기 */
  keywordUnavailable: boolean;
  /** 마지막 답을 이미 전함(기기 음성이 읽었거나 시작 전부터 있던 답) — 일시정지해도 알림 영역에 다시 넣지 않는다 */
  replyPresented: boolean;
  error: VoiceError | null;
}

export const INITIAL_VOICE_STATE: VoiceState = {
  phase: 'off', awaiting: null, lastSpoken: '', lastReplyFull: '', shortened: false, speakSeq: 0, keywordUnavailable: false, replyPresented: false, error: null,
};

export type VoiceEffect =
  | { type: 'listen'; mode: 'utterance' | 'stopWords'; delayMs?: number }
  | { type: 'stopListen' }
  | { type: 'speak'; text: string; seq: number }
  | { type: 'cancelSpeech' }
  | { type: 'send'; text: string }
  | { type: 'resolve'; token: string; decision: 'apply' | 'cancel' }
  /** 음성 대화 설정 끄기 (말로 종료, 마이크 권한 거부) */
  | { type: 'disable' };

export type SuspendReason = 'closed' | 'hidden' | 'route';

export type VoiceEvent =
  | { type: 'start' }
  | { type: 'resume' }
  | { type: 'pause' }
  | { type: 'exit' }
  | { type: 'suspend'; reason: SuspendReason }
  | { type: 'utterance'; text: string }
  | { type: 'heardWhileSpeaking'; text: string }
  | { type: 'reply'; content: string; confirmation: AwaitingConfirmation | null }
  | { type: 'speechEnd'; seq: number }
  | { type: 'bargeIn' }
  | { type: 'readFull' }
  | { type: 'recognitionEnded' }
  | { type: 'error'; error: string };

export interface VoicePhrases {
  /** '적용할까요? 적용, 취소, 다시 중 하나로 말해 주세요.' */
  ask: string;
  /** 애매한 대답 */
  notUnderstood: string;
  /** '자세한 내용은 화면에 있습니다.' */
  more: string;
  /** 확인 시간이 지남 */
  expired: string;
}

export interface VoiceContext {
  now: number;
  phrases: VoicePhrases;
  /** 기기 음성으로 읽기 (설정 켬 + 브라우저 지원) */
  output: boolean;
  readFull: boolean;
  keywordBargeIn: boolean;
  extraApply: readonly string[];
  extraCancel: readonly string[];
  /** 되울림으로 버릴 상태 문구 (화면낭독기가 읽는 '듣는 중' 등) */
  echoRefs: readonly string[];
}

export interface VoiceStep { state: VoiceState; effects: VoiceEffect[] }

const STOP_ALL: VoiceEffect[] = [{ type: 'stopListen' }, { type: 'cancelSpeech' }];

/** 읽기: 음성 출력이 켜져 있으면 말하는 중, 꺼져 있으면(화면낭독기가 읽음) 읽을 시간만큼 기다렸다가 듣기 */
function say(state: VoiceState, text: string, ctx: VoiceContext): VoiceStep {
  if (!ctx.output) {
    return { state: { ...state, phase: 'listening', lastSpoken: text }, effects: [{ type: 'stopListen' }, { type: 'listen', mode: 'utterance', delayMs: Math.min(15_000, estimateSpeechMs(text)) }] };
  }
  const seq = state.speakSeq + 1;
  const effects: VoiceEffect[] = [{ type: 'stopListen' }, { type: 'speak', text, seq }];
  if (ctx.keywordBargeIn && !state.keywordUnavailable) effects.push({ type: 'listen', mode: 'stopWords' });
  return { state: { ...state, phase: 'speaking', lastSpoken: text, speakSeq: seq }, effects };
}

const listenAgain = (state: VoiceState): VoiceStep => ({ state: { ...state, phase: 'listening' }, effects: [{ type: 'listen', mode: 'utterance' }] });
const confirmPrompt = (a: AwaitingConfirmation, ctx: VoiceContext) => `${toSpeakable(a.preview)} ${ctx.phrases.ask}`.trim();

export function voiceReducer(state: VoiceState, event: VoiceEvent, ctx: VoiceContext): VoiceStep {
  const active = state.phase !== 'off';
  switch (event.type) {
    case 'start':
      return { state: { ...state, phase: 'listening', error: null, replyPresented: true }, effects: [{ type: 'cancelSpeech' }, { type: 'listen', mode: 'utterance' }] };

    case 'resume': {
      if (state.phase !== 'paused') return { state, effects: [] };
      const resumed: VoiceState = { ...state, phase: 'listening', error: null, replyPresented: true };
      // 일시정지 중에 온 확인 요청: 미리보기와 질문을 읽은 뒤에야 '적용/취소'를 듣는다
      if (state.awaiting) {
        if (ctx.now > state.awaiting.expiresAt) return { state: { ...resumed, awaiting: null }, effects: [{ type: 'cancelSpeech' }, { type: 'listen', mode: 'utterance' }] };
        const step = say(resumed, confirmPrompt(state.awaiting, ctx), ctx);
        return { state: step.state, effects: [{ type: 'cancelSpeech' }, ...step.effects] };
      }
      return { state: resumed, effects: [{ type: 'cancelSpeech' }, { type: 'listen', mode: 'utterance' }] };
    }

    case 'pause':
      if (!active || state.phase === 'paused') return { state, effects: [] };
      return { state: { ...state, phase: 'paused' }, effects: STOP_ALL };

    case 'exit':
      return { state: { ...INITIAL_VOICE_STATE, keywordUnavailable: state.keywordUnavailable }, effects: STOP_ALL };

    case 'suspend':
      if (!active) return { state, effects: [] };
      // 패널을 닫으면 끈다(다시 열면 새로 시작). 화면 숨김·화면 이동은 일시정지 — 사용자가 '다시 듣기'를 눌러야 마이크가 켜진다
      if (event.reason === 'closed') return { state: { ...INITIAL_VOICE_STATE, keywordUnavailable: state.keywordUnavailable }, effects: STOP_ALL };
      return { state: { ...state, phase: 'paused' }, effects: STOP_ALL };

    case 'utterance': {
      if (state.phase !== 'listening') return { state, effects: [] };
      const text = event.text.trim();
      if (!normalizeSpeech(text)) return listenAgain(state);
      if (isExitCommand(text)) return { state: { ...INITIAL_VOICE_STATE, keywordUnavailable: state.keywordUnavailable }, effects: [...STOP_ALL, { type: 'disable' }] };
      if (isStopCommand(text)) return { state: { ...state, phase: 'paused' }, effects: STOP_ALL };
      if (state.awaiting) {
        const a = state.awaiting;
        if (ctx.now > a.expiresAt) return say({ ...state, awaiting: null }, ctx.phrases.expired, ctx);
        const intent = parseConfirmIntent(text, { apply: ctx.extraApply, cancel: ctx.extraCancel });
        if (intent === 'apply' || intent === 'cancel') {
          return { state: { ...state, phase: 'thinking', awaiting: null }, effects: [{ type: 'stopListen' }, { type: 'resolve', token: a.token, decision: intent }] };
        }
        if (intent === 'repeat') return say(state, confirmPrompt(a, ctx), ctx);
        // 방금 읽은 질문·안내가 마이크로 다시 들어온 것이면 버린다(되울림마다 '못 알아들었습니다'를 되풀이하지 않게)
        if (isEcho(text, [state.lastSpoken, ctx.phrases.ask, ctx.phrases.notUnderstood, confirmPrompt(a, ctx), ...ctx.echoRefs])) return listenAgain(state);
        return say(state, ctx.phrases.notUnderstood, ctx);
      }
      if (isEcho(text, [state.lastSpoken, ...ctx.echoRefs])) return listenAgain(state);
      return { state: { ...state, phase: 'thinking' }, effects: [{ type: 'stopListen' }, { type: 'send', text }] };
    }

    case 'heardWhileSpeaking':
      if (state.phase !== 'speaking' || !heardStopWhileSpeaking(event.text, state.lastSpoken)) return { state, effects: [] };
      return { state: { ...state, phase: 'listening' }, effects: [...STOP_ALL, { type: 'listen', mode: 'utterance' }] };

    case 'bargeIn':
      if (state.phase !== 'speaking') return { state, effects: [] };
      return { state: { ...state, phase: 'listening' }, effects: [...STOP_ALL, { type: 'listen', mode: 'utterance' }] };

    case 'reply': {
      if (!active) return { state, effects: [] };
      const confirmation = event.confirmation && ctx.now <= event.confirmation.expiresAt ? event.confirmation : null;
      const short = shortenForSpeech(event.content, { readFull: ctx.readFull, moreSuffix: ctx.phrases.more });
      const text = confirmation ? `${short.text} ${confirmPrompt(confirmation, ctx)}`.trim() : short.text;
      const next: VoiceState = { ...state, awaiting: confirmation, lastReplyFull: toSpeakable(event.content), shortened: short.shortened, replyPresented: state.phase !== 'paused' };
      if (state.phase === 'paused') return { state: next, effects: [] };
      if (!text) return listenAgain(next);
      return say(next, text, ctx);
    }

    case 'readFull':
      if (!active || !state.lastReplyFull) return { state, effects: [] };
      return say({ ...state, shortened: false }, state.awaiting ? `${state.lastReplyFull} ${confirmPrompt(state.awaiting, ctx)}` : state.lastReplyFull, ctx);

    case 'speechEnd':
      if (state.phase !== 'speaking' || event.seq !== state.speakSeq) return { state, effects: [] };
      return { state: { ...state, phase: 'listening' }, effects: [{ type: 'stopListen' }, { type: 'listen', mode: 'utterance' }] };

    case 'recognitionEnded':
      // 브라우저가 스스로 듣기를 끝냄(오래 조용함 등) → 다시 켠다
      if (state.phase === 'listening') return { state, effects: [{ type: 'listen', mode: 'utterance' }] };
      if (state.phase === 'speaking' && ctx.keywordBargeIn && !state.keywordUnavailable) return { state, effects: [{ type: 'listen', mode: 'stopWords' }] };
      return { state, effects: [] };

    case 'error': {
      if (!active) return { state, effects: [] };
      const e = event.error;
      if (state.phase === 'speaking' && e !== 'not-allowed' && e !== 'service-not-allowed') {
        // 말하는 중 듣기를 시작조차 못 함(또는 마이크를 못 잡음) → 이 브라우저는 동시에 못 듣는다. 읽기는 계속하고 버튼으로만 끊는다
        if (e === 'start-failed' || e === 'audio-capture') return { state: { ...state, keywordUnavailable: true }, effects: [] };
        // 조용함·중단은 흔한 일 → '그만' 듣기를 다시 켠다
        if ((e === 'no-speech' || e === 'aborted') && ctx.keywordBargeIn && !state.keywordUnavailable) return { state, effects: [{ type: 'listen', mode: 'stopWords' }] };
        // 그 밖의 오류(연결 등)는 이번 읽기 동안만 '그만' 듣기를 쉰다. 다 읽은 뒤 듣기에서 다시 드러난다
        return { state, effects: [] };
      }
      if (e === 'no-speech' || e === 'aborted') return state.phase === 'listening' ? { state, effects: [{ type: 'listen', mode: 'utterance' }] } : { state, effects: [] };
      if (e === 'not-allowed' || e === 'service-not-allowed') return { state: { ...INITIAL_VOICE_STATE, error: 'permission' }, effects: [...STOP_ALL, { type: 'disable' }] };
      if (e === 'audio-capture') return { state: { ...INITIAL_VOICE_STATE, error: 'noMic' }, effects: [...STOP_ALL, { type: 'disable' }] };
      return { state: { ...state, phase: 'paused', error: e === 'network' ? 'network' : 'generic' }, effects: STOP_ALL };
    }
  }
}
