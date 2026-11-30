import { ChevronDown, Mic } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Tooltip from '../../Tooltip/Tooltip';
import ToggleSwitch from '../shared/ToggleSwitch';
import { ownProps, useSelectedProvider } from '../../providers/useSelectedProvider';
import { ProviderTurnDetectionControls } from '../../providers/ProviderOwnSettings';
import { useAnalytics } from '../../../lib/analytics';
import { storedProviderValue } from '../../../lib/session/storedSettings';
import type { TurnMode } from '../../../lib/session/types';
import { presentProviders } from '../../../providers/registry';
import { useMode } from '../../../stores/audioStore';
import { useProviderStore } from '../../../stores/providerStore';
import { useKeepReplayAudio, useSettingsNavigationTarget, useSetKeepReplayAudio, useSetTextOnly, useTextOnly } from '../../../stores/settingsStore';
import { useTurnModeStore } from '../../../stores/turnModeStore';
import { effectiveTextOnly } from '../../../utils/effectiveTextOnly';

const MODES: ReadonlyArray<[TurnMode, string, string]> = [
  ['auto', 'settings.auto', 'Auto'],
  ['push-to-talk', 'settings.pushToTalk', 'Push-to-Talk'],
  ['push-to-translate', 'settings.pushToTranslate', 'Push-to-Translate'],
];
/** Today's spellings, for `speech_mode_changed` (ruling 14). */
const LEGACY_NAME: Readonly<Record<TurnMode, string>> = { auto: 'Auto', 'push-to-talk': 'Push-to-Talk', 'push-to-translate': 'Push-to-Translate' };

/** The global turn mode (D15, 1e-3 ruling 7): locked while a run is not idle — the run's subtitle session reads it live (roadmap 1d-2 → 1e). */
export function TurnModeControl({ locked }: { locked: boolean }) {
  const { t } = useTranslation();
  const { trackEvent } = useAnalytics();
  const turnMode = useTurnModeStore((s) => s.turnMode);
  const selected = useProviderStore((s) => s.selected);
  return (
    <div className="setting-item">
      <div className="turn-detection-options">
        {MODES.map(([mode, key, fallback]) => (
          <button
            key={mode}
            type="button"
            className={`option-button ${turnMode === mode ? 'active' : ''}`}
            disabled={locked}
            onClick={() => {
              if (mode === turnMode) return;
              trackEvent('speech_mode_changed', { provider: storedProviderValue(selected ?? ''), from_mode: LEGACY_NAME[turnMode], to_mode: LEGACY_NAME[mode] });
              useTurnModeStore.getState().setTurnMode(mode);
            }}
          >
            {t(key, fallback)}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Provider-owned tuning, disclosed in place under automatic speech mode. */
function ProviderTurnDetection({ locked }: { locked: boolean }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const controlsId = useId();
  const providers = useMemo(() => presentProviders(), []);
  const selection = useSelectedProvider(providers);
  const target = useSettingsNavigationTarget();
  useEffect(() => {
    if (target === 'turn-detection-tuning') setExpanded(true);
  }, [target]);

  if (!selection?.entry) return null;
  const tuning = selection.provider.TurnDetection;
  if (!tuning) return null;
  const { Summary, Help } = tuning;
  const props = ownProps(selection, selection.entry, locked);

  return (
    <div className="setting-item turn-detection-tuning">
      <div className="setting-label">
        <button type="button" className="turn-detection-disclosure" aria-expanded={expanded} aria-controls={controlsId} onClick={() => setExpanded(!expanded)}>
          <span className="turn-detection-labels">
            <span>{t('fork.speechDetection.title', 'Speech detection')}</span>
            <span className="turn-detection-summary"><Summary {...props} /></span>
          </span>
        </button>
        {Help && <Help {...props} />}
        {/* Fork: the chevron at the row's end, as on the provider's folding cards; the name above is the control. */}
        <button type="button" className="turn-detection-chevron" aria-hidden="true" tabIndex={-1} onClick={() => setExpanded(!expanded)}>
          <ChevronDown size={15} />
        </button>
      </div>
      <div id={controlsId} hidden={!expanded} className="turn-detection-controls">
        <ProviderTurnDetectionControls providers={providers} disabled={locked} />
      </div>
    </div>
  );
}

/**
 * The global turn mode's own section (1e-3b-2 ruling 6). Its tooltip is
 * provider-neutral (Stage 2 Soniox, ruling 8): what ends an utterance under
 * Auto is each provider's own detection. The turn modes come first, then
 * that detection's tuning — collapsed by default in the Audio category.
 */
export function SpeechSection({ locked }: { locked: boolean }) {
  const { t } = useTranslation();
  const turnMode = useTurnModeStore((s) => s.turnMode);
  const selected = useProviderStore((s) => s.selected);
  const tooltip = `${t('settings.speechModeTooltip', 'Auto: the provider detects when you have finished speaking. \nPush-to-Talk: hold Space or the mic button to send audio manually. \nPush-to-Translate: like Push-to-Talk, but routes your raw mic to the virtual mic when idle so you can speak directly without translation.')}\n\n${t('settings.speechModeAppliesToAuto', "Applies to your voice. Other's audio always uses the provider's automatic detection.")}`;
  return (
    <div className="config-section turn-detection-section" id="turn-detection-section">
      <h3>
        <Mic size={18} />
        <span>{t('settings.speechMode')}</span>
        <Tooltip content={tooltip} position="top" icon="help" />
      </h3>
      <TurnModeControl locked={locked} />
      {turnMode === 'auto' && <ProviderTurnDetection key={selected} locked={locked} />}
    </div>
  );
}

/**
 * The Output block (ruling 6): Text only and Keep audio for replay, headless
 * — no heading, as they sat at the end of the language section today
 * (`LanguageSection.tsx:694-733`). Rendered by the hosts between the
 * provider and `SpeechSection`, as its own `config-section`.
 *
 * Text only reads the selected provider's `speech` from the registry: a
 * provider that always speaks (`'always'`) is never text-only, so the switch
 * is hidden; one that never speaks (`'never'`) is always text-only, so it
 * shows on and locked; `'optional'` honours the toggle, except while the
 * speaker leg is out of scope (participant-only mode) — the participant
 * channel never synthesizes, so the switch shows the truth (on, locked)
 * instead of contradicting it. Keep audio for replay is never locked (spec:
 * "takes effect immediately").
 */
export function OutputToggles({ locked }: { locked: boolean }) {
  const { t } = useTranslation();
  const providers = useMemo(() => presentProviders(), []);
  const selection = useSelectedProvider(providers);
  const mode = useMode();
  const textOnly = useTextOnly();
  const setTextOnly = useSetTextOnly();
  const keepReplayAudio = useKeepReplayAudio();
  const setKeepReplayAudio = useSetKeepReplayAudio();
  const isKotomimi = useProviderStore((state) => state.selected === 'localai');

  // Restore these controls when Kotomimi supports translated speech output.
  // Hide the entire section, preserving saved preferences for other providers.
  if (isKotomimi) return null;

  const speech = selection?.provider.speech ?? 'optional';
  const speakerLegRuns = mode !== 'participant';

  return (
    <div className="config-section output-section" id="output-section">
      {speech === 'optional' && (
        <ToggleSwitch
          checked={effectiveTextOnly({ speakerLegRuns, textOnly })}
          onChange={() => setTextOnly(!textOnly)}
          label={t('simpleConfig.textOnly', 'Text Only')}
          disabled={locked || !speakerLegRuns}
          tooltip={
            speakerLegRuns
              ? t('simpleConfig.textOnlyDesc', 'Show translation as text only, without generating an audio response')
              // Name the mode through modePicker's own key so this reason and
              // the picker segment cannot drift apart in a locale.
              : t('simpleConfig.textOnlyForcedByMode', {
                  mode: t('modePicker.modeParticipants', 'Others'),
                  defaultValue: '"{{mode}}" mode turns what participants say into text for you and never generates audio, so Text Only stays on. Switch the translation mode to translate your own voice with speech.',
                })
          }
        />
      )}

      {speech === 'never' && (
        <ToggleSwitch
          checked={true}
          onChange={() => {}}
          label={t('simpleConfig.textOnly', 'Text Only')}
          disabled
          tooltip={t('simpleConfig.textOnlyDesc', 'Show translation as text only, without generating an audio response')}
        />
      )}

      <ToggleSwitch
        checked={keepReplayAudio}
        onChange={() => setKeepReplayAudio(!keepReplayAudio)}
        label={t('simpleConfig.keepReplayAudio', 'Keep audio for replay')}
        disabled={false}
        tooltip={t('simpleConfig.keepReplayAudioDesc', 'Store translated audio in memory so you can replay it later from each message. Off by default to reduce memory use during long sessions.')}
      />
    </div>
  );
}
