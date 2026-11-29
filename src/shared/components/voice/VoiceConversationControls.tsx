import type { TFunction } from 'i18next';
import { VOICE_RATES, parseWordList, type VoiceSettings, type VoiceState } from './voiceLoop';

/**
 * 음성 대화 모드 화면 (M-V1). 훅이 없는 표시 부분이라 테스트에서 바로 그린다.
 * 접근성: 켜기 버튼은 aria-pressed, 상태는 role=status 한 곳에서만 알린다.
 * 기기 음성이 답을 읽을 때는 같은 문장을 알림 영역에 넣지 않는다(AiChatPanel) — 화면낭독기와 겹쳐 읽지 않게.
 */

type ViewState = Pick<VoiceState, 'phase' | 'awaiting' | 'shortened' | 'keywordUnavailable' | 'error'>;

export interface VoiceToggleProps {
  t: TFunction;
  enabled: boolean;
  supported: boolean;
  /** 지원 안 되는 브라우저에서 켜려고 했음 */
  showUnsupported: boolean;
  error: VoiceState['error'];
  onToggle: () => void;
}

export function VoiceModeToggle({ t, enabled, supported, showUnsupported, error, onToggle }: VoiceToggleProps) {
  return (
    <div className="flex flex-col items-start gap-1">
      <button type="button" onClick={onToggle} aria-pressed={enabled}
        aria-describedby={!supported ? 'voice-chat-unsupported' : undefined}
        className={`text-xs rounded px-2 ${enabled ? 'bg-cyan-700 text-white' : 'bg-gray-800 text-gray-300 hover:text-white'}`}
        style={{ minHeight: '44px' }}>
        {t('common.aiChat.voice.toggle')}
      </button>
      {!supported && showUnsupported && (
        <p id="voice-chat-unsupported" role="alert" className="text-xs text-yellow-300">{t('common.aiChat.voice.unsupported')}</p>
      )}
      {error && <p role="alert" className="text-xs text-red-300">{t(`common.aiChat.voice.errors.${error}`)}</p>}
    </div>
  );
}

export interface VoiceSectionProps {
  t: TFunction;
  settings: VoiceSettings;
  ttsSupported: boolean;
  state: ViewState;
  interim: string;
  onMain: () => void;
  onExit: () => void;
  onReadFull: () => void;
  onSettings: (patch: Partial<VoiceSettings>) => void;
}

const MAIN_KEY: Record<VoiceState['phase'], 'pause' | 'bargeIn' | 'resume'> = {
  listening: 'pause', thinking: 'pause', speaking: 'bargeIn', paused: 'resume', off: 'resume',
};

export function VoiceConversationSection({ t, settings, ttsSupported, state, interim, onMain, onExit, onReadFull, onSettings }: VoiceSectionProps) {
  const output = settings.output && ttsSupported;
  const phaseLabel = t(`common.aiChat.voice.phase.${state.phase}`);
  const hint = t('common.aiChat.voice.awaitingHint');
  const main = MAIN_KEY[state.phase];
  return (
    <section aria-label={t('common.aiChat.voice.region')} className="border-t border-gray-700 px-3 py-2 bg-gray-950/60 flex-shrink-0 space-y-2">
      {/* 상태 알림은 여기 한 곳. 음성 출력이 꺼져 있으면 '적용/취소/다시' 안내도 함께 알린다(기기 음성이 묻지 않으므로) */}
      <p role="status" aria-live="polite" aria-atomic="true" className="text-sm font-bold text-cyan-300">
        {t('common.aiChat.voice.status', { phase: phaseLabel })}{state.awaiting && !output ? ` ${hint}` : ''}
      </p>
      {state.awaiting && output && <p className="text-xs text-yellow-300">{hint}</p>}
      {interim && state.phase === 'listening' && <p className="text-xs text-gray-300">{t('common.aiChat.voice.heard', { text: interim })}</p>}
      <div className="flex gap-2">
        <button type="button" onClick={onMain} className="btn btn-primary flex-1 text-base font-bold"
          style={{ minHeight: '56px' }} aria-label={t(`common.aiChat.voice.mainAria.${main}`)}>
          {t(`common.aiChat.voice.main.${main}`)}
        </button>
        <button type="button" onClick={onExit} className="btn btn-secondary text-sm" style={{ minHeight: '56px' }}>
          {t('common.aiChat.voice.exit')}
        </button>
      </div>
      {state.shortened && output && (
        <button type="button" onClick={onReadFull} className="btn btn-secondary text-xs w-full" style={{ minHeight: '44px' }}>
          {t('common.aiChat.voice.readFull')}
        </button>
      )}
      {!ttsSupported && <p className="text-xs text-yellow-300">{t('common.aiChat.voice.noTts')}</p>}
      {output && (
        <p className="text-[11px] text-gray-400">
          {t(state.keywordUnavailable || !settings.keywordBargeIn ? 'common.aiChat.voice.stopHintButton' : 'common.aiChat.voice.stopHint')}
        </p>
      )}
      <p className="text-[11px] text-yellow-200">{t('common.aiChat.voice.safety')}</p>
      <p className="text-[11px] text-gray-400">{t('common.aiChat.voice.privacy')}</p>
      <details className="text-xs text-gray-300">
        <summary className="cursor-pointer py-2" style={{ minHeight: '44px' }}>{t('common.aiChat.voice.settings')}</summary>
        <div className="space-y-2 pt-1">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={settings.output} disabled={!ttsSupported} onChange={e => onSettings({ output: e.target.checked })} />
            {t('common.aiChat.voice.output')}
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={settings.keywordBargeIn} onChange={e => onSettings({ keywordBargeIn: e.target.checked })} />
            {t('common.aiChat.voice.keywordBargeIn')}
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={settings.readFull} onChange={e => onSettings({ readFull: e.target.checked })} />
            {t('common.aiChat.voice.readFullSetting')}
          </label>
          <label className="flex items-center gap-2">
            {t('common.aiChat.voice.rate')}
            <select value={String(settings.rate)} onChange={e => onSettings({ rate: Number(e.target.value) })} className="bg-gray-800 border border-gray-600 rounded px-1">
              {VOICE_RATES.map(r => <option key={r} value={String(r)}>{t('common.aiChat.voice.rateValue', { rate: r })}</option>)}
            </select>
          </label>
          <label className="block">
            {t('common.aiChat.voice.extraApply')}
            <input type="text" defaultValue={settings.extraApply.join(', ')} onBlur={e => onSettings({ extraApply: parseWordList(e.target.value) })}
              className="mt-1 w-full bg-gray-800 border border-gray-600 rounded px-2 py-1" />
          </label>
          <label className="block">
            {t('common.aiChat.voice.extraCancel')}
            <input type="text" defaultValue={settings.extraCancel.join(', ')} onBlur={e => onSettings({ extraCancel: parseWordList(e.target.value) })}
              className="mt-1 w-full bg-gray-800 border border-gray-600 rounded px-2 py-1" />
          </label>
        </div>
      </details>
    </section>
  );
}
