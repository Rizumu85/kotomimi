import React, { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Mic, Users } from 'lucide-react';
import { useVRChatStore, vrchatHolds } from '../../stores/vrchatStore';
import type { Heard } from './panel/useHeard';
import './ModePicker.scss';

export type FooterMode = 'speaker' | 'participant' | 'both';

interface ModePickerProps {
  mode: FooterMode;
  locked: boolean;
  missingDeviceForMode: 'speaker' | 'participant' | 'both' | null;
  onSegmentClick: (segment: 'speaker' | 'participant' | 'both', el: HTMLElement) => void;
  /** Fork: during a run, whether each captured leg hears sound: a dot on its button, lit while it does. */
  heard?: Heard | null;
}

const SEGMENTS: Array<'speaker' | 'participant' | 'both'> = ['speaker', 'participant', 'both'];

// Fork: the user's microphone, the other people, and the two together — told apart at a glance, also with no label
// beside them. Not the conversation toolbar's speech bubbles, which say which lines are shown: they told the three apart
// by their tails alone, too small to read here. The logs panel's tabs name Me and Other the same way. A two-way arrow
// for both read as a button that swaps.
//
// Both: lucide's own microphone and person, side by side on one line — redrawn by hand they had touched inside and
// drifted apart, the drawings keep lucide's spacing. At 0.9 of their size, nearly as tall as the other two marks, in a
// frame 28 wide instead of 24: at 0.72 in the square it read thinner and smaller than they did. The stroke is widened
// by 1/0.9 so it draws 2 as every other icon does.
const MicAndPerson: React.FC<{ size?: number }> = ({ size = 24 }) => (
  <svg width={size * 28 / 24} height={size} viewBox="0 0 28 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" data-icon="mic-and-person" aria-hidden="true">
    <g transform="translate(-4.1 1.2) scale(0.9)" strokeWidth={2 / 0.9}>
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <path d="M12 19v3" />
    </g>
    <g transform="translate(10.5 2.1) scale(0.9)" strokeWidth={2 / 0.9}>
      <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </g>
  </svg>
);
const SEGMENT_ICONS: Record<'speaker' | 'participant' | 'both', React.ComponentType<{ size?: number }>> = {
  speaker: Mic,
  participant: Users,
  both: MicAndPerson,
};

const ModePicker: React.FC<ModePickerProps> = ({ mode, locked, missingDeviceForMode, onSegmentClick, heard }) => {
  const { t } = useTranslation();
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  // Fork: muted in VRChat during a session, the user's own leg hears silence (`src/app/vrchat.ts`): "Me" is struck through.
  const vrchatMuted = useVRChatStore((state) => vrchatHolds(state)) && locked;

  const labelFor = (seg: 'speaker' | 'participant' | 'both') => {
    if (seg === 'speaker') return t('modePicker.modeYou', 'Me');
    if (seg === 'participant') return t('modePicker.modeParticipants', 'Other');
    return t('modePicker.modeBoth', 'Both');
  };

  // Plain-language description of what each mode translates and in which
  // direction. Leads every tooltip so the mode's *meaning* is always
  // available on hover (the bare "You / Others / Both" labels don't convey it).
  const descFor = (seg: 'speaker' | 'participant' | 'both') => {
    if (seg === 'speaker') return t('modePicker.descYou', 'Your voice → translated for the other side. Translate what you say so they understand you.');
    if (seg === 'participant') return t('modePicker.descOthers', "The other side's voice → translated for you. Translate what they say so you understand them.");
    return t('modePicker.descBoth', "Two-way. Translate your voice and the other side's at the same time.");
  };

  const titleFor = (seg: 'speaker' | 'participant' | 'both') => {
    const isActive = seg === mode;
    const desc = descFor(seg);
    if (locked) {
      // In-session: only the active segment is clickable (to open the
      // device popover for the currently-running channels). Inactive
      // segments are visually locked.
      return isActive
        ? `${desc}\n${t('modePicker.configureDevices', 'Click to configure devices.')}`
        : `${desc}\n${t('modePicker.switchDisabled', 'Mode is locked during a session.')}`;
    }
    if (missingDeviceForMode === seg || (missingDeviceForMode === 'both' && (seg === 'speaker' || seg === 'participant'))) {
      return `${desc}\n${t('modePicker.missingDevice', 'Configure devices for this mode to start.')}`;
    }
    if (isActive) return `${desc}\n${t('modePicker.configureDevices', 'Click to configure devices.')}`;
    // Inactive + switchable: the description alone tells the user what they'd
    // get; the unselected segment already signals it's clickable.
    return desc;
  };

  return (
    <div className={`mode-picker${locked ? ' mode-picker--locked' : ''}`} role="group" data-tour="mode-picker" aria-label={t('modePicker.groupLabel', 'Translation mode')}>
      {SEGMENTS.map((seg) => {
        const isActive = mode === seg;
        const isWarn =
          missingDeviceForMode === seg ||
          (missingDeviceForMode === 'both' && (seg === 'speaker' || seg === 'participant'));
        const classes = [
          'mode-picker__segment',
          isActive ? 'mode-picker__segment--active' : '',
          vrchatMuted && seg === 'speaker' ? 'mode-picker__segment--muted' : '',
          isWarn ? 'mode-picker__segment--warn' : '',
        ].filter(Boolean).join(' ');
        const Icon = SEGMENT_ICONS[seg];
        const label = labelFor(seg);
        // When locked, only the active segment stays clickable (opens
        // the device popover). Inactive segments are disabled so the
        // user can't accidentally try to switch mid-session.
        const isDisabled = locked && !isActive;
        return (
          <button
            key={seg}
            ref={(el) => { refs.current[seg] = el; }}
            type="button"
            className={classes}
            aria-pressed={isActive}
            aria-label={label}
            disabled={isDisabled}
            title={vrchatMuted && seg === 'speaker' ? t('fork.vrchat.mutedThere') : titleFor(seg)}
            onClick={() => {
              if (isDisabled) return;
              const el = refs.current[seg];
              if (el) onSegmentClick(seg, el);
            }}
          >
            <Icon size={14} />
            <span className="mode-picker__label">{label}</span>
            {seg !== 'both' && heard?.[seg] !== undefined && (
              <span className={`mode-picker__heard mode-picker__heard--${seg}${heard[seg] ? ' is-on' : ''}`} aria-hidden="true" />
            )}
          </button>
        );
      })}
    </div>
  );
};

export default ModePicker;
