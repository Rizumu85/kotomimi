import { VRChatSection } from '../../VRChat/VRChatSection';
import { VrHeadsetSection } from '../../VRChat/VrHeadsetSection';
import React, { useEffect, useState } from 'react';
import { AlertCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useSessionLocked } from '../../../app/useRun';
import { useIsMonitorChannelInScope, useMode } from '../../../stores/audioStore';
import { useTurnModeStore } from '../../../stores/turnModeStore';
import { useProviderStore } from '../../../stores/providerStore';
import WarningModal from '../shared/WarningModal';
import { WarningType } from '../shared/hooks';
import {
  AudioDeviceSection,
  SystemAudioSection,
  VoicePassthroughSection,
  HelpSection
} from '../sections';
import { SessionSettingsGeneral, SessionSettingsProvider } from '../ProviderArea';
import { SpeechSection } from '../sections/SpeechSection';
import MeetingDeviceSection from '../sections/MeetingDeviceSection';
import { FontSection } from '../../Fonts/FontSection';
import { AutostartSection } from '../../Autostart/AutostartSection';
import './AdvancedSettings.scss';

interface AdvancedSettingsProps {
  toggleSettings?: () => void;
  activeTab: string;
}

const AdvancedSettings: React.FC<AdvancedSettingsProps> = ({ toggleSettings, activeTab }) => {
  const { t } = useTranslation();
  const locked = useSessionLocked();
  const mode = useMode();
  // Fork: Kotomimi has the original-voice switch in one place, its voice stage's card, beside who hears the spoken
  // translation (`VoiceHearers`): shown here too it was one setting in two places under two names. A presentation
  // gate: saved preferences are untouched.
  const showVoiceOutputControls = useProviderStore((state) => state.selected !== 'localai');
  // The global turn mode — used to disable VoicePassthroughSection when
  // Push-to-Translate is in effect (mutual exclusion, 1e-3 ruling 4).
  const turnMode = useTurnModeStore((s) => s.turnMode);
  // Per-channel lock derivation: a section out of the mode's scope is visible
  // but disabled (greyed), so the mode picker is the master control. The mode
  // picker is locked while a run is not idle, so the audio mode is the run's
  // (spec: "State"). Monitor is in scope ONLY in pure speaker mode (mutex
  // with participant) — locked in Both/Participant before and during a run so
  // it can't be enabled where it would violate the mutex.
  const lockMic = locked && mode === 'participant';
  // Fork: also beside the other side's sound, while that is captured from one application (`monitorHeard`).
  const lockMonitor = !useIsMonitorChannelInScope();
  const lockParticipant = mode === 'speaker';

  // The monitor lock survives restarts (mode is persisted), so without a stated
  // reason the greyed section reads as broken rather than locked. Name the mode
  // through modePicker's own key so the reason and the picker segment can't
  // drift apart in a locale.
  const monitorLockedReason = t('audioPanel.monitorLockedByMode', { mode: t('modePicker.modeYou') });

  // State
  const [warningType, setWarningType] = useState<WarningType | null>(null);

  // Close the warning modal when the panel hides (<Activity> cleanup) so it
  // can't linger open invisibly and block the visible panel's Escape key.
  useEffect(() => () => setWarningType(null), []);

  return (
    <div className="advanced-settings">
      <WarningModal
        isOpen={warningType !== null}
        onClose={() => setWarningType(null)}
        type={warningType}
      />

      {locked && (
        <div className="session-active-notice">
          <AlertCircle size={16} />
          <span>{t('settings.sessionActiveNotice', 'Settings are locked while session is active. Please end the session to modify settings.')}</span>
        </div>
      )}

      <div
        className="settings-content"
        key={activeTab}
        role="tabpanel"
        id={`tabpanel-${activeTab}`}
        aria-labelledby={`tab-${activeTab}`}
      >
        {activeTab === 'general' && (
          <>
            {/* Language pair and output preferences. */}
            <SessionSettingsGeneral locked={locked} />

            {/* Fork: VRChat on the same computer (Windows) */}
            <VRChatSection />

            {/* Fork: captions and a wrist panel in a SteamVR headset (Windows) */}
            <VrHeadsetSection />

            {/* Fork: the fonts of the app and of conversation text */}
            <FontSection />

            {/* Fork: starting with the computer, in the background */}
            <AutostartSection />

            {/* Help & Updates */}
            <HelpSection toggleSettings={toggleSettings} isSessionActive={locked} />
          </>
        )}

        {activeTab === 'audio' && (
          <>
            <SpeechSection locked={locked} />
            <div className="settings-section audio-section">
              {/* Fork: no heading of its own: the tab is the audio's, and a title here sat between sections like an empty one. */}

              <AudioDeviceSection
                isSessionActive={locked}
                isLocked={lockMic}
                showMicrophone={true}
                showSpeaker={false}
                // Shown for every provider: it acts on the microphone whether or not translations are spoken, and
                // hidden it kept 'all' working unseen (2026-11-05).
                showEchoCancellation
              />

              <SystemAudioSection
                isSessionActive={locked}
                isLocked={lockParticipant}
              />

              {showVoiceOutputControls && (
                <VoicePassthroughSection
                  disabled={turnMode === 'push-to-translate'}
                  disabledReason={t('audioPanel.passthroughManagedByPushToTranslate')}
                />
              )}

              <AudioDeviceSection
                isSessionActive={locked}
                isLocked={lockMonitor}
                lockedReason={lockMonitor ? monitorLockedReason : undefined}
                showMicrophone={false}
                showSpeaker={true}
              />

              {/* Fork: where the other side's sound is played (desktop only). */}
              <MeetingDeviceSection />
            </div>
          </>
        )}

        {activeTab === 'provider' && (
          // The picker with its chips, then the engine, then the provider's own settings (plan 1e-3b-2 ruling 15).
          <SessionSettingsProvider locked={locked} />
        )}
      </div>
    </div>
  );
};

export default AdvancedSettings;
