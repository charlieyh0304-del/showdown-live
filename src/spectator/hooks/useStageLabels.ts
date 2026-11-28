import { useTranslation } from 'react-i18next';
import type { TournamentLike } from '@shared/rules/competitionRules';
import { flowGroupLabel } from '@shared/utils/flowText';
import type { Match } from '@shared/types';

/** 경기 단계 이름 (A조 / 상위 그룹 1조 / 4강 / 3/4위 결정전 …). 흐름 조는 대회 정보로 이름을 찾는다. */
export function useStageLabel(tournament?: TournamentLike | null) {
  const { t } = useTranslation();
  return (m: Match): string => {
    if (m.groupId) return flowGroupLabel(tournament, m.groupId, t) ?? t('spectator.tournament.view.groupLabel', { id: m.groupId });
    return m.roundLabel || m.bracketRound || '';
  };
}

/** 일정 필터의 단계 키 표시 이름 ('group:A' → A조, 흐름 조 → 상위 그룹 1조, finals → 본선 …) */
export function useStageKeyLabel(tournament?: TournamentLike | null) {
  const { t } = useTranslation();
  return (key: string) => key.startsWith('group:')
    ? flowGroupLabel(tournament, key.slice(6), t) ?? t('spectator.tournament.view.groupLabel', { id: key.slice(6) || '-' })
    : t(`spectator.schedule.stage.${key}`);
}
