import { useTranslation } from 'react-i18next';

/** 공개 테스트(T1) 중 테스터에게 잠긴 화면의 안내. 화면 제목(h1)과 이유를 보인다(DB 규칙도 막는다). */
export default function TesterLockedNotice({ title, reason }: { title: string; reason: string }) {
  const { t } = useTranslation();
  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <h1 className="text-3xl font-bold text-yellow-400 text-center">{title}</h1>
      <section className="card border-2 border-yellow-400" aria-labelledby="tester-locked-title">
        <h2 id="tester-locked-title" className="text-xl font-bold mb-2">{t('common.testMode.lockedTitle')}</h2>
        <p className="text-gray-200">{reason}</p>
      </section>
    </div>
  );
}
