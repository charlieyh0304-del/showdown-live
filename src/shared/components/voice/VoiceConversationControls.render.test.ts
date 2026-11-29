import { describe, it, expect } from 'vitest';
import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';
import type { TFunction } from 'i18next';
import { VoiceConversationSection, VoiceModeToggle, type VoiceSectionProps } from './VoiceConversationControls';
import { DEFAULT_VOICE_SETTINGS, INITIAL_VOICE_STATE, type VoiceState } from './voiceLoop';
import { RAW_KEY, tFor } from '../../i18n/testing';

// jsdom 없이 서버 렌더로 확인한다 (ConfirmationCard.render.test.ts와 같은 방식). 실제 ko/en 문구를 쓴다.
const tKo = tFor('ko') as unknown as TFunction;
const tEn = tFor('en') as unknown as TFunction;
const noop = () => {};
const conf = { token: 't'.repeat(32), tool: 'delete_match', preview: 'p', expiresAt: Date.now() + 60_000 };

const section = (over: Partial<VoiceSectionProps> = {}, state: Partial<VoiceState> = {}) => renderToString(h(VoiceConversationSection, {
  t: tKo, settings: { ...DEFAULT_VOICE_SETTINGS, enabled: true }, ttsSupported: true, interim: '',
  state: { ...INITIAL_VOICE_STATE, phase: 'listening', ...state }, onMain: noop, onExit: noop, onReadFull: noop, onSettings: noop, ...over,
}));
const strip = (html: string) => html.replace(/<!-- -->/g, '');

describe('VoiceModeToggle', () => {
  it('is a toggle button with aria-pressed, off by default', () => {
    const off = renderToString(h(VoiceModeToggle, { t: tKo, enabled: false, supported: true, showUnsupported: false, error: null, onToggle: noop }));
    expect(off).toMatch(/<button type="button" aria-pressed="false"[^>]*>음성 대화<\/button>/);
    const on = renderToString(h(VoiceModeToggle, { t: tKo, enabled: true, supported: true, showUnsupported: false, error: null, onToggle: noop }));
    expect(on).toContain('aria-pressed="true"');
    expect(on).not.toContain('role="alert"');
  });

  it('unsupported browser: explains and falls back to text (alert tied to the button)', () => {
    const html = renderToString(h(VoiceModeToggle, { t: tKo, enabled: false, supported: false, showUnsupported: true, error: null, onToggle: noop }));
    expect(html).toContain('aria-describedby="voice-chat-unsupported"');
    expect(html).toMatch(/id="voice-chat-unsupported" role="alert"[^>]*>이 브라우저는 음성 인식을 지원하지 않습니다/);
  });

  it('shows microphone permission errors as an alert, in ko and en', () => {
    expect(renderToString(h(VoiceModeToggle, { t: tKo, enabled: false, supported: true, showUnsupported: false, error: 'permission', onToggle: noop })))
      .toMatch(/role="alert"[^>]*>마이크 권한이 거부되어/);
    expect(renderToString(h(VoiceModeToggle, { t: tEn, enabled: false, supported: true, showUnsupported: false, error: 'permission', onToggle: noop })))
      .toMatch(/role="alert"[^>]*>Microphone permission was denied/);
  });
});

describe('VoiceConversationSection', () => {
  it('announces the state in one polite live region and labels the big button per state', () => {
    const cases = [
      ['listening', '음성 대화: 듣는 중', '음성 대화 일시정지 (마이크 끄기)', '일시정지'],
      ['thinking', '음성 대화: 생각 중', '음성 대화 일시정지 (마이크 끄기)', '일시정지'],
      ['speaking', '음성 대화: 말하는 중', '읽기 끊고 바로 말하기', '말 끊고 말하기'],
      ['paused', '음성 대화: 일시정지', '음성 대화 다시 듣기 (마이크 켜기)', '다시 듣기'],
    ] as const;
    for (const [phase, status, aria, label] of cases) {
      const html = strip(section({}, { phase }));
      expect(html.match(/aria-live="polite"/g), phase).toHaveLength(1);
      expect(html).toContain(`role="status" aria-live="polite" aria-atomic="true" class="text-sm font-bold text-cyan-300">${status}</p>`);
      expect(html).toMatch(new RegExp(`aria-label="${aria.replace(/[()]/g, '\\$&')}"[^>]*>${label}</button>`));
      expect(html).toMatch(/style="min-height:56px"/);
    }
    expect(section()).toContain('aria-label="음성 대화"');
  });

  it('confirmation hint: in the live region only when the device voice does not ask', () => {
    const hint = '적용, 취소, 다시 중 하나로 말하세요.';
    const spoken = strip(section({}, { awaiting: conf }));
    expect(spoken).toMatch(new RegExp(`role="status"[^>]*>음성 대화: 듣는 중</p>`));
    expect(spoken).toContain(hint);
    const srMode = strip(section({ settings: { ...DEFAULT_VOICE_SETTINGS, enabled: true, output: false } }, { awaiting: conf }));
    expect(srMode).toMatch(new RegExp(`role="status"[^>]*>음성 대화: 듣는 중 ${hint}`));
  });

  it('shows safety, privacy and stop hints; read-all only for shortened spoken replies', () => {
    const html = section();
    expect(html).toContain('경기 중 경기대 근처에서는 쓰지 마세요');
    expect(html).toContain('녹음은 저장하지 않습니다');
    expect(html).toContain('&#x27;그만&#x27;');
    expect(html).not.toContain('답 전체 읽기');
    expect(section({}, { shortened: true })).toContain('답 전체 읽기');
    expect(section({}, { keywordUnavailable: true })).toContain('이 브라우저는 읽는 동안 듣지 못합니다');
    expect(section({ ttsSupported: false })).toContain('이 브라우저는 음성 출력을 지원하지 않아');
    expect(section({ ttsSupported: false }, { shortened: true })).not.toContain('답 전체 읽기');
  });

  it('settings controls are labelled and reflect values', () => {
    const html = section({ settings: { ...DEFAULT_VOICE_SETTINGS, enabled: true, output: false, rate: 1.2, extraApply: ['좋아', '그래'] } });
    expect(html).toMatch(/<label class="flex items-center gap-2"><input type="checkbox"\/>답을 음성으로 읽기/);
    expect(html).toMatch(/<label class="flex items-center gap-2"><input type="checkbox" checked=""\/>읽는 중에도/);
    expect(html).toMatch(/<option value="1.2" selected="">1.2배<\/option>/);
    expect(html).toContain('value="좋아, 그래"');
    expect(html).toContain('<details');
  });

  it('every string is translated in ko and en', () => {
    for (const t of [tKo, tEn]) {
      for (const phase of ['listening', 'thinking', 'speaking', 'paused', 'off'] as const) {
        const html = renderToString(h(VoiceConversationSection, {
          t, settings: { ...DEFAULT_VOICE_SETTINGS, enabled: true }, ttsSupported: false, interim: '듣는 말',
          state: { ...INITIAL_VOICE_STATE, phase, awaiting: conf, shortened: true, keywordUnavailable: true }, onMain: noop, onExit: noop, onReadFull: noop, onSettings: noop,
        }));
        expect(html, phase).not.toMatch(RAW_KEY);
      }
      for (const error of ['permission', 'noMic', 'network', 'generic'] as const) {
        expect(renderToString(h(VoiceModeToggle, { t, enabled: true, supported: false, showUnsupported: true, error, onToggle: noop }))).not.toMatch(RAW_KEY);
      }
      for (const k of ['ask', 'notUnderstood', 'more', 'expired']) expect(t(`common.aiChat.voice.phrases.${k}`)).not.toMatch(RAW_KEY);
    }
  });
});
