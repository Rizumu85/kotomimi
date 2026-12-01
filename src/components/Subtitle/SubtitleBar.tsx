// src/components/Subtitle/SubtitleBar.tsx
import { SubtitleCaptureButton } from './SubtitleCaptureButton';
import { VideoPill } from '../VRChat/VideoPrompt';
import React, { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { BRAND } from '../../lib/brand';
import { useTranslation } from 'react-i18next';
import {
  AArrowDown, AArrowUp, ChevronsDownUp, ChevronsUpDown,
  Pin, Lock, Undo2, Settings, Trash2, Maximize, Minimize,
  Play, Square, Loader, Pointer, PointerOff, Keyboard,
} from 'lucide-react';
import { useSubtitleLookStore } from '../../stores/subtitleLookStore';
import {
  useFloating, useClick, useDismiss, useRole, useInteractions, offset, flip, shift, size,
  autoUpdate, FloatingPortal,
} from '@floating-ui/react';
import DisplayModeButton from '../MainPanel/DisplayModeButton';
import { ExportMenuButton, type ExportMenuButtonProps } from '../MainPanel/ExportButton';
import { HoldToTalk } from './HoldToTalk';
import { observeSize } from './surfaces/childDocument';
import {
  useSubtitleFullscreen,
  useSetSubtitleFullscreen,
} from '../../stores/settingsStore';
import {
  useSubtitleSettings,
  useSetSubtitleFontSize,
  useSetSubtitleCompactMode,
  useToggleSubtitleAlwaysOnTop,
  useToggleSubtitlePositionLocked,
  useSubtitleSpeakerDisplayMode as useSpeakerDisplayMode,
  useSubtitleParticipantDisplayMode as useParticipantDisplayMode,
  useSetSubtitleSpeakerDisplayMode as useSetSpeakerDisplayMode,
  useSetSubtitleParticipantDisplayMode as useSetParticipantDisplayMode,
  FONT_SIZE_MIN,
  FONT_SIZE_MAX,
} from '../../stores/subtitleStore';
import DisplaySettingsPopover from '../Display/DisplaySettingsPopover';
import type { SubtitleSurfaceKind } from './useSubtitleChrome';
import { useOverlayDragResize } from './useOverlayDragResize';
import { ChildWindowPopover, useChildPopoverToggle } from './ChildWindowPopover';
import './SubtitleBar.scss';

interface Props {
  sessionElapsedMs: number;
  sourceLanguageCode: string;
  targetLanguageCode: string;
  onClearConversation: () => void;
  speakerActive: boolean;
  participantActive: boolean;
  /** The new subtitle view's export (plan 1d-3): the menu over its conversation's exporter. */
  exportMenu?: Omit<ExportMenuButtonProps, 'popoverHost'>;
  surface?: SubtitleSurfaceKind;
  /** Routes the ✕ button through `SubtitleControls.exit`. */
  onExit: () => void;
  /**
   * Session start/stop, Electron surface only. Absent on the extension
   * overlay, where the side panel owns session control.
   */
  sessionControl?: {
    isSessionActive: boolean;
    isInitializing: boolean;
    canStart: boolean;
    onStart: () => void;
    onStop: () => void;
  };
  /**
   * Fork: what the strip has to say while no run is on — not begun, ended, starting, something to fix — in place of
   * the clock and the pair. The bar's own buttons start a run and leave the strip; this is the word on its state.
   */
  status?: React.ReactNode;
  /**
   * The overlay's push-to-talk control, in the bar (plan follow-up D — it
   * used to sit under the bands). Extension-overlay surface only; SubtitleBar
   * still gates on `surface` itself rather than trusting the caller alone.
   */
  holdToTalk?: {
    onPress: () => void;
    onRelease: () => void;
    /** Told whenever the hold state flips, so the caller can keep the bar visible while it's held. */
    onHeldChange?: (held: boolean) => void;
  };
  /**
   * Fork: typing what one cannot say, as the main window's field does (the speaker leg, while a run is on and the
   * provider takes typed text). Absent: no key. `onOpenChange` keeps the bar on show while the field is open.
   */
  typing?: {
    onSend: (text: string) => void;
    onOpenChange?: (open: boolean) => void;
  };
}

function formatElapsed(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const hh = String(Math.floor(totalSec / 3600)).padStart(2, '0');
  const mm = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * Fork: what fits in a bar this wide, measured with its words on (the whole bar takes some 790 px). Its words go first,
 * then what is not needed every minute, which moves to the settings popover, then the clock. On a strip dragged narrow
 * the buttons at the end were cut off by the window's edge, the way back among them (a friend, 2026-10-31).
 * Not measured (a test's document): as a wide one.
 */
interface BarAction { label: string; icon: ReactNode; onClick(): void; disabled?: boolean; active?: boolean }

export type BarFit = 'full' | 'compact' | 'narrow' | 'tiny';
export function barFit(width: number): BarFit {
  if (width === 0 || width >= 800) return 'full';
  if (width >= 620) return 'compact';
  return width >= 440 ? 'narrow' : 'tiny';
}

const SubtitleBar: React.FC<Props> = ({
  sessionElapsedMs,
  sourceLanguageCode,
  targetLanguageCode,
  onClearConversation,
  speakerActive,
  participantActive,
  exportMenu,
  surface = 'electron',
  sessionControl,
  holdToTalk,
  onExit,
  status,
  typing,
}) => {
  const { t } = useTranslation();
  // Fork: the typing field, in place of the clock and the pair while it is open.
  const [typingOpen, setTypingOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const typingField = useRef<HTMLInputElement>(null);
  const barElement = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<BarFit>('full');
  useLayoutEffect(() => {
    const element = barElement.current;
    if (!element) return undefined;
    const measure = () => setFit(barFit(element.clientWidth));
    measure();
    return observeSize(element, measure);
  }, []);
  const typingAvailable = typing !== undefined;
  const onTypingOpenChange = typing?.onOpenChange;
  const openTyping = (open: boolean) => {
    setTypingOpen(open);
    onTypingOpenChange?.(open);
  };
  // A run that ends, or a provider that stops taking text, closes it.
  useEffect(() => {
    if (!typingAvailable && typingOpen) openTyping(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typingAvailable]);
  useEffect(() => {
    if (typingOpen) typingField.current?.focus();
  }, [typingOpen]);
  // Ctrl+K (Cmd+K) opens it from anywhere in the window, as it puts the cursor in the main window's field.
  useEffect(() => {
    if (!typingAvailable) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openTyping(true);
        typingField.current?.focus();
        typingField.current?.select();
      }
    };
    const eventWindow = barElement.current?.ownerDocument.defaultView ?? window;
    eventWindow.addEventListener('keydown', onKey);
    return () => eventWindow.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typingAvailable]);
  const sendTyped = () => {
    const text = typed.trim();
    if (!text || !typing) return;
    typing.onSend(text);
    setTyped('');
  };
  const subtitle = useSubtitleSettings();
  const setFontSize = useSetSubtitleFontSize();
  const setCompactMode = useSetSubtitleCompactMode();
  const toggleAlwaysOnTop = useToggleSubtitleAlwaysOnTop();
  const togglePositionLocked = useToggleSubtitlePositionLocked();
  // Fork: click-through, for the takeover's own window while a run is on (`SubtitleView`).
  const setThrough = useSubtitleLookStore((state) => state.setThrough);
  const through = useSubtitleLookStore((state) => state.through) && surface === 'electron' && sessionControl?.isSessionActive === true;
  const near = useSubtitleLookStore((state) => state.near);
  const speakerMode = useSpeakerDisplayMode();
  const participantMode = useParticipantDisplayMode();
  const setSpeakerMode = useSetSpeakerDisplayMode();
  const setParticipantMode = useSetParticipantDisplayMode();
  const fullscreen = useSubtitleFullscreen();
  const setFullscreen = useSetSubtitleFullscreen();
  // Single source for both title + aria-label so they can't drift apart.
  const fullscreenLabel = fullscreen
    ? t('subtitle.bar.exitFullscreen', 'Exit fullscreen')
    : t('subtitle.bar.fullscreen', 'Fullscreen');
  // SubtitleBar only needs the drag (move) handle — the 8 resize handles
  // live on the surface's iframe-filling root so they sit at the iframe
  // edges, not the bar's 36px footprint.
  const { dragHandleProps } = useOverlayDragResize({ surface });

  // Electron: the settings popover lives in its own frameless transparent
  // child window — the 200px bar window cannot contain it, and resizing the
  // bar window for it flashes at the compositor level. The extension overlay
  // has no OS window to open (it's an iframe) and keeps the in-window
  // floating popover below.
  const childWindowHost = surface === 'electron';
  const settingsChild = useChildPopoverToggle();
  const settingsBtnRef = useRef<HTMLButtonElement>(null);

  const [popoverOpen, setPopoverOpen] = useState(false);
  const { refs, floatingStyles, context } = useFloating({
    open: popoverOpen,
    onOpenChange: setPopoverOpen,
    placement: 'bottom-end',
    whileElementsMounted: autoUpdate,
    middleware: [
      offset(8),
      flip(),
      shift({ padding: 8 }),
      // The overlay iframe can be shorter than the popover; clamp so it
      // scrolls internally instead of being cut off at the iframe edge.
      size({
        padding: 8,
        apply({ availableHeight, elements }) {
          Object.assign(elements.floating.style, {
            maxHeight: `${Math.max(0, availableHeight)}px`,
          });
        },
      }),
    ],
  });
  const click = useClick(context);
  const dismiss = useDismiss(context);
  // useRole wires aria-haspopup / aria-expanded / aria-controls on the
  // trigger button and role="dialog" / aria-modal on the floating wrapper.
  const role = useRole(context, { role: 'dialog' });
  const { getReferenceProps, getFloatingProps } = useInteractions([click, dismiss, role]);

  // What gives way on a narrow bar: the same actions, in the bar or in the settings popover.
  const fontDown = { label: t('subtitle.bar.fontDecrease', 'Decrease font size'), icon: <AArrowDown size={14} />, onClick: () => setFontSize(subtitle.fontSize - 2), disabled: subtitle.fontSize <= FONT_SIZE_MIN };
  const fontUp = { label: t('subtitle.bar.fontIncrease', 'Increase font size'), icon: <AArrowUp size={14} />, onClick: () => setFontSize(subtitle.fontSize + 2), disabled: subtitle.fontSize >= FONT_SIZE_MAX };
  // Fork: the two views by what they are — the caption lanes, and the conversation as a list.
  const view = { label: subtitle.compactMode ? t('fork.subtitle.listView', 'List view') : t('fork.subtitle.lanesView', 'Subtitle view'), icon: subtitle.compactMode ? <ChevronsUpDown size={14} /> : <ChevronsDownUp size={14} />, onClick: () => setCompactMode(!subtitle.compactMode) };
  const clear = { label: t('subtitle.bar.clear', 'Clear conversation'), icon: <Trash2 size={14} />, onClick: onClearConversation };
  const wholeScreen = { label: fullscreenLabel, icon: fullscreen ? <Minimize size={14} /> : <Maximize size={14} />, onClick: () => void setFullscreen(!fullscreen), active: fullscreen };
  const inBar = (action: BarAction) => (
    <button
      key={action.label}
      type="button"
      className={`subtitle-bar__btn subtitle-bar__aside${action.active ? ' active' : ''}`}
      onClick={action.onClick}
      disabled={action.disabled}
      title={action.label}
      aria-label={action.label}
    >
      {action.icon}
    </button>
  );
  const folded = fit === 'narrow' || fit === 'tiny';
  const foldedActions = folded ? (
    <div className="subtitle-bar__folded" role="group">
      {([fontDown, fontUp, view, clear, ...(surface === 'electron' ? [wholeScreen] : [])] as BarAction[]).map((action) => (
        <button key={action.label} type="button" className={action.active ? 'active' : undefined} onClick={action.onClick} disabled={action.disabled} title={action.label} aria-label={action.label}>
          {action.icon}
        </button>
      ))}
    </div>
  ) : undefined;

  return (
    <div
      ref={barElement}
      data-fit={fit}
      className={`subtitle-bar ${subtitle.positionLocked ? 'locked' : ''} ${surface === 'electron' ? 'surface-electron' : 'surface-overlay'}${through ? ' subtitle-bar--through' : ''}${through && near ? ' is-near' : ''}${typing && typingOpen ? ' is-typing' : ''}`}
      role="toolbar"
      {...dragHandleProps}
    >
      <div className="subtitle-bar__left">
        {surface === 'extension-overlay' && holdToTalk && (
          <HoldToTalk onPress={holdToTalk.onPress} onRelease={holdToTalk.onRelease} onHeldChange={holdToTalk.onHeldChange} />
        )}
        {surface === 'electron' && sessionControl && (
          <button
            type="button"
            className={`subtitle-bar__session ${sessionControl.isSessionActive ? 'is-stop' : 'is-start'}`}
            onClick={sessionControl.isSessionActive ? sessionControl.onStop : sessionControl.onStart}
            // Stop must always be clickable during a session — written so that
            // invariant is structural (guarded by !isSessionActive) rather than
            // an accident of isInitializing/canStart never both being true
            // while a session is active.
            disabled={
              !sessionControl.isSessionActive &&
              (sessionControl.isInitializing || !sessionControl.canStart)
            }
            title={sessionControl.isSessionActive
              ? t('subtitle.bar.stop', 'Stop session')
              : t('subtitle.bar.start', 'Start session')}
            aria-label={sessionControl.isSessionActive
              ? t('subtitle.bar.stop', 'Stop session')
              : t('subtitle.bar.start', 'Start session')}
          >
            {/* 14px matches every other icon in this bar. */}
            {sessionControl.isInitializing
              ? <Loader size={14} className="spinning" />
              : sessionControl.isSessionActive
                ? <Square size={14} />
                : <Play size={14} />}
          </button>
        )}
        <span className="subtitle-bar__logo">{BRAND}</span>
        <span className="subtitle-bar__quota" />
      </div>

      <div className="subtitle-bar__center">
        {typing && typingOpen ? (
          <input
            ref={typingField}
            type="text"
            className="subtitle-bar__typing"
            value={typed}
            maxLength={1000}
            placeholder={t('fork.subtitle.typePlaceholder', 'What you want to say — Enter translates')}
            aria-label={t('fork.subtitle.type', 'Type to translate (Ctrl+K)')}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); sendTyped(); }
              else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); openTyping(false); }
            }}
          />
        ) : status ?? (
          <>
            <span className="subtitle-bar__timer">{formatElapsed(sessionElapsedMs)}</span>
            <span className="subtitle-bar__lang">
              {sourceLanguageCode} → {targetLanguageCode}
            </span>
            {/* Fork: a video begun in VRChat — asked here, in the strip's own buttons (`VideoPrompt.tsx`). */}
            {surface === 'electron' && <VideoPill />}
          </>
        )}
      </div>

      <div className="subtitle-bar__right">
        {typing && (
          <button
            type="button"
            className={`subtitle-bar__btn${typingOpen ? ' active' : ''}`}
            onClick={() => openTyping(!typingOpen)}
            aria-pressed={typingOpen}
            title={t('fork.subtitle.type', 'Type to translate (Ctrl+K)')}
            aria-label={t('fork.subtitle.type', 'Type to translate (Ctrl+K)')}
          >
            <Keyboard size={14} />
          </button>
        )}
        {speakerActive && (
          <DisplayModeButton scope="speaker" value={speakerMode} onChange={setSpeakerMode} />
        )}
        {participantActive && (
          <DisplayModeButton scope="participant" value={participantMode} onChange={setParticipantMode} />
        )}
        {[fontDown, fontUp, view].map(inBar)}
        {/* In the extension overlay the wire caps entries to the newest
            OVERLAY_ENTRIES (lib/subtitle/wire.ts), so an export here would
            silently omit older messages. The side panel holds the full
            conversation and is the export source of truth — only offer
            export on the Electron surface, where SubtitleTakeover reads the
            live entries directly, uncapped. */}
        {surface === 'electron' && exportMenu && <span className="subtitle-bar__aside"><ExportMenuButton {...exportMenu} popoverHost="child-window" /></span>}
        {inBar(clear)}

        <span className="subtitle-bar__divider" />

        {childWindowHost ? (
          <button
            type="button"
            className={`subtitle-bar__btn ${settingsChild.open ? 'active' : ''}`}
            ref={settingsBtnRef}
            onClick={settingsChild.toggle}
            aria-haspopup="dialog"
            aria-expanded={settingsChild.open}
            data-tour="subtitle-settings"
            title={t('subtitle.bar.settings', 'Subtitle settings')}
            aria-label={t('subtitle.bar.settings', 'Subtitle settings')}
          >
            <Settings size={14} />
          </button>
        ) : (
          <button
            type="button"
            className="subtitle-bar__btn"
            ref={refs.setReference}
            {...getReferenceProps()}
            data-tour="subtitle-settings"
            title={t('subtitle.bar.settings', 'Subtitle settings')}
            aria-label={t('subtitle.bar.settings', 'Subtitle settings')}
          >
            <Settings size={14} />
          </button>
        )}
        {surface === 'electron' && inBar(wholeScreen)}
        {surface === 'electron' && (
          <button
            type="button"
            className={`subtitle-bar__btn ${subtitle.alwaysOnTop ? 'active' : ''}`}
            onClick={toggleAlwaysOnTop}
            title={t('subtitle.bar.alwaysOnTop', 'Always on top')}
            aria-label={t('subtitle.bar.alwaysOnTop', 'Always on top')}
          >
            <Pin size={14} />
          </button>
        )}
        {surface === 'electron' && sessionControl && (
          // The same button turns it on and off, in the same place: while it is on, it is the one thing of the bar
          // that is drawn, and only while the pointer is over the strip. It is there with no run on too, and cannot
          // be pressed: coming and going with a run, it pushed every button to its left aside (the user, 2026-10-06).
          <button
            type="button"
            className={`subtitle-bar__btn subtitle-bar__through${through ? ' active' : ''}`}
            disabled={!sessionControl.isSessionActive}
            onClick={() => setThrough(!through)}
            title={through ? t('fork.subtitle.throughOff', 'Stop click-through') : t('fork.subtitle.through', 'Click-through: the mouse passes through the captions')}
            aria-label={through ? t('fork.subtitle.throughOff', 'Stop click-through') : t('fork.subtitle.through', 'Click-through: the mouse passes through the captions')}
            aria-pressed={through}
          >
            {through ? <Pointer size={14} /> : <PointerOff size={14} />}
          </button>
        )}
        <button
          type="button"
          className={`subtitle-bar__btn ${subtitle.positionLocked ? 'active' : ''}`}
          onClick={togglePositionLocked}
          title={t('subtitle.bar.lock', 'Lock position and size')}
          aria-label={t('subtitle.bar.lock', 'Lock position and size')}
        >
          <Lock size={14} />
        </button>
        {/* Fork: the way back to the main window, drawn as one. A cross at the right end of a bar reads as "close
            the app", and what it did was neither that nor obvious. */}
        <button
          type="button"
          className="subtitle-bar__btn subtitle-bar__btn--back"
          onClick={onExit}
          title={t('fork.subtitle.back', 'Back to the main window')}
          aria-label={t('fork.subtitle.back', 'Back to the main window')}
        >
          <Undo2 size={14} />
        </button>
      </div>

      {childWindowHost ? (
        <ChildWindowPopover
          open={settingsChild.open}
          onClose={settingsChild.onClose}
          anchorEl={settingsBtnRef.current}
          width={320}
          height={400}
        >
          {/* The floating branch gets role="dialog" + a name from useRole;
              the child-window host has to supply the same semantics itself,
              matching the trigger's aria-haspopup="dialog". */}
          <div role="dialog" aria-label={t('subtitle.bar.settings', 'Subtitle settings')}>
            <DisplaySettingsPopover source="subtitle" actions={foldedActions} footer={surface === 'electron' ? <SubtitleCaptureButton /> : undefined} />
          </div>
        </ChildWindowPopover>
      ) : (
        popoverOpen && (
          <FloatingPortal>
            <div
              ref={refs.setFloating}
              className="subtitle-bar__settings-popover"
              style={floatingStyles}
              aria-label={t('subtitle.bar.settings', 'Subtitle settings')}
              {...getFloatingProps()}
            >
              <DisplaySettingsPopover source="subtitle" actions={foldedActions} />
            </div>
          </FloatingPortal>
        )
      )}
    </div>
  );
};

export default SubtitleBar;
