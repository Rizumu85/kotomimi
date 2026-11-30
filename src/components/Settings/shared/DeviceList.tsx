import React from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { AudioDevice, isVirtualMic, isVirtualSpeaker, isLoopbackInput } from './hooks';
import { describeDeviceOnHover, shownDeviceName } from '../../../utils/audioDevices';

interface DeviceListProps {
  devices: AudioDevice[];
  selectedDevice: AudioDevice | null;
  onSelect: (device: AudioDevice) => void;
  disabled?: boolean;
  /** 'input' for microphone, 'output' for speaker */
  deviceType: 'input' | 'output';
  /** Show virtual device indicators */
  showVirtualIndicators?: boolean;
  /** Callback when virtual device is clicked */
  onVirtualDeviceClick?: (device: AudioDevice) => void;
  /** The menu's accessible name, where it is not the microphone's or the speaker's. */
  ariaLabel?: string;
  /** Id of an element explaining why the menu is disabled. */
  ariaDescribedBy?: string;
  /** Asks the system for its devices again: the button beside the menu. */
  onRefresh?: () => void;
  refreshing?: boolean;
}

/**
 * Fork: the devices of a channel as one menu, the size of the other menus in
 * Settings, with the list's refresh beside it. Whether the channel is on is the
 * section's switch, in its heading; picking a device turns it on (the
 * section's `onSelect`). It had been a row of buttons per device with "Off" as
 * the first: seven microphones took most of the panel (the user, 2026-11-29).
 */
const DeviceList: React.FC<DeviceListProps> = ({
  devices,
  selectedDevice,
  onSelect,
  disabled = false,
  deviceType,
  showVirtualIndicators = true,
  onVirtualDeviceClick,
  ariaLabel,
  ariaDescribedBy,
  onRefresh,
  refreshing = false,
}) => {
  const { t } = useTranslation();

  const isVirtual = (device: AudioDevice) => {
    return deviceType === 'input' ? isVirtualMic(device) : isVirtualSpeaker(device);
  };

  // Options by their place in the list: a browser not yet allowed the microphone names every device ''.
  const pick = (at: string) => {
    const device = at === '' ? undefined : devices[Number(at)];
    if (disabled || !device) return;

    // Sokuji's own virtual devices: explained, and not taken (the menu, controlled, stays where it was).
    if (showVirtualIndicators && isVirtual(device) && onVirtualDeviceClick) {
      onVirtualDeviceClick(device);
      return;
    }

    // OS loopback-style inputs ("Stereo Mix", sink monitors, VoiceMeeter)
    // re-capture what the machine is playing — Sokuji's own TTS included.
    // Warn, but unlike Sokuji's own virtual devices do NOT block: loopback
    // routing can be a deliberate setup, so the selection falls through.
    if (showVirtualIndicators && deviceType === 'input' && isLoopbackInput(device) && onVirtualDeviceClick) {
      onVirtualDeviceClick(device);
    }

    onSelect(device);
  };

  const index = selectedDevice ? devices.findIndex((d) => d.deviceId === selectedDevice.deviceId) : -1;
  const chosen = index < 0 ? '' : String(index);
  const virtualName = deviceType === 'input' ? t('audioPanel.virtualMicrophone') : t('audioPanel.virtualSpeaker');

  return (
    <div className="device-list">
      <select
        className="select-dropdown device-select"
        aria-label={ariaLabel ?? (deviceType === 'input' ? t('simpleConfig.microphone') : t('simpleConfig.speaker'))}
        aria-describedby={ariaDescribedBy}
        value={chosen}
        onChange={(e) => pick(e.target.value)}
        disabled={disabled}
      >
        {chosen === '' && <option value="" disabled hidden>{t('audioPanel.unknownDevice')}</option>}
        {devices.map((device, at) => (
          <option key={`${at}:${device.deviceId}`} value={String(at)} title={describeDeviceOnHover({ ...device, label: shownDeviceName(device, t) })}>
            {shownDeviceName(device, t) || t('audioPanel.unknownDevice')}
            {showVirtualIndicators && isVirtual(device) ? ` · ${virtualName}` : ''}
          </option>
        ))}
      </select>
      {onRefresh && (
        <button
          type="button"
          className="device-list__refresh"
          onClick={onRefresh}
          disabled={refreshing}
          title={t('audioPanel.refreshDevices')}
          aria-label={t('audioPanel.refreshDevices')}
        >
          <RefreshCw size={14} className={refreshing ? 'spinning' : ''} />
        </button>
      )}
    </div>
  );
};

export default DeviceList;
