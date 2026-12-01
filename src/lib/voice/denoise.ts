/**
 * Fork: a recording of the user's voice with the noise of their microphone taken out — a hum, a hiss — for a
 * microphone that is noisy when opened plain (`recordClip.ts`). RNNoise, the noise suppression the session's
 * microphone has (`ModernAudioRecorder`, the standard level), run over the whole recording at once: in an
 * OfflineAudioContext at RNNoise's own 48 kHz, so the voice keeps its high sounds, and back to `CLIP_RATE`.
 */
import { CLIP_RATE } from './clip';
import { float32ToInt16 } from '../../utils/audio-conversion';

/** RNNoise's rate. */
const RATE = 48000;
/**
 * How far behind its input the worklet's output is: a frame of 480 is cleaned once it has all come in, and given back
 * from a ring 512 samples behind. Measured in Chromium, the same wherever the recording begins.
 */
export const RNNOISE_DELAY = 992;
/** Silence after the recording, so the worklet gives back the last of it. */
const TAIL = RNNOISE_DELAY + 1024;
/**
 * The worklet builds RNNoise when it is made, apart from the render: the render is held this long (ms) before the
 * recording begins, and longer when that was not enough.
 */
const WAITS = [50, 300, 1500];

export interface Rnnoise {
  /** RNNoise's WebAssembly, as `loadRnnoise` gives it. */
  wasmBinary: ArrayBuffer;
  /** The worklet's module. */
  workletUrl: string;
  /** Its node (`RnnoiseWorkletNode`). */
  Node: new (context: BaseAudioContext, options: { wasmBinary: ArrayBuffer; maxChannels: number }) => AudioNode;
}

/** `pcm`, a recording at `CLIP_RATE`, with its noise taken out. Rejects where RNNoise does not run. */
export async function denoiseWith(rnnoise: Rnnoise, pcm: Int16Array): Promise<Int16Array> {
  if (pcm.length === 0) return pcm;
  for (const wait of WAITS) {
    const out = await pass(rnnoise, pcm, wait);
    if (out) return resampled(out, pcm.length);
  }
  throw new Error('Noise suppression did not start.');
}

/** One render through RNNoise at 48 kHz, the recording's length; null where RNNoise was not running when it began. */
async function pass({ wasmBinary, workletUrl, Node }: Rnnoise, pcm: Int16Array, wait: number): Promise<Float32Array | null> {
  const up = Math.ceil((pcm.length * RATE) / CLIP_RATE);
  const lead = 128 * 4;
  const context = new OfflineAudioContext(1, lead + up + TAIL, RATE);
  await context.audioWorklet.addModule(workletUrl);
  // The silence after it is part of the source: a source that has ended is no input, and the worklet stops with it.
  const input = context.createBuffer(1, pcm.length + Math.ceil((TAIL * CLIP_RATE) / RATE), CLIP_RATE);
  const samples = input.getChannelData(0);
  for (let i = 0; i < pcm.length; i += 1) samples[i] = pcm[i] / 32768;
  const source = context.createBufferSource();
  source.buffer = input;
  const node = new Node(context, { wasmBinary: structuredClone(wasmBinary), maxChannels: 1 });
  source.connect(node).connect(context.destination);
  source.start(lead / RATE);
  void context.suspend(128 / RATE).then(() => { window.setTimeout(() => { void context.resume(); }, wait); });
  const rendered = (await context.startRendering()).getChannelData(0);
  const from = lead + RNNOISE_DELAY;
  const out = rendered.subarray(from, from + up);
  // Until RNNoise runs the worklet gives back nothing at all: a recording begins with some sound, so its first frames
  // come back as something, unless it began without RNNoise.
  const firstIn = pcm.findIndex((sample) => sample !== 0);
  if (firstIn < 0) return out;
  const by = Math.ceil((firstIn * RATE) / CLIP_RATE) + 480 * 2;
  return out.subarray(0, Math.min(by, out.length)).some((sample) => sample !== 0) ? out : null;
}

/** Back to `CLIP_RATE`, `length` samples. */
async function resampled(at48: Float32Array, length: number): Promise<Int16Array> {
  const context = new OfflineAudioContext(1, length, CLIP_RATE);
  const buffer = context.createBuffer(1, at48.length, RATE);
  buffer.copyToChannel(at48 as Float32Array<ArrayBuffer>, 0);
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  source.start();
  return float32ToInt16((await context.startRendering()).getChannelData(0));
}
