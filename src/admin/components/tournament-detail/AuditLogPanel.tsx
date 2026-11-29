import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuditLog } from '@shared/hooks/useFirebase';

/**
 * 챗봇 변경 기록 (auditLog/{tid}, M0i): 챗봇이 바꾼 것을 최근 순으로 보여 준다.
 * 접어 둔 상태(details/summary)로 시작하고 펼칠 때만 읽는다.
 * 접근성: 네이티브 details/summary(키보드·낭독기 지원), 목록(ol), 항목마다 시각·도구·결과를 한 문장으로, 불러오는 상태는 role=status.
 */
export default function AuditLogPanel({ tournamentId }: { tournamentId: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { rows, loading, failed } = useAuditLog(tournamentId, 20, open);
  const toolName = (tool: string) => t(`common.aiChat.toolName.${tool}`, { defaultValue: tool });
  const timeText = (at: number) => new Date(at).toLocaleString();

  return (
    <details className="card mt-6" onToggle={e => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer text-lg font-bold text-cyan-300" style={{ minHeight: '44px' }}>
        {t('admin.tournamentDetail.auditLog.title')}
      </summary>
      <p className="text-sm text-gray-400 mt-2">{t('admin.tournamentDetail.auditLog.description')}</p>
      <p role="status" className="sr-only">
        {open && (loading ? t('admin.tournamentDetail.auditLog.loading') : failed ? t('admin.tournamentDetail.auditLog.failed') : t('admin.tournamentDetail.auditLog.count', { count: rows.length }))}
      </p>
      {open && !loading && failed && <p className="text-sm text-red-400 mt-2">{t('admin.tournamentDetail.auditLog.failed')}</p>}
      {open && !loading && !failed && rows.length === 0 && <p className="text-sm text-gray-300 mt-2">{t('admin.tournamentDetail.auditLog.empty')}</p>}
      {rows.length > 0 && (
        <ol className="mt-3 space-y-2" aria-label={t('admin.tournamentDetail.auditLog.title')}>
          {rows.map(r => (
            <li key={r.id} className="bg-gray-800 rounded p-2 text-sm">
              <p>
                <span className="text-gray-300">{timeText(r.at)}</span>{' · '}
                <strong>{toolName(r.tool)}</strong>{' · '}
                <span className={r.ok ? 'text-green-300' : 'text-red-300'}>
                  {t(r.ok ? 'admin.tournamentDetail.auditLog.ok' : 'admin.tournamentDetail.auditLog.error')}
                </span>
                {r.confirmed && <>{' · '}{t('admin.tournamentDetail.auditLog.confirmed')}</>}
              </p>
              {r.message && <p className="text-gray-200">{r.message}</p>}
              <p className="text-xs text-gray-400 break-all">{t('admin.tournamentDetail.auditLog.args', { args: r.argsSummary })}</p>
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}
