import { describe, it, expect } from 'vitest';
import { auditRowsFrom } from './auditLog';

describe('auditRowsFrom (챗봇 변경 기록 패널)', () => {
  it('newest first, skips malformed entries, reads result and confirmed', () => {
    const rows = auditRowsFrom({
      k1: { at: 1, tool: 'add_court', argsSummary: '{}', result: { ok: true, message: '추가' } },
      k2: { at: 3, tool: 'record_match_result', argsSummary: '{"matchId":"m"}', result: { ok: false, message: '없음' }, confirmed: true },
      bad: { tool: 1 },
      nul: null,
    });
    expect(rows.map(r => r.id)).toEqual(['k2', 'k1']);
    expect(rows[0]).toEqual({ id: 'k2', at: 3, tool: 'record_match_result', argsSummary: '{"matchId":"m"}', ok: false, message: '없음', confirmed: true });
    expect(auditRowsFrom(null)).toEqual([]);
  });
});
