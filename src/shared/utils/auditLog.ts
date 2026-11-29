/**
 * 챗봇 변경 기록(auditLog/{tid}/{pushId}) 읽기 (M0i). 서버(functions/src/chatbot-safety.ts auditEntry)만 쓰고 관리자만 읽는다.
 * 순수 함수: 최근 것부터, 잘못된 항목은 건너뛴다.
 */
export interface AuditRow {
  id: string;
  at: number;
  tool: string;
  argsSummary: string;
  ok: boolean;
  message: string;
  confirmed: boolean;
}

export function auditRowsFrom(raw: unknown): AuditRow[] {
  if (!raw || typeof raw !== 'object') return [];
  const rows: AuditRow[] = [];
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue;
    const e = v as Record<string, unknown>;
    const r = (e.result && typeof e.result === 'object' ? e.result : {}) as Record<string, unknown>;
    if (typeof e.tool !== 'string' || typeof e.at !== 'number') continue;
    rows.push({
      id,
      at: e.at,
      tool: e.tool,
      argsSummary: typeof e.argsSummary === 'string' ? e.argsSummary : '',
      ok: r.ok !== false,
      message: typeof r.message === 'string' ? r.message : '',
      confirmed: e.confirmed === true,
    });
  }
  return rows.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
}
