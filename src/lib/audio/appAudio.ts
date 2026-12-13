/**
 * The page's playback — the one module in `src/lib/audio` that reads the
 * stores, as `session/appShape.ts` is for the runner. One graph per page, on
 * a 24 kHz context; its outputs a context on each device on the desktop (`contextSink.ts`) and `<audio>` elements elsewhere; the tap worklet from
 * the platform's URL; the virtual output per platform (Electron's meeting
 * device, the extension's tabs, nothing on the web); the routing settings
 * read live from `audioStore`, `routingStore` and `turnModeStore`.
 */
import { SAMPLE_RATE } from '../contract/adapter';
import { describeCause, reportWarning } from '../diagnostics/report';
import { monitorHeard, participantSpeechHeard } from '../modern-audio/participantSource';
import type { Platform } from '../provider/types';
import type { TurnMode } from '../session/types';
import useAudioStore from '../../stores/audioStore';
import { useRoutingStore } from '../../stores/routingStore';
import { useVRChatStore, vrchatHolds } from '../../stores/vrchatStore';
import { useTurnModeStore } from '../../stores/turnModeStore';
import { getEnvironment } from '../../utils/environment';
import { standingMic } from './capture/standingMic';
import { contextSink } from './contextSink';
import { createAudioGraph, type VirtualOutput } from './graph';
import { createPlayback, type Playback, type PreviewClip, type RoutingSource } from './playback';
import { routesFor, type RoutingSettings } from './routes';
import { sendToTabs, targetTabIdFromSearch, toPcmDataMessage, type TabsApi } from './tabMicrophone';
import { loadTestTone } from './testTone';
import { findVirtualSpeaker } from './virtualSpeaker';

type AudioState = ReturnType<typeof useAudioStore.getState>;

export interface AppAudio {
  playback: Playback;
  /**
   * Plays the bundled test tone on the real device: a fixed route, never into
   * the meeting. A `signal` that aborts before the tone has decoded plays
   * nothing — a stop pressed during the first decode; once playing,
   * `playback.stopPreview()` ends it.
   */
  testTone(signal?: AbortSignal): Promise<void>;
}

export function readRouting(
  audio: Pick<AudioState, 'mode' | 'isMonitorMuted' | 'isRealVoicePassthroughEnabled' | 'realVoicePassthroughVolume' | 'selectedMonitorDevice' | 'audioMonitorDevices' | 'selectedParticipantSource'>,
  switches: Pick<ReturnType<typeof useRoutingStore.getState>, 'meeting' | 'meetingDevice' | 'participantSpeech' | 'speechVolumeMine' | 'speechVolumeTheirs'>,
  platform: Platform,
  turnMode: TurnMode,
): RoutingSettings {
  return {
    meeting: switches.meeting,
    speechVolume: { mine: switches.speechVolumeMine, theirs: switches.speechVolumeTheirs },
    // The monitor is heard in speaker mode, and — fork — beside the other side's sound while that is captured from
    // one application (`monitorHeard`): a whole-system participant capture never hears it.
    monitor: monitorHeard(audio.mode, platform, audio.selectedParticipantSource?.deviceId) && !audio.isMonitorMuted,
    // Other's translation on the real device is recaptured by a whole-system
    // participant capture and translated again as Other — the replay gate's
    // reason (plan 1e-3b-2 ruling 7, completed: `participantSpeechHeard` is
    // the one predicate this, the switch, the run's shape and the replay
    // slot all share). An application capture that falls back to the whole
    // system mid-run is not seen here: a follow-up.
    participantSpeech: switches.participantSpeech && participantSpeechHeard(platform, audio.selectedParticipantSource?.deviceId),
    // 1e-3 ruling 4, today's rule (`isPassthroughActive`): under push-to-translate
    // the original voice is on at full level whenever the key is not held (the
    // route closes while held), whatever the passthrough toggle says. Under
    // push-to-talk it follows the toggle but only while the key is held: 0.41.1
    // ran the recorder only during a hold, and the owner kept that (2026-10-02).
    passthrough: turnMode === 'push-to-translate'
      ? { on: true, ratio: 1, gate: 'idle' }
      : turnMode === 'push-to-talk'
        ? { on: audio.isRealVoicePassthroughEnabled, ratio: audio.realVoicePassthroughVolume, gate: 'held' }
        : { on: audio.isRealVoicePassthroughEnabled, ratio: audio.realVoicePassthroughVolume },
    sinks: {
      real: audio.selectedMonitorDevice?.deviceId,
      virtual: platform === 'electron'
        ? audio.audioMonitorDevices.find((device) => device.deviceId === switches.meetingDevice)?.deviceId
          ?? findVirtualSpeaker(audio.audioMonitorDevices)
        : undefined,
    },
  };
}

export function createAppRouting(platform: Platform): RoutingSource {
  return {
    get() {
      const routing = readRouting(useAudioStore.getState(), useRoutingStore.getState(), platform, useTurnModeStore.getState().turnMode);
      // A muted run releases its stream. Keep the standing microphone from taking over the same route.
      if (platform === 'electron' && vrchatHolds()) routing.passthrough.on = false;
      return routing;
    },
    subscribe(listener) {
      const offAudio = useAudioStore.subscribe(() => listener());
      const offSwitches = useRoutingStore.subscribe(() => listener());
      const offTurnMode = useTurnModeStore.subscribe(() => listener());
      const offHold = platform === 'electron' ? useVRChatStore.subscribe(vrchatHolds, listener) : undefined;
      return () => {
        offAudio();
        offSwitches();
        offTurnMode();
        offHold?.();
      };
    },
  };
}

interface ChromeLike {
  tabs?: Omit<TabsApi, 'lastError'>;
  runtime?: { lastError?: unknown; getURL?(path: string): string };
}

const chromeApi = (): ChromeLike | undefined => (globalThis as unknown as { chrome?: ChromeLike }).chrome;

/** The extension serves worklets from its own origin (its CSP forbids blob: and data: modules); elsewhere Vite resolves the file. */
function tapModuleUrl(platform: Platform): string {
  const getURL = chromeApi()?.runtime?.getURL;
  if (platform === 'extension' && getURL) return getURL('worklets/pcm-tap-processor.js');
  return new URL('./worklets/pcm-tap-processor.js', import.meta.url).href;
}

function virtualOutput(platform: Platform): VirtualOutput {
  if (platform === 'electron') return { kind: 'device' };
  const api = platform === 'extension' ? chromeApi() : undefined;
  const chromeTabs = api?.tabs;
  if (!chromeTabs) return { kind: 'none' };
  const tabs: TabsApi = {
    get: (tabId, callback) => chromeTabs.get(tabId, callback),
    query: (info, callback) => chromeTabs.query(info, callback),
    sendMessage: (tabId, message, callback) => chromeTabs.sendMessage(tabId, message, callback),
    lastError: () => api?.runtime?.lastError,
  };
  const target = targetTabIdFromSearch(window.location.search);
  return {
    kind: 'tabs',
    send(chunk) {
      const message = toPcmDataMessage(chunk, Date.now());
      if (message) sendToTabs(tabs, target, message);
    },
  };
}

async function build(): Promise<AppAudio> {
  const platform = getEnvironment();
  const context = new AudioContext({ sampleRate: SAMPLE_RATE });
  let graph;
  try {
    graph = await createAudioGraph({
      context,
      replaceContext: () => new AudioContext({ sampleRate: SAMPLE_RATE }),
      addTapModule: (ctx) => ctx.audioWorklet.addModule(tapModuleUrl(platform)),
      createTapNode: (ctx, chunk) => new AudioWorkletNode(ctx, 'pcm-tap-processor', { processorOptions: { chunk } }),
      createSink: (stream) => {
        // Fork: on the desktop an output is a context on its device: an element playing the graph's stream starves in stretches.
        if (platform === 'electron') return contextSink(stream);
        const element = new Audio();
        element.srcObject = stream;
        return element;
      },
      virtual: virtualOutput(platform),
    });
  } catch (error) {
    // The worklet module failed to load: nothing else opened this context, so
    // nothing else will close it. Without this, every retry through
    // getAppAudio leaks another one.
    void context.close();
    throw error;
  }
  const playback = createPlayback(graph, createAppRouting(platform));
  // Fork: the user's own voice goes to the virtual microphone outside a session too (`Playback.standing`).
  if (platform === 'electron') {
    playback.standing(standingMic({
      deviceId: () => useAudioStore.getState().selectedInputDevice?.deviceId,
      muted: () => useAudioStore.getState().isMicMuted,
      subscribe: (listener) => useAudioStore.subscribe(() => listener()),
    }));
  }
  let tone: Promise<PreviewClip> | null = null;
  return {
    playback,
    async testTone(signal) {
      // Not on `context`: a rebuild (#246) may have closed it before the first
      // decode, and browsers have differed on decoding on a closed context. An
      // offline context of the same rate decodes to the same samples and is
      // never closed.
      tone ??= loadTestTone(new OfflineAudioContext(1, 1, SAMPLE_RATE)).catch((error: unknown) => {
        tone = null;
        throw error;
      });
      const clip = await tone;
      if (signal?.aborted) return;
      await playback.preview(clip);
    },
  };
}

let appAudio: Promise<AppAudio> | null = null;

/**
 * Fork: builds the page's audio once the user's own voice is set to go to a virtual microphone, so that it goes
 * there before any session (`Playback.standing`). Until then nothing is built before its first use, as ever.
 */
export function keepOwnVoice(platform: Platform = getEnvironment()): () => void {
  if (platform !== 'electron') return () => {};
  const routing = createAppRouting(platform);
  let built = false;
  const look = () => {
    const settings = routing.get();
    if (built || settings.sinks.virtual === undefined || !routesFor(settings, false).some((edge) => edge.from === 'passthrough')) return;
    built = true;
    getAppAudio().catch((error: unknown) => {
      reportWarning('AppAudio', `The audio could not be built for the microphone outside a session: ${describeCause(error)}`, { cause: error, dedupeKey: 'app-audio:standing' });
    });
  };
  const off = routing.subscribe(look);
  look();
  return off;
}

/** The page's one playback, built on first use; a failed build is retried on the next call. */
export function getAppAudio(): Promise<AppAudio> {
  appAudio ??= build().catch((error: unknown) => {
    appAudio = null;
    throw error;
  });
  return appAudio;
}
