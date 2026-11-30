import { describe, it, expect, vi } from 'vitest';

// CI에는 Firebase 환경변수가 없다. 화면 렌더만 보므로 Firebase 초기화를 대체한다 (이 파일의 모듈은 Firebase를 직접 쓰지 않지만 안전하게).
vi.mock('../../../../shared/config/firebase', () => ({ database: {}, auth: { currentUser: null }, authReady: Promise.resolve(), default: {} }));

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';
import type { Match } from '@shared/types';
import { absMinutes, localDateTime, reasonText, type IssueKind, type ScheduleReason } from '@shared/rules/scheduleEngine';
import {
  addDraftDay, changesToPaths, draftFromConfig, draftIssues, engineView, issueI18n, prevPinnedOf, pushUndo, reasonI18n, storedFromDraft, undoChanges, UNDO_LIMIT, withPlacedDates, type UndoEntry,
} from './scheduleEditorModel';
import ScheduleGridEditor from './ScheduleGridEditor';
import ScheduleSettingsPanel from './ScheduleSettingsPanel';
import ScheduleTab from '../ScheduleTab';
import NextOnTables from '@shared/components/NextOnTables';

const courts = [{ id: 'c1', name: '1번 테이블' }, { id: 'c2', name: '2번 테이블' }];
const match = (id: string, a: string, b: string, extra: Partial<Match> = {}): Match => ({
  id, tournamentId: 't', type: 'individual', status: 'pending', round: 1, player1Id: a, player2Id: b, player1Name: a, player2Name: b, createdAt: 0, ...extra,
});
const tour = { id: 't', name: 'T', scheduleConfig: { days: [{ date: '2025-10-31', start: '10:00', end: '12:00', breaks: [{ start: '11:00', end: '11:30', label: '점심' }] }] } };
const matches = [
  match('a', '김OO', '이OO', { scheduledDate: '2025-10-31', scheduledTime: '10:00', courtId: 'c1', groupId: 'A', updatedAt: 99 }),
  match('b', '김OO', '박OO', { scheduledDate: '2025-10-31', scheduledTime: '10:10', courtId: 'c2' }),
  match('u', '최OO', '정OO'),
];

describe('schedule editor model', () => {
  it('draft round-trips and validates days', () => {
    const { cfg } = engineView(tour, [], courts, [], null, null, '2025-10-30');
    const draft = draftFromConfig(cfg);
    expect(draft.days).toEqual([{ date: '2025-10-31', start: '10:00', end: '12:00', breaks: '11:00-11:30 점심', courtIds: [] }]);
    expect(storedFromDraft(draft, tour.scheduleConfig).days![0]).toMatchObject({ date: '2025-10-31', breaks: [{ start: '11:00', end: '11:30', label: '점심' }] });
    const two = addDraftDay(draft, '2025-10-30');
    expect(two.days[1].date).toBe('2025-11-01');
    expect(draftIssues({ ...two, days: [two.days[0], { ...two.days[1], end: '08:00', breaks: '12-13' }, { ...two.days[0] }] }).map(i => i.code).sort()).toEqual(['breaks', 'duplicate', 'order']);
  });

  it('without saved settings, days that already hold matches join the draft (no false outside-hours warnings)', () => {
    const { cfg } = engineView({}, [], courts, [], null, null, '2025-10-30');
    const d = withPlacedDates(draftFromConfig(cfg), [{ scheduledDate: '2025-11-02', scheduledTime: '19:30' }, { scheduledDate: '2025-11-02', scheduledTime: '08:00' }]);
    expect(d.days).toEqual([{ date: '2025-10-30', start: '09:00', end: '19:00', breaks: '', courtIds: [] }, { date: '2025-11-02', start: '08:00', end: '20:30', breaks: '', courtIds: [] }]);
  });

  it('writes match fields, slot and a monotonic updatedAt in one update; undo restores', () => {
    const v = engineView(tour, matches, courts, [], null, null, '2025-10-30');
    const changes = [{ matchId: 'a', from: v.ms[0].placed, to: { date: '2025-10-31', start: 630, courtId: 'c2' }, pinned: true }];
    const paths = changesToPaths('t', changes, matches, courts, [{ id: 'slotA', matchId: 'a' }], v.ms, 50);
    expect(paths).toMatchObject({ 'matches/t/a/scheduledTime': '10:30', 'matches/t/a/courtName': '2번 테이블', 'schedule/t/slotA': expect.objectContaining({ scheduledTime: '10:30' }), 'matches/t/a/schedulePinned': true, 'matches/t/a/updatedAt': 100 });
    const entry = { label: 'x', changes, prevPinned: prevPinnedOf(v.ms, changes) };
    expect(undoChanges(entry)).toEqual([{ matchId: 'a', from: changes[0].to, to: v.ms[0].placed, pinned: false }]);
    let stack: UndoEntry[] = [entry];
    for (let i = 0; i < UNDO_LIMIT + 5; i++) stack = pushUndo(stack, entry);
    expect(stack).toHaveLength(UNDO_LIMIT);
  });

  it('every engine reason and issue has ko/en text', () => {
    const reasons: ScheduleReason['code'][] = ['earliest', 'rest', 'source', 'stage', 'not_before', 'court_busy', 'break', 'next_day', 'featured_court', 'group_court', 'keep_court', 'balance', 'finals_last', 'simultaneous', 'pinned', 'kept', 'started', 'no_days', 'no_courts', 'too_long', 'source_unplaced', 'successor', 'no_time_left', 'simultaneous_no_courts'];
    const kinds: IssueKind[] = ['participant_overlap', 'court_overlap', 'rest', 'predecessor', 'predecessor_unplaced', 'stage_gap', 'outside_day', 'court_unavailable', 'in_break', 'simultaneous', 'day_too_long', 'no_court'];
    for (const lang of ['ko', 'en']) {
      const json = JSON.parse(readFileSync(join(__dirname, `../../../../shared/i18n/locales/${lang}.json`), 'utf8'));
      const se = json.admin.scheduleEngine;
      for (const r of reasons) expect(se.reason[r], `${lang} reason ${r}`).toBeTruthy();
      for (const k of kinds) expect(se.issue[k], `${lang} issue ${k}`).toBeTruthy();
      for (const c of ['date', 'time', 'order', 'breaks', 'duplicate']) expect(se.settings.issue[c]).toBeTruthy();
      expect(json.common.nextOnTables.title).toBeTruthy();
    }
    expect(reasonI18n({ code: 'rest', participantId: 'A', label: 'x', until: '10:00', rest: 30 })).toEqual({ key: 'admin.scheduleEngine.reason.rest', params: { participantId: 'A', label: 'x', until: '10:00', rest: 30 } });
    expect(issueI18n({ kind: 'rest', severity: 'warning', matchId: 'b', otherMatchId: 'a', participantId: 'A', minutes: -5, required: 30 }, id => id, id => id).params).toMatchObject({ minutes: 0, required: 30, match: 'b', other: 'a' });
    expect(reasonText({ code: 'no_days' })).toBeTruthy();
  });
});

describe('accessible schedule screens render', () => {
  const v = engineView(tour, matches, courts, [], null, null, '2025-10-30');
  const now = absMinutes('2025-10-31', 9 * 60);

  it('grid has column/row headers, labelled cells, conflict summary and unplaced list', () => {
    const html = renderToString(h(ScheduleGridEditor, {
      cfg: v.cfg, ms: v.ms, issues: [{ kind: 'participant_overlap', severity: 'error', matchId: 'b', otherMatchId: 'a', participantId: '김OO' }], now,
      applyChanges: async () => true, undoLabel: '김 옮기기', onUndo: async () => {}, groupName: m => (m.groupId ? `${m.groupId}조` : ''), roundText: () => '',
    }));
    expect(html).toContain('<th scope="col"');
    expect(html).toContain('<th scope="row"');
    expect(html).toContain('<caption');
    expect(html).toContain('admin.scheduleEngine.grid.cellAria');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('admin.scheduleEngine.grid.summaryTitle');
    expect(html).toContain('admin.scheduleEngine.issue.participant_overlap');
    expect(html).toContain('admin.scheduleEngine.grid.unplacedTitle');
    expect(html).toContain('admin.scheduleEngine.grid.undo');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('admin.scheduleEngine.grid.break');
  });

  it('settings panel labels every field', () => {
    const html = renderToString(h(ScheduleSettingsPanel, { draft: draftFromConfig(v.cfg), onChange: () => {}, courts, onSave: async () => {}, fallbackDate: '2025-10-30' }));
    for (const k of ['date', 'start', 'end', 'breaks', 'tables', 'individualMinutes', 'teamMinutes', 'buffer', 'featured', 'finalsSimultaneous']) expect(html).toContain(`admin.scheduleEngine.settings.${k}`);
    expect((html.match(/<label/g) ?? []).length).toBeGreaterThanOrEqual(12);
  });

  it('schedule tab renders with the engine', () => {
    const html = renderToString(h(ScheduleTab, {
      tournament: tour as never, matches, courts, referees: [], schedule: [], setScheduleBulk: async () => {}, updateMatch: async () => 'written' as const,
      updateMatchesBulk: async () => {}, updateScheduleSlot: async () => {}, participantCount: 6, tournamentId: 't', writePaths: async () => true, saveScheduleConfig: async () => {},
    }));
    expect(html).toContain('admin.scheduleEngine.settings.title');
    expect(html).toContain('admin.scheduleEngine.grid.title');
    expect(html).toContain('shift-after');
  });

  it('next-on-table view renders current and next per table', () => {
    // 오늘 날짜 (앞 날짜에 남은 경기는 '다음 경기'·지연으로 보지 않는다)
    const today = localDateTime(Date.now()).date;
    const live = [match('x', 'A', 'B', { scheduledDate: today, scheduledTime: '00:00', courtId: 'c1', courtName: '1번 테이블', status: 'in_progress' }), match('y', 'C', 'D', { scheduledDate: today, scheduledTime: '23:55', courtId: 'c1', courtName: '1번 테이블' })];
    const html = renderToString(h(NextOnTables, { matches: live, tournament: tour }));
    expect(html).toContain('common.nextOnTables.title');
    expect(html).toContain('common.nextOnTables.current');
    expect(html).toContain('common.nextOnTables.next');
  });
});
