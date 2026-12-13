/**
 * The app's session (plan 1e-3a): the one composition root every surface
 * reaches — MainPanel, the Electron takeover, the settings lock, the close
 * handshake — without a React tree. Nothing is built at import;
 * `getAppSession()` builds on its first call, and the playback loads on the
 * first `audio()` or leg.
 */
import { createSessionRecording } from './sessionRecording';
import { driveSessionLags, type LagModels, type LagPlanned, type LagStage } from './sessionLags';
import { driveGpuMemoryLog } from './gpuMemoryLog';
import { nativeModelsMB } from '../providers/openai/nativePlans';
import { readModelMemory, readOtherGpuMemory, readProcessorOnly } from '../providers/openai/nativeMemory';
import type { RunShape } from '../lib/session/types';
import { asrApiModelOf, nativeRunModelIds, runSideHearing, type LocalAISettings } from '../providers/openai/localai';
import { nativePicked } from '../providers/openai/localaiNative';
import { heardBy, hearingOf } from '../providers/openai/localaiDevice';
import { getAppAudio, type AppAudio } from '../lib/audio/appAudio';
import { createAppCapture, type AppCapture } from '../lib/audio/appCapture';
import type { Playback } from '../lib/audio/playback';
import { realClock, type Clock } from '../lib/contract/clock';
import { redact } from '../lib/diagnostics/redact';
import { describeCause, reportWarning } from '../lib/diagnostics/report';
import { autoSaveConversation } from '../lib/export/appAutoSave';
import type { AuthContext } from '../lib/provider/types';
import { appReplayAudio, ensureReadyFromStores, persistIfUnchanged, readShapeFromStores, watchCoachingFromStores, watchLegsFromStores, watchPairFromStores, watchSpeechFromStores } from '../lib/session/appShape';
import type { AnalyticsPort, ControlMethod, FramePort } from '../lib/session/ports';
import { createRunner, type Runner } from '../lib/session/runner';
import type { OpenSource } from '../lib/session/source';
import { appSubtitleSession } from '../lib/subtitle/appSession';
import type { SubtitleSession } from '../lib/subtitle/session';
import type { AutoSaveNotifier } from '../lib/transcript/autoSave';
import { panelNoteWriter, usePanelNotesStore } from '../stores/panelNotesStore';
import { heardByFrames, useHeardByStore } from '../stores/heardByStore';
import { translatedByFrames, useTranslatedByStore } from '../stores/translatedByStore';
import { appProjectionSettings } from '../lib/view/appViewSettings';
import { createConversationView, type ConversationViewState, type Readable } from '../lib/view/conversationView';
import { createKaraoke, type KaraokeState } from '../lib/view/karaoke';
import { presentProviders } from '../providers/registry';
import { useProviderStore } from '../stores/providerStore';
import { getEnvironment, isElectron, isWindows } from '../utils/environment';
import { trackBusy } from './busy';
import { createAppPunctuation, type AppPunctuation } from './punctuation';
import { driveReadiness } from './readiness';
import { registerRunPhase } from './runPhase';
import { registerSubtitleFeed } from './subtitleFeed';
import { appStartInputs, createFrameLog, decorateSessionAnalytics, teeFrames, type FrameLog } from './telemetry';

/** What only React can reach, handed in by `useAppSessionBridges`. */
export interface AppBridges {
  auth: AuthContext;
  track: AnalyticsPort['track'];
  /** The account's balance, refetched after a run and after a start the service refused on the wallet; absent where there is none (the preview). */
  refetchQuota?(): Promise<void>;
}

export interface AppSessionOptions {
  /** The preview's stand-in for the legs' capture, given the app's own: the fake source, or the app's wrapped to count what it delivers. Absent: the app's. */
  capture?(app: OpenSource): OpenSource;
  /** Whether a start needs a chosen microphone (1e-3 ruling 5). Absent: it does; the preview's fake source does not. */
  microphoneRequired?(): boolean;
  /** The preview's `&refuse=1`: true, and every start is refused with no shape. */
  refuse?(): boolean;
  /** Also sees every frame the Logs panel does: the preview's page-lifetime seal line. */
  observeFrames?: FramePort;
  /** Tests: the clock every timer reads. Absent: the real one. */
  clock?: Clock;
  /** Tests: each run's session id. Absent: a random UUID. */
  newSessionId?(): string;
  /** Electron's IPC, for the busy flag and the close request; default `window.electron` in Electron, none elsewhere; `null` for none. */
  ipc?: {
    invoke(channel: string, data?: unknown): Promise<unknown>;
    receive?(channel: string, fn: (...args: unknown[]) => void): void;
    removeListener?(channel: string, fn: (...args: unknown[]) => void): void;
  } | null;
}

/** The page's playback with the legs' capture over it. */
export interface LoadedAudio extends AppAudio {
  capture: AppCapture;
}

export interface AppSession {
  readonly speakerQueue: Playback['queues']['speaker'] | undefined;
  readonly runner: Runner;
  readonly view: Readable<ConversationViewState>;
  readonly karaoke: Readable<KaraokeState>;
  readonly subtitle: Readable<SubtitleSession>;
  readonly punctuation: AppPunctuation;
  readonly frames: FrameLog;
  /** The page's playback and capture, loaded on the first call; a failed load is retried on the next. */
  audio(): Promise<LoadedAudio>;
  /**
   * The one start every surface calls (ruling 11): resolves without starting
   * unless `subtitle.get().canStart`, and otherwise forwards to
   * `runner.start(method)`. The runner re-checks at start what it can — the
   * start gate's refusal, the provider's entry, its readiness — and ends a
   * start it refuses with a notice; the microphone rule is the surfaces'
   * alone.
   */
  start(method?: ControlMethod): Promise<void>;
  setBridges(next: Partial<AppBridges>): void;
  /** Wires the page's lifetime into the session: legs on the audio mode, readiness for every kind, and the sign-in's flips (loading finished included), the provider held during a run, a source's end as an `audio_error`, a start the service refused on the wallet as a balance refetch, `pagehide`, the subtitle feed the extension overlay's publisher reads, and Electron's busy flag and close request. Returns the detach. */
  attach(): () => void;
}

// Hoisted so `get()` returns the same object every call — `useSyncExternalStore` requires it.
const IDLE: KaraokeState = { lit: new Map(), replaying: null };

export function createAppSession(options: AppSessionOptions = {}): AppSession {
  const clock = options.clock ?? realClock;
  const bridges: AppBridges = {
    auth: { signedIn: false, getToken: async () => null },
    track: () => {},
  };
  /** Heard when the sign-in or the account flips (F1): the readiness driver forgets managed providers' answers. */
  const signInWatchers = new Set<() => void>();
  const frames = createFrameLog();
  const punctuation = createAppPunctuation({ track: () => bridges.track, onModelCall: () => frames.countModelCall() });

  // Until the playback loads, a clip has nowhere to go; a leg never opens before it.
  let playback: Playback | null = null;
  let openLeg: OpenSource | null = null;
  let loading: Promise<LoadedAudio> | null = null;
  /** One live `attach()` at a time. */
  let attached = false;

  const refetchQuota = () => {
    const refetch = bridges.refetchQuota;
    if (!refetch) return;
    // Not awaited: the ending is bounded, a network call is not.
    void refetch().catch((error: unknown) => reportWarning('AppSession', `Refreshing the account after the session failed: ${describeCause(error)}`, { cause: error, dedupeKey: 'session:refetch' }));
  };

  const recording = createSessionRecording();
  let recordingMetadata: {
    provider?: string;
    languages?: { source: string; target: string };
    stages?: Record<keyof LagModels, { location?: string; model: string | null }>;
  } = {};
  let nativeRun: RunShape | null = null;
  let lagModels: LagModels = { speaker: null, participant: null, translation: null };
  /** Fork: the stages this computer's own models run: the only ones a falling-behind notice can offer a lighter plan for. */
  let lagPlanned: LagPlanned = new Set();
  const runner: Runner = createRunner({
    clock,
    platform: getEnvironment(),
    readShape: () => {
      const shape = options.refuse?.() ? null : readShapeFromStores(bridges.auth);
      nativeRun = shape?.provider.id === 'localai' ? shape : null;
      if (shape) {
        const s = shape.settings as LocalAISettings;
        if (shape.provider.id === 'localai') {
          // Fork: each side as its own hearing reads the settings (`hearingOf`).
          const hearing = (leg: 'speaker' | 'participant') => {
            const one = hearingOf(s, leg);
            return one.asrVia === 'device'
              ? nativePicked(runSideHearing(one, shape.pair, leg), heardBy(one, shape.pair, leg))?.id ?? null
              : one.asrVia === 'api' ? asrApiModelOf(one) : one.asrOther.trim() ? one.asrOtherModel : one.asrModel;
          };
          lagModels = { speaker: hearing('speaker'), participant: hearing('participant'), translation: s.translateAt === 'device' ? s.translateNativeModel
            : s.translateAt === 'api' ? s.translateModel : s.translateOther.trim() ? s.translateOtherModel : s.translateServerModel };
          lagPlanned = new Set<LagStage>([...(['speaker', 'participant'] as const).filter((leg) => hearingOf(s, leg).asrVia === 'device'), ...(s.translateAt === 'device' ? ['translation'] as const : [])]);
        } else {
          const model = typeof s.model === 'string' && s.model ? s.model : shape.provider.id;
          lagModels = { speaker: model, participant: model, translation: model };
          lagPlanned = new Set();
        }
      }
      if (shape) {
        const settings = shape.settings as LocalAISettings;
        recordingMetadata = { provider: shape.provider.id, languages: shape.pair,
          stages: { speaker: { location: shape.provider.id === 'localai' ? hearingOf(settings, 'speaker').asrVia : settings.asrVia, model: lagModels.speaker },
            participant: { location: settings.asrVia, model: lagModels.participant },
            translation: { location: settings.translateAt, model: lagModels.translation } } };
      }
      return shape;
    },
    ensureReady: ensureReadyFromStores,
    persistIfUnchanged,
    replayAudio: appReplayAudio,
    openSource: async (leg, signal) => {
      await audio();
      return openLeg!(leg, signal);
    },
    playback: {
      audio: (leg, ref, pcm) => playback?.audio(leg, ref, pcm),
      held: (held) => playback?.held(held),
      clear: () => playback?.clear(),
      live: (on) => playback?.live(on),
    },
    analytics: decorateSessionAnalytics(() => bridges.track, { frames, startInputs: () => appStartInputs(punctuation.lastReady) }),
    // Fork: what another device says it hears each leg with, and what it translated with — for the settings to show
    // (`heardByStore.ts`, `translatedByStore.ts`).
    frames: teeFrames(teeFrames(frames.port, heardByFrames()), teeFrames(translatedByFrames(), options.observeFrames)),
    punctuate: punctuation.punctuate,
    punctuationReady: () => punctuation.ready(),
    newSessionId: options.newSessionId ?? (() => crypto.randomUUID()),
    onRunEnded: async (legs) => {
      // The results of the auto-save are panel notes (spec 2026-10-05 §5): drawn
      // after the conversation, cleared by Clear and by the next start. The
      // writer is this run's: a save that outlives the runner's bound answers
      // after the next run may have started, and that answer is dropped.
      const notes: AutoSaveNotifier = { note: panelNoteWriter() };
      try {
        // The one auto-save per run (roadmap, plan 1d-3).
        await autoSaveConversation(legs, runner.conversation.info, notes);
      } finally {
        refetchQuota();
      }
    },
  });

  // Fork: what another device heard, and translated with, a run of is forgotten as the next one begins, and once it is over.
  runner.state.subscribe((now, before) => {
    if (now.phase === before.phase) return;
    if (now.phase === 'starting' || now.phase === 'idle') {
      useHeardByStore.getState().clear();
      useTranslatedByStore.getState().clear();
    }
    if (now.phase === 'idle') nativeRun = null;
    if (now.phase !== 'running' || !nativeRun || !isWindows()) return;
    const { settings, pair, legs } = nativeRun;
    const ids = nativeRunModelIds(settings as LocalAISettings, pair, legs);
    if (ids.length === 0) return;
    const leg = legs[0];
    const conversation = runner.conversation.get(leg)!;
    void (async () => {
      const needMB = nativeModelsMB(ids, await readProcessorOnly());
      if (needMB === null || needMB === 0) return;
      const memoryMB = await readModelMemory();
      if (memoryMB === null) return;
      const othersMB = await readOtherGpuMemory();
      if (othersMB === null || needMB + othersMB <= memoryMB) return;
      // The counters can answer after a stop or a new start.
      if (runner.state.getState().phase !== 'running' || runner.conversation.get(leg) !== conversation) return;
      conversation.notice({ severity: 'warning', code: 'native_run_too_big',
        message: 'The models together may not fit in video memory: they may slow down or stop. Smaller ones are in Settings.' });
    })();
  });

  const view = createConversationView(runner.conversation, appProjectionSettings(), clock);
  const subtitle = appSubtitleSession(runner, view, { microphoneRequired: options.microphoneRequired ?? (() => true) });

  // Karaoke over the playback's queues, behind one identity: nothing lit until
  // the playback loads. The root bridges into the real karaoke only while the
  // proxy itself has at least one listener:
  // `createKaraoke` only samples at its interval while *something* is
  // subscribed to it, so an unconditional bridging subscription here would
  // keep it sampling at 10 Hz even with nobody watching the proxy.
  let karaokeReal: Readable<KaraokeState> | null = null;
  let karaokeUnsubscribeReal: (() => void) | null = null;
  const karaokeListeners = new Set<() => void>();
  const notifyKaraoke = () => { for (const listener of [...karaokeListeners]) listener(); };
  const karaoke: Readable<KaraokeState> = {
    get: () => karaokeReal?.get() ?? IDLE,
    subscribe(listener) {
      karaokeListeners.add(listener);
      if (karaokeListeners.size === 1 && karaokeReal && !karaokeUnsubscribeReal) {
        karaokeUnsubscribeReal = karaokeReal.subscribe(notifyKaraoke);
      }
      return () => {
        karaokeListeners.delete(listener);
        if (karaokeListeners.size === 0 && karaokeUnsubscribeReal) {
          karaokeUnsubscribeReal();
          karaokeUnsubscribeReal = null;
        }
      };
    },
  };

  function audio(): Promise<LoadedAudio> {
    loading ??= getAppAudio().then(
      (app) => {
        const capture = createAppCapture(app.playback, getEnvironment(), {
          // The mic strip shows whether the voice is fed into processing
          // (the owner's rule, 2026-09-26): flat under push-to-talk until a
          // turn is held; the participant's strip shows what it captures.
          onPcm: recording.pcm,
          onPlayout: recording.playout,
          onMicTrack: (track, echoCancellation) => recording.track({ kind: 'processed', label: track.label, echoCancellation, settings: track.getSettings() }),
          meterGate: (leg) => leg !== 'speaker' || runner.speakerAudioInUse(),
        });
        playback = app.playback;
        openLeg = options.capture ? options.capture(capture.openSource) : capture.openSource;
        if (!karaokeReal) {
          const real = createKaraoke(app.playback.queues, view, clock);
          karaokeReal = real;
          if (karaokeListeners.size > 0) karaokeUnsubscribeReal = real.subscribe(notifyKaraoke);
          // Notifies the proxy's own listeners (if any — a no-op otherwise):
          // the real karaoke exists now, behind the same identity.
          notifyKaraoke();
        }
        return { ...app, capture };
      },
      (error: unknown) => {
        loading = null;
        throw error;
      },
    );
    return loading;
  }

  return {
    runner, view, karaoke, subtitle, punctuation, frames,
    get speakerQueue() { return playback?.queues.speaker; },
    audio,
    start(method) {
      if (!subtitle.get().canStart) return Promise.resolve();
      return runner.start(method);
    },
    setBridges(next) {
      // Never `Object.assign`: a caller that omits a key (rather than naming
      // it `undefined`) must not erase what an earlier caller set — a
      // second `useAppSessionBridges()` bare of `refetchQuota` would
      // otherwise switch the balance refetch off.
      const signedIn = bridges.auth.signedIn;
      const userId = bridges.auth.userId ?? null;
      const loaded = bridges.auth.loaded !== false;
      for (const key of Object.keys(next) as (keyof AppBridges)[]) {
        const value = next[key];
        if (value !== undefined) (bridges as Record<keyof AppBridges, unknown>)[key] = value;
      }
      // A microtask later: `useAppSessionBridges` calls this while React renders, and a store write there would update other components mid-render.
      if (bridges.auth.signedIn !== signedIn || (bridges.auth.userId ?? null) !== userId || (bridges.auth.loaded !== false) !== loaded) {
        queueMicrotask(() => { for (const watcher of [...signInWatchers]) watcher(); });
      }
    },
    attach() {
      // One live attach at a time: a second one while the
      // first is still live would double the pagehide listener, the
      // readiness driver and the busy tracker. 1e-3b picks the owner; until
      // then this makes a wrong second caller visible instead of silent.
      if (attached) {
        reportWarning('AppSession', 'A second attach() while one is already live did nothing.', { dedupeKey: 'session:attach' });
        return () => {};
      }
      attached = true;
      const offs: Array<() => void> = [
        // The panel's readiness is about the legs a start would open: the audio mode's.
        watchLegsFromStores(),
        // The languages on offer follow whether a start would speak (Stage 2 Volcengine AST2, choice 1).
        watchSpeechFromStores(),
        // Fork: whether the user's own answers are grammar feedback, for what draws them.
        watchCoachingFromStores(),
        // Fork: a language picked while a session runs: the session goes on in it, without a stop.
        watchPairFromStores(() => { const { phase } = runner.state.getState(); if (phase === 'running' || phase === 'starting') void runner.retarget(); }),
        recording.drive({ runner, view, metadata: () => {
          // During checking the conversation still belongs to the previous run.
          const resolved = runner.state.getState().phase === 'starting' ? null : runner.conversation.info;
          const heard = useHeardByStore.getState().byLeg;
          const translated = useTranslatedByStore.getState().byLeg;
          const modelFor = (leg: 'speaker' | 'participant') => heard[leg]
            || (recordingMetadata.provider === 'localai' ? lagModels[leg] : resolved?.models.asrModel)
            || lagModels[leg];
          return { ...recordingMetadata,
            stages: {
              speaker: { ...recordingMetadata.stages?.speaker, model: modelFor('speaker') },
              participant: { ...recordingMetadata.stages?.participant, model: modelFor('participant') },
              translation: { ...recordingMetadata.stages?.translation,
                model: translated.speaker || translated.participant || resolved?.models.translationModel || lagModels.translation },
            }, heardBy: heard, translatedBy: translated };
        } }),
        driveSessionLags({ runner, view, clock, levels: () => audio().then((a) => a.capture.levels, () => null), planned: () => lagPlanned, models: () => ({
          ...lagModels,
          ...useHeardByStore.getState().byLeg,
          translation: lagModels.translation || useTranslatedByStore.getState().byLeg.speaker || useTranslatedByStore.getState().byLeg.participant || null,
        }) }),
        driveGpuMemoryLog({ runner, clock }),
        driveReadiness({
          runner, providers: () => presentProviders(), auth: () => bridges.auth, clock,
          watchSignIn: (fn) => { signInWatchers.add(fn); return () => { signInWatchers.delete(fn); }; },
        }),
      ];
      // The store's own guard on the provider (plan 1e-3b-1 ruling 7).
      const lock = () => useProviderStore.getState().setSelectionLocked(runner.state.getState().phase !== 'idle');
      lock();
      offs.push(runner.state.subscribe(lock), () => useProviderStore.getState().setSelectionLocked(false));
      // The extension overlay's publisher reaches the session through this
      // leaf, for as long as the page is attached: the side panel's surface
      // class cannot import the root (plan 1e-4 ruling 1).
      offs.push(registerSubtitleFeed({
        sources: { entries: { get: () => view.get().entries, subscribe: view.subscribe }, session: subtitle, karaoke },
        clear: () => runner.clear(),
        press: () => runner.press(),
        release: () => runner.release(),
      }));
      // A new run starts a new record: the previous run's panel notes go with the
      // conversation they belonged to (spec 2026-10-05 §5). On every start, a
      // refused one too: the conversation is replaced only once a start gets past
      // its refusals, so the reset below misses those.
      offs.push(runner.state.subscribe((now, before) => {
        if (now.phase === 'starting' && before.phase === 'idle') usePanelNotesStore.getState().clear();
      }));
      // The conversation emptied — Clear from any surface (the subtitle bar's
      // reaches the runner, not MainPanel's handler) — and the notes go with it.
      offs.push(runner.conversation.onReset(() => usePanelNotesStore.getState().clear()));
      // A source that ended the run (a device unplugged, a switch that failed): today's `audio_error` (ruling 10).
      offs.push(runner.state.subscribe((now, before) => {
        if (now.phase !== 'idle' || before.phase === 'idle' || now.lastEnd?.reason !== 'source-ended' || !now.lastEnd.notice) return;
        bridges.track('audio_error', { error_type: 'device_access', error_message: redact(now.lastEnd.notice.message), device_info: now.lastEnd.notice.leg });
      }));
      // A start the service refused on the wallet (a balance spent elsewhere,
      // a wallet frozen since the last fetch): the wallet the gate and the
      // account button read is stale, so fetch it now — as the old app's
      // failed-start teardown did — rather than let every press meet the same
      // refusal until the idle poll. A run that went live refetches in
      // `onRunEnded` instead.
      offs.push(runner.state.subscribe((now, before) => {
        if (now.phase !== 'idle' || before.phase === 'idle' || now.lastEnd?.reason !== 'start-failed') return;
        const code = now.lastEnd.notice?.code;
        if (code === 'insufficient_balance' || code === 'wallet_frozen') refetchQuota();
      }));
      // A reload, the window or side panel closing, a page frozen into the
      // back/forward cache: close every leg and capture now; nothing is saved
      // (spec: "Stopping, and closing the window"; ruling 14).
      const onPageHide = () => runner.abandon();
      window.addEventListener('pagehide', onPageHide);
      offs.push(() => window.removeEventListener('pagehide', onPageHide));
      const ipc = options.ipc === undefined ? (isElectron() ? window.electron : null) : options.ipc;
      if (ipc) {
        offs.push(trackBusy(runner, (busy) => {
          void ipc.invoke('app:session-busy', busy).catch((error: unknown) =>
            reportWarning('AppSession', `Telling the app the session is ${busy ? 'busy' : 'idle'} failed: ${describeCause(error)}`, { cause: error, dedupeKey: 'session:busy' }));
        }));
        if (ipc.receive) {
          // Electron's window close and update install (one channel): end the run,
          // wait out what outlives its bound, then let the close through. Never
          // `abandon()` here — `settled()` no longer waits for an abandoned unwind
          // (roadmap 1e-1). The main process waits the runner's bound + 1 s.
          const onCloseRequested = async () => {
            try {
              await runner.stop('window');
              await runner.settled();
              await recording.settled();
            } finally {
              void ipc.invoke('app:close-ready').catch((error: unknown) =>
                reportWarning('AppSession', `Answering the close request failed: ${describeCause(error)}`, { cause: error, dedupeKey: 'session:close-ready' }));
            }
          };
          ipc.receive('app:close-requested', onCloseRequested);
          offs.push(() => ipc.removeListener?.('app:close-requested', onCloseRequested));
        }
      }
      let detached = false;
      return () => {
        if (detached) return;
        detached = true;
        attached = false;
        for (const off of offs.reverse()) off();
      };
    },
  };
}

let configured: AppSessionOptions = {};
let session: AppSession | null = null;

/** The preview's stand-ins, before the page's session is built. Once built, a later call changes nothing — a hot reload re-runs the preview's module. */
export function configureAppSession(options: AppSessionOptions): void {
  if (session) return;
  configured = options;
}

/** The page's one session, built on the first call. */
export function getAppSession(): AppSession {
  if (!session) {
    session = createAppSession(configured);
    // The building call only: code outside React reads this session's phase from now on (ruling 5).
    registerRunPhase(() => session!.runner.state.getState().phase, (onChange) => { session!.runner.state.subscribe(onChange); });
  }
  return session;
}
