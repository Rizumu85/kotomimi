import React, { useState, useRef, useCallback, useEffect, Activity } from 'react';
import MainPanel from '../MainPanel/MainPanel';
import LogsPanel from '../LogsPanel/LogsPanel';
import { Settings as SettingsComponent } from '../Settings';
import TourOverlay from '../Tour/TourOverlay';
import { LessonHint } from '../Lessons/LessonHint';
import SetupWizard from '../SetupWizard/SetupWizard';
import TitleBar from '../TitleBar/TitleBar';
import PanelResizer from './PanelResizer';
import { clampPanelWidth, maxPanelWidth, readPanelWidth, savePanelWidth, PANEL_MIN_WIDTH } from './panelWidth';
import { useCloseLogsWhenDisabled } from './useCloseLogsWhenDisabled';
import { useSignInProviderSwitch } from './useSignInProviderSwitch';
import './MainLayout.scss';
import { useAnalytics } from '../../lib/analytics';
import { useSettingsNavigationTarget, useSubtitleModeActive, useDiagnosticLogs } from '../../stores/settingsStore';
import { isElectron } from '../../utils/environment';
import { useShowSettings, useSetShowSettings, useSetupWizardOpen, useSetSetupWizardOpen } from '../../stores/layoutStore';
import { SubtitleWindow } from '../Subtitle/SubtitleWindow';
import { useSetupLoaded, useSetupComplete } from '../../stores/setupStore';

type PanelName = 'settings' | 'logs' | 'main';

const MainLayout: React.FC = () => {
  const { trackEvent } = useAnalytics();
  const diagnosticLogs = useDiagnosticLogs();
  const settingsNavigationTarget = useSettingsNavigationTarget();
  const setupLoaded = useSetupLoaded();
  const setupComplete = useSetupComplete();
  const setupWizardOpen = useSetupWizardOpen();
  const setSetupWizardOpen = useSetSetupWizardOpen();
  // A sign-in in Basic mode moves the user onto the managed provider — never under either wizard (ruling 4).
  useSignInProviderSwitch(setupWizardOpen || !setupComplete);
  const subtitleActive = useSubtitleModeActive();
  const [showLogs, setShowLogs] = useState(() => {
    return sessionStorage.getItem('panelState.showLogs') === 'true';
  });
  const showSettings = useShowSettings();
  const setShowSettings = useSetShowSettings();
  const [panelWidth, setPanelWidth] = useState(() => clampPanelWidth(readPanelWidth(), window.innerWidth));

  // Track panel view times
  const panelOpenTimeRef = useRef<number | null>(null);
  const currentPanelRef = useRef<PanelName | null>(null);

  // Helper function to track panel view events.
  // useCallback so it can be a dependency of the mode-change effect below
  // without re-arming it on every render.
  const trackPanelView = useCallback((panelName: PanelName | null) => {
    // Track closing of previous panel
    if (currentPanelRef.current && panelOpenTimeRef.current) {
      const viewDuration = Date.now() - panelOpenTimeRef.current;
      trackEvent('panel_viewed', {
        panel_name: currentPanelRef.current,
        view_duration_ms: viewDuration
      });
    }

    // Track opening of new panel
    if (panelName) {
      trackEvent('panel_viewed', {
        panel_name: panelName
      });
      panelOpenTimeRef.current = Date.now();
      currentPanelRef.current = panelName;
    } else {
      // Going back to main panel
      trackEvent('panel_viewed', {
        panel_name: 'main'
      });
      panelOpenTimeRef.current = null;
      currentPanelRef.current = null;
    }
  }, [trackEvent]);

  // Modify toggle functions to ensure only one panel is displayed at a time
  const toggleLogs = () => {
    // If already shown, close it; otherwise open it and close other panels
    if (showLogs) {
      setShowLogs(false);
      sessionStorage.setItem('panelState.showLogs', 'false');
      trackPanelView(null);
    } else {
      setShowLogs(true);
      setShowSettings(false);
      sessionStorage.setItem('panelState.showLogs', 'true');
      trackPanelView('logs');
    }
  };

  const toggleSettings = () => {
    // If already shown, close it; otherwise open it and close other panels
    if (showSettings) {
      setShowSettings(false);
      trackPanelView(null);
    } else {
      setShowSettings(true);
      setShowLogs(false);
      sessionStorage.setItem('panelState.showLogs', 'false');
      trackPanelView('settings');
    }
  };


  // The logs button only exists while diagnostic logs are on (Help), so a
  // panel left open when they are switched off would have nothing to close it
  // with.
  // Closing means all three of these, not just the state: the persisted flag
  // would otherwise reopen the panel next session, and skipping trackPanelView
  // would leave the analytics believing logs were still on screen and charge
  // the next panel's duration to them.
  const closeLogsPanel = useCallback(() => {
    setShowLogs(false);
    sessionStorage.setItem('panelState.showLogs', 'false');
    trackPanelView(null);
  }, [trackPanelView]);

  useCloseLogsWhenDisabled(diagnosticLogs, showLogs, closeLogsPanel);

  // Visibility is derived, not just persisted. showLogs is restored from
  // sessionStorage during the first render, so a panel saved while diagnostic
  // logs were on would flash once after they were switched off, before the
  // effect above could close it.
  const logsVisible = showLogs && diagnosticLogs;

  // Re-clamp the saved/active width when the window shrinks so a wide panel
  // can never strand MainPanel below its minimum.
  useEffect(() => {
    const onResize = () => setPanelWidth((w) => clampPanelWidth(w, window.innerWidth));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const handlePanelResize = useCallback((next: number) => {
    setPanelWidth(clampPanelWidth(next, window.innerWidth));
  }, []);
  const handlePanelResizeCommit = useCallback((next: number) => {
    const clamped = clampPanelWidth(next, window.innerWidth);
    setPanelWidth(clamped);
    savePanelWidth(clamped);
  }, []);

  // Listen for navigation requests from settings context
  useEffect(() => {
    if (settingsNavigationTarget) {
      // Open settings panel when navigation is requested
      setShowSettings(true);
      setShowLogs(false);
      sessionStorage.setItem('panelState.showLogs', 'false');
      trackPanelView('settings');
    }
  }, [settingsNavigationTarget, setShowSettings]);

  // Nothing until setup state is known: a migrated user must never see the
  // wizard flash. Then the wizard in place of the layout on a fresh install.
  if (!setupLoaded) return null;
  if (!setupComplete) return <SetupWizard variant="first-run" />;

  const electronSubtitleWindow = subtitleActive && isElectron();

  return (
    <>
    <TitleBar
        showSettings={showSettings}
        showLogs={logsVisible}
        showLogsButton={diagnosticLogs}
        onToggleSettings={toggleSettings}
        onToggleLogs={toggleLogs}
    />
    <div
      className="main-layout"
    >
      <div className={`main-content ${(logsVisible || showSettings) ? 'with-panel' : 'full-width'}`}>
        <div className="main-panel-container">
          <MainPanel />
        </div>
      </div>
      {(logsVisible || showSettings) && (
        <PanelResizer
          width={panelWidth}
          min={PANEL_MIN_WIDTH}
          max={maxPanelWidth(window.innerWidth)}
          onResize={handlePanelResize}
          onCommit={handlePanelResizeCommit}
        />
      )}
      {/* The panel container stays mounted; each panel lives inside an
          <Activity> boundary so hidden panels keep their state (active tab,
          scroll positions, collapsed sections) while their effects are
          unmounted and their rendering is deprioritized. */}
      <div
        className="settings-panel-container"
        style={{
          width: panelWidth,
          ...((logsVisible || showSettings) ? null : { display: 'none' }),
        }}
      >
        <Activity mode={logsVisible ? 'visible' : 'hidden'}>
          <LogsPanel toggleLogs={toggleLogs} />
        </Activity>
        <Activity mode={showSettings ? 'visible' : 'hidden'}>
          <SettingsComponent
            toggleSettings={toggleSettings}
            highlightSection={settingsNavigationTarget}
          />
        </Activity>
      </div>
    </div>
    {setupWizardOpen && <SetupWizard variant="rerun" onClose={() => setSetupWizardOpen(false)} />}
    <TourOverlay />
    {/* Fork: the app taught a little at a time, in place of the long tour (`src/lib/lessons/lessons.ts`). */}
    <LessonHint />
    {electronSubtitleWindow && <SubtitleWindow />}
    </>
  );
};

export default MainLayout;
