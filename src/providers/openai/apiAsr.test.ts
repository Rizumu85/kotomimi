import { describe, expect, it, vi } from 'vitest';
import { createVirtualClock } from '../../lib/contract/clock';
import { apiLanguage, BUSY_WAIT_MS, createApiAsr, MAX_PENDING_UPLOADS, transcriptionsUrl, UPLOAD_TIMEOUT_MS, wavOf, type VadWorker } from './apiAsr';

const RATE = 24000;
const VAD = { threshold: 0.5, minSilenceDuration: 1.4, minSpeechDuration: 0.4, maxSpeechDuration: 20 };

/** The detector as a recorder: what it was sent, and a way to say what it "heard". */
function fakeVad() {
  const sent: Array<{ type: string; pcm?: Int16Array }> = [];
  const worker: VadWorker & { say(type: string, message?: string): void; terminated: boolean } = {
    onmessage: null,
    onerror: null,
    terminated: false,
    postMessage: (message) => { sent.push(message as { type: string }); },
    terminate: () => { worker.terminated = true; },
    say: (type, message) => worker.onmessage?.({ data: { type, message } }),
  };
  return { worker, sent };
}

/** An API that answers each upload in turn, and keeps what it was sent. */
function fakeApi(...answers: Array<{ status?: number; body: unknown } | Error>) {
  const calls: Array<{ url: string; headers?: Record<string, string>; form: FormData }> = [];
  const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init?.headers as Record<string, string> | undefined, form: init?.body as FormData });
    const next = answers.shift() ?? { body: { text: '' } };
    if (next instanceof Error) throw next;
    return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body), { status: next.status ?? 200 });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls };
}

/** A recognizer over the two, started, with what it reported. */
async function started(api: ReturnType<typeof fakeApi>, options: { key?: string; language?: string; among?: readonly string[]; baseUrl?: string; clock?: ReturnType<typeof createVirtualClock> } = {}) {
  const vad = fakeVad();
  let clock = 1000;
  const asr = createApiAsr({ baseUrl: options.baseUrl ?? 'https://api.example.com/v1/', model: 'whisper-large-v3', key: options.key, fetch: api.fetch, vad: () => vad.worker, now: () => (clock += 250), ...(options.among ? { among: options.among } : {}), ...(options.clock ? { clock: options.clock } : {}) });
  const seen = { results: [] as Array<{ text: string; durationMs: number; recognitionTimeMs: number }>, starts: 0, errors: [] as string[], fatal: [] as string[] };
  asr.onResult = (result) => seen.results.push(result);
  asr.onSpeechStart = () => { seen.starts += 1; };
  asr.onError = (error) => seen.errors.push(error);
  asr.onFatal = (error) => seen.fatal.push(error);
  const ready = asr.init('whisper-large-v3', { vadConfig: VAD, language: options.language ?? 'ja' });
  vad.worker.say('ready');
  await ready;
  return { asr, vad, seen };
}

const seconds = (s: number, value = 1) => new Int16Array(Math.round(s * RATE)).fill(value);
const settled = () => new Promise((r) => setTimeout(r, 0));

describe('the pieces of a transcription request', () => {
  it('goes to the base URL\'s own transcriptions path, however the base was typed', () => {
    expect(transcriptionsUrl('https://api.groq.com/openai/v1')).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    expect(transcriptionsUrl(' http://192.168.1.10:8080/v1/ ')).toBe('http://192.168.1.10:8080/v1/audio/transcriptions');
  });

  it("goes to a path of the service's own where it has a recognizer of its own", () => {
    expect(transcriptionsUrl('https://api.deepseek.com/v1/')).toBe('https://api.deepseek.com/v1/tools/asr');
  });

  it('names the language by its two letters, and not at all when it is to be detected', () => {
    expect(apiLanguage('ja')).toBe('ja');
    expect(apiLanguage('zh-CN')).toBe('zh');
    expect(apiLanguage('auto')).toBeUndefined();
    expect(apiLanguage('')).toBeUndefined();
  });

  it('is a WAV file: 16-bit mono at the rate it was heard', () => {
    const wav = wavOf(Int16Array.from([1, -2, 3]), RATE);
    const view = new DataView(wav.buffer);
    expect(String.fromCharCode(...wav.slice(0, 4), ...wav.slice(8, 12))).toBe('RIFFWAVE');
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(RATE);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(6);
    expect([view.getInt16(44, true), view.getInt16(46, true), view.getInt16(48, true)]).toEqual([1, -2, 3]);
  });
});

describe('a recognizer that is an API', () => {
  it.each(['ja', 'ja-JP'])('keeps the detected language %s returned with an ambiguous transcript', async (language) => {
    const api = fakeApi({ body: { text: '世界', language } });
    const { asr, vad, seen } = await started(api, { language: 'auto' });
    vad.worker.say('speech_start');
    asr.feedAudio(seconds(1), RATE);
    vad.worker.say('speech_end');
    await settled();
    await settled();
    expect(seen.results).toEqual([expect.objectContaining({ text: '世界', language })]);
    asr.dispose();
  });

  it.each([
    { requested: 'ja', returned: 'ja' },
    { requested: 'auto', returned: 'auto' },
    { requested: 'auto', returned: { code: 'ja' } },
  ])('does not treat an echoed request or an invalid language as detection: %j', async ({ requested, returned }) => {
    const api = fakeApi({ body: { text: '世界', language: returned } });
    const { asr, vad, seen } = await started(api, { language: requested });
    vad.worker.say('speech_start');
    asr.feedAudio(seconds(1), RATE);
    vad.worker.say('speech_end');
    await settled();
    await settled();
    expect(seen.results).toHaveLength(1);
    expect(seen.results[0]).not.toHaveProperty('language');
    asr.dispose();
  });

  it('starts the detector with this computer\'s own settings, and feeds it everything it hears', async () => {
    const { asr, vad } = await started(fakeApi());
    expect(vad.sent[0]).toMatchObject({ type: 'init', vadConfig: VAD });
    asr.feedAudio(seconds(0.1), RATE);
    expect(vad.sent[1]).toMatchObject({ type: 'audio', sampleRate: RATE });
    expect(vad.sent[1].pcm).toHaveLength(2400);
  });

  it('uploads a stretch of speech when it ends — with the moments before it — and reports its text', async () => {
    const api = fakeApi({ body: { text: ' こんにちは。 ' } });
    const { asr, vad, seen } = await started(api, { key: 'k-1' });
    // Two seconds of quiet, of which only the last moments are kept; then speech.
    asr.feedAudio(seconds(1), RATE);
    asr.feedAudio(seconds(1), RATE);
    asr.feedAudio(seconds(0.5, 7), RATE);
    vad.worker.say('speech_start');
    expect(seen.starts).toBe(1);
    asr.feedAudio(seconds(2, 9), RATE);
    asr.feedAudio(seconds(1.4, 0), RATE);
    vad.worker.say('speech_end');
    await settled();
    await settled();
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0].url).toBe('https://api.example.com/v1/audio/transcriptions');
    expect(api.calls[0].headers).toEqual({ Authorization: 'Bearer k-1' });
    const { form } = api.calls[0];
    expect(form.get('model')).toBe('whisper-large-v3');
    expect(form.get('language')).toBe('ja');
    expect(form.get('response_format')).toBe('json');
    // 0.5 s before + 1 s kept of the quiet (the chunk that holds the last 0.8 s) + 2 s spoken + 0.3 s of the silence that ended it.
    const file = form.get('file') as File;
    expect(file.size).toBe(44 + Math.round((1 + 0.5 + 2 + 0.3) * RATE) * 2);
    expect(seen.results).toEqual([{ text: 'こんにちは。', durationMs: 3800, recognitionTimeMs: 250 }]);
  });

  it('sends no key to a server that takes none, and names no language when it is to be detected', async () => {
    const api = fakeApi({ body: { text: 'hello' } });
    const { asr, vad } = await started(api, { language: 'auto' });
    vad.worker.say('speech_start');
    asr.feedAudio(seconds(1), RATE);
    vad.worker.say('speech_end');
    await settled();
    await settled();
    expect(api.calls[0].headers).toEqual({ Authorization: 'Bearer no-key' });
    expect(api.calls[0].form.get('language')).toBeNull();
  });

  it('keeps the texts in the order they were spoken, and uploads nothing for a sound too short to be speech', async () => {
    const api = fakeApi({ body: { text: 'one' } }, { body: { text: 'two' } });
    const { asr, vad, seen } = await started(api);
    for (const _ of [1, 2]) {
      vad.worker.say('speech_start');
      asr.feedAudio(seconds(1), RATE);
      vad.worker.say('speech_end');
    }
    vad.worker.say('speech_start');
    asr.feedAudio(seconds(0.1), RATE);
    vad.worker.say('speech_cancel');
    await settled();
    await settled();
    await settled();
    expect(seen.results.map((r) => r.text)).toEqual(['one', 'two']);
    expect(api.calls).toHaveLength(2);
  });

  it('reports one failed stretch and goes on: the API\'s own words for a refusal, and an unreachable server', async () => {
    const api = fakeApi({ status: 401, body: '{"error":{"message":"Invalid API Key"}}' }, new Error('getaddrinfo ENOTFOUND'), { body: { text: 'after' } });
    const { asr, vad, seen } = await started(api);
    for (const _ of [1, 2, 3]) {
      vad.worker.say('speech_start');
      asr.feedAudio(seconds(1), RATE);
      vad.worker.say('speech_end');
    }
    for (const _ of [1, 2, 3, 4]) await settled();
    expect(seen.errors[0]).toContain('HTTP 401');
    expect(seen.errors[0]).toContain('Invalid API Key');
    expect(seen.errors[1]).toContain('could not be reached');
    expect(seen.results.map((r) => r.text)).toEqual(['after']);
    expect(seen.fatal).toEqual([]);
  });

  it('writes nothing for a stretch the API hears nothing in', async () => {
    const api = fakeApi({ body: { text: '  ' } });
    const { asr, vad, seen } = await started(api);
    vad.worker.say('speech_start');
    asr.feedAudio(seconds(1), RATE);
    vad.worker.say('speech_end');
    await settled();
    await settled();
    expect(seen.results).toEqual([]);
    expect(seen.errors).toEqual([]);
  });

  it('ends a stretch on a flush, and stops everything when disposed', async () => {
    const api = fakeApi({ body: { text: 'late' } });
    const { asr, vad, seen } = await started(api);
    asr.flush();
    expect(vad.sent[vad.sent.length - 1]).toEqual({ type: 'flush' });
    vad.worker.say('speech_start');
    asr.feedAudio(seconds(1), RATE);
    asr.dispose();
    expect(vad.worker.terminated).toBe(true);
    vad.worker.say('speech_end');
    await settled();
    expect(api.calls).toEqual([]);
    expect(seen.results).toEqual([]);
  });

  it('fails to start when the detector cannot, and says the session is over when it dies later', async () => {
    const vad = fakeVad();
    const asr = createApiAsr({ baseUrl: 'http://x/v1', model: 'm', fetch: fakeApi().fetch, vad: () => vad.worker });
    const starting = asr.init('m', { vadConfig: VAD, language: 'ja' });
    vad.worker.say('error', 'no model');
    await expect(starting).rejects.toThrow('no model');

    const { vad: live, seen } = await started(fakeApi());
    live.worker.onerror?.({ message: 'worker crashed' });
    expect(seen.fatal).toEqual(['worker crashed']);
  });

  it('gives up on an upload that never answers, says so, and sends the next stretch', async () => {
    // The first upload hangs (a server stuck loading a model, a computer gone to sleep); the second is answered.
    const calls: Array<{ signal?: AbortSignal | null; form?: FormData }> = [];
    const fetch = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ signal: init?.signal, form: init?.body as FormData });
      if (calls.length > 1) return Promise.resolve(new Response(JSON.stringify({ text: 'second' }), { status: 200 }));
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    });
    const clock = createVirtualClock();
    const vad = fakeVad();
    const asr = createApiAsr({ baseUrl: 'http://x/v1', model: 'm', fetch: fetch as unknown as typeof globalThis.fetch, vad: () => vad.worker, clock });
    const errors: string[] = [];
    const results: string[] = [];
    asr.onError = (error) => errors.push(error);
    asr.onResult = (result) => results.push(result.text);
    const ready = asr.init('m', { vadConfig: VAD, language: 'ja' });
    vad.worker.say('ready');
    await ready;
    for (let i = 0; i < 2; i += 1) {
      vad.worker.say('speech_start');
      asr.feedAudio(seconds(1), RATE);
      vad.worker.say('speech_end');
    }
    await settled();
    expect(calls).toHaveLength(1);
    clock.advance(UPLOAD_TIMEOUT_MS);
    await settled();
    await settled();
    expect(errors).toEqual([`The speech recognition API did not answer within ${UPLOAD_TIMEOUT_MS / 1000} s.`]);
    expect(calls).toHaveLength(2);
    expect(results).toEqual(['second']);
    // Nothing is left armed once the answers are in.
    expect(clock.pending()).toBe(0);
  });

  it('merges stretches waiting behind a stalled upload without losing speech', async () => {
    const calls: Array<{ signal?: AbortSignal | null; form?: FormData }> = [];
    const fetch = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ signal: init?.signal, form: init?.body as FormData });
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    });
    const clock = createVirtualClock();
    const vad = fakeVad();
    const asr = createApiAsr({ baseUrl: 'http://x/v1', model: 'm', fetch: fetch as unknown as typeof globalThis.fetch, vad: () => vad.worker, clock });
    const errors: string[] = [];
    asr.onError = (error) => errors.push(error);
    const ready = asr.init('m', { vadConfig: VAD, language: 'ja' });
    vad.worker.say('ready');
    await ready;
    for (let i = 0; i < MAX_PENDING_UPLOADS + 2; i += 1) {
      vad.worker.say('speech_start');
      asr.feedAudio(seconds(1), RATE);
      vad.worker.say('speech_end');
    }
    await settled();
    expect(calls).toHaveLength(1);
    expect(errors).toEqual([]);
    clock.advance(UPLOAD_TIMEOUT_MS);
    await settled();
    expect(calls).toHaveLength(2);
    expect(calls[1].form).toBeInstanceOf(FormData);
    const file = calls[1].form!.get('file') as File;
    expect(file.size).toBe(44 + Math.round((5 * 0.2 + 4 * 0.3) * RATE) * 2);
  });
});

describe('the quick pace (a video playing in VRChat)', () => {
  it('sends a stretch that goes on in pieces as it grows past its length, and as usual again at the usual pace', async () => {
    const api = fakeApi({ body: { text: 'いち' } }, { body: { text: 'に' } }, { body: { text: 'さん' } });
    const { asr, vad } = await started(api);
    asr.pace?.('quick');
    vad.worker.say('speech_start');
    for (let i = 0; i < 13; i++) asr.feedAudio(seconds(1, 5), RATE);
    await settled();
    await settled();
    // Two pieces of six seconds, the speaker still talking.
    expect(api.calls).toHaveLength(2);
    asr.pace?.('normal');
    for (let i = 0; i < 8; i++) asr.feedAudio(seconds(1, 5), RATE);
    await settled();
    expect(api.calls).toHaveLength(2);
    vad.worker.say('speech_end');
    await settled();
    await settled();
    expect(api.calls).toHaveLength(3);
  });
});

describe('the quick pace, of what is sent', () => {
  it('sends a piece cut while the speaker talks on whole: no pause at its end to trim', async () => {
    const api = fakeApi({ body: { text: 'いち' } });
    const { asr, vad } = await started(api);
    asr.pace?.('quick');
    vad.worker.say('speech_start');
    for (let i = 0; i < 6; i++) asr.feedAudio(seconds(1, 5), RATE);
    await settled();
    await settled();
    expect(api.calls).toHaveLength(1);
    const file = api.calls[0].form.get('file') as File;
    expect(file.size).toBe(44 + 6 * RATE * 2);
  });
});

describe('a stretch the detector cut at its longest', () => {
  it('is sent whole: the speaker is still talking, and no pause ends it', async () => {
    const api = fakeApi({ body: { text: 'いち' } }, { body: { text: 'に' } });
    const { asr, vad } = await started(api);
    vad.worker.say('speech_start');
    for (let i = 0; i < 4; i++) asr.feedAudio(seconds(1, 5), RATE);
    vad.worker.onmessage?.({ data: { type: 'speech_end', forced: true } });
    await settled();
    await settled();
    expect((api.calls[0].form.get('file') as File).size).toBe(44 + 4 * RATE * 2);
    // One that ends in a pause still loses the pause: all of it but 0.3 s.
    vad.worker.say('speech_start');
    for (let i = 0; i < 4; i++) asr.feedAudio(seconds(1, 5), RATE);
    vad.worker.say('speech_end');
    await settled();
    await settled();
    expect((api.calls[1].form.get('file') as File).size).toBe(44 + Math.round((4 - 1.1) * RATE) * 2);
  });
});

describe('a service too busy to answer', () => {
  const said = async (api: ReturnType<typeof fakeApi>) => {
    const clock = createVirtualClock();
    const all = await started(api, { clock });
    all.vad.worker.say('speech_start');
    all.asr.feedAudio(seconds(1), RATE);
    all.vad.worker.say('speech_end');
    await settled();
    return { ...all, clock };
  };

  it('is asked once more after a moment, and that answer is the result', async () => {
    const api = fakeApi({ status: 503, body: 'busy' }, { body: { text: 'こんにちは' } });
    const { seen, clock } = await said(api);
    expect(api.calls).toHaveLength(1);
    clock.advance(BUSY_WAIT_MS);
    await settled();
    await settled();
    expect(api.calls).toHaveLength(2);
    expect(seen.results.map((r) => r.text)).toEqual(['こんにちは']);
    expect(seen.errors).toEqual([]);
  });

  it('is reported when it is busy the second time too', async () => {
    const api = fakeApi({ status: 429, body: 'too many' }, { status: 429, body: 'too many' });
    const { seen, clock } = await said(api);
    clock.advance(BUSY_WAIT_MS);
    await settled();
    await settled();
    expect(api.calls).toHaveLength(2);
    expect(seen.errors).toEqual(['The speech recognition API answered HTTP 429: too many']);
  });
});

describe('a service with a recognizer of its own (DeepSeek)', () => {
  const said = async (api: ReturnType<typeof fakeApi>, among?: readonly string[]) => {
    const all = await started(api, { baseUrl: 'https://api.deepseek.com/v1', key: 'sk-1', language: 'ja', ...(among ? { among } : {}) });
    all.vad.worker.say('speech_start');
    all.asr.feedAudio(seconds(1), RATE);
    all.vad.worker.say('speech_end');
    await settled();
    await settled();
    return all;
  };

  it('is sent the file and nothing else, at its own path, and its text is the result', async () => {
    const api = fakeApi({ body: { request_id: 'r-1', text: 'こんにちは', duration_ms: 1000 } });
    const { seen } = await said(api);
    expect(api.calls[0].url).toBe('https://api.deepseek.com/v1/tools/asr');
    expect(api.calls[0].headers).toEqual({ Authorization: 'Bearer sk-1' });
    expect([...api.calls[0].form.keys()]).toEqual(['file']);
    expect(seen.results.map((r) => r.text)).toEqual(['こんにちは']);
  });

  it("is not asked again for a stretch written outside the speaker's languages — it can be told no other — and that is handed over as a mishearing", async () => {
    const api = fakeApi({ body: { text: 'बारी, आगे' } });
    const { seen } = await said(api, ['zh', 'ko']);
    expect(api.calls).toHaveLength(1);
    expect(seen.results).toEqual([expect.objectContaining({ text: 'बारी, आगे', misheard: true })]);
    expect(seen.errors).toEqual([]);
  });

  it('writes a stretch in a language of theirs as it is', async () => {
    const api = fakeApi({ body: { text: '우리 아가씨.' } });
    const { seen } = await said(api, ['zh', 'ko']);
    expect(seen.results.map((r) => r.text)).toEqual(['우리 아가씨.']);
  });
});

describe("a stretch the API names outside the speaker's languages", () => {
  const said = async (api: ReturnType<typeof fakeApi>) => {
    const all = await started(api, { language: 'auto', among: ['zh', 'ko'] });
    all.vad.worker.say('speech_start');
    all.asr.feedAudio(seconds(1), RATE);
    all.vad.worker.say('speech_end');
    await settled();
    await settled();
    return all;
  };

  it('is sent again, told the other language, and that reading is the result', async () => {
    const api = fakeApi({ body: { text: '売りががし。', language: 'ja' } }, { body: { text: '우리 아가씨.', language: 'ko' } });
    const { seen } = await said(api);
    expect(api.calls.map((call) => call.form.get('language'))).toEqual([null, 'ko']);
    expect(seen.results).toEqual([expect.objectContaining({ text: '우리 아가씨.' })]);
    expect(seen.results[0]).not.toHaveProperty('language');
  });

  it('is handed over as it was first read, said to be a mishearing, where the second reading is outside them too', async () => {
    const api = fakeApi({ body: { text: 'badan agak', language: 'id' } }, { body: { text: 'बारी, आगे', language: 'ko' } });
    const { seen } = await said(api);
    expect(api.calls).toHaveLength(2);
    expect(seen.results).toEqual([expect.objectContaining({ text: 'badan agak', language: 'id', misheard: true })]);
    expect(seen.errors).toEqual([]);
  });

  it('is left as it is where it is named among them', async () => {
    const api = fakeApi({ body: { text: '我要发财。', language: 'zh' } });
    const { seen } = await said(api);
    expect(api.calls).toHaveLength(1);
    expect(seen.results).toEqual([expect.objectContaining({ text: '我要发财。', language: 'zh' })]);
  });
});
