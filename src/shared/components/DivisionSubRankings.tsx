import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { finalRankingFor } from '@shared/rules/finalRanking';
import type { MatchLike } from '@shared/rules/standings';
import type { TournamentLike } from '@shared/rules/competitionRules';
import { genderSubRankings } from '@shared/utils/divisionScope';

interface DivisionSubRankingsProps {
  /** 부 보기 (divisionView) */
  tournament: TournamentLike;
  /** 그 부의 경기 */
  matches: ReadonlyArray<MatchLike>;
  /** 성별을 읽을 선수 (대회 선수 명부) */
  people: ReadonlyArray<{ id: string; gender?: string }>;
  /** 제목 id 접두사 (한 화면에 여러 부가 있을 때 겹치지 않게) */
  idPrefix: string;
  divisionName?: string;
}

/**
 * 혼성 부 안의 성별 보조 순위 (M1d, 부록 5): 부 최종 순위에서 성별마다 순위를 다시 매겨 보인다(여자 최고 순위 등).
 * 부 설정 '성별 보조 순위'를 켠 부에서만 쓴다. 표는 머리글이 있는 목록으로 화면낭독기가 '여자 1위 …, 부 3위'로 읽는다.
 */
export default function DivisionSubRankings({ tournament, matches, people, idPrefix, divisionName }: DivisionSubRankingsProps) {
  const { t } = useTranslation();
  const rows = useMemo(() => {
    const genderOf = new Map(people.map(p => [p.id, p.gender]));
    return genderSubRankings(finalRankingFor(matches, tournament).placements, id => genderOf.get(id));
  }, [matches, tournament, people]);
  if (rows.length === 0) return null;
  const titleId = `${idPrefix}-gender-sub-ranking`;
  return (
    <section aria-labelledby={titleId} className="card space-y-3">
      <h3 id={titleId} className="text-lg font-bold">{t('admin.divisions.subRanking.title', { name: divisionName ?? '' })}</h3>
      {(['female', 'male'] as const).map(g => {
        const mine = rows.filter(r => r.gender === g);
        if (mine.length === 0) return null;
        const listId = `${titleId}-${g}`;
        return (
          <div key={g}>
            <h4 id={listId} className="font-semibold">{t(`admin.divisions.subRanking.${g}`)}</h4>
            <ol aria-labelledby={listId} className="list-none space-y-1">
              {mine.map(r => (
                <li key={r.id}>{t('admin.divisions.subRanking.row', { subPlace: r.subPlace, name: r.name, place: r.place })}</li>
              ))}
            </ol>
          </div>
        );
      })}
    </section>
  );
}
