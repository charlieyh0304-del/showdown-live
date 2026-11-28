import { it, expect, vi } from 'vitest';

// CI에는 Firebase 환경변수가 없다. 화면 렌더만 보므로 Firebase 초기화를 대체한다.
vi.mock('../../../shared/config/firebase', () => ({
  database: {},
  auth: { currentUser: null },
  authReady: Promise.resolve(),
  default: {},
}));
import { createElement as h } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import TeamRosterEditor from './TeamRosterEditor';
import LineupSubmitDialog from './LineupSubmitDialog';
import CompetitionRulesEditor from '../rules/CompetitionRulesEditor';
import TeamMatchPendingView from '../../../referee/components/TeamMatchPendingView';
import { TeamLineupsPanel, TeamRosterPanel } from '../../../spectator/components/sections/TeamLineups';
import { DEFAULT_TEAM_COMPOSITION } from '@shared/rules/teamComposition';
import type { Match, Team, Tournament } from '@shared/types';

const team: Team = {
  id: 'tA', name: 'A', memberIds: ['a', 'b'], memberNames: ['Kim', 'Lee'],
  roster: [{ playerId: 'a', name: 'Kim', gender: 'male', visualClass: 'B1', affiliation: '전남' }, { playerId: 'b', name: 'Lee', gender: 'female' }],
  staff: [{ role: 'coach', name: 'Coach' }, { role: 'guide', name: 'Guide' }],
};
const noop = () => {};

// React 테스트 환경(jsdom)이 없어 서버 렌더로만 확인한다: 예외 없이 그려지고 레이블·접근성 id가 붙는지 (M0h)
it('team roster editor renders labelled roster and staff fields with rule issues', () => {
  const html = renderToString(h(TeamRosterEditor, { team, players: [], rules: DEFAULT_TEAM_COMPOSITION, onAddPlayer: async () => null, onSave: async () => {} }));
  expect(html).toContain('for="team-tA-p-a-name"');
  expect(html).toContain('team-tA-p-a-class');
  expect(html).toContain('team-tA-new-staff');
  expect(html).toContain('admin.teamRoster.rulesIssues'); // 2명 < 최소 3명
  expect(html).toContain('common.teamComposition.issues.rosterTooFew');
});

it('line-up dialog and team rules editor render', () => {
  const tournament = { id: 't', name: 'T', type: 'team', status: 'draft' } as unknown as Tournament;
  const match = { id: 'm', tournamentId: 't', type: 'team', status: 'pending', round: 1, team1Id: 'tA', team2Id: 'tB', team1Name: 'A', team2Name: 'B', createdAt: 0 } as Match;
  const html = renderToString(h(LineupSubmitDialog, { tournament, match, teams: [team], players: [], onClose: noop }));
  expect(html).toContain('lineup-dialog-title');
  const ed = renderToString(h(CompetitionRulesEditor, { tournament: { type: 'team' }, draft: { tournament: {}, stages: {} }, onChange: noop, stageOptions: [], idPrefix: 'p', issues: [], showIssues: false }));
  expect(ed).toContain('p-teamComposition-rosterMin');
  expect(ed).toContain('p-teamComposition-composition');
  expect(ed).toContain('p-teamComposition-substitutionReasons');
  // 개인전에는 단체전 항목이 없다
  const ind = renderToString(h(CompetitionRulesEditor, { tournament: { type: 'individual' }, draft: { tournament: {}, stages: {} }, onChange: noop, stageOptions: [], idPrefix: 'p', issues: [], showIssues: false }));
  expect(ind).not.toContain('p-teamComposition-rosterMin');
});

it('referee team order step shows submitted line-up, issues and error summary', () => {
  const roster = [
    { playerId: 'a', name: 'Kim', gender: 'male' as const },
    { playerId: 'b', name: 'Lee', gender: 'male' as const },
    { playerId: 'c', name: 'Park', gender: 'male' as const },
  ];
  const issue = { code: 'mixedGenderRequired' as const, severity: 'error' as const };
  const props = {
    match: {}, team1Name: 'A', team2Name: 'B', coinTossStep: 'team_order' as const, setCoinTossStep: noop, tossWinner: null, setTossWinner: noop,
    pendingChoice: null, setPendingChoice: noop,
    team1Order: { ids: ['a', 'b', 'c'], names: ['Kim', 'Lee', 'Park'] }, setTeam1Order: noop,
    team2Order: { ids: [], names: [] }, setTeam2Order: noop,
    setCourtChangeByLoser: noop, initAudio: noop, handleStartMatch: async () => {}, handleWalkover: noop, updateMatch: async () => true,
    warmupTimer: { start: noop }, setShowWarmup: noop,
    ruleSummary: { winScore: 31, setsToWin: 1, maxSets: 1, servesPerTurn: 3, minLead: 2 },
    roster1: roster, roster2: [],
    secretLineups: { team1: { order: ['a', 'b', 'c'], names: ['Kim', 'Lee', 'Park'], substituteIds: [], substituteNames: [], submittedAt: 1, submittedBy: 'admin' }, team2: null },
    lineupIssuesFor: (side: 'team1' | 'team2') => (side === 'team1' ? [issue] : []),
    lineupErrors: [{ side: 'team1' as const, issue }],
  };
  const html = renderToString(h(MemoryRouter, null, h(TeamMatchPendingView, props)));
  expect(html).toContain('lineup-error-summary-title');
  expect(html).toContain('referee.lineup.submittedStatus');
  expect(html).toContain('lineup-team1-0-up');
  expect(html).toContain('aria-live="assertive"');
  // 동전 던지기 단계: 공개 안내
  const toss = renderToString(h(MemoryRouter, null, h(TeamMatchPendingView, { ...props, coinTossStep: 'toss' as const })));
  expect(toss).toContain('referee.lineup.revealNote');
});

it('spectator panels show line-ups only after reveal and roster without gender', () => {
  const lineup = { order: ['a', 'b', 'c'], names: ['Kim', 'Lee', 'Park'], substituteIds: [], substituteNames: [], submittedAt: 1 };
  const base = { id: 'm', tournamentId: 't', type: 'team', status: 'in_progress', round: 1, createdAt: 0, team1Lineup: lineup, team2Lineup: lineup } as Match;
  expect(renderToString(h(TeamLineupsPanel, { match: base }))).toBe('');
  const shown = renderToString(h(TeamLineupsPanel, { match: { ...base, lineupRevealedAt: 5, team1Substitutions: [{ outId: 'a', outName: 'Kim', inId: 'd', inName: 'Choi', slot: 0, reason: 'medical', set: 1, time: 0 }] } }));
  expect(shown).toContain('Kim');
  expect(shown).toContain('spectator.lineup.substitutionItem');
  const roster = renderToString(h(TeamRosterPanel, { team }));
  expect(roster).toContain('전남');
  expect(roster).not.toContain('common.gender');
});
