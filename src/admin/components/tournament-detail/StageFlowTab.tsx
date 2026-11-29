import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { usesFlow } from '@shared/rules/progression';
import type { MatchesBulkOptions } from '@shared/utils/dataWrites';
import type { Match, MatchUpdate, Player, Team, Tournament } from '@shared/types';
import StageFlowEditor from './flow/StageFlowEditor';
import StageFlowRunner from './flow/StageFlowRunner';
import FinalPlacesPanel from './flow/FinalPlacesPanel';

/**
 * 단계 흐름 탭 (M1a): 예선 → 상위/하위 그룹·순위결정 그룹·2위 결정전·임의 대진 토너먼트 등
 * 대회마다 다른 다단계 방식을 정의(편집기)하고 진행(다음 단계 만들기·자리 수정)한다.
 */
export interface StageFlowTabProps {
  tournament: Tournament;
  matches: Match[];
  tournamentPlayers: Player[];
  teams: Team[];
  isTeamType: boolean;
  setMatchesBulk: (matches: Omit<Match, 'id'>[], options: MatchesBulkOptions) => Promise<string[] | void>;
  updateTournament: (data: Record<string, unknown>) => Promise<boolean | void>;
  /** 불참(DNP) 경기 처리 (M1c) */
  updateMatchesBulk?: (updates: Array<{ matchId: string; data: MatchUpdate }>) => Promise<void>;
}

export default function StageFlowTab({ tournament, matches, tournamentPlayers, teams, isTeamType, setMatchesBulk, updateTournament, updateMatchesBulk }: StageFlowTabProps) {
  const { t } = useTranslation();
  const participants = useMemo(
    () => (isTeamType ? teams.map(tm => ({ id: tm.id, name: tm.name })) : tournamentPlayers.map(p => ({ id: p.id, name: p.name, ...(p.club ? { affiliation: p.club } : {}) }))),
    [isTeamType, teams, tournamentPlayers],
  );
  const active = usesFlow(tournament);
  return (
    <div className="space-y-8">
      <section aria-labelledby="flow-edit-title" className="space-y-3">
        <h2 id="flow-edit-title" className="text-xl font-bold">{t('admin.stageFlow.editTitle')}</h2>
        <p className="text-gray-300">{t('admin.stageFlow.intro')}</p>
        <StageFlowEditor tournament={tournament} matches={matches} participants={participants} updateTournament={updateTournament} isTeam={isTeamType} />
      </section>
      <section aria-labelledby="flow-run-title" className="space-y-3">
        <h2 id="flow-run-title" className="text-xl font-bold">{t('admin.stageFlow.runTitle')}</h2>
        {active ? (
          <StageFlowRunner tournament={tournament} matches={matches} participants={participants} teams={teams} setMatchesBulk={setMatchesBulk} updateTournament={updateTournament} />
        ) : (
          <p className="text-gray-400">{t('admin.stageFlow.run.notActive')}</p>
        )}
        {/* 최종 순위 조정(순위 이동·불참·풀리지 않은 동률 정하기)은 흐름이 없는 기존 대회에도 필요하다 */}
        <FinalPlacesPanel tournament={tournament} matches={matches} participants={participants} updateTournament={updateTournament} updateMatchesBulk={updateMatchesBulk} />
      </section>
    </div>
  );
}
