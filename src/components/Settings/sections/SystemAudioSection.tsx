import React from 'react';
import { AudioLines } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import Tooltip from '../../Tooltip/Tooltip';
import ToggleSwitch from '../shared/ToggleSwitch';
import {
  useIsParticipantMuted, useSetParticipantMuted,
  useParticipantSources, useSelectedParticipantSource, useSelectParticipantSource,
  useRefreshDevices, useIsAudioLoading,
  type AudioDevice,
} from '../../../stores/audioStore';
import DeviceList from '../shared/DeviceList';
import { useAnalytics } from '../../../lib/analytics';
import { ParticipantSpeechSwitch } from './ParticipantSpeechSwitch';
import { PARTICIPANT_SPEECH_SHOWN } from '../../../stores/routingStore';
import { isExtension, isElectron } from '../../../utils/environment';

interface SystemAudioSectionProps {
  /** Real session-active state. Locks the participant-speech switch
   *  (ParticipantSpeechSwitch) for the run's whole shape — unlike `isLocked`
   *  below, this one never varies by mode scope. */
  isSessionActive: boolean;
  /**
   * Lock the picker. Callers pass a mode-scope lock; the participant channel is
   * only selectable in participant/both mode.
   *
   * It deliberately does NOT default to isSessionActive: sources can be
   * switched during a live session, and defaulting to the session state
   * contradicted that for any caller that left this out.
   * Callers that need per-channel locking (lock participant but not others)
   * pass this explicitly.
   */
  isLocked?: boolean;
  /** Additional class name */
  className?: string;
}

const SystemAudioSection: React.FC<SystemAudioSectionProps> = ({
  isSessionActive,
  isLocked,
  className = ''
}) => {
  const { t } = useTranslation();
  const isParticipantMuted = useIsParticipantMuted();
  const setParticipantMuted = useSetParticipantMuted();
  const participantSources = useParticipantSources();
  const selectedParticipantSource = useSelectedParticipantSource();
  const selectParticipantSource = useSelectParticipantSource();
  const { trackEvent } = useAnalytics();
  const refreshDevices = useRefreshDevices();
  const isLoading = useIsAudioLoading();
  const locked = isLocked ?? false;

  // On Electron, the sources to hear from, under the heading's switch. The
  // extension has no source concept (tab capture is already scoped): the switch
  // alone.
  const showSourcePicker = isElectron() && participantSources.length > 0;

  const handleSourceSelect = (device: AudioDevice) => {
    // `locked` is about mode scope, not the session: picking a source during
    // a live session is supported — the app capture follows the source live
    // (`systemAudioSettings()`, appCapture.ts:40-47), so nothing here needs
    // to rebuild it.
    if (locked) return;
    selectParticipantSource(device);
    // Picking a source is also how the channel is switched back on, mirroring
    // the microphone and speaker lists.
    setParticipantMuted(false);
    trackEvent('participant_source_selected', { deviceId: device.deviceId });
  };

  // Header help tooltip — explains what the participant channel captures.
  // Platform-conditional because Extension captures the active tab while
  // Electron captures all system audio.
  const description = isExtension()
    ? t('settings.participantSectionDescriptionExtension', 'Translate audio from the active browser tab. The original audio plays through your system default output.')
    : t('settings.participantSectionDescriptionElectron', 'Translate audio from any application playing on this system.');

  const handleToggle = () => {
    if (locked) return;
    setParticipantMuted(!isParticipantMuted);
  };

  return (
    <div
      className={`config-section system-audio-section ${className}`}
      id="participant-section"
      data-tour="participant-section"
      data-section-aliases="system-audio-section"
    >
      <h3>
        <AudioLines size={18} />
        <span>{t('settings.participantSectionHeader', "Other's audio")}</span>
        <Tooltip
          content={description}
          position="top"
          icon="help"
          maxWidth={300}
        />
        {/* Fork: whether the other side is heard, at the heading's end on every platform, as the microphone's is. */}
        <ToggleSwitch
          bare
          className="section-switch"
          checked={!isParticipantMuted}
          onChange={handleToggle}
          label={t('settings.participantSectionHeader', "Other's audio")}
          disabled={locked}
        />
      </h3>
      {/* Applications come and go far more often than sound cards do, so this list goes stale faster than the
          microphone's: its refresh is beside it. */}
      {showSourcePicker && (
        <DeviceList
          devices={participantSources}
          selectedDevice={selectedParticipantSource}
          onSelect={handleSourceSelect}
          disabled={locked}
          deviceType="input"
          showVirtualIndicators={false}
          ariaLabel={t('settings.participantSectionHeader', "Other's audio")}
          onRefresh={refreshDevices}
          refreshing={isLoading}
        />
      )}
      {/* Locked by the run, not by the mode-scope `locked` above (ruling 8):
          the participant-TTS opt-in freezes for the run's whole shape, not
          only while this channel is scoped out. Hidden while
          `PARTICIPANT_SPEECH_SHOWN` is off. */}
      {PARTICIPANT_SPEECH_SHOWN && <ParticipantSpeechSwitch locked={isSessionActive} />}
    </div>
  );
};

export default SystemAudioSection;
