import { it, expect, describe, vi } from 'vitest';

// CI에는 Firebase 환경 변수가 없다. 배너·세션 도우미가 불러오는 firebase 설정을 가짜로 바꾼다.
vi.mock('../config/firebase', () => ({ database: {}, auth: { currentUser: { uid: 'anonA' } }, authReady: Promise.resolve(), default: {} }));
import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';
import type { TFunction } from 'i18next';
import { TestModeBannerView, TestBadge } from './TestModeBanner';
import { parseTestMode } from '../rules/testMode';
import { tFor } from '../i18n/testing';
import ko from '../i18n/locales/ko.json';
import en from '../i18n/locales/en.json';
import { chatErrorMessage } from '../hooks/useChatbot';
import { AUTH_SESSION_KEY, clientRegistryStamp, clientTournamentStamp, readSessionIsTester } from '../utils/testerSession';

const t = ((key: string) => key) as unknown as TFunction;

describe('TestModeBanner (T1)', () => {
  it('renders nothing while off or not loaded', () => {
    expect(renderToString(h(TestModeBannerView, { config: null, t }))).toBe('');
    expect(renderToString(h(TestModeBannerView, { config: parseTestMode({ enabled: false }), t }))).toBe('');
  });

  it('is a labelled region, not a live region, and never takes focus', () => {
    const html = renderToString(h(TestModeBannerView, { config: parseTestMode({ enabled: true }), t }));
    expect(html).toContain('role="region"');
    expect(html).toContain('aria-label="common.testMode.bannerLabel"');
    expect(html).toContain('common.testMode.bannerDefault');
    expect(html).not.toContain('aria-live');
    expect(html).not.toContain('tabindex');
  });

  it('shows the owner banner text when given', () => {
    const html = renderToString(h(TestModeBannerView, { config: parseTestMode({ enabled: true, bannerText: '12월 테스트' }), t }));
    expect(html).toContain('12월 테스트');
    expect(html).not.toContain('common.testMode.bannerDefault');
  });

  it('the TEST badge is read as part of the name (", 테스트")', () => {
    expect(renderToString(h(TestBadge, { t: tFor('ko') as unknown as TFunction }))).toMatch(/<span class="sr-only">, <\/span>테스트/);
  });
});

describe('test mode strings (ko/en)', () => {
  const koKeys = Object.keys((ko as { common: { testMode: Record<string, string> } }).common.testMode).sort();
  const enKeys = Object.keys((en as { common: { testMode: Record<string, string> } }).common.testMode).sort();
  it('both languages have the same keys and none is empty', () => {
    expect(enKeys).toEqual(koKeys);
    for (const k of koKeys) {
      expect(tFor('ko')(`common.testMode.${k}`, { max: 3, count: 1, limit: 30, message: 'x' })).not.toContain('common.testMode');
      expect(tFor('en')(`common.testMode.${k}`, { max: 3, count: 1, limit: 30, message: 'x' })).not.toMatch(/common\.testMode|\{\{/);
    }
  });
  it('chatbot daily-limit errors are shown in the screen language', () => {
    expect(chatErrorMessage({ code: 'tester_daily_limit', limit: 30, error: '서버 문장' }, 429, tFor('en'))).toContain('30 chatbot requests');
    expect(chatErrorMessage({ code: 'test_global_daily_limit' }, 429, tFor('ko'))).toContain('전체 사용량');
    expect(chatErrorMessage({ error: '다른 오류' }, 500, tFor('ko'))).toBe('다른 오류');
    expect(chatErrorMessage({}, 502, tFor('ko'))).toBe('HTTP 502');
  });
});

describe('client owner stamps', () => {
  it('stamps isTest only when the session is a tester session', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
    try {
      expect(readSessionIsTester()).toBe(false);
      expect(clientTournamentStamp()).toEqual({ ownerUid: 'anonA' });
      expect(clientRegistryStamp()).toEqual({});
      store.set(AUTH_SESSION_KEY, JSON.stringify({ mode: 'admin', tester: true, authenticatedAt: 1 }));
      expect(clientTournamentStamp()).toEqual({ ownerUid: 'anonA', isTest: true });
      expect(clientRegistryStamp()).toEqual({ ownerUid: 'anonA', isTest: true });
      store.set(AUTH_SESSION_KEY, '{broken');
      expect(readSessionIsTester()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
