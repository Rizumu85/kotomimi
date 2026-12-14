/**
 * The microphone as the speaker's source (spec: "Capture belongs to the
 * runner"): `ModernAudioRecorder` — 48 kHz capture, RNNoise / GTCRN, 24 kHz
 * chunks — opened on the selected device, following the device and the noise
 * suppression during the run (today's `switchRecordingDevice` and MainPanel's
 * noise-suppression effect). When its device goes away it reopens it, follows
 * the store's next choice, or waits for one (spec 2026-10-04 §2, #593); only
 * `stop()`, or a failure that is not about a device, ends it.
 */
import { SAMPLE_RATE } from '../../contract/adapter';
import { describeCause, reportWarning } from '../../diagnostics/report';
import { ModernAudioRecorder } from '../../modern-audio/ModernAudioRecorder';
import { MicrophoneCaptureError } from '../../modern-audio/microphoneCaptureError';
import type { NoiseSuppressionMode, NoiseSuppressionState } from '../../modern-audio/noiseSuppression';
import type { Source } from '../../session/source';
import { createSourceCore } from './core';
import { createMicGate, levelOf } from './micGate';
import { explainMicFailure, type AppsUsing } from './micFailure';

/** The notices the microphone raises when its device changes under it (#593; spec 2026-10-04 §3). */
export const MIC_LOST_USING_OTHER = 'mic_lost_using_other';
export const MIC_LOST_WAITING = 'mic_lost_waiting';
export const MIC_NOW_USING = 'mic_now_using';
export const NOISE_SUPPRESSION_FALLBACK = 'noise_suppression_fallback';

/**
 * A reopened device whose track ends again sooner than this is not a blip but a
 * device that keeps dropping: it is treated as one that will not open.
 */
const REOPEN_HOLD_MS = 5_000;

/**
 * The microphone was refused — permission revoked, or capture no longer
 * allowed — rather than missing: not about the device, so it ends the source
 * like any other such failure (spec 2026-10-04 §2) instead of marking the
 * device and waiting. With the permission gone the listing loses its labels,
 * so a wait would never end and say nothing.
 */
function refused(error: unknown): boolean {
  if (!(error instanceof MicrophoneCaptureError)) return false;
  const name = (error.cause as { name?: unknown } | null | undefined)?.name;
  // PermissionDeniedError: older Chromium's name for NotAllowedError (as in describeMicrophoneFailure).
  return name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError';
}

export type NoiseSuppression = NoiseSuppressionMode;
/**
 * Fork: how the loudspeakers' sound is kept out of the microphone: not at all (`off`, headphones), or by its loudness,
 * a gate following what the system plays (`gate`, `echoFollow.ts`). The browser's echo cancellation is never asked
 * for: it cancels what the app plays, and the app plays the user's own voice where passthrough is on (2026-11-20).
 */
export type EchoCancellation = 'off' | 'gate';

/** The settings a microphone follows, read live. */
export interface MicSettings {
  /** Recording diagnostics: the actual track on every open, including a device change. */
  trackOpened?(track: MediaStreamTrack, echo: EchoCancellation): void;
  /** The selected device; undefined while none is, and the source waits for one. */
  deviceId(): string | undefined;
  /** The selected device's name, for the notices. */
  deviceLabel(): string | undefined;
  /** Whether the OS still lists the device. */
  isListed(deviceId: string): boolean;
  /** Whether the store has already marked the device unusable (it still selects it until its next sync). */
  isUnusable(deviceId: string): boolean;
  /** The device would not open: the store leaves it out and chooses again (spec 2026-10-04 §2). */
  markUnusable(deviceId: string): void;
  noiseSuppression(): NoiseSuppression;
  /** Runtime status for the settings surface; null when the capture is closed or reconfiguring. */
  noiseSuppressionState?(state: NoiseSuppressionState | null): void;
  echoCancellation(): EchoCancellation;
  muted(): boolean;
  /**
   * Fork: the activation threshold, 0–100, read on every chunk (`micGate.ts`): sound under it is heard as silence.
   * Absent or 0 leaves the decision to the playout verdict alone.
   */
  activation?(): number;
  /** Whether the playout follower hears the user's voice in this chunk. Null leaves the threshold to decide. */
  voiced?(pcm: Int16Array): boolean | null;
  /** Fork: told every chunk's level, 0–100, before the gate — for the meter the threshold is set by. */
  level?(level: number): void;
  /**
   * Fork: told every chunk as the leg hears it, after the gate and the hold: its level, 0–100, and its length in
   * milliseconds. VRChat's typing bubble goes up by it while the user speaks (`src/app/vrchat.ts`).
   */
  heard?(level: number, ms: number): void;
  /**
   * Fork: read on every chunk — true while the microphone is to be heard as silence: the user muted in VRChat
   * (`vrchatHolds`). Silence of the chunk's length, as the gate's, so that a sentence under way ends as at a pause.
   */
  held?(): boolean;
  /** Called when any of them may have changed. */
  subscribe(listener: () => void): () => void;
  /**
   * Windows desktop only: the applications using the device with this label,
   * or null when that cannot be told. Present, a device that will not open at
   * Start says why (spec 2026-10-13 §2).
   */
  appsUsing?: AppsUsing;
}

/** The part of `ModernAudioRecorder` a microphone drives. */
export interface MicRecorder {
  /** Throws a `MicrophoneCaptureError` whose message says what to do. */
  begin(deviceId?: string): Promise<boolean>;
  record(chunk: (data: { mono: Int16Array }) => void): Promise<boolean>;
  /** Ends the recording, keeping the recorder (and its GTCRN worker) alive for reuse on the next `begin()`. */
  end(): Promise<unknown>;
  /** Ends the recording if it is open, then disposes the recorder for good — the GTCRN worker included. */
  quit(): Promise<unknown>;
  setNoiseSuppressionMode(mode: NoiseSuppression): Promise<void>;
  onNoiseSuppressionChange?: ((state: NoiseSuppressionState | null) => void) | null;
  /** Applied at the next `begin()`. */
  setEchoCancellation(mode: EchoCancellation): void;
  getStream(): MediaStream | null;
}

export async function openMic(
  settings: MicSettings,
  signal: AbortSignal,
  createRecorder: () => MicRecorder = () => new ModernAudioRecorder({ sampleRate: SAMPLE_RATE }),
): Promise<Source> {
  const recorder = createRecorder();
  let deviceId = settings.deviceId();
  /** The open device's name, kept from when it opened: a device that went away can no longer be looked up. */
  let label = settings.deviceLabel() ?? deviceId ?? '';
  let mode = settings.noiseSuppression();
  let echo = settings.echoCancellation();
  /** Whether the recorder has begun and not ended: only then is there anything to end. */
  let open = false;
  /** Which `begin` the watched track belongs to: a late `ended` from an earlier stream is ignored. */
  let generation = 0;
  /** The name of a device that went away, until the notice that says where the microphone went next. */
  let lost: string | null = null;
  /** On a fallback, or waiting: the next device the source opens gets a "now using" notice. */
  let displaced = false;
  /** The open that `trackEnded` last reopened, and when it came up: its track ending again soon means the device keeps dropping. */
  let reopened: { generation: number; at: number } | null = null;
  let unwatch = () => {};
  let unsubscribe = () => {};
  let chain: Promise<void> = Promise.resolve();
  let stream: MediaStream | null = null;
  let streamListener: ((stream: MediaStream | null) => void) | undefined;
  let carrying: { source: MediaStream; raw?: MediaStream } | undefined;
  let warnedRaw = false;
  const releaseRaw = () => {
    const raw = carrying?.raw;
    carrying = undefined;
    for (const track of raw?.getTracks() ?? []) track.stop();
  };
  const publishStream = async () => {
    const source = stream;
    if (!streamListener || !source || settings.muted() || settings.held?.()) {
      releaseRaw();
      streamListener?.(null);
      return;
    }
    if (carrying?.source === source) return;
    releaseRaw();
    // getUserMedia cannot be cancelled. Each open belongs to just this stretch
    // of passthrough, even if a mute and unmute return to the same recorder.
    const request = carrying = { source };
    let raw: MediaStream;
    try {
      const id = source.getAudioTracks()[0]?.getSettings().deviceId;
      if (!id) throw new Error('The microphone track has no device id.');
      raw = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: { exact: id },
          echoCancellation: { exact: false },
          noiseSuppression: { exact: false },
          autoGainControl: { exact: false },
        },
      });
    } catch (cause) {
      if (carrying !== request) return;
      if (!warnedRaw) {
        warnedRaw = true;
        reportWarning('Microphone', 'Unprocessed microphone unavailable; using the recording stream for passthrough.', { cause, dedupeKey: 'mic:raw' });
      }
      streamListener(source);
      return;
    }
    if (carrying !== request) {
      for (const track of raw.getTracks()) track.stop();
      return;
    }
    carrying.raw = raw;
    streamListener(raw);
  };

  // Fork: the activation threshold (`micGate.ts`). Between the recorder and the listeners, so that every one of them
  // — the leg's adapter, the meters, the echo monitor — hears the gated microphone; and before
  // `deliver`, so that a mute still drops the chunk whole.
  const gate = createMicGate({
    threshold: () => settings.activation?.() ?? 0,
    voiced: settings.voiced,
    deliver: (pcm) => {
      const out = settings.held?.() ? new Int16Array(pcm.length) : pcm;
      settings.heard?.(levelOf(out), (out.length * 1000) / SAMPLE_RATE);
      core.deliver(out);
    },
    onLevel: (level) => settings.level?.(level),
  });

  const close = async () => {
    unwatch();
    unwatch = () => {};
    if (!open) return;
    open = false;
    stream = null;
    void publishStream();
    // What waited on its lookahead was the old device's: let go with it.
    gate.reset();
    await recorder.end();
  };

  const core = createSourceCore({
    muted: () => settings.muted(),
    release: async () => {
      // `Source.stop` stops capturing before its first `await` (roadmap 1e-1): a
      // `pagehide` never awaits this, and a device switch in flight must not keep
      // the microphone open while it settles. `quit()` below still ends the recorder.
      stream = null;
      void publishStream();
      streamListener = undefined;
      for (const track of recorder.getStream()?.getTracks() ?? []) track.stop();
      unsubscribe();
      recorder.onNoiseSuppressionChange = null;
      settings.noiseSuppressionState?.(null);
      // A switch in flight finishes (or fails) before the recorder is disposed.
      await chain;
      unwatch();
      unwatch = () => {};
      open = false;
      gate.reset();
      // `quit()`, not `end()`: this recorder is not reused after this, so its GTCRN
      // worker (kept alive across `end()` for the device switch above) must go too.
      try {
        await recorder.quit();
      } catch (error) {
        reportWarning('Microphone', `Stopping the microphone failed: ${describeCause(error)}`, { dedupeKey: 'mic:end' });
      }
    },
  });

  let lastNoiseFallback: string | null = null;
  recorder.onNoiseSuppressionChange = (state) => {
    if (core.stopped || core.ended || (state && state.requested !== settings.noiseSuppression())) return;
    settings.noiseSuppressionState?.(state);
    if (!state) return;
    if (state.effective === state.requested) {
      lastNoiseFallback = null;
      return;
    }
    const key = `${state.requested}:${state.effective}`;
    if (lastNoiseFallback === key) return;
    lastNoiseFallback = key;
    core.degrade({
      code: NOISE_SUPPRESSION_FALLBACK,
      message: 'The selected noise suppression is unavailable. A lower level is in use; check the microphone settings.',
      lifetime: 'transient',
    });
  };

  /** Steps run one at a time, in order: a switch, a lost track, a noise-mode or echo-cancellation change. A failure not about a device ends the source. */
  const queue = (step: () => Promise<void>) => {
    chain = chain
      .then(step)
      .catch((error: unknown) => core.end(`The microphone failed: ${describeCause(error)}`));
  };

  /** Opens `deviceId`; `name` is its label, read by the caller while it was the selection — after the await the store may select another. */
  const begin = async (name: string) => {
    if (!(await recorder.begin(deviceId))) throw new Error('The microphone could not be opened. Reload the page and try again.');
    open = true;
    label = name;
    const opened = recorder.getStream();
    if (settings.trackOpened) settings.trackOpened(opened!.getAudioTracks()[0], echo);
    const mine = ++generation;
    unwatch = core.watch(opened, () => queue(() => trackEnded(mine)));
    await recorder.record(({ mono }) => {
      // The lookahead can outlast a mute. Never queue private audio for delivery after it lifts.
      gate.push(settings.muted() || settings.held?.() ? new Int16Array(mono.length) : mono);
    });
    if (!core.stopped && !core.ended) {
      stream = opened;
      void publishStream();
    }
  };

  // A device switch is a passing event: the surfaces hide its notice after a
  // while, the conversation and its export keep it (jiangzhuo, 2026-10-05).
  const notice = (code: string, message: string, params: Record<string, string>, severity: 'warning' | 'info' = 'warning') =>
    core.degrade({ code, message, params, severity, lifetime: 'transient' });

  /** Opens `next` (or waits, for none) and says where the microphone went, when it went there because of a loss. */
  const switchTo = async (next: string | undefined) => {
    // Read now, while the selection is `next`: by the time it has opened, the store may have moved on.
    const name = settings.deviceLabel() ?? next ?? '';
    deviceId = next;
    await close();
    if (core.stopped) return;
    if (next === undefined) {
      if (lost !== null) {
        notice(MIC_LOST_WAITING, `The microphone "${lost}" went away; waiting for one to be connected.`, { lost });
        lost = null;
        displaced = true;
      }
      return;
    }
    try {
      await begin(name);
    } catch (error) {
      if (core.stopped) return;
      // Refused, not missing: rethrown, so `queue` ends the source with it.
      if (refused(error)) throw error;
      // This device will not open: the store leaves it out and selects the
      // next one, which `follow` then opens. The failed one is reported as the
      // device that went away, unless one already did.
      lost ??= name;
      settings.markUnusable(next);
      return;
    }
    if (lost !== null) {
      notice(MIC_LOST_USING_OTHER, `The microphone "${lost}" went away; using "${label}" instead.`, { lost, device: label });
      lost = null;
      displaced = true;
    } else if (displaced) {
      notice(MIC_NOW_USING, `Now using the microphone "${label}".`, { device: label }, 'info');
      displaced = false;
    }
  };

  /** The store's settings changed: follow the noise mode, echo cancellation and the device. */
  const follow = async () => {
    if (core.stopped || core.ended) return;
    const nextMode = settings.noiseSuppression();
    if (nextMode !== mode) {
      mode = nextMode;
      await recorder.setNoiseSuppressionMode(mode);
    }
    // The browser fixes echo cancellation when it opens the device: a change
    // reopens the open one, unless a device switch below opens another anyway.
    const nextEcho = settings.echoCancellation();
    const reopen = open && nextEcho !== echo;
    if (nextEcho !== echo) {
      echo = nextEcho;
      recorder.setEchoCancellation(echo);
    }
    const next = settings.deviceId();
    if (next === deviceId && (open || next === undefined)) {
      if (reopen) await switchTo(next);
      return;
    }
    // The failed device is marked but the store has not moved off it yet: wait for it.
    if (!open && next !== undefined && next === deviceId && settings.isUnusable(next)) return;
    // A move off a device the OS no longer lists is a loss, whether the sync
    // or the track's `ended` got here first.
    if (open && deviceId !== undefined && !settings.isListed(deviceId)) lost ??= label;
    await switchTo(next);
  };

  /** The open device's track ended: reopen it if it is still there, else let the store choose again. */
  const trackEnded = async (which: number) => {
    if (core.stopped || core.ended || which !== generation || !open) return;
    const gone = deviceId as string;
    lost ??= label;
    // The sync handled `devicechange` first and already chose another device.
    if (settings.deviceId() !== gone) {
      await switchTo(settings.deviceId());
      return;
    }
    // The reopen of this very open ended within the hold — a track already
    // ended when watched lands here too, at once: the device keeps dropping.
    // Reopening again would loop (getUserMedia, a new graph, the OS indicator
    // flickering), so it counts as a device that will not open.
    const dropping = reopened !== null && reopened.generation === which && Date.now() - reopened.at < REOPEN_HOLD_MS;
    await close();
    if (core.stopped) return;
    if (dropping) {
      // `lost` stays: the store's next choice, or waiting, gets the notice.
      settings.markUnusable(gone);
      return;
    }
    try {
      // The same device: it keeps the name it opened with.
      await begin(label);
      reopened = { generation, at: Date.now() };
      // A blip: the same device opened again, nothing to tell.
      lost = null;
    } catch (error) {
      if (core.stopped) return;
      if (refused(error)) throw error;
      settings.markUnusable(gone);
    }
  };

  if (deviceId === undefined) {
    await core.stop();
    throw new Error('No microphone is selected. Choose one in Settings and try again.');
  }
  // Recorded now and applied when `begin` builds the graph.
  await recorder.setNoiseSuppressionMode(mode);
  recorder.setEchoCancellation(echo);
  try {
    await begin(label);
  } catch (error) {
    await core.stop();
    // Asked once the recorder has let go, so our own capture is not among those using the device.
    throw settings.appsUsing ? await explainMicFailure(error, label, settings.appsUsing) : error;
  }
  if (signal.aborted) {
    await core.stop();
    throw signal.reason ?? new Error('aborted');
  }

  unsubscribe = settings.subscribe(() => {
    void publishStream();
    queue(follow);
  });
  // Opening can await a denoiser for seconds. Follow choices made before the subscription existed.
  queue(follow);
  core.onEnded(() => { stream = null; void publishStream(); });
  core.onStream = (listener) => {
    if (streamListener) {
      releaseRaw();
      streamListener(null);
    }
    streamListener = listener;
    void publishStream();
    return () => {
      if (streamListener !== listener) return;
      streamListener = undefined;
      releaseRaw();
      listener(null);
    };
  };
  return core;
}
