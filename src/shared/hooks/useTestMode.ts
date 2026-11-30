import { useEffect, useState } from 'react';
import { ref, onValue } from 'firebase/database';
import { database } from '../config/firebase';
import { parseTestMode, type TestModeConfig } from '../rules/testMode';

/** 읽기가 이만큼 오지 않으면(오프라인 등) 꺼진 것으로 보고 화면을 연다 */
const TEST_MODE_READ_TIMEOUT_MS = 8000;

/**
 * 공개 테스트 단일 스위치 config/testMode (모두 읽기, 클라이언트 쓰기 금지). 읽기 전에는 null.
 * 읽기에 실패하거나 시간이 지나면 꺼진 것으로 본다(안전한 기본값 — DB 규칙이 최종 판정).
 */
export function useTestMode(): TestModeConfig | null {
  const [cfg, setCfg] = useState<TestModeConfig | null>(null);
  useEffect(() => {
    const off = () => setCfg(prev => prev ?? parseTestMode(null));
    const timer = setTimeout(off, TEST_MODE_READ_TIMEOUT_MS);
    let unsub: (() => void) | undefined;
    try {
      unsub = onValue(ref(database, 'config/testMode'), snap => { clearTimeout(timer); setCfg(parseTestMode(snap.val())); }, () => { clearTimeout(timer); setCfg(parseTestMode(null)); });
    } catch {
      clearTimeout(timer);
      off();
    }
    return () => { clearTimeout(timer); unsub?.(); };
  }, []);
  return cfg;
}
