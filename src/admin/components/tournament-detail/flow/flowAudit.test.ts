import { describe, it, expect } from 'vitest';
import { auditWrite, newLotSeed } from './flowAudit';
import { applyKnockoutSeeding } from './flowEditorModel';
import type { FlowStage } from '@shared/rules/progression';

describe('flow audit entries (M1b)', () => {
  it('builds one flowAudit path with kind, time, author and data', () => {
    const w = auditWrite('place_override', { participantId: 'p1', place: 3 });
    const keys = Object.keys(w);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^flowAudit\/a[0-9a-z]+$/);
    expect(w[keys[0]]).toMatchObject({ kind: 'place_override', by: 'admin', participantId: 'p1', place: 3 });
    expect(typeof (w[keys[0]] as { at: unknown }).at).toBe('number');
    // 같은 순간에 두 번 써도 서로 덮어쓰지 않는다(키에 난수)
    const many = new Set(Array.from({ length: 20 }, () => Object.keys(auditWrite('x'))[0]));
    expect(many.size).toBeGreaterThan(1);
    expect(newLotSeed()).toBeTruthy();
  });
});

describe('pot-draw preset stores a draw seed', () => {
  it('puts the given seed into flow.draw so the pot draw can resolve', () => {
    const q: FlowStage = { id: 'q', name: 'Q', order: 0, type: 'qualifying', groups: [{ id: 'A', name: 'A', memberIds: ['a1', 'a2', 'a3'] }, { id: 'B', name: 'B', memberIds: ['b1', 'b2', 'b3'] }], flow: { generator: 'round_robin' } };
    const ko: FlowStage = { id: 'ko', name: 'KO', order: 1, type: '', groups: [], flow: { generator: 'knockout', slots: [] } };
    const d = applyKnockoutSeeding([q, ko], 1, { sourceStageId: 'q', perGroup: 2, wildcards: 0, seeding: 'pots', drawSeed: 's1' });
    expect(d[1].flow?.draw).toEqual({ avoidSameGroup: true, seed: 's1' });
    expect(applyKnockoutSeeding([q, ko], 1, { sourceStageId: 'q', perGroup: 2, wildcards: 0, seeding: 'pots' })[1].flow?.draw).toEqual({ avoidSameGroup: true });
  });
});
