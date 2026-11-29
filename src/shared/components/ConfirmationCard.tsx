import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { confirmPreviewId, type PendingConfirmation } from '../hooks/useChatbot';

export type ResolveConfirmation = (token: string, decision: 'apply' | 'cancel') => void;

interface ViewProps {
  p: PendingConfirmation;
  label: string;
  busy: boolean;
  expired: boolean;
  t: TFunction;
  onResolve: ResolveConfirmation;
}

/**
 * 적용 전 확인 카드 (M0i): 서버 미리보기 문장 + '적용'/'취소' 버튼. 입력창에 "적용"이라고 써도 된다.
 * 접근성: 그룹 이름 = 미리보기 문장, 버튼 라벨에 도구 이름, 처리 결과 문장은 상태로 남긴다.
 * 미리보기 문장은 tabIndex -1로 두어 응답 도착 시 초점을 받는다(낭독 후 Tab으로 적용 버튼).
 * 훅이 없는 표시 부분 (테스트에서 바로 부른다).
 */
export function ConfirmationCardView({ p, label, busy, expired, t, onResolve }: ViewProps) {
  const previewId = confirmPreviewId(p.token);
  return (
    <div role="group" aria-labelledby={previewId} className="mt-2 rounded-lg border border-yellow-500 bg-gray-900 p-2 text-left">
      <p className="text-xs font-bold text-yellow-300">{t('common.aiChat.confirm.title', { tool: label })}</p>
      <p id={previewId} tabIndex={-1} className="text-sm text-gray-100 mt-1 focus:outline focus:outline-2 focus:outline-yellow-400">{p.preview}</p>
      {p.resolved || expired ? (
        <p className="text-xs text-gray-300 mt-2" role="status">
          {t(p.resolved ? `common.aiChat.confirm.${p.resolved}` : 'common.aiChat.confirm.expired')}
        </p>
      ) : (
        <div className="flex gap-2 mt-2">
          <button type="button" className="btn btn-success text-sm flex-1" style={{ minHeight: '44px' }} disabled={busy}
            onClick={() => onResolve(p.token, 'apply')} aria-label={t('common.aiChat.confirm.applyAria', { tool: label })}>
            {t('common.aiChat.confirm.apply')}
          </button>
          <button type="button" className="btn btn-secondary text-sm flex-1" style={{ minHeight: '44px' }} disabled={busy}
            onClick={() => onResolve(p.token, 'cancel')} aria-label={t('common.aiChat.confirm.cancelAria', { tool: label })}>
            {t('common.aiChat.confirm.cancel')}
          </button>
        </div>
      )}
    </div>
  );
}

export default function ConfirmationCard({ p, label, busy, onResolve }: { p: PendingConfirmation; label: string; busy: boolean; onResolve: ResolveConfirmation }) {
  const { t } = useTranslation();
  // 시간이 지나면 버튼을 거둔다 (서버도 만료된 토큰은 거절한다)
  const [expired, setExpired] = useState(() => !p.resolved && Date.now() > p.expiresAt);
  useEffect(() => {
    if (p.resolved) return;
    const id = setTimeout(() => setExpired(true), Math.max(0, p.expiresAt - Date.now()));
    return () => clearTimeout(id);
  }, [p.resolved, p.expiresAt]);
  return <ConfirmationCardView p={p} label={label} busy={busy} expired={expired} t={t} onResolve={onResolve} />;
}
