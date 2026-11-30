import { useState, useEffect, useCallback, useRef, useMemo, type ReactNode } from 'react';
import { NavLink, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth, useAdminPinExists, type StartTestingResult } from '@shared/hooks/useAuth';
import { useTestMode } from '@shared/hooks/useTestMode';
import { hashPinWithSalt, generateSalt, createRateLimiter } from '@shared/utils/crypto';
import { ref, update } from 'firebase/database';
import { database } from '@shared/config/firebase';
import ErrorBoundary from '@shared/components/ErrorBoundary';
import AiChatPanel from './AiChatPanel';

interface AdminLayoutProps {
  children: ReactNode;
}

export default function AdminLayout({ children }: AdminLayoutProps) {
  const { t } = useTranslation();
  const { isAdmin, isTester, loginAdmin, startTesting, logout } = useAuth();
  const adminPinExists = useAdminPinExists();
  const testMode = useTestMode();
  const [testEnded, setTestEnded] = useState(false);

  // 공개 테스트를 끄면(T1 스위치) 테스터 세션을 닫는다 — DB 규칙은 이미 쓰기를 막는다
  useEffect(() => {
    if (isTester && testMode && !testMode.enabled) {
      logout();
      // eslint-disable-next-line react-hooks/set-state-in-effect -- 끝난 이유를 로그인 화면에 알린다
      setTestEnded(true);
    }
  }, [isTester, testMode, logout]);
  const navigate = useNavigate();
  const mainRef = useRef<HTMLElement>(null);
  const prevIsAdmin = useRef(isAdmin);
  const [loginAnnouncement, setLoginAnnouncement] = useState('');

  // 로그인 성공 후 메인 콘텐츠로 초점 이동 + 스크린리더 알림
  useEffect(() => {
    if (isAdmin && !prevIsAdmin.current) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setLoginAnnouncement(t('admin.login.successMessage'));
      requestAnimationFrame(() => mainRef.current?.focus());
    }
    prevIsAdmin.current = isAdmin;
  }, [isAdmin, t]);

  if (adminPinExists === null || testMode === null) {
    return (
      <div className="flex items-center justify-center min-h-screen" aria-live="polite">
        <p className="text-2xl text-yellow-400 animate-pulse">{t('common.loading')}</p>
      </div>
    );
  }

  const testOn = testMode.enabled;

  if (!isAdmin && testOn) {
    // 공개 테스트 중: 누구나 '테스트 시작'(PIN 없음). 관리자 PIN 처음 설정은 잠근다(DB 규칙도 막는다).
    return (
      <div className="flex flex-col items-center gap-6 p-4 py-10">
        <TesterStart onStart={startTesting} />
        {adminPinExists
          ? <>
              <p className="text-gray-300 text-center">{t('common.testMode.orAdmin')}</p>
              <AdminLogin onLogin={loginAdmin} embedded />
            </>
          : <p className="text-gray-300 text-center max-w-md">{t('common.testMode.pinSetupLocked')}</p>}
      </div>
    );
  }

  if (!adminPinExists) {
    return <AdminPinSetup />;
  }

  if (!isAdmin) {
    return (
      <>
        {testEnded && <p role="status" className="text-center text-yellow-300 font-semibold pt-6 px-4">{t('common.testMode.ended')}</p>}
        <AdminLogin onLogin={loginAdmin} />
      </>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      {loginAnnouncement && (
        <div role="status" aria-live="assertive" className="sr-only">
          {loginAnnouncement}
        </div>
      )}
      <header role="banner">
        <nav className="flex items-center gap-2 p-4 border-b border-gray-700 flex-wrap" aria-label={t('admin.nav.label')}>
        <NavLink
          to="/admin"
          end
          className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}
          aria-label={t('admin.nav.dashboard')}
        >
          {t('admin.nav.dashboard')}
        </NavLink>
        <NavLink
          to="/admin/players"
          className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}
          aria-label={t('admin.nav.playersManagement')}
        >
          {t('admin.nav.players')}
        </NavLink>
        <NavLink
          to="/admin/referees"
          className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}
          aria-label={t('admin.nav.refereesManagement')}
        >
          {t('admin.nav.referees')}
        </NavLink>
        <NavLink
          to="/admin/courts"
          className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}
          aria-label={t('admin.nav.courtsManagement')}
        >
          {t('admin.nav.courts')}
        </NavLink>
        <NavLink
          to="/admin/settings"
          className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}
          aria-label={t('admin.nav.settings')}
        >
          {t('admin.nav.settings')}
        </NavLink>
        <div className="flex-1" />
        <button
          className="btn btn-danger"
          onClick={() => {
            logout();
            navigate('/');
          }}
          aria-label={t('common.logout')}
        >
          {t('common.logout')}
        </button>
        </nav>
      </header>
      <main ref={mainRef} id="main-content" className="flex-1 p-4 w-full max-w-5xl mx-auto" tabIndex={-1} aria-label={t('admin.nav.mainContent')}>
        <ErrorBoundary>
          {children}
        </ErrorBoundary>
      </main>
      <AiChatPanel userRole="admin" />
    </div>
  );
}

function AdminPinSetup() {
  const { t } = useTranslation();
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const handleSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (pin.length < 4) {
      setError(t('admin.pinSetup.minLengthError'));
      return;
    }
    if (pin !== confirmPin) {
      setError(t('admin.pinSetup.mismatchError'));
      return;
    }
    setSaving(true);
    try {
      // PBKDF2 + salt (100k iterations). 기존 SHA-256 해시는 verifyPin에서 자동 호환.
      const salt = generateSalt();
      const hashed = await hashPinWithSalt(pin, salt);
      await update(ref(database, 'config'), { adminPin: hashed, adminExists: true });
    } catch {
      setError(t('common.error.saveFailed'));
    } finally {
      setSaving(false);
    }
  }, [pin, confirmPin, t]);

  return (
    <div className="flex items-center justify-center min-h-screen p-4">
      <form onSubmit={handleSubmit} className="card w-full max-w-md space-y-6">
        <h1 className="text-3xl font-bold text-yellow-400 text-center">{t('admin.pinSetup.title')}</h1>
        <p className="text-gray-300 text-center">{t('admin.pinSetup.description')}</p>
        <div>
          <label htmlFor="pin-input" className="block mb-2 font-semibold">{t('admin.pinSetup.pinLabel')}</label>
          <input
            ref={inputRef}
            id="pin-input"
            type="password"
            className="input"
            value={pin}
            onChange={e => setPin(e.target.value)}
            placeholder={t('admin.pinSetup.pinPlaceholder')}
            autoComplete="new-password"
            aria-label={t('admin.pinSetup.pinInputAriaLabel')}
            aria-required="true"
            aria-invalid={!!error}
            aria-describedby={error ? 'pin-setup-error' : undefined}
          />
        </div>
        <div>
          <label htmlFor="confirm-pin-input" className="block mb-2 font-semibold">{t('admin.pinSetup.confirmLabel')}</label>
          <input
            id="confirm-pin-input"
            type="password"
            className="input"
            value={confirmPin}
            onChange={e => setConfirmPin(e.target.value)}
            placeholder={t('admin.pinSetup.confirmPlaceholder')}
            autoComplete="new-password"
            aria-label={t('admin.pinSetup.confirmInputAriaLabel')}
            aria-required="true"
            aria-invalid={!!error}
          />
        </div>
        {error && <p id="pin-setup-error" className="text-red-500 font-semibold" role="alert">{error}</p>}
        <button type="submit" className="btn btn-primary w-full" disabled={saving} aria-label={t('admin.pinSetup.submitAriaLabel')}>
          {saving ? t('common.saving') : t('admin.pinSetup.submitButton')}
        </button>
      </form>
    </div>
  );
}

/** 공개 테스트 시작 (T1). 처음 초점은 이 버튼(설명은 aria-describedby로 함께 읽힌다). */
function TesterStart({ onStart }: { onStart: () => Promise<StartTestingResult> }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    buttonRef.current?.focus();
  }, []);

  const handleStart = useCallback(async () => {
    setError('');
    setBusy(true);
    try {
      const r = await onStart();
      if (!r.ok) {
        setError(r.code === 'test_mode_off' ? t('common.testMode.startOff')
          : r.code === 'rate_limited' ? t('common.testMode.startRateLimited')
          : t('common.testMode.startFailed', { message: r.message || r.code }));
        buttonRef.current?.focus();
      }
    } catch (e) {
      setError(t('common.testMode.startFailed', { message: (e as Error).message }));
      buttonRef.current?.focus();
    } finally {
      setBusy(false);
    }
  }, [onStart, t]);

  return (
    <section aria-labelledby="tester-start-title" className="card w-full max-w-md space-y-4 border-2 border-yellow-400">
      <h1 id="tester-start-title" className="text-3xl font-bold text-yellow-400 text-center">{t('common.testMode.startTitle')}</h1>
      <p id="tester-start-desc" className="text-gray-200">{t('common.testMode.startDescription')}</p>
      <button
        ref={buttonRef}
        type="button"
        className="btn btn-primary w-full"
        onClick={handleStart}
        disabled={busy}
        aria-describedby={error ? 'tester-start-desc tester-start-error' : 'tester-start-desc'}
      >
        {busy ? t('common.testMode.starting') : t('common.testMode.startButton')}
      </button>
      {busy && <p role="status" className="sr-only">{t('common.testMode.starting')}</p>}
      {error && <p id="tester-start-error" className="text-red-400 font-semibold" role="alert">{error}</p>}
    </section>
  );
}

function AdminLogin({ onLogin, embedded = false }: { onLogin: (pin: string) => Promise<boolean>; embedded?: boolean }) {
  const { t } = useTranslation();
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [lockoutSeconds, setLockoutSeconds] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  // 레이트 리미터 (5회 실패 시 30초 잠금)
  const rateLimiter = useMemo(() => createRateLimiter(5, 30000), []);

  useEffect(() => {
    // 공개 테스트 화면 안에서는 '테스트 시작' 버튼이 처음 초점을 갖는다
    if (!embedded) inputRef.current?.focus();
  }, [embedded]);

  // 잠금 타이머 업데이트
  useEffect(() => {
    const interval = setInterval(() => {
      const remaining = rateLimiter.remainingLockout();
      setLockoutSeconds(Math.ceil(remaining / 1000));
    }, 500);
    return () => clearInterval(interval);
  }, [rateLimiter]);

  const isLocked = lockoutSeconds > 0;

  const handleSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!pin) {
      setError(t('admin.login.enterPin'));
      return;
    }
    if (!rateLimiter.canAttempt()) {
      setError(t('admin.login.tooManyAttempts', { seconds: Math.ceil(rateLimiter.remainingLockout() / 1000) }));
      return;
    }
    setLoading(true);
    try {
      const success = await onLogin(pin);
      if (!success) {
        rateLimiter.recordFailure();
        const remaining = rateLimiter.remainingLockout();
        if (remaining > 0) {
          setError(t('admin.login.lockedMessage', { seconds: Math.ceil(remaining / 1000) }));
        } else {
          setError(t('admin.login.incorrectPin'));
        }
        setPin('');
        inputRef.current?.focus();
      } else {
        rateLimiter.recordSuccess();
      }
    } catch {
      setError(t('common.error.authFailed'));
    } finally {
      setLoading(false);
    }
  }, [pin, onLogin, rateLimiter, t]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      setPin('');
      setError('');
    }
  }, []);

  return (
    <div className={`flex items-center justify-center p-4 w-full ${embedded ? '' : 'min-h-screen'}`} onKeyDown={handleKeyDown}>
      <form onSubmit={handleSubmit} className="card w-full max-w-md space-y-6">
        {embedded
          ? <h2 className="text-2xl font-bold text-yellow-400 text-center">{t('admin.login.title')}</h2>
          : <h1 className="text-3xl font-bold text-yellow-400 text-center">{t('admin.login.title')}</h1>}
        <div>
          <label htmlFor="admin-pin" className="block mb-2 font-semibold">{t('admin.login.pinLabel')}</label>
          <input
            ref={inputRef}
            id="admin-pin"
            type="password"
            className="input"
            value={pin}
            onChange={e => setPin(e.target.value)}
            placeholder={t('admin.login.pinPlaceholder')}
            autoComplete="current-password"
            aria-label={t('admin.login.pinInputAriaLabel')}
            aria-required="true"
            aria-invalid={!!error}
            aria-describedby={error ? 'admin-login-error' : undefined}
            disabled={isLocked}
          />
        </div>
        {error && <p id="admin-login-error" className="text-red-500 font-semibold" role="alert">{error}</p>}
        {isLocked && (
          <p className="text-orange-400 font-semibold text-center" role="alert">
            {t('admin.login.retryAfter', { seconds: lockoutSeconds })}
          </p>
        )}
        <button type="submit" className="btn btn-primary w-full" disabled={loading || isLocked} aria-label={t('admin.login.loginAriaLabel')}>
          {loading ? t('admin.login.authenticating') : isLocked ? t('admin.login.locked') : t('admin.login.loginButton')}
        </button>
      </form>
    </div>
  );
}
