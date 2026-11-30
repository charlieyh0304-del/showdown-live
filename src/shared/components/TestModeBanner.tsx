import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useTestMode } from '../hooks/useTestMode';
import type { TestModeConfig } from '../rules/testMode';

/**
 * 공개 테스트 배너(T1): 모든 화면 위에 늘 보이는 안내. 이름 있는 영역(region)이라 화면낭독기 랜드마크로 찾을 수 있고,
 * 바뀔 때마다 읽어 주지 않는다(aria-live 없음). 초점을 받지 않는다.
 */
export function TestModeBannerView({ config, t }: { config: TestModeConfig | null; t: TFunction }) {
  if (!config?.enabled) return null;
  return (
    <section
      role="region"
      aria-label={t('common.testMode.bannerLabel')}
      className="w-full bg-yellow-400 text-black font-semibold text-center px-4 py-2"
    >
      <p>
        <span className="inline-block mr-2 px-2 rounded bg-black text-yellow-300">{t('common.testMode.badge')}</span>
        {config.bannerText || t('common.testMode.bannerDefault')}
      </p>
    </section>
  );
}

export default function TestModeBanner() {
  const { t } = useTranslation();
  const config = useTestMode();
  return <TestModeBannerView config={config} t={t} />;
}

/** 테스터가 만든 대회 표시 (목록 이름 옆). 화면낭독기는 이름 뒤에 ", 테스트"로 읽는다 */
export function TestBadge({ t }: { t: TFunction }) {
  return (
    <span className="inline-block px-2 py-0.5 rounded text-xs font-bold bg-yellow-400 text-black whitespace-nowrap">
      <span className="sr-only">, </span>{t('common.testMode.badge')}
    </span>
  );
}
