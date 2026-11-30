import { describe, it, expect } from 'vitest';
import {
  countOwnedTournaments, filterRegistry, inRegistryScope, kstDateKey, parseTestMode, planTestDataCleanup, registryOwnerStamp,
  registryScopeOf, tournamentDeletePaths, tournamentOwnerStamp, TEST_MODE_DEFAULTS,
} from './testMode';

describe('parseTestMode (single switch)', () => {
  it('absent or malformed = off with defaults', () => {
    for (const raw of [null, undefined, 'yes', [], { enabled: 'true' }, { enabled: 1 }]) {
      const c = parseTestMode(raw);
      expect(c.enabled).toBe(false);
      expect(c.chatbotDailyLimit).toBe(TEST_MODE_DEFAULTS.chatbotDailyLimit);
      expect(c.maxTournamentsPerTester).toBe(TEST_MODE_DEFAULTS.maxTournamentsPerTester);
    }
  });
  it('reads the owner values, clamps bad numbers, trims the banner', () => {
    expect(parseTestMode({ enabled: true, chatbotDailyLimit: 12.7, maxTournamentsPerTester: 5, bannerText: '  안내  ' }))
      .toEqual({ enabled: true, chatbotDailyLimit: 12, chatbotGlobalDailyLimit: TEST_MODE_DEFAULTS.chatbotGlobalDailyLimit, maxTournamentsPerTester: 5, bannerText: '안내' });
    expect(parseTestMode({ enabled: true, chatbotDailyLimit: -1, maxTournamentsPerTester: NaN }).chatbotDailyLimit).toBe(TEST_MODE_DEFAULTS.chatbotDailyLimit);
    expect(parseTestMode({ enabled: true, chatbotDailyLimit: 0 }).chatbotDailyLimit).toBe(0);
    expect(parseTestMode({ enabled: true, bannerText: '   ' }).bannerText).toBeUndefined();
  });
});

describe('ownership and registry scope', () => {
  const mine = { ownerUid: 'u1', isTest: true };
  it('scope of a tournament: tester uid for test tournaments, null for real ones', () => {
    expect(registryScopeOf(mine)).toBe('u1');
    expect(registryScopeOf({ ownerUid: 'admin:a' })).toBeNull();
    expect(registryScopeOf(null)).toBeNull();
  });
  it('test scope sees only that tester\'s items; real scope never sees test items', () => {
    const items = { a: { name: 'A', ...mine }, b: { name: 'B', ownerUid: 'u2', isTest: true }, c: { name: 'C' } };
    expect(Object.keys(filterRegistry(items, 'u1'))).toEqual(['a']);
    expect(Object.keys(filterRegistry(items, null))).toEqual(['c']);
    expect(inRegistryScope(null, null)).toBe(false);
  });
  it('counts only the tester\'s test tournaments', () => {
    expect(countOwnedTournaments({ a: mine, b: { ownerUid: 'u1' }, c: { ownerUid: 'u2', isTest: true } }, 'u1')).toBe(1);
  });
  it('stamps: tournaments always get ownerUid, isTest only for testers; registries only for testers', () => {
    expect(tournamentOwnerStamp({ uid: 'u1', tester: true })).toEqual({ ownerUid: 'u1', isTest: true });
    expect(tournamentOwnerStamp({ uid: 'admin:a', tester: false })).toEqual({ ownerUid: 'admin:a' });
    expect(tournamentOwnerStamp(null)).toEqual({});
    expect(registryOwnerStamp({ uid: 'u1', tester: true })).toEqual({ ownerUid: 'u1', isTest: true });
    expect(registryOwnerStamp({ uid: 'admin:a', tester: false })).toEqual({});
  });
});

describe('quota and cleanup', () => {
  it('delete paths cover the tournament and every per-tournament node', () => {
    expect(tournamentDeletePaths('t')).toEqual(expect.arrayContaining(['tournaments/t', 'matches/t', 'schedule/t', 'tournamentPlayers/t', 'playerPrivate/t', 'lineups/t', 'auditLog/t', 'advancementConflicts/t']));
  });
  it('cleanup plan lists only test data', () => {
    const plan = planTestDataCleanup({
      tournaments: { real: { name: '실제', ownerUid: 'admin:a' }, t1: { name: '테스트', ownerUid: 'u1', isTest: true } },
      courts: { c1: { name: 'x' }, c2: { name: 'y', isTest: true, ownerUid: 'u1' } },
      referees: { r1: { name: 'x', isTest: true, ownerUid: 'u1' } },
    });
    expect(plan.tournaments).toEqual([{ id: 't1', name: '테스트', ownerUid: 'u1' }]);
    expect(plan.courts).toEqual(['c2']);
    expect(plan.referees).toEqual(['r1']);
    expect(plan.paths.some(p => p.includes('real') || p === 'courts/c1')).toBe(false);
    expect(plan.paths).toContain('chatbotUsage');
  });
  it('day keys are in Korean time', () => {
    expect(kstDateKey(Date.UTC(2026, 11, 1, 15, 30))).toBe('2026-12-02');
    expect(kstDateKey(Date.UTC(2026, 11, 1, 14, 59))).toBe('2026-12-01');
  });
});
