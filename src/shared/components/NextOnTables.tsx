import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Match } from '../types';
import type { TournamentLike } from '../rules/competitionRules';
import { delayAnnounceStep, fromAbs, hhmm, localAbs, nextOnCourts, scheduleConfigOf, toSchedMatches } from '../rules/scheduleEngine';

export interface NextOnTablesProps {
  matches: readonly Match[];
  tournament: (TournamentLike & { scheduleConfig?: unknown }) | null | undefined;
  /** 제목 수준 (페이지 구조에 맞춘다) */
  headingLevel?: 2 | 3;
}

/**
 * 테이블별 '지금 경기 · 다음 경기' (M1e, 심판·관전 화면). 관리자 일정 표와 같은 데이터(경기의 일정 필드)와 같은 지연 계산
 * (shared/rules/scheduleEngine projectDelays)을 쓴다. 지연은 1분마다 늘어나므로 polite 알림은 단계(delayAnnounceStep: 5분, 10분 단위)가
 * 바뀔 때만 바뀌고, 정확한 분은 알림 밖 목록에 둔다.
 */
export default function NextOnTables({ matches, tournament, headingLevel = 2 }: NextOnTablesProps) {
  const { t } = useTranslation();
  const uid = useId();
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  const rows = useMemo(() => {
    const courts = new Map<string, string>();
    for (const m of matches) if (m.courtId && !courts.has(m.courtId)) courts.set(m.courtId, m.courtName || m.courtId);
    const list = [...courts.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true }));
    const cfg = scheduleConfigOf((tournament ?? {}) as Record<string, unknown>, list);
    const ms = toSchedMatches(matches as unknown as Array<Record<string, unknown> & { id: string }>, tournament, cfg);
    const label = new Map(ms.map(m => [m.id, m.label]));
    return nextOnCourts(ms, cfg, localAbs(nowMs, cfg.timeZone))
      .filter(c => c.currentId || c.nextId)
      .map(c => ({ ...c, current: c.currentId ? label.get(c.currentId) ?? '' : '', next: c.nextId ? label.get(c.nextId) ?? '' : '', nextTime: c.nextProjected !== null ? hhmm(fromAbs(c.nextProjected).t) : '' }));
  }, [matches, tournament, nowMs]);
  if (rows.length === 0) return null;
  const H = headingLevel === 2 ? 'h2' : 'h3';
  const delays = rows.map(r => ({ ...r, step: delayAnnounceStep(r.delay) })).filter(r => r.step > 0);
  return (
    <section aria-labelledby={`${uid}-h`} className="card" style={{ marginBottom: '1rem' }}>
      <H id={`${uid}-h`} style={{ fontWeight: 'bold', fontSize: '1.125rem', marginBottom: '0.5rem' }}>{t('common.nextOnTables.title')}</H>
      <ul style={{ listStyle: 'none', display: 'flex', flexDirection: 'column', gap: '0.375rem' }}>
        {rows.map(r => (
          <li key={r.courtId}>
            <strong>{r.courtName}</strong>
            {': '}
            {r.current ? t('common.nextOnTables.current', { match: r.current }) : t('common.nextOnTables.idle')}
            {r.next && <>{' · '}{t('common.nextOnTables.next', { time: r.nextTime, match: r.next })}</>}
            {r.delay > 0 && <>{' '}{t('common.nextOnTables.delay', { minutes: r.delay })}</>}
          </li>
        ))}
      </ul>
      <p role="status" aria-live="polite" style={{ fontSize: '0.875rem', color: '#fcd34d', marginTop: '0.25rem' }}>
        {delays.length > 0 ? t('common.nextOnTables.delaySummary', { list: delays.map(d => t('common.nextOnTables.delayItemAtLeast', { court: d.courtName, minutes: d.step })).join(', ') }) : ''}
      </p>
    </section>
  );
}
