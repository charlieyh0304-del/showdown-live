import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ref, get } from 'firebase/database';
import { database } from '@shared/config/firebase';
import { useTournaments } from '@shared/hooks/useFirebase';
import { useAuth } from '@shared/hooks/useAuth';
import { verifyPin, createRateLimiter } from '@shared/utils/crypto';
import { useTestMode } from '@shared/hooks/useTestMode';
import { TestBadge } from '@shared/components/TestModeBanner';
import { isOwnedBy, isTestItem } from '@shared/rules/testMode';
import type { Tournament, TournamentStatus, TournamentType } from '@shared/types';

const STATUS_KEYS: Record<TournamentStatus, string> = {
  draft: 'common.tournamentStatus.draft',
  registration: 'common.tournamentStatus.registration',
  in_progress: 'common.tournamentStatus.inProgress',
  paused: 'common.tournamentStatus.paused',
  completed: 'common.tournamentStatus.completed',
};

const STATUS_ICONS: Record<TournamentStatus, string> = {
  draft: '\u270E',
  registration: '\u{1F4CB}',
  in_progress: '\u25B6',
  paused: '\u23F8',
  completed: '\u2713',
};

const STATUS_COLORS: Record<TournamentStatus, string> = {
  draft: 'bg-gray-600 text-white',
  registration: 'bg-blue-600 text-white',
  in_progress: 'bg-orange-500 text-black',
  paused: 'bg-red-600 text-white',
  completed: 'bg-green-600 text-white',
};

const TYPE_KEYS: Record<TournamentType, string> = {
  individual: 'common.tournamentType.individual',
  team: 'common.tournamentType.team',
  randomTeamLeague: 'common.tournamentType.randomTeamLeague',
};

export default function AdminHome() {
  const { t } = useTranslation();
  const { tournaments: allTournaments, loading, deleteTournament } = useTournaments();
  const { isTester, testerUid } = useAuth();
  const testMode = useTestMode();
  // 공개 테스트(T1): 테스터는 내가 만든 대회만 본다(다른 대회는 관전 화면에서)
  const tournaments = useMemo(() => (isTester ? allTournaments.filter(tour => isOwnedBy(tour, testerUid)) : allTournaments), [allTournaments, isTester, testerUid]);
  const maxTests = testMode?.maxTournamentsPerTester ?? 0;
  const atQuota = isTester && tournaments.length >= maxTests;
  const navigate = useNavigate();
  // aria-label이 안쪽 TestBadge 글자를 덮으므로 화면낭독기용 이름에 테스트 표시를 직접 붙인다 (T1)
  const a11yName = (tour: Tournament) => (isTestItem(tour) ? `${tour.name}, ${t('common.testMode.badge')}` : tour.name);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const handleDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await deleteTournament(deleteTarget);
    } finally {
      setDeleting(false);
      setDeleteTarget(null);
    }
  }, [deleteTarget, deleteTournament]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20" aria-live="polite">
        <p className="text-2xl text-yellow-400 animate-pulse">{t('admin.home.loadingTournaments')}</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="text-center space-y-4">
        <h1 className="text-3xl font-bold text-yellow-400">{t('admin.home.title')}</h1>
        <button
          className="btn btn-primary"
          onClick={() => navigate('/admin/tournament/new')}
          aria-label={t('admin.home.createTournament')}
          disabled={atQuota}
          aria-describedby={isTester ? 'tester-quota' : undefined}
        >
          {t('admin.home.createTournament')}
        </button>
        {isTester && (
          <p id="tester-quota" className={atQuota ? 'text-orange-300 font-semibold' : 'text-gray-300'}>
            {atQuota ? t('common.testMode.quotaReached', { max: maxTests }) : t('common.testMode.quotaInfo', { max: maxTests, count: tournaments.length })}
          </p>
        )}
      </div>

      {tournaments.length === 0 ? (
        <div className="card text-center py-12">
          <p className="text-xl text-gray-400">{t('admin.home.noTournaments')}</p>
          <p className="text-gray-400 mt-2">{t('admin.home.startPrompt')}</p>
        </div>
      ) : (
        <div className="space-y-4" aria-label={t('admin.home.tournamentListLabel')}>
          {(() => {
            // 그룹별로 묶기
            const grouped = new Map<string, typeof tournaments>();
            const ungrouped: typeof tournaments = [];
            for (const tour of tournaments) {
              if (tour.groupId && tour.groupName) {
                if (!grouped.has(tour.groupId)) grouped.set(tour.groupId, []);
                grouped.get(tour.groupId)!.push(tour);
              } else {
                ungrouped.push(tour);
              }
            }
            return (
              <>
                {/* 그룹 대회 */}
                {[...grouped.entries()].map(([groupId, groupTours]) => (
                  <div key={groupId} className="card space-y-3">
                    <h2 className="text-xl font-bold text-yellow-400">{groupTours[0].groupName}</h2>
                    <p className="text-gray-400 text-sm">{groupTours[0].date} | {groupTours.length}{t('admin.home.categoryCount')}</p>
                    <div className="space-y-2">
                      {groupTours.map(tour => (
                        <div key={tour.id} className="bg-gray-800 rounded-lg px-4 py-3 flex items-center justify-between flex-wrap gap-3">
                          <div
                            className="flex-1 cursor-pointer min-w-0"
                            onClick={() => navigate(`/admin/tournament/${tour.id}`)}
                            role="button"
                            tabIndex={0}
                            onKeyDown={e => { if (e.key === 'Enter') navigate(`/admin/tournament/${tour.id}`); }}
                            aria-label={t('admin.home.tournamentDetailAriaLabel', { name: a11yName(tour) })}
                          >
                            <span className="font-semibold">{tour.name}</span>
                            {isTestItem(tour) && <> <TestBadge t={t} /></>}
                            <div className="flex items-center gap-2 mt-1 flex-wrap">
                              <span className="text-cyan-400 text-sm">{t(TYPE_KEYS[tour.type])}</span>
                              <span className={`px-2 py-0.5 rounded-full text-xs font-bold ${STATUS_COLORS[tour.status]}`}>
                                {STATUS_ICONS[tour.status]} {t(STATUS_KEYS[tour.status])}
                              </span>
                            </div>
                          </div>
                          <button
                            className="btn btn-danger text-sm px-3 py-1"
                            onClick={() => setDeleteTarget(tour.id)}
                            aria-label={t('admin.home.deleteTournamentAriaLabel', { name: a11yName(tour) })}
                          >
                            {t('common.delete')}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
                {/* 비그룹 대회 */}
                {ungrouped.map(tour => (
                  <div key={tour.id} className="card flex items-center justify-between flex-wrap gap-4">
                    <div
                      className="flex-1 cursor-pointer min-w-0"
                      onClick={() => navigate(`/admin/tournament/${tour.id}`)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={e => { if (e.key === 'Enter') navigate(`/admin/tournament/${tour.id}`); }}
                      aria-label={t('admin.home.tournamentDetailAriaLabel', { name: a11yName(tour) })}
                    >
                      <h2 className="text-xl font-bold truncate">{tour.name}{isTestItem(tour) && <> <TestBadge t={t} /></>}</h2>
                      <div className="flex items-center gap-3 mt-2 flex-wrap">
                        <span className="text-gray-400">{tour.date}</span>
                        <span className="text-cyan-400">{t(TYPE_KEYS[tour.type])}</span>
                        <span className={`px-3 py-1 rounded-full text-sm font-bold ${STATUS_COLORS[tour.status]}`}>
                          {STATUS_ICONS[tour.status]} {t(STATUS_KEYS[tour.status])}
                        </span>
                      </div>
                    </div>
                    <button
                      className="btn btn-danger"
                      onClick={() => setDeleteTarget(tour.id)}
                      aria-label={t('admin.home.deleteTournamentAriaLabel', { name: a11yName(tour) })}
                    >
                      {t('common.delete')}
                    </button>
                  </div>
                ))}
              </>
            );
          })()}
        </div>
      )}

      {deleteTarget && (
        <DeleteConfirmModal
          tournamentName={tournaments.find(tour => tour.id === deleteTarget)?.name || ''}
          onConfirm={handleDelete}
          onCancel={() => setDeleteTarget(null)}
          deleting={deleting}
          noPin={isTester}
        />
      )}
    </div>
  );
}

// ===== 삭제 확인 모달 (포커스 트랩 + Firebase PIN 검증 + 레이트 리미팅) =====
/** noPin: 공개 테스트 테스터(PIN 없음, T1) — 자기 테스트 대회만 보이고 DB 규칙이 다른 대회 삭제를 막는다 */
function DeleteConfirmModal({ tournamentName, onConfirm, onCancel, deleting, noPin = false }: { tournamentName: string; onConfirm: () => void; onCancel: () => void; deleting: boolean; noPin?: boolean }) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [password, setPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [lockoutSeconds, setLockoutSeconds] = useState(0);
  const { session } = useAuth();

  // 레이트 리미터 (5회 실패 시 30초 잠금)
  const rateLimiter = useMemo(() => createRateLimiter(5, 30000), []);

  // 잠금 타이머 업데이트
  useEffect(() => {
    const interval = setInterval(() => {
      const remaining = rateLimiter.remainingLockout();
      setLockoutSeconds(Math.ceil(remaining / 1000));
    }, 500);
    return () => clearInterval(interval);
  }, [rateLimiter]);

  // 모달 열릴 때 포커스 저장 및 이동
  useEffect(() => {
    previousFocus.current = document.activeElement as HTMLElement;
    // PIN이 없으면 안전한 '취소'에 먼저 초점
    (noPin ? cancelRef.current : passwordRef.current)?.focus();
    return () => {
      previousFocus.current?.focus();
    };
  }, [noPin]);

  // 포커스 트랩 + Escape 키 처리
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onCancel(); return; }
      if (e.key !== 'Tab') return;
      const focusable = dialog.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first) { e.preventDefault(); last.focus(); }
      } else {
        if (document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onCancel]);

  const handleConfirmWithPassword = useCallback(async () => {
    if (!rateLimiter.canAttempt()) {
      setPasswordError(t('admin.login.tooManyAttempts', { seconds: Math.ceil(rateLimiter.remainingLockout() / 1000) }));
      return;
    }

    setVerifying(true);
    setPasswordError('');

    try {
      let verified = false;

      // 다중 관리자 모드: 현재 로그인한 관리자의 PIN 검증
      if (session?.adminId) {
        const adminSnap = await get(ref(database, `admins/${session.adminId}/pin`));
        if (adminSnap.exists()) {
          verified = await verifyPin(password, adminSnap.val() as string);
        }
      } else {
        // 레거시 모드: config/adminPin 검증
        const configSnap = await get(ref(database, 'config/adminPin'));
        if (configSnap.exists()) {
          verified = await verifyPin(password, configSnap.val() as string);
        }
      }

      if (!verified) {
        rateLimiter.recordFailure();
        const remaining = rateLimiter.remainingLockout();
        if (remaining > 0) {
          setPasswordError(t('admin.login.lockedMessage', { seconds: Math.ceil(remaining / 1000) }));
        } else {
          setPasswordError(t('admin.login.incorrectPin'));
        }
        setPassword('');
        passwordRef.current?.focus();
        return;
      }

      rateLimiter.recordSuccess();
      onConfirm();
    } catch {
      setPasswordError(t('common.error.authFailed'));
    } finally {
      setVerifying(false);
    }
  }, [password, session, rateLimiter, onConfirm]);

  const isLocked = lockoutSeconds > 0;

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div
        ref={dialogRef}
        className="modal-content"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="delete-modal-title"
      >
        <h2 id="delete-modal-title" className="text-2xl font-bold text-red-500 mb-4 text-center">{t('admin.deleteModal.title')}</h2>
        <p className="text-lg mb-4 text-center">
          {t('admin.deleteModal.confirmMessage', { name: tournamentName })}
        </p>
        {noPin ? (
          <p id="delete-no-pin" className="text-orange-300 mb-4 text-center">{t('common.testMode.deleteNoPin')}</p>
        ) : (
        <div className="mb-4">
          <label htmlFor="admin-password" className="block text-sm text-gray-400 mb-1">{t('admin.deleteModal.pinPrompt')}</label>
          <input
            ref={passwordRef}
            id="admin-password"
            type="password"
            className="input w-full"
            value={password}
            onChange={e => { setPassword(e.target.value); setPasswordError(''); }}
            onKeyDown={e => { if (e.key === 'Enter' && password && !isLocked && !verifying) handleConfirmWithPassword(); }}
            placeholder={t('admin.deleteModal.adminPinPlaceholder')}
            aria-label={t('admin.deleteModal.adminPinPlaceholder')}
            aria-invalid={!!passwordError}
            aria-describedby={passwordError ? 'admin-password-error' : undefined}
            disabled={isLocked}
          />
          {passwordError && <p id="admin-password-error" className="text-red-500 text-sm mt-1" role="alert">{passwordError}</p>}
          {isLocked && (
            <p className="text-orange-400 text-sm mt-1" role="alert">
              {t('admin.login.retryAfter', { seconds: lockoutSeconds })}
            </p>
          )}
        </div>
        )}
        <div className="flex gap-4">
          <button
            className="btn btn-danger flex-1"
            onClick={noPin ? onConfirm : handleConfirmWithPassword}
            disabled={noPin ? deleting : (deleting || verifying || !password || isLocked)}
            aria-label={t('admin.deleteModal.deleteConfirmAriaLabel')}
            aria-describedby={noPin ? 'delete-no-pin' : undefined}
          >
            {deleting ? t('common.deleting') : verifying ? t('admin.deleteModal.verifying') : t('common.delete')}
          </button>
          <button
            ref={cancelRef}
            className="btn btn-secondary flex-1"
            onClick={onCancel}
            aria-label={t('common.cancel')}
          >
            {t('common.cancel')}
          </button>
        </div>
      </div>
    </div>
  );
}
