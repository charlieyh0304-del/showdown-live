import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePlayerBirthYears } from '@shared/hooks/useFirebase';
import type { Player } from '@shared/types';

/**
 * 출생 연도 (M1c, 동률 기준 '나이'용). 관리자만 읽고 쓰는 비공개 값이다(playerPrivate). 관전 화면에는 나오지 않고,
 * 나이로 정한 순위는 동률 결정 화면에서 순서만 기록한다.
 * 접근성: 선수마다 이름이 들어간 라벨, 저장 결과는 aria-live로 알린다.
 */
export default function PlayerBirthYears({ tournamentId, players }: { tournamentId: string; players: Player[] }) {
  const { t } = useTranslation();
  const k = 'admin.tournamentDetail.birthYears';
  const { birthYears, setBirthYear } = usePlayerBirthYears(tournamentId);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [announcement, setAnnouncement] = useState('');
  const thisYear = new Date().getFullYear();

  const commit = async (p: Player) => {
    const raw = drafts[p.id];
    if (raw === undefined) return;
    const trimmed = raw.trim();
    const year = trimmed === '' ? null : Number(trimmed);
    if (year !== null && (!Number.isInteger(year) || year < 1900 || year > thisYear)) {
      setAnnouncement(t(`${k}.invalid`, { name: p.name, max: thisYear }));
      return;
    }
    const ok = await setBirthYear(p.id, year);
    setAnnouncement(ok ? (year === null ? t(`${k}.cleared`, { name: p.name }) : t(`${k}.saved`, { name: p.name, year })) : t(`${k}.failed`, { name: p.name }));
    if (ok) setDrafts(d => { const n = { ...d }; delete n[p.id]; return n; });
  };

  return (
    <details className="card">
      <summary className="font-bold text-lg cursor-pointer">{t(`${k}.title`)}</summary>
      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</p>
      <p id="birth-years-help" className="text-sm text-gray-300 mt-2">{t(`${k}.help`)}</p>
      <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-3">
        {players.map(p => {
          const fid = `birth-year-${p.id.replace(/[^A-Za-z0-9_-]/g, '_')}`;
          const value = drafts[p.id] ?? (birthYears[p.id] !== undefined ? String(birthYears[p.id]) : '');
          return (
            <li key={p.id} className="flex items-center gap-2">
              <label htmlFor={fid} className="flex-1">{t(`${k}.label`, { name: p.name })}</label>
              <input
                id={fid}
                type="number"
                inputMode="numeric"
                className="input w-28"
                min={1900}
                max={thisYear}
                value={value}
                onChange={e => setDrafts(d => ({ ...d, [p.id]: e.target.value }))}
                onBlur={() => void commit(p)}
                onKeyDown={e => { if (e.key === 'Enter') void commit(p); }}
                aria-describedby="birth-years-help"
              />
            </li>
          );
        })}
      </ul>
    </details>
  );
}
