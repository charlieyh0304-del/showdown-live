import { useTranslation } from 'react-i18next';
import type { Match, SubstitutionRecord, Team } from '@shared/types';
import { revealedLineupOf, rosterOf, staffOf, type LineupSide } from '@shared/rules/teamComposition';
import { toList } from '@shared/rules/competitionRules';

/**
 * 관중 화면: 공개된 출전 명단과 교체 기록 (M0h).
 * 동전 던지기 전(lineupRevealedAt 없음)에는 아무것도 보이지 않는다(비공개 명단은 관중이 읽을 수 없다).
 */
export function TeamLineupsPanel({ match }: { match: Match }) {
  const { t } = useTranslation();
  const sides: LineupSide[] = ['team1', 'team2'];
  const revealed = sides.map(side => ({ side, lineup: revealedLineupOf(match, side) }));
  if (revealed.every(r => !r.lineup)) return null;
  const teamName = (side: LineupSide) => (side === 'team1' ? match.team1Name || t('referee.home.team1Default') : match.team2Name || t('referee.home.team2Default'));
  return (
    <section aria-labelledby={`lineups-${match.id}`} className="card" style={{ marginTop: '1rem' }}>
      <h2 id={`lineups-${match.id}`} style={{ fontSize: '1.125rem', fontWeight: 'bold', marginBottom: '0.5rem' }}>{t('spectator.lineup.title')}</h2>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))', gap: '1rem' }}>
        {revealed.map(({ side, lineup }) => {
          if (!lineup) return null;
          const subs = toList<SubstitutionRecord>(side === 'team1' ? match.team1Substitutions : match.team2Substitutions);
          const current = toList<string>(side === 'team1' ? match.team1ActivePlayerNames : match.team2ActivePlayerNames);
          return (
            <div key={side}>
              <h3 style={{ fontWeight: 'bold', color: side === 'team1' ? 'var(--color-primary)' : 'var(--color-secondary)' }}>{teamName(side)}</h3>
              <p style={{ color: '#d1d5db', fontSize: '0.875rem' }}>{t('spectator.lineup.order')}</p>
              <ol style={{ paddingLeft: '1.25rem', listStyle: 'decimal' }}>
                {lineup.names.map((n, i) => (
                  <li key={lineup.order[i] ?? i}>{n}{lineup.captainId === lineup.order[i] ? ` (${t('referee.lineup.captain')})` : ''}</li>
                ))}
              </ol>
              {lineup.substituteNames.length > 0 && (
                <p style={{ color: '#d1d5db', fontSize: '0.875rem', marginTop: '0.25rem' }}>{t('referee.lineup.substitutes')}: {lineup.substituteNames.join(', ')}</p>
              )}
              {subs.length > 0 && (
                <>
                  <p style={{ color: '#d1d5db', fontSize: '0.875rem', marginTop: '0.5rem' }}>{t('spectator.lineup.substitutions')}</p>
                  <ul style={{ paddingLeft: '1.25rem', listStyle: 'disc' }}>
                    {subs.map((r, i) => (
                      <li key={i}>{t('spectator.lineup.substitutionItem', { set: r.set, out: r.outName, in: r.inName, slot: r.slot + 1 })}</li>
                    ))}
                  </ul>
                  {current.length > 0 && <p style={{ fontSize: '0.875rem', marginTop: '0.25rem' }}>{t('spectator.lineup.current', { names: current.join(', ') })}</p>}
                </>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** 팀 상세: 등록 선수(이름·등급·소속)와 관계자(역할·이름). 개인 정보는 더 보여 주지 않는다. */
export function TeamRosterPanel({ team }: { team: Team }) {
  const { t } = useTranslation();
  const roster = rosterOf(team);
  const staff = staffOf(team);
  if (roster.length === 0 && staff.length === 0) return null;
  return (
    <section aria-labelledby={`team-roster-${team.id}`} className="card" style={{ marginTop: '0.75rem' }}>
      <h3 id={`team-roster-${team.id}`} style={{ fontSize: '1.125rem', fontWeight: 'bold' }}>{t('spectator.lineup.rosterTitle', { count: roster.length })}</h3>
      <ul style={{ paddingLeft: '1.25rem', listStyle: 'disc' }}>
        {roster.map(r => (
          <li key={r.playerId}>
            {r.name}
            {r.visualClass && r.visualClass !== 'unknown' ? ` · ${t(`common.teamComposition.visualClass.${r.visualClass}`)}` : ''}
            {r.affiliation ? ` · ${r.affiliation}` : ''}
          </li>
        ))}
      </ul>
      {staff.length > 0 && (
        <>
          <h3 style={{ fontSize: '1rem', fontWeight: 'bold', marginTop: '0.5rem' }}>{t('spectator.lineup.staffTitle')}</h3>
          <ul style={{ paddingLeft: '1.25rem', listStyle: 'disc' }}>
            {staff.map((s, i) => <li key={i}>{t(`common.teamComposition.staffRoles.${s.role}`)}: {s.name}</li>)}
          </ul>
        </>
      )}
    </section>
  );
}
