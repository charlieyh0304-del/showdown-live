import { describe, it, expect } from 'vitest';
import {
  DEFAULT_VOICE_SETTINGS, INITIAL_VOICE_STATE, VOICE_SETTINGS_KEY, collectTranscript, deviceVoiceSpeaksReplies, estimateSpeechMs, heardStopWhileSpeaking, isEcho,
  isExitCommand, isStopCommand, loadVoiceSettings, replyAnnouncement, parseConfirmIntent, parseWordList, pickVoice, sanitizeVoiceSettings, saveVoiceSettings,
  recognitionEndEvent, recognitionErrorEvent, shortenForSpeech, speechLang, splitForSpeech, toSpeakable, voiceReducer,
  type AwaitingConfirmation, type VoiceContext, type VoiceEffect, type VoiceEvent, type VoiceState,
} from './voiceLoop';
import { openConfirmationOf } from './useVoiceConversation';

const memStorage = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, m };
};

describe('voice settings persistence', () => {
  it('defaults to OFF with voice output on', () => {
    expect(DEFAULT_VOICE_SETTINGS.enabled).toBe(false);
    expect(loadVoiceSettings(memStorage())).toEqual(DEFAULT_VOICE_SETTINGS);
    expect(loadVoiceSettings(null)).toEqual(DEFAULT_VOICE_SETTINGS);
  });

  it('round-trips through storage', () => {
    const st = memStorage();
    saveVoiceSettings(st, { ...DEFAULT_VOICE_SETTINGS, enabled: true, output: false, rate: 1.2, extraApply: ['좋아'] });
    expect(loadVoiceSettings(st)).toEqual({ ...DEFAULT_VOICE_SETTINGS, enabled: true, output: false, rate: 1.2, extraApply: ['좋아'] });
  });

  it('survives broken JSON, throwing storage and bad values', () => {
    const st = memStorage();
    st.m.set(VOICE_SETTINGS_KEY, '{not json');
    expect(loadVoiceSettings(st)).toEqual(DEFAULT_VOICE_SETTINGS);
    const throwing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(loadVoiceSettings(throwing)).toEqual(DEFAULT_VOICE_SETTINGS);
    expect(() => saveVoiceSettings(throwing, DEFAULT_VOICE_SETTINGS)).not.toThrow();
    expect(sanitizeVoiceSettings({ enabled: 'yes', rate: 7, extraApply: [1, ' 좋아 ', '', 'x'.repeat(50)], extraCancel: 'no' }))
      .toEqual({ ...DEFAULT_VOICE_SETTINGS, extraApply: ['좋아', 'x'.repeat(20)] });
  });

  it('parses comma separated synonym lists', () => {
    expect(parseWordList('좋아, 그래 ,, ok')).toEqual(['좋아', '그래', 'ok']);
  });
});

describe('confirmation intent (never apply on ambiguous input)', () => {
  it('accepts explicit apply / cancel / repeat in ko and en', () => {
    for (const s of ['적용', '적용.', '네 적용', '네, 적용!', '적용해 주세요', '적용할게요', 'Apply', 'yes, apply', 'apply it']) expect(parseConfirmIntent(s), s).toBe('apply');
    for (const s of ['취소', '아니 취소', '취소해', 'cancel', 'No, cancel.', "don't apply"]) expect(parseConfirmIntent(s), s).toBe('cancel');
    for (const s of ['다시', '다시 말해 줘', '한번 더', 'repeat', 'say that again']) expect(parseConfirmIntent(s), s).toBe('repeat');
  });

  it('treats yes-only, negation, mixed and unrelated speech as ambiguous', () => {
    for (const s of ['네', '예', 'yes', '좋아요', 'ok', '적용하지 마', '적용 취소', '적용 말고 취소', '적용할까', '음', '', '   ', '선수 목록 보여 줘', 'apply or cancel'])
      expect(parseConfirmIntent(s), s).toBe('ambiguous');
  });

  it('extra synonyms work, but a word configured for both sides stays ambiguous', () => {
    expect(parseConfirmIntent('좋아', { apply: ['좋아'] })).toBe('apply');
    expect(parseConfirmIntent('됐어', { cancel: ['됐어'] })).toBe('cancel');
    expect(parseConfirmIntent('몰라', { apply: ['몰라'], cancel: ['몰라'] })).toBe('ambiguous');
    expect(parseConfirmIntent('취소', { apply: ['취소'] })).toBe('ambiguous');
  });
});

describe('voice commands', () => {
  it('exit / stop', () => {
    expect(isExitCommand('음성 대화 종료')).toBe(true);
    expect(isExitCommand('음성대화 종료해 줘')).toBe(true);
    expect(isExitCommand('End voice chat.')).toBe(true);
    expect(isExitCommand('종료')).toBe(false);
    expect(isStopCommand('그만')).toBe(true);
    expect(isStopCommand('멈춰!')).toBe(true);
    expect(isStopCommand('Stop')).toBe(true);
    expect(isStopCommand('그만 두는 방법')).toBe(false);
  });

  it('stop keyword while speaking looks at the last words and ignores echoes of the spoken text', () => {
    expect(heardStopWhileSpeaking('그만', '오늘 경기는 세 개입니다')).toBe(true);
    expect(heardStopWhileSpeaking('오늘 경기는 세 개 그만', '오늘 경기는 세 개입니다')).toBe(true);
    expect(heardStopWhileSpeaking('stop it', 'There are three matches')).toBe(true);
    expect(heardStopWhileSpeaking('그만', '경기를 그만 두려면 기권을 기록하세요')).toBe(false);
    expect(heardStopWhileSpeaking('오늘 경기는', '오늘 경기는 세 개입니다')).toBe(false);
    expect(heardStopWhileSpeaking('', 'x')).toBe(false);
  });

  it('echo: equal to a status phrase, or a long piece of what was just read', () => {
    expect(isEcho('음성 대화 듣는 중', ['음성 대화: 듣는 중'])).toBe(true);
    expect(isEcho('A조 1위는 김철수 선수입니다', ['A조 1위는 김철수 선수입니다. 2위는 이영희.'])).toBe(true);
    expect(isEcho('선수 목록', ['선수 목록은 다음과 같습니다'])).toBe(false);
    expect(isEcho('', ['x'])).toBe(false);
  });

  it('collects final + interim recognition text', () => {
    const r = (transcript: string, isFinal: boolean) => Object.assign([{ transcript, confidence: 1 }], { isFinal });
    expect(collectTranscript([r('오늘 ', true), r('경기', false)])).toEqual({ final: '오늘', interim: '경기', last: '경기' });
    expect(collectTranscript([])).toEqual({ final: '', interim: '', last: '' });
  });
});

describe('speakable text', () => {
  it('strips markdown, tables and emoji', () => {
    expect(toSpeakable('## 결과\n**김철수** 승리 ✅\n| 이름 | 점수 |\n|---|---|\n| 김 | 11 |\n- 다음 경기\n---')).toBe('결과\n김철수 승리\n이름, 점수.\n김, 11.\n다음 경기');
  });

  it('shortens long replies with a pointer to the screen, unless readFull', () => {
    const long = '첫 문장입니다. 둘째 문장입니다. 셋째 문장입니다. 넷째 문장입니다.';
    expect(shortenForSpeech(long, { readFull: false, moreSuffix: '자세한 내용은 화면에 있습니다.' }))
      .toEqual({ text: '첫 문장입니다. 둘째 문장입니다. 자세한 내용은 화면에 있습니다.', shortened: true });
    expect(shortenForSpeech(long, { readFull: true, moreSuffix: 'X' })).toEqual({ text: long, shortened: false });
    expect(shortenForSpeech('짧은 답입니다.', { readFull: false, moreSuffix: 'X' })).toEqual({ text: '짧은 답입니다.', shortened: false });
    const huge = shortenForSpeech('가'.repeat(500), { readFull: false, moreSuffix: 'X' });
    expect(huge.shortened).toBe(true);
    expect(huge.text.length).toBeLessThan(240);
  });

  it('splits into chunks short enough for every browser', () => {
    const chunks = splitForSpeech(`하나. 둘! ${'가나다 '.repeat(100)}`, 50);
    expect(chunks.slice(0, 2)).toEqual(['하나.', '둘!']);
    expect(chunks.every(c => c.length <= 50)).toBe(true);
    expect(estimateSpeechMs('abcd', 2)).toBe(220);
  });
});

describe('screen-reader coexistence', () => {
  it('the reply live region stays empty while the device voice reads replies', () => {
    const a = { role: 'assistant', content: '답입니다.' };
    expect(replyAnnouncement(a, false, true, '작업 중')).toBe('');
    expect(replyAnnouncement(a, true, true, '작업 중')).toBe('');
    // 음성 출력 끔(화면낭독기가 읽기) 또는 음성 대화 꺼짐: 예전처럼 알린다
    expect(replyAnnouncement(a, false, false, '작업 중')).toBe('답입니다.');
    expect(replyAnnouncement(a, true, false, '작업 중')).toBe('작업 중');
    expect(replyAnnouncement({ role: 'user', content: 'q' }, false, false, '작업 중')).toBe('');
    expect(replyAnnouncement({ role: 'assistant', content: 'x'.repeat(300) }, false, false, '')).toHaveLength(200);
    expect(replyAnnouncement(undefined, false, false, '')).toBe('');
  });

  it('while paused the device voice does not read replies, so the live region and focus carry them', () => {
    for (const ph of ['listening', 'thinking', 'speaking'] as const) expect(deviceVoiceSpeaksReplies(ph, true), ph).toBe(true);
    expect(deviceVoiceSpeaksReplies('paused', true)).toBe(false);
    expect(deviceVoiceSpeaksReplies('off', true)).toBe(false);
    expect(deviceVoiceSpeaksReplies('speaking', false)).toBe(false);
    const a = { role: 'assistant', content: '답입니다.' };
    // 일시정지 중 새 답(글자로 물음·확인 버튼): 알린다. 일시정지 전에 이미 읽은 답은 다시 알리지 않는다
    expect(replyAnnouncement(a, false, deviceVoiceSpeaksReplies('paused', true), '작업 중', false)).toBe('답입니다.');
    expect(replyAnnouncement(a, true, deviceVoiceSpeaksReplies('paused', true), '작업 중', true)).toBe('작업 중');
    expect(replyAnnouncement(a, false, deviceVoiceSpeaksReplies('paused', true), '작업 중', true)).toBe('');
  });
});

describe('voice selection', () => {
  const v = (lang: string, name: string, localService = false, isDefault = false) => ({ lang, name, localService, default: isDefault });

  it('maps UI language to speech language', () => {
    expect(speechLang('ko')).toBe('ko-KR');
    expect(speechLang('en')).toBe('en-US');
    expect(speechLang('en-GB')).toBe('en-US');
    expect(speechLang(undefined)).toBe('ko-KR');
  });

  it('prefers exact language, then base language, then on-device voices', () => {
    const voices = [v('en-US', 'US'), v('ko_KR', 'Remote KO'), v('ko-KR', 'Local KO', true), v('ko', 'Bare KO', true, true)];
    expect(pickVoice(voices, 'ko-KR')?.name).toBe('Local KO');
    expect(pickVoice([v('ko', 'Bare KO'), v('en-US', 'US')], 'ko-KR')?.name).toBe('Bare KO');
    expect(pickVoice([v('en-US', 'US')], 'ko-KR')).toBeNull();
    expect(pickVoice([], 'ko-KR')).toBeNull();
  });
});

// ───────────── 상태 기계 ─────────────

const NOW = 1_000_000;
const ctx = (over: Partial<VoiceContext> = {}): VoiceContext => ({
  now: NOW, output: true, readFull: false, keywordBargeIn: true, extraApply: [], extraCancel: [],
  echoRefs: ['음성 대화: 듣는 중'], phrases: { ask: '적용할까요?', notUnderstood: '못 알아들었습니다.', more: '자세한 내용은 화면에.', expired: '시간이 지났습니다.' },
  ...over,
});
const conf: AwaitingConfirmation = { token: 't'.repeat(32), tool: 'delete_match', preview: '경기 4강을 지웁니다.', expiresAt: NOW + 60_000 };

/** 사건을 차례로 넣고 마지막 상태와 모든 효과를 모은다 */
function play(events: VoiceEvent[], c: VoiceContext = ctx(), from: VoiceState = INITIAL_VOICE_STATE) {
  let state = from;
  const all: VoiceEffect[][] = [];
  for (const e of events) { const step = voiceReducer(state, e, c); state = step.state; all.push(step.effects); }
  return { state, effects: all, last: all[all.length - 1] ?? [] };
}
const types = (es: VoiceEffect[]) => es.map(e => e.type === 'listen' ? `listen:${e.mode}` : e.type);

describe('voice loop state machine', () => {
  it('listen → think → speak → listen again', () => {
    const r1 = play([{ type: 'start' }]);
    expect(r1.state.phase).toBe('listening');
    expect(types(r1.last)).toEqual(['cancelSpeech', 'listen:utterance']);

    const r2 = play([{ type: 'start' }, { type: 'utterance', text: '오늘 경기 몇 개야' }]);
    expect(r2.state.phase).toBe('thinking');
    expect(r2.last).toEqual([{ type: 'stopListen' }, { type: 'send', text: '오늘 경기 몇 개야' }]);

    const r3 = play([{ type: 'start' }, { type: 'utterance', text: '오늘 경기 몇 개야' }, { type: 'reply', content: '**3개**입니다.', confirmation: null }]);
    expect(r3.state.phase).toBe('speaking');
    expect(r3.last).toEqual([{ type: 'stopListen' }, { type: 'speak', text: '3개입니다.', seq: 1 }, { type: 'listen', mode: 'stopWords' }]);

    const r4 = play([{ type: 'start' }, { type: 'utterance', text: 'q' }, { type: 'reply', content: 'a', confirmation: null }, { type: 'speechEnd', seq: 1 }]);
    expect(r4.state.phase).toBe('listening');
    expect(types(r4.last)).toEqual(['stopListen', 'listen:utterance']);
  });

  it('ignores late "speech ended" from an interrupted utterance', () => {
    const base = [{ type: 'start' }, { type: 'reply', content: 'a', confirmation: null }] as VoiceEvent[];
    const r = play([...base, { type: 'speechEnd', seq: 0 }]);
    expect(r.state.phase).toBe('speaking');
    expect(r.last).toEqual([]);
  });

  it('barge-in by button or stop keyword cancels speech and listens', () => {
    const base = [{ type: 'start' }, { type: 'reply', content: '오늘 경기는 세 개입니다.', confirmation: null }] as VoiceEvent[];
    const byButton = play([...base, { type: 'bargeIn' }]);
    expect(byButton.state.phase).toBe('listening');
    expect(types(byButton.last)).toEqual(['stopListen', 'cancelSpeech', 'listen:utterance']);
    const byWord = play([...base, { type: 'heardWhileSpeaking', text: '그만' }]);
    expect(byWord.state.phase).toBe('listening');
    expect(types(byWord.last)).toContain('cancelSpeech');
    const echo = play([...base, { type: 'heardWhileSpeaking', text: '오늘 경기는' }]);
    expect(echo.state.phase).toBe('speaking');
    // 말하지 않을 때의 끊기는 아무것도 하지 않는다
    expect(play([{ type: 'start' }, { type: 'bargeIn' }]).last).toEqual([]);
  });

  it('no stop-word listening when the setting is off or the browser cannot listen while speaking', () => {
    expect(types(play([{ type: 'start' }, { type: 'reply', content: 'a', confirmation: null }], ctx({ keywordBargeIn: false })).last)).toEqual(['stopListen', 'speak']);
    // 말하는 중 듣기를 시작하지 못하면 그 뒤로는 버튼으로만 끊는다
    const r = play([{ type: 'start' }, { type: 'reply', content: 'a', confirmation: null }, { type: 'error', error: 'start-failed' }]);
    expect(r.state.phase).toBe('speaking');
    expect(r.state.keywordUnavailable).toBe(true);
    expect(r.last).toEqual([]);
    const next = play([{ type: 'speechEnd', seq: 1 }, { type: 'utterance', text: 'q' }, { type: 'reply', content: 'b', confirmation: null }], ctx(), r.state);
    expect(types(next.last)).toEqual(['stopListen', 'speak']);
  });

  it('quiet or aborted stop-word listening while speaking keeps keyword barge-in on; permission loss is a permission error', () => {
    const base = [{ type: 'start' }, { type: 'reply', content: 'a', confirmation: null }] as VoiceEvent[];
    for (const error of ['no-speech', 'aborted']) {
      const r = play([...base, { type: 'error', error }]);
      expect(r.state.phase, error).toBe('speaking');
      expect(r.state.keywordUnavailable, error).toBe(false);
      expect(types(r.last), error).toEqual(['listen:stopWords']);
    }
    const net = play([...base, { type: 'error', error: 'network' }]);
    expect(net.state).toMatchObject({ phase: 'speaking', keywordUnavailable: false });
    expect(net.last).toEqual([]);
    const perm = play([...base, { type: 'error', error: 'not-allowed' }]);
    expect(perm.state).toMatchObject({ phase: 'off', error: 'permission' });
    expect(types(perm.last)).toContain('disable');
  });

  it('pause / resume, stop keyword while listening pauses', () => {
    const p = play([{ type: 'start' }, { type: 'pause' }]);
    expect(p.state.phase).toBe('paused');
    expect(types(p.last)).toEqual(['stopListen', 'cancelSpeech']);
    expect(play([{ type: 'resume' }], ctx(), p.state).state.phase).toBe('listening');
    expect(play([{ type: 'start' }, { type: 'utterance', text: '그만' }]).state.phase).toBe('paused');
    // 꺼진 상태에서 resume은 아무것도 하지 않는다
    expect(play([{ type: 'resume' }]).state.phase).toBe('off');
  });

  it('a reply that arrives while paused is remembered but not spoken', () => {
    const r = play([{ type: 'start' }, { type: 'utterance', text: '지워 줘' }, { type: 'pause' }, { type: 'reply', content: '확인하세요', confirmation: conf }]);
    expect(r.state.phase).toBe('paused');
    expect(r.state.awaiting).toEqual(conf);
    expect(r.state.replyPresented).toBe(false);
    expect(r.last).toEqual([]);
    // 읽은 답은 '전함'으로 남는다 (일시정지해도 다시 알리지 않게)
    expect(play([{ type: 'start' }, { type: 'reply', content: 'a', confirmation: null }, { type: 'pause' }]).state.replyPresented).toBe(true);
  });

  it('resume after a confirmation arrived while paused reads the preview and asks before listening for apply/cancel', () => {
    const paused = play([{ type: 'start' }, { type: 'utterance', text: '지워 줘' }, { type: 'pause' }, { type: 'reply', content: '확인하세요', confirmation: conf }]).state;
    const r = play([{ type: 'resume' }], ctx(), paused);
    expect(r.state.phase).toBe('speaking');
    expect(r.state.awaiting).toEqual(conf);
    expect(r.last).toContainEqual({ type: 'speak', text: '경기 4강을 지웁니다. 적용할까요?', seq: 1 });
    expect(r.last.some(e => e.type === 'resolve' || e.type === 'send')).toBe(false);
    // 화면낭독기 모드: 질문을 읽을 시간만큼 기다렸다가 듣는다
    const sr = play([{ type: 'resume' }], ctx({ output: false }), paused);
    expect(sr.last).toContainEqual({ type: 'listen', mode: 'utterance', delayMs: estimateSpeechMs('경기 4강을 지웁니다. 적용할까요?') });
    // 일시정지 중에 시간이 지난 확인은 버리고 그냥 듣는다 → 다음 말은 챗봇으로 간다
    const late = play([{ type: 'resume' }, { type: 'utterance', text: '선수 목록 보여 줘' }], ctx({ now: conf.expiresAt + 1 }), paused);
    expect(late.state.awaiting).toBeNull();
    expect(late.last).toContainEqual({ type: 'send', text: '선수 목록 보여 줘' });
  });

  it('exit by voice turns the setting off; exit/close/hide/route stop mic and speech', () => {
    const v = play([{ type: 'start' }, { type: 'utterance', text: '음성 대화 종료' }]);
    expect(v.state.phase).toBe('off');
    expect(types(v.last)).toEqual(['stopListen', 'cancelSpeech', 'disable']);
    expect(play([{ type: 'start' }, { type: 'exit' }]).state.phase).toBe('off');
    expect(play([{ type: 'start' }, { type: 'suspend', reason: 'closed' }]).state.phase).toBe('off');
    for (const reason of ['hidden', 'route'] as const) {
      const r = play([{ type: 'start' }, { type: 'reply', content: 'a', confirmation: null }, { type: 'suspend', reason }]);
      expect(r.state.phase).toBe('paused');
      expect(types(r.last)).toEqual(['stopListen', 'cancelSpeech']);
    }
    // 꺼진 상태에서는 답이 와도 읽지 않는다
    expect(play([{ type: 'reply', content: 'a', confirmation: null }]).last).toEqual([]);
  });

  it('screen-reader mode (voice output off): no speech, listen after the reader had time', () => {
    const r = play([{ type: 'start' }, { type: 'utterance', text: 'q' }, { type: 'reply', content: '답입니다.', confirmation: null }], ctx({ output: false }));
    expect(r.state.phase).toBe('listening');
    expect(r.last.some(e => e.type === 'speak')).toBe(false);
    expect(r.last).toContainEqual({ type: 'listen', mode: 'utterance', delayMs: estimateSpeechMs('답입니다.') });
  });

  it('ignores echoes of what was just read and empty speech', () => {
    const r = play([{ type: 'start' }, { type: 'utterance', text: '음성 대화 듣는 중' }]);
    expect(r.state.phase).toBe('listening');
    expect(types(r.last)).toEqual(['listen:utterance']);
    expect(types(play([{ type: 'start' }, { type: 'utterance', text: ' … ' }]).last)).toEqual(['listen:utterance']);
  });

  it('long replies are shortened; read-full speaks everything', () => {
    const content = '하나입니다. 둘입니다. 셋입니다. 넷입니다.';
    const r = play([{ type: 'start' }, { type: 'reply', content, confirmation: null }]);
    expect(r.state.shortened).toBe(true);
    expect(r.last).toContainEqual({ type: 'speak', text: '하나입니다. 둘입니다. 자세한 내용은 화면에.', seq: 1 });
    const full = play([{ type: 'bargeIn' }, { type: 'readFull' }], ctx(), r.state);
    expect(full.last).toContainEqual({ type: 'speak', text: content, seq: 2 });
    expect(full.state.shortened).toBe(false);
  });

  it('speech heard just before the recognizer ends on its own is sent, not dropped', () => {
    expect(recognitionEndEvent('  ')).toEqual({ type: 'recognitionEnded' });
    expect(recognitionEndEvent(' 오늘 경기 ')).toEqual({ type: 'utterance', text: '오늘 경기' });
    expect(recognitionErrorEvent('no-speech', '적용')).toEqual({ type: 'utterance', text: '적용' });
    expect(recognitionErrorEvent('aborted', '')).toEqual({ type: 'error', error: 'aborted' });
    expect(recognitionErrorEvent('network', '적용')).toEqual({ type: 'error', error: 'network' });
    // 모바일 Chrome: 결과 → (조용함 타이머 전에) 끝남 → 그 말이 챗봇으로 간다
    const r = play([{ type: 'start' }, recognitionEndEvent('오늘 경기 몇 개야')]);
    expect(r.last).toEqual([{ type: 'stopListen' }, { type: 'send', text: '오늘 경기 몇 개야' }]);
  });

  it('errors: permission → off and disable; no-speech restarts; network pauses', () => {
    const perm = play([{ type: 'start' }, { type: 'error', error: 'not-allowed' }]);
    expect(perm.state).toMatchObject({ phase: 'off', error: 'permission' });
    expect(types(perm.last)).toContain('disable');
    expect(play([{ type: 'start' }, { type: 'error', error: 'audio-capture' }]).state).toMatchObject({ phase: 'off', error: 'noMic' });
    expect(types(play([{ type: 'start' }, { type: 'error', error: 'no-speech' }]).last)).toEqual(['listen:utterance']);
    expect(play([{ type: 'start' }, { type: 'error', error: 'network' }]).state).toMatchObject({ phase: 'paused', error: 'network' });
    expect(play([{ type: 'start' }, { type: 'error', error: 'restart-loop' }]).state).toMatchObject({ phase: 'paused', error: 'generic' });
    // 다시 시작하면 오류 문구를 지운다
    expect(play([{ type: 'start' }], ctx(), perm.state).state.error).toBeNull();
    // 브라우저가 스스로 듣기를 끝내면 다시 켠다
    expect(types(play([{ type: 'start' }, { type: 'recognitionEnded' }]).last)).toEqual(['listen:utterance']);
  });
});

describe('voice confirmations (M0i preview → confirm)', () => {
  const toConfirm = [{ type: 'start' }, { type: 'utterance', text: '4강 경기 지워 줘' }, { type: 'reply', content: '아래 변경을 확인해 주세요.', confirmation: conf }, { type: 'speechEnd', seq: 1 }] as VoiceEvent[];

  it('speaks the preview and asks before anything is applied', () => {
    const r = play(toConfirm.slice(0, 3));
    expect(r.state.awaiting).toEqual(conf);
    expect(r.last).toContainEqual({ type: 'speak', text: '아래 변경을 확인해 주세요. 경기 4강을 지웁니다. 적용할까요?', seq: 1 });
    expect(r.effects.flat().some(e => e.type === 'resolve')).toBe(false);
  });

  it('explicit apply / cancel resolve the token (ko and en)', () => {
    for (const [said, decision] of [['네 적용', 'apply'], ['적용', 'apply'], ['apply', 'apply'], ['취소', 'cancel'], ['cancel', 'cancel']] as const) {
      const r = play([...toConfirm, { type: 'utterance', text: said }]);
      expect(r.last, said).toEqual([{ type: 'stopListen' }, { type: 'resolve', token: conf.token, decision }]);
      expect(r.state.awaiting).toBeNull();
      expect(r.state.phase).toBe('thinking');
    }
  });

  it('ambiguous answers never apply and are never sent to the chatbot as a new request', () => {
    for (const said of ['네', 'yes', '좋아', '적용하지 마', '적용 취소', '음…', '선수 목록 보여 줘']) {
      const r = play([...toConfirm, { type: 'utterance', text: said }]);
      const fx = r.last;
      expect(fx.some(e => e.type === 'resolve' || e.type === 'send'), said).toBe(false);
      expect(fx).toContainEqual({ type: 'speak', text: '못 알아들었습니다.', seq: 2 });
      expect(r.state.awaiting).toEqual(conf);
    }
  });

  it('echoes of the question or the "did not understand" prompt are dropped while awaiting (no prompt loop)', () => {
    const asked = play([...toConfirm, { type: 'utterance', text: '네' }]).state;
    const done = play([{ type: 'speechEnd', seq: 2 }], ctx(), asked).state;
    for (const echo of ['못 알아들었습니다', '적용할까요', '경기 4강을 지웁니다 적용할까요', '음성 대화: 듣는 중']) {
      const r = play([{ type: 'utterance', text: echo }], ctx(), done);
      expect(types(r.last), echo).toEqual(['listen:utterance']);
      expect(r.state.awaiting, echo).toEqual(conf);
    }
    // 진짜 대답은 여전히 통한다
    expect(play([{ type: 'utterance', text: '적용' }], ctx(), done).last).toContainEqual({ type: 'resolve', token: conf.token, decision: 'apply' });
  });

  it('configured synonyms apply; "다시" repeats the preview', () => {
    const syn = play([...toConfirm, { type: 'utterance', text: '좋아' }], ctx({ extraApply: ['좋아'] }));
    expect(syn.last).toContainEqual({ type: 'resolve', token: conf.token, decision: 'apply' });
    const again = play([...toConfirm, { type: 'utterance', text: '다시' }]);
    expect(again.last).toContainEqual({ type: 'speak', text: '경기 4강을 지웁니다. 적용할까요?', seq: 2 });
    expect(again.state.awaiting).toEqual(conf);
  });

  it('an expired preview is not applied', () => {
    const r = play([{ type: 'utterance', text: '적용' }], ctx({ now: conf.expiresAt + 1 }), play(toConfirm).state);
    expect(r.last.some(e => e.type === 'resolve')).toBe(false);
    expect(r.state.awaiting).toBeNull();
    expect(r.last).toContainEqual({ type: 'speak', text: '시간이 지났습니다.', seq: 2 });
    // 이미 만료된 미리보기를 담은 답은 기다리지 않는다
    expect(play([{ type: 'start' }, { type: 'reply', content: 'x', confirmation: { ...conf, expiresAt: NOW - 1 } }]).state.awaiting).toBeNull();
  });

  it('a later reply (e.g. the card button was pressed) clears the awaited preview', () => {
    const r = play([...toConfirm, { type: 'reply', content: '적용했습니다.', confirmation: null }]);
    expect(r.state.awaiting).toBeNull();
    expect(r.state.phase).toBe('speaking');
  });

  it('openConfirmationOf picks only an open preview of an assistant message', () => {
    const p = { token: conf.token, tool: conf.tool, preview: conf.preview, expiresAt: conf.expiresAt };
    expect(openConfirmationOf({ role: 'assistant', content: 'x', timestamp: 0, pendingConfirmations: [p] }, NOW)).toEqual(conf);
    expect(openConfirmationOf({ role: 'assistant', content: 'x', timestamp: 0, pendingConfirmations: [{ ...p, resolved: 'applied' }] }, NOW)).toBeNull();
    expect(openConfirmationOf({ role: 'assistant', content: 'x', timestamp: 0, pendingConfirmations: [p] }, conf.expiresAt + 1)).toBeNull();
    expect(openConfirmationOf({ role: 'user', content: 'x', timestamp: 0 }, NOW)).toBeNull();
    expect(openConfirmationOf(undefined, NOW)).toBeNull();
  });
});
