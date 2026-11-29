import { it, expect, describe, vi } from 'vitest';

// CI에는 Firebase 환경 변수가 없다. useChatbot이 불러오는 firebase 설정을 가짜로 바꾼다.
vi.mock('../config/firebase', () => ({ database: {}, auth: { currentUser: null }, authReady: Promise.resolve(), default: {} }));
import { createElement as h, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import type { TFunction } from 'i18next';
import ConfirmationCard, { ConfirmationCardView } from './ConfirmationCard';
import { buttonOutcome, confirmPreviewId, markConfirmations, openConfirmationTokens, parseResolved, type ChatMessage, type PendingConfirmation } from '../hooks/useChatbot';

// React 테스트 환경(jsdom)이 없어 서버 렌더 + 요소 트리로 확인한다. 번역 함수는 키와 인자를 그대로 보여 준다.
const t = ((key: string, opts?: Record<string, unknown>) => (opts?.tool ? `${key}[${String(opts.tool)}]` : key)) as unknown as TFunction;
const token = 'a'.repeat(32);
const pending = (extra: Partial<PendingConfirmation> = {}): PendingConfirmation => ({ token, tool: 'delete_match', preview: '경기 4강 A 대 B을(를) 지웁니다.', expiresAt: Date.now() + 60_000, ...extra });

function findAll(node: ReactNode, pred: (el: ReactElement<Record<string, unknown>>) => boolean): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(n => findAll(n, pred));
  if (!isValidElement(node)) return [];
  const el = node as ReactElement<Record<string, unknown>>;
  return [...(pred(el) ? [el] : []), ...findAll(el.props.children as ReactNode, pred)];
}

describe('ConfirmationCard (a11y)', () => {
  it('is a group labelled by the preview sentence, which can take focus', () => {
    const html = renderToString(h(ConfirmationCardView, { p: pending(), label: '경기 삭제', busy: false, expired: false, t, onResolve: () => {} }));
    expect(html).toContain(`role="group" aria-labelledby="${confirmPreviewId(token)}"`);
    expect(html).toMatch(new RegExp(`id="${confirmPreviewId(token)}" tabindex="-1"[^>]*>경기 4강 A 대 B을\\(를\\) 지웁니다.</p>`));
    expect(html).toContain('common.aiChat.confirm.title[경기 삭제]');
  });

  it('buttons name the tool and call resolve with apply / cancel', () => {
    const calls: Array<[string, string]> = [];
    const tree = ConfirmationCardView({ p: pending(), label: '경기 삭제', busy: false, expired: false, t, onResolve: (tk, d) => calls.push([tk, d]) });
    const buttons = findAll(tree, el => el.type === 'button');
    expect(buttons.map(b => b.props['aria-label'])).toEqual(['common.aiChat.confirm.applyAria[경기 삭제]', 'common.aiChat.confirm.cancelAria[경기 삭제]']);
    for (const b of buttons) expect(b.props.type).toBe('button');
    (buttons[0].props.onClick as () => void)();
    (buttons[1].props.onClick as () => void)();
    expect(calls).toEqual([[token, 'apply'], [token, 'cancel']]);
  });

  it('buttons are disabled while busy, and replaced by a status line once resolved or expired', () => {
    expect(renderToString(h(ConfirmationCardView, { p: pending(), label: 'x', busy: true, expired: false, t, onResolve: () => {} })).match(/disabled=""/g)).toHaveLength(2);
    for (const [p, expired, key] of [[pending({ resolved: 'applied' }), false, 'applied'], [pending({ resolved: 'failed' }), false, 'failed'], [pending(), true, 'expired']] as const) {
      const html = renderToString(h(ConfirmationCardView, { p, label: 'x', busy: false, expired, t, onResolve: () => {} }));
      expect(html).not.toContain('<button');
      expect(html).toMatch(new RegExp(`role="status">common.aiChat.confirm.${key}<`));
    }
    // 이미 만료된 카드는 처음부터 버튼이 없다 (훅 포함 컴포넌트)
    expect(renderToString(h(ConfirmationCard, { p: pending({ expiresAt: Date.now() - 1 }), label: 'x', busy: false, onResolve: () => {} }))).not.toContain('<button');
  });
});

describe('useChatbot confirmation helpers', () => {
  const msg = (ps: PendingConfirmation[]): ChatMessage => ({ role: 'assistant', content: 'r', timestamp: 0, pendingConfirmations: ps });

  it('button outcome comes from the explicit applied flag, not the reply wording', () => {
    expect(buttonOutcome('apply', { applied: true })).toBe('applied');
    expect(buttonOutcome('apply', { applied: false })).toBe('failed');
    expect(buttonOutcome('apply', {})).toBe('failed');
    expect(buttonOutcome('cancel', { applied: false })).toBe('cancelled');
  });

  it('sends only open, unexpired tokens and marks typed resolutions from the server', () => {
    const b = 'b'.repeat(32);
    const c = 'c'.repeat(32);
    const msgs = [msg([pending(), pending({ token: b, resolved: 'cancelled' })]), msg([pending({ token: c, expiresAt: 10 })])];
    expect(openConfirmationTokens(msgs, 100)).toEqual([token]);
    const marked = markConfirmations(msgs, parseResolved([{ token, outcome: 'applied' }, { token: c, outcome: 'bogus' }, null]));
    expect(marked[0].pendingConfirmations?.[0].resolved).toBe('applied');
    expect(marked[1].pendingConfirmations?.[0].resolved).toBeUndefined();
    expect(openConfirmationTokens(marked, 100)).toEqual([]);
  });
});
