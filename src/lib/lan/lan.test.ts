import { describe, expect, it, vi } from 'vitest';
import { createVirtualClock } from '../contract/clock';
import { pcmToBase64 } from '../contract/pcm64';
import { createLanHost, type LanBridge, type LanModels } from './host';
import { baseLanguage, capabilityList, firewallAnswer, LAN_OWNER, LAN_PIPELINE, modelList, type SharedModel } from './protocol';
import { LanTranscriber, vadFrom, type RecognitionModel, type Recognizer } from './transcriber';
import { COACH_IDLE_MS, LanCoach } from './coach';
import { LanTranslator, type Translator } from './translator';

const SHARED: SharedModel[] = [
  { id: 'sensevoice-int8', kind: 'asr', languages: ['zh', 'en', 'ja', 'ko', 'yue'] },
  { id: 'bing-translator', kind: 'translate', languages: [] },
];

/** A recognizer the test drives by hand. */
function fakeRecognizer() {
  let settle: { resolve(): void; reject(error: unknown): void } | null = null;
  const fake = {
    onPartialResult: null as Recognizer['onPartialResult'],
    onResult: null as Recognizer['onResult'],
    onSpeechStart: null as Recognizer['onSpeechStart'],
    onError: null as Recognizer['onError'],
    onFatal: null as Recognizer['onFatal'],
    inits: [] as Array<{ modelId: string; options: unknown }>,
    fed: [] as number[],
    flushes: 0,
    disposes: 0,
    init(modelId: string, options: unknown) {
      fake.inits.push({ modelId, options });
      return new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
    },
    feedAudio(samples: Int16Array) { fake.fed.push(samples.length); },
    flush() { fake.flushes += 1; },
    dispose() { fake.disposes += 1; },
    paces: [] as string[],
    pace(pace: string) { fake.paces.push(pace); },
    async loaded() { settle?.resolve(); await Promise.resolve(); await Promise.resolve(); },
    async broken(message: string) { settle?.reject(new Error(message)); await Promise.resolve(); await Promise.resolve(); },
  };
  return fake;
}

function socket(dialled = LAN_PIPELINE, resolve: (language: string, wanted: string, also?: string, third?: string) => { modelId: string; streaming: boolean; also?: string; third?: string } | null = () => ({ modelId: 'sensevoice-int8', streaming: false }), refusal?: (language: string, wanted: string) => 'busy' | null) {
  const sent: Array<Record<string, unknown>> = [];
  const closed: Array<{ code: number; reason: string }> = [];
  const engines: Array<ReturnType<typeof fakeRecognizer>> = [];
  const models: RecognitionModel[] = [];
  const clock = createVirtualClock(0);
  const asked: Array<[string, string]> = [];
  const t = new LanTranscriber({
    recognizer: (model) => { const e = fakeRecognizer(); engines.push(e); models.push(model); return e; },
    resolve: (language, wanted, also, third) => { asked.push([language, wanted]); return third ? resolve(language, wanted, also, third) : resolve(language, wanted, also); },
    ...(refusal ? { refusal } : {}),
    send: (event) => sent.push(event),
    close: (code, reason) => closed.push({ code, reason }),
    clock,
  }, 'sess_1', dialled);
  const say = (event: Record<string, unknown>) => t.receive(JSON.stringify(event));
  const update = (language: string | undefined, extra: Record<string, unknown> = {}) => say({ type: 'session.update', session: { type: 'transcription', audio: { input: { transcription: { ...(language ? { language } : {}), ...extra }, turn_detection: { type: 'semantic_vad', eagerness: 'high' } } } } });
  const types = () => sent.map((e) => e.type);
  return { t, sent, closed, engines, models, clock, asked, say, update, types, engine: () => engines[engines.length - 1] };
}

describe('what a sharing Kotomimi says of itself', () => {
  it('lists its pipeline and its models as its own, each with what it is for', () => {
    expect(modelList(SHARED).data).toEqual([
      { id: LAN_PIPELINE, object: 'model', owned_by: LAN_OWNER },
      { id: 'sensevoice-int8', object: 'model', owned_by: LAN_OWNER },
      { id: 'bing-translator', object: 'model', owned_by: LAN_OWNER },
    ]);
    expect(capabilityList(SHARED).data).toEqual([
      { id: LAN_PIPELINE, capabilities: null },
      { id: 'sensevoice-int8', capabilities: ['transcript'], languages: ['zh', 'en', 'ja', 'ko', 'yue'] },
      { id: 'bing-translator', capabilities: ['translate'], languages: [] },
    ]);
  });

  it('reads a language as the catalog codes it', () => {
    expect(baseLanguage('zh-CN')).toBe('zh');
    expect(baseLanguage(' JA ')).toBe('ja');
    expect(baseLanguage(undefined)).toBe('');
  });

  it('takes the quick pace a client asks for, and the usual again, for its recognizer', () => {
    const s = socket();
    s.update('ja');
    s.say({ type: 'kotomimi.pace', pace: 'quick' });
    s.say({ type: 'kotomimi.pace', pace: 'normal' });
    s.say({ type: 'kotomimi.pace', pace: 'sideways' });
    expect(s.engine().paces).toEqual(['quick', 'normal', 'normal']);
    // Nothing is answered: it is no Realtime event a client waits on.
    expect(s.sent.filter((e) => e.type === 'error')).toEqual([]);
  });

  it('turns a client\'s turn detection into this computer\'s knobs', () => {
    expect(vadFrom({ type: 'server_vad', threshold: 0.6, silence_duration_ms: 700 })).toMatchObject({ threshold: 0.6, minSilenceDuration: 0.7 });
    expect(vadFrom({ type: 'semantic_vad', eagerness: 'high' }).minSilenceDuration).toBe(0.8);
    expect(vadFrom({ type: 'semantic_vad', eagerness: 'low' }).minSilenceDuration).toBe(2);
    expect(vadFrom(null)).toMatchObject({ threshold: 0.3, minSilenceDuration: 1.4 });
  });
});

describe('what the main process says of the firewall', () => {
  it('is held to its shape, and anything else is unknown', () => {
    expect(firewallAnswer({ state: 'allowed', public: false })).toEqual({ state: 'allowed', public: false });
    expect(firewallAnswer({ state: 'blocked', public: true })).toEqual({ state: 'blocked', public: true });
    // Nothing is shut on a public network once it is allowed.
    expect(firewallAnswer({ state: 'allowed', public: true })).toEqual({ state: 'allowed', public: false });
    for (const bad of [null, undefined, 'blocked', {}, { state: 'open' }, { state: 'unknown', public: true }]) expect(firewallAnswer(bad)).toEqual({ state: 'unknown', public: false });
  });
});

describe('a Realtime socket of a sharing Kotomimi', () => {
  it('rejects a null message and still accepts a valid configuration', () => {
    const s = socket();
    s.t.receive('null');
    expect(s.sent[0]).toMatchObject({ type: 'error' });
    s.update('ja');
    expect(s.types()).toEqual(['error', 'session.updated']);
  });

  it('uses the default pause for malformed semantic eagerness', () => {
    for (const eagerness of ['constructor', { toString: false }]) {
      expect(vadFrom({ type: 'semantic_vad', eagerness }).minSilenceDuration).toBe(1.4);
    }
  });

  it('negotiates two languages and returns the actual language with each final transcript', async () => {
    const resolve = vi.fn((language: string, _wanted: string, also?: string) => ({ modelId: `apple-speech:${language}`, streaming: true, also }));
    const s = socket(LAN_PIPELINE, resolve);
    s.update('en-US', { model: 'apple-speech:en', languages: ['en-US', 'fr-FR'] });
    expect(resolve).toHaveBeenCalledWith('en', 'apple-speech:en', 'fr');
    expect(s.sent[0]).toMatchObject({ session: { audio: { input: { transcription: { language: 'en', languages: ['en', 'fr'] } } } } });
    await s.engine().loaded();
    s.engine().onResult?.({ text: 'Bonjour', language: 'fr', durationMs: 100, recognitionTimeMs: 1 });
    expect(s.sent[s.sent.length - 1]).toMatchObject({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Bonjour', language: 'fr' });
    s.engine().onResult?.({ text: 'Hello', language: 'en', durationMs: 100, recognitionTimeMs: 1 });
    expect(s.sent[s.sent.length - 1]).toMatchObject({ transcript: 'Hello', language: 'en' });
  });

  it('reads again in the languages of the speaker where the language is left to detect, and says what no reading fits', async () => {
    const s = socket(LAN_PIPELINE, () => ({ modelId: 'qwen3-asr-1.7b-q8', streaming: true }));
    s.update('auto', { among: ['zh-CN', 'ru', 'ru', 'auto', 7] });
    expect(s.models[0].among).toEqual(['zh', 'ru']);
    await s.engine().loaded();
    s.engine().onResult?.({ text: 'Prosecute private', language: 'en', durationMs: 900, recognitionTimeMs: 40, misheard: true });
    expect(s.sent[s.sent.length - 1]).toMatchObject({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Prosecute private', language: 'en', misheard: true });
    s.engine().onResult?.({ text: 'Привет, котик.', language: 'ru', durationMs: 900, recognitionTimeMs: 40 });
    expect(s.sent[s.sent.length - 1]).not.toHaveProperty('misheard');
    // A new list is a new reading: the recognizer starts again with it.
    s.update('auto', { among: ['zh', 'ja'] });
    expect(s.models.map((m) => m.among)).toEqual([['zh', 'ru'], ['zh', 'ja']]);
    // One language alone is the same as none: the recognizer is not started again for it.
    const quiet = socket(LAN_PIPELINE, () => ({ modelId: 'qwen3-asr-1.7b-q8', streaming: true }));
    quiet.update('auto');
    quiet.update('auto', { among: ['zh'] });
    expect(quiet.engines).toHaveLength(1);
    // Told its language, or one language alone: nothing to read again in.
    for (const [language, among] of [['ja', ['ja', 'zh']], ['auto', ['zh']]] as const) {
      const one = socket(LAN_PIPELINE, () => ({ modelId: 'qwen3-asr-1.7b-q8', streaming: true }));
      one.update(language, { among });
      expect(one.models[0].among).toBeUndefined();
    }
  });

  it('refuses malformed or unsupported pairs without starting a single-language substitute', () => {
    for (const languages of [[], ['en'], ['en', 'fr', 'de', 'ja'], ['en', 'fr', 'fr'], ['en', 'en-US'], ['en', 'auto'], ['fr', 'en'], ['en', 7], 'en,fr']) {
      const s = socket();
      s.update('en', { languages });
      expect(s.sent[0]).toMatchObject({ type: 'error', error: { code: 'invalid_languages' } });
      expect(s.engines).toHaveLength(0);
    }
    const single = socket();
    single.update('en', { languages: ['en', 'fr'] });
    expect(single.sent[0]).toMatchObject({ type: 'error', error: { code: 'bilingual_unavailable' } });
    expect(single.engines).toHaveLength(0);
  });

  it('takes a third language where its recognizer hears three, and confirms the pair alone where it does not (fork)', () => {
    const three = socket(LAN_PIPELINE, (language, _wanted, also, third) => ({ modelId: `apple-speech:${language}`, streaming: true, ...(also ? { also } : {}), ...(third ? { third } : {}) }));
    three.update('ja', { languages: ['ja', 'en', 'zh-CN'] });
    expect(three.sent[0]).toMatchObject({ type: 'session.updated', session: { audio: { input: { transcription: { language: 'ja', languages: ['ja', 'en', 'zh'] } } } } });
    const two = socket(LAN_PIPELINE, (language, _wanted, also) => ({ modelId: `apple-speech:${language}`, streaming: true, ...(also ? { also } : {}) }));
    two.update('ja', { languages: ['ja', 'en', 'zh-CN'] });
    expect(two.sent[0]).toMatchObject({ type: 'session.updated', session: { audio: { input: { transcription: { language: 'ja', languages: ['ja', 'en'] } } } } });
  });

  it('announces its session, and confirms a configuration at once while the model loads', () => {
    const s = socket();
    s.t.open();
    expect(s.sent[0]).toMatchObject({ type: 'session.created', session: { id: 'sess_1', type: 'transcription', model: LAN_PIPELINE } });
    s.update('zh-CN');
    expect(s.asked).toEqual([['zh', '']]);
    expect(s.engine().inits).toEqual([{ modelId: 'sensevoice-int8', options: { vadConfig: vadFrom({ type: 'semantic_vad', eagerness: 'high' }), language: 'zh', punctuationEndpoint: true } }]);
    expect(s.sent[1]).toMatchObject({ type: 'session.updated', session: { type: 'transcription', audio: { input: { transcription: { model: 'sensevoice-int8', language: 'zh' } } } } });
  });

  it('takes the recognizer a client names, in the configuration or in the socket\'s own model', () => {
    const named = socket();
    named.update('ja', { model: 'whisper-tiny' });
    expect(named.asked).toEqual([['ja', 'whisper-tiny']]);
    const dialled = socket('sensevoice-nano-int8');
    dialled.update('ja');
    expect(dialled.asked).toEqual([['ja', 'sensevoice-nano-int8']]);
  });

  it('takes "auto" for a language: it is for the recognizers to say whether one of them detects it', () => {
    const s = socket();
    s.update('auto');
    expect(s.asked).toEqual([['auto', '']]);
    expect(s.sent.some((e) => (e as { type?: string }).type === 'error')).toBe(false);
    // None does: refused as any language nothing hears.
    const none = socket(LAN_PIPELINE, () => null);
    none.update('auto');
    expect(none.sent[0]).toMatchObject({ type: 'error', error: { code: 'model_not_found' } });
  });

  it('refuses a configuration with no language, or with no model to hear it, in words a client can show', () => {
    const s = socket(LAN_PIPELINE, () => null);
    s.update(undefined);
    expect(s.sent[0]).toMatchObject({ type: 'error', error: { code: 'language_required' } });
    s.update('sw');
    expect(s.sent[1]).toMatchObject({ type: 'error', error: { code: 'model_not_found', message: expect.stringContaining('"sw"') } });
    expect(s.engines).toHaveLength(0);
  });

  it('says its recognizer is busy, not missing, when one that hears the language is in use with another model (fork)', () => {
    const s = socket(LAN_PIPELINE, () => null, () => 'busy');
    s.update('auto', { model: 'qwen3-asr-1.7b-q8' });
    expect(s.sent[0]).toMatchObject({ type: 'error', error: { code: 'recognizer_busy' } });
    expect(s.engines).toHaveLength(0);
  });

  it('holds the audio that comes while the model loads, and feeds it in order once loaded', async () => {
    const s = socket();
    s.update('zh');
    s.say({ type: 'input_audio_buffer.append', audio: pcmToBase64(new Int16Array(2400)) });
    s.say({ type: 'input_audio_buffer.append', audio: pcmToBase64(new Int16Array(1200)) });
    expect(s.engine().fed).toEqual([]);
    await s.engine().loaded();
    expect(s.engine().fed).toEqual([2400, 1200]);
    s.say({ type: 'input_audio_buffer.append', audio: pcmToBase64(new Int16Array(480)) });
    expect(s.engine().fed).toEqual([2400, 1200, 480]);
    // Not audio: dropped, and the session goes on.
    s.say({ type: 'input_audio_buffer.append', audio: '***' });
    expect(s.types()).toEqual(['session.updated']);
  });

  it('writes one utterance as the GA events: started, deltas of what two hypotheses in a row agree on, stopped, committed, completed', async () => {
    const s = socket();
    s.update('zh');
    await s.engine().loaded();
    const e = s.engine();
    e.onSpeechStart?.();
    // The first hypothesis has nothing before it to agree with.
    e.onPartialResult?.('今天');
    e.onPartialResult?.('今天天气');
    e.onPartialResult?.('今天天气很');
    // A hypothesis that rewrites what was sent is not a delta: the final carries the whole text.
    e.onPartialResult?.('今日天气');
    e.onPartialResult?.('今日天气很好');
    e.onResult?.({ text: ' 今日天气很好 ', durationMs: 1000, recognitionTimeMs: 50 });
    const events = s.sent.slice(1);
    expect(events.map((x) => x.type)).toEqual([
      'input_audio_buffer.speech_started',
      'conversation.item.input_audio_transcription.delta',
      'conversation.item.input_audio_transcription.delta',
      'input_audio_buffer.speech_stopped',
      'input_audio_buffer.committed',
      'conversation.item.input_audio_transcription.completed',
    ]);
    expect(events.filter((x) => x.type === 'conversation.item.input_audio_transcription.delta').map((x) => x.delta)).toEqual(['今天', '天气']);
    expect(events[5]).toMatchObject({ transcript: '今日天气很好' });
    // One item id throughout, and a new one for the next utterance.
    expect(new Set(events.map((x) => x.item_id)).size).toBe(1);
    e.onResult?.({ text: '第二句', durationMs: 500, recognitionTimeMs: 20 });
    expect(s.sent[s.sent.length - 1].item_id).not.toBe(events[0].item_id);
  });

  it('says nothing for a false start: speech detected, and nothing heard', async () => {
    const s = socket();
    s.update('zh');
    await s.engine().loaded();
    s.engine().onResult?.({ text: '  ', durationMs: 300, recognitionTimeMs: 10 });
    expect(s.types()).toEqual(['session.updated']);
  });

  it('flushes at a client\'s own commit, and drops what a cleared turn held', async () => {
    const s = socket();
    s.update('zh');
    await s.engine().loaded();
    const e = s.engine();
    s.say({ type: 'input_audio_buffer.commit' });
    expect(e.flushes).toBe(1);
    // The short silence that lets the detection go.
    expect(e.fed).toEqual([2400, 2400, 2400, 2400, 2400, 2400, 2400]);
    s.say({ type: 'input_audio_buffer.clear' });
    expect(s.types()).toContain('input_audio_buffer.cleared');
    e.onResult?.({ text: '被取消的话', durationMs: 500, recognitionTimeMs: 20 });
    expect(s.types()).not.toContain('conversation.item.input_audio_transcription.completed');
    // Later speech is heard again.
    s.clock.advance(3000);
    e.onResult?.({ text: '之后的话', durationMs: 500, recognitionTimeMs: 20 });
    expect(s.sent[s.sent.length - 1]).toMatchObject({ type: 'conversation.item.input_audio_transcription.completed', transcript: '之后的话' });
  });

  it('ends a turn committed while the model still loads once it has loaded, after the audio held for it', async () => {
    const s = socket();
    s.update('ja');
    s.say({ type: 'input_audio_buffer.append', audio: pcmToBase64(new Int16Array(4800)) });
    s.say({ type: 'input_audio_buffer.commit' });
    expect(s.engine().flushes).toBe(0);
    await s.engine().loaded();
    // The speech first, then the silence that ends it, then the flush.
    expect(s.engine().fed).toEqual([4800, 2400, 2400, 2400, 2400, 2400, 2400, 2400]);
    expect(s.engine().flushes).toBe(1);
  });

  it('keeps each commit in order while loading and clears only the uncommitted audio', async () => {
    const s = socket();
    s.update('ja');
    const append = (n: number) => s.say({ type: 'input_audio_buffer.append', audio: pcmToBase64(new Int16Array(n)) });
    append(480);
    s.say({ type: 'input_audio_buffer.commit' });
    append(960);
    s.say({ type: 'input_audio_buffer.clear' });
    append(1440);
    s.say({ type: 'input_audio_buffer.commit' });
    append(1920);
    await s.engine().loaded();
    const silence = Array(7).fill(2400);
    expect(s.engine().fed).toEqual([480, ...silence, 1440, ...silence, 1920]);
    expect(s.engine().flushes).toBe(2);
    s.engine().onResult?.({ text: 'first', durationMs: 20, recognitionTimeMs: 5 });
    expect(s.sent[s.sent.length - 1]).toMatchObject({ transcript: 'first' });
  });

  it('never replays cleared audio when loading takes longer than the clear window', async () => {
    const s = socket();
    s.update('ja');
    s.say({ type: 'input_audio_buffer.append', audio: pcmToBase64(new Int16Array(480)) });
    s.say({ type: 'input_audio_buffer.clear' });
    s.clock.advance(3000);
    await s.engine().loaded();
    expect(s.engine().fed).toEqual([]);
  });

  it('answers a request for a response by saying where translations are asked for', () => {
    const s = socket();
    s.say({ type: 'response.create' });
    expect(s.sent[0]).toMatchObject({ type: 'error', error: { code: 'transcription_only', message: expect.stringContaining('/v1/chat/completions') } });
  });

  it('fails one utterance and goes on; ends the socket when the model cannot load or dies', async () => {
    const s = socket();
    s.update('zh');
    await s.engine().loaded();
    s.engine().onSpeechStart?.();
    s.engine().onError?.('decode failed');
    expect(s.sent[s.sent.length - 1]).toMatchObject({ type: 'conversation.item.input_audio_transcription.failed' });
    expect(s.closed).toEqual([]);
    s.engine().onFatal?.('worker crashed');
    expect(s.closed).toEqual([{ code: 1011, reason: 'speech recognition stopped' }]);
    expect(s.engine().disposes).toBe(1);

    const other = socket();
    other.update('zh');
    await other.engine().broken('files missing');
    expect(other.sent[other.sent.length - 1]).toMatchObject({ type: 'error', error: { message: expect.stringContaining('files missing') } });
    expect(other.closed).toEqual([{ code: 1011, reason: 'the model could not load' }]);
  });

  it('starts nothing again for the same configuration, and a new model for another language', async () => {
    const s = socket();
    s.update('zh');
    s.update('zh');
    expect(s.engines).toHaveLength(1);
    s.update('ja');
    expect(s.engines).toHaveLength(2);
    expect(s.engines[0].disposes).toBe(1);
    // The first model, loading still, is let go when it lands.
    await s.engines[0].loaded();
    expect(s.engines[0].disposes).toBe(2);
  });

  it('lets its model go when the socket closes, and says nothing after', async () => {
    const s = socket();
    s.update('zh');
    await s.engine().loaded();
    s.t.dispose();
    expect(s.engine().disposes).toBe(1);
    const before = s.sent.length;
    s.engine().onResult?.({ text: '迟到的话', durationMs: 1, recognitionTimeMs: 1 });
    s.update('zh');
    expect(s.sent.length).toBe(before);
  });
});

/** A translation engine the test drives. */
function fakeTranslator(answer: (text: string) => string | Error = (text) => `[${text}]`) {
  const fake = {
    onError: null as Translator['onError'],
    inits: [] as Array<[string, string, string | undefined]>,
    calls: [] as Array<{ text: string; system: string; wrap: boolean; previous?: string }>,
    disposes: 0,
    failInit: null as Error | null,
    async init(source: string, target: string, model?: string) { fake.inits.push([source, target, model]); if (fake.failInit) throw fake.failInit; },
    async translate(text: string, system: string, wrap: boolean, previous?: string) {
      fake.calls.push({ text, system, wrap, ...(previous ? { previous } : {}) });
      const out = answer(text);
      if (out instanceof Error) throw out;
      return { translatedText: out };
    },
    dispose() { fake.disposes += 1; },
  };
  return fake;
}

function translator(
  resolve: (source: string, target: string, wanted: string) => string | null = () => 'bing-translator',
  refusal?: (wanted: string, source: string, target: string) => 'unfit' | 'busy' | null,
) {
  const made: Array<ReturnType<typeof fakeTranslator>> = [];
  const clock = createVirtualClock(1_700_000_000_000);
  const next: { fail?: Error } = {};
  const t = new LanTranslator({
    translator: () => { const f = fakeTranslator(); if (next.fail) f.failInit = next.fail; made.push(f); return f; },
    resolve,
    ...(refusal ? { refusal } : {}),
    clock,
  });
  const ask = (patch: Record<string, unknown> = {}) => t.complete({ model: LAN_PIPELINE, source_language: 'zh-CN', target_language: 'ja', messages: [{ role: 'system', content: 'ignored' }, { role: 'user', content: ' 你好 ' }], ...patch });
  return { t, made, clock, ask, next };
}

describe('a sharing Kotomimi\'s translations', () => {
  it('translates the last user message for the pair named, with the model\'s own prompt, in OpenAI\'s shape', async () => {
    const x = translator();
    const answer = await x.ask();
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ object: 'chat.completion', model: 'bing-translator', choices: [{ index: 0, message: { role: 'assistant', content: '[你好]' }, finish_reason: 'stop' }] });
    // Chosen by the bases, worded from the codes as sent.
    expect(x.made[0].inits).toEqual([['zh-CN', 'ja', 'bing-translator']]);
    expect(x.made[0].calls[0]).toMatchObject({ text: '你好', wrap: true });
    expect(x.made[0].calls[0].system).toContain('Chinese');
    expect(x.made[0].calls[0].system).not.toContain('ignored');
  });

  it('tells its model Traditional Chinese where the client asks for it, and a language to detect where it is one', async () => {
    const x = translator();
    await x.ask({ source_language: 'ja', target_language: 'zh-TW' });
    await x.ask({ source_language: 'auto', target_language: 'zh-TW' });
    expect(x.made.map((m) => m.inits[0])).toEqual([['ja', 'zh-TW', 'bing-translator'], ['auto', 'zh-TW', 'bing-translator']]);
  });

  it('hands its engine the sentence the client said before, where one is sent', async () => {
    const x = translator();
    await x.ask({ previous_text: ' 明天去吗？ ' });
    await x.ask();
    expect(x.made[0].calls.map((c) => c.previous)).toEqual(['明天去吗？', undefined]);
  });

  it('answers a client that asked for a stream with one', async () => {
    const answer = await translator().ask({ stream: true });
    expect(answer.contentType).toBe('text/event-stream');
    const lines = String(answer.body).split('\n\n').filter(Boolean);
    expect(JSON.parse(lines[0].slice(6)).choices[0].delta).toEqual({ role: 'assistant', content: '[你好]' });
    expect(lines[lines.length - 1]).toBe('data: [DONE]');
  });

  it('reads a message whose content is a list of parts', async () => {
    const answer = await translator().ask({ messages: [{ role: 'user', content: [{ type: 'text', text: '早' }, { type: 'text', text: '上好' }] }] });
    expect((answer.body as { choices: Array<{ message: { content: string } }> }).choices[0].message.content).toBe('[早上好]');
  });

  it('keeps a model loaded for its pair, and loads another for another pair', async () => {
    const x = translator();
    await x.ask();
    await x.ask();
    expect(x.made).toHaveLength(1);
    await x.ask({ source_language: 'ja', target_language: 'zh' });
    expect(x.made).toHaveLength(2);
    expect(x.made[1].inits).toEqual([['ja', 'zh', 'bing-translator']]);
  });

  it('lets the least recently used model go when more than a few are loaded', async () => {
    const x = translator();
    for (const target of ['ja', 'en', 'ko', 'fr']) { x.clock.advance(10); await x.ask({ target_language: target }); }
    expect(x.made.map((m) => m.disposes)).toEqual([1, 0, 0, 0]);
  });

  it('lets a model go that no request has asked for in a while, and loads it afresh when one does', async () => {
    const x = translator();
    await x.ask();
    x.clock.advance(9 * 60_000);
    await x.ask({ target_language: 'en' });
    // Ten minutes after the first was last used: it goes, the second stays.
    x.clock.advance(2 * 60_000);
    expect(x.made.map((m) => m.disposes)).toEqual([1, 0]);
    x.clock.advance(10 * 60_000);
    expect(x.made.map((m) => m.disposes)).toEqual([1, 1]);
    // Nothing is loaded, and nothing is watched.
    expect(x.clock.pending()).toBe(0);
    await x.ask();
    expect(x.made).toHaveLength(3);
  });

  it('asks the named model of the catalog, and the pipeline\'s name for the best', async () => {
    const asked: string[] = [];
    const x = translator((_s, _t, wanted) => { asked.push(wanted); return wanted || 'bing-translator'; });
    await x.ask();
    await x.ask({ model: 'hy-mt15-1.8b-translation' });
    expect(asked).toEqual(['', 'hy-mt15-1.8b-translation']);
  });

  it('refuses, in words, a request with no pair, no text, or no model for the pair', async () => {
    const x = translator(() => null);
    expect(await x.ask({ source_language: undefined })).toMatchObject({ status: 400, body: { error: { code: 'languages_required' } } });
    expect(await x.ask({ messages: [{ role: 'system', content: 'x' }] })).toMatchObject({ status: 400, body: { error: { code: 'no_text' } } });
    expect(await x.ask()).toMatchObject({ status: 404, body: { error: { code: 'model_not_found' } } });
  });

  it('says a model it shares cannot take the pair, rather than answering with another', async () => {
    const unfit = translator(() => null, () => 'unfit');
    expect(await unfit.ask({ model: 'opus-mt-ja-en' })).toMatchObject({ status: 422, body: { error: { code: 'model_unfit', message: expect.stringContaining('opus-mt-ja-en') } } });
    const busy = translator(() => null, () => 'busy');
    expect(await busy.ask({ model: 'hy-mt2-1.8b' })).toMatchObject({ status: 503, body: { error: { code: 'translator_busy' } } });
    // The pipeline's own name leaves the choice here: it is never a model that was "named".
    expect(await unfit.ask()).toMatchObject({ status: 404, body: { error: { code: 'model_not_found' } } });
  });

  it('answers a failure as a server error, and loads afresh after a model that could not load', async () => {
    const x = translator();
    x.next.fail = new Error('out of memory');
    expect(await x.ask()).toMatchObject({ status: 500, body: { error: { message: expect.stringContaining('out of memory') } } });
    x.next.fail = undefined;
    expect((await x.ask()).status).toBe(200);
    expect(x.made).toHaveLength(2);
    x.t.dispose();
    expect(x.made[1].disposes).toBe(1);
  });
});

/** The main process's door, as a recorder: what the page called, and a way to deliver what the door would. */
function bridge(start: unknown = { ok: true, port: 8790, addresses: ['192.168.1.20'] }) {
  const calls: Array<{ channel: string; data: unknown }> = [];
  const listeners = new Map<string, (payload: never) => void>();
  const b: LanBridge = {
    invoke: async (channel, data) => { calls.push({ channel, data }); return channel === 'lan:start' ? start : true; },
    on: (channel, listener) => { listeners.set(channel, listener); return () => listeners.delete(channel); },
  };
  const deliver = (channel: string, payload: unknown) => (listeners.get(channel) as ((p: unknown) => void) | undefined)?.(payload);
  return { b, calls, listeners, deliver, of: (channel: string) => calls.filter((c) => c.channel === channel).map((c) => c.data as Record<string, unknown>) };
}

const MODELS: LanModels = {
  shared: () => SHARED,
  recognizer: () => ({ modelId: 'sensevoice-int8', streaming: false }),
  translator: () => 'bing-translator',
};

function host(start?: unknown, models: LanModels = MODELS) {
  const door = bridge(start);
  const recognizers: Array<ReturnType<typeof fakeRecognizer>> = [];
  const translators: Array<ReturnType<typeof fakeTranslator>> = [];
  const clients = vi.fn();
  const asked = vi.fn();
  const h = createLanHost({
    bridge: door.b,
    models,
    engines: { recognizer: () => { const r = fakeRecognizer(); recognizers.push(r); return r; }, translator: () => { const t = fakeTranslator(); translators.push(t); return t; } },
    clock: createVirtualClock(0),
    onClients: clients,
    onAsked: asked,
  });
  return { h, door, recognizers, translators, clients, asked };
}

describe('the sharing host', () => {
  it('starts the door with the port and the key, and answers the model lists itself', async () => {
    const x = host();
    expect(await x.h.start({ port: 8790, key: 'k' })).toEqual({ ok: true, port: 8790, addresses: ['192.168.1.20'] });
    expect(x.door.of('lan:start')).toEqual([{ port: 8790, key: 'k' }]);
    x.door.deliver('lan:request', { id: 'r1', method: 'GET', path: '/v1/models', body: null });
    x.door.deliver('lan:request', { id: 'r2', method: 'GET', path: '/v1/models/capabilities', body: null });
    await vi.waitFor(() => expect(x.door.of('lan:reply')).toHaveLength(2));
    expect(x.door.of('lan:reply')[0]).toMatchObject({ id: 'r1', status: 200, body: modelList(SHARED) });
    expect(x.door.of('lan:reply')[1]).toMatchObject({ id: 'r2', status: 200, body: capabilityList(SHARED) });
  });

  it('is told of a language a device found nothing here for, by its model list or by a session it opened (fork)', async () => {
    const x = host(undefined, { ...MODELS, recognizer: () => null });
    await x.h.start({ port: 8790, key: '' });
    x.door.deliver('lan:request', { id: 'r1', method: 'GET', path: '/v1/models/capabilities', body: null, query: { asks: 'ko', model: 'apple-speech:ja' } });
    // Anything that is not a language is no word of one.
    x.door.deliver('lan:request', { id: 'r2', method: 'GET', path: '/v1/models/capabilities', body: null, query: { asks: '<b>' } });
    await vi.waitFor(() => expect(x.door.of('lan:reply')).toHaveLength(2));
    expect(x.door.of('lan:reply')[0]).toMatchObject({ status: 200, body: capabilityList(SHARED) });
    x.door.deliver('lan:socket-open', { id: 's1', model: LAN_PIPELINE });
    x.door.deliver('lan:socket-message', { id: 's1', data: JSON.stringify({ type: 'session.update', session: { audio: { input: { transcription: { language: 'auto' } } } } }) });
    expect(x.asked.mock.calls.map((c) => c[0])).toEqual([{ language: 'ko', model: 'apple-speech:ja' }, { language: 'auto', model: '' }]);
  });

  it('answers a chat request with a translation', async () => {
    const x = host();
    await x.h.start({ port: 8790, key: '' });
    x.door.deliver('lan:request', { id: 'r1', method: 'POST', path: '/v1/chat/completions', body: { model: LAN_PIPELINE, source_language: 'zh', target_language: 'ja', messages: [{ role: 'user', content: '你好' }] } });
    await vi.waitFor(() => expect(x.door.of('lan:reply')).toHaveLength(1));
    expect(x.door.of('lan:reply')[0]).toMatchObject({ id: 'r1', status: 200, body: { choices: [{ message: { content: '[你好]' } }] } });
  });

  it('gives each socket its own transcriber, counts them, and lets one go when its socket closes', async () => {
    const x = host();
    await x.h.start({ port: 8790, key: '' });
    x.door.deliver('lan:socket-open', { id: 's1', model: LAN_PIPELINE });
    x.door.deliver('lan:socket-open', { id: 's2', model: LAN_PIPELINE });
    expect(x.clients.mock.calls.map((c) => c[0]).slice(-2)).toEqual([1, 2]);
    expect(x.door.of('lan:send').map((c) => [c.id, JSON.parse(c.data as string).type])).toEqual([['s1', 'session.created'], ['s2', 'session.created']]);
    x.door.deliver('lan:socket-message', { id: 's1', data: JSON.stringify({ type: 'session.update', session: { audio: { input: { transcription: { language: 'ja' } } } } }) });
    expect(x.recognizers).toHaveLength(1);
    expect(JSON.parse(x.door.of('lan:send')[2].data as string)).toMatchObject({ type: 'session.updated' });
    x.door.deliver('lan:socket-close', { id: 's1' });
    expect(x.recognizers[0].disposes).toBe(1);
    expect(x.clients.mock.calls.pop()?.[0]).toBe(1);
  });

  it('lets everything go when it stops, and hears the door no more', async () => {
    const x = host();
    await x.h.start({ port: 8790, key: '' });
    x.door.deliver('lan:socket-open', { id: 's1', model: LAN_PIPELINE });
    x.door.deliver('lan:socket-message', { id: 's1', data: JSON.stringify({ type: 'session.update', session: { audio: { input: { transcription: { language: 'ja' } } } } }) });
    await x.h.stop();
    expect(x.recognizers[0].disposes).toBe(1);
    expect(x.door.of('lan:stop')).toHaveLength(1);
    expect(x.door.listeners.size).toBe(0);
    expect(x.clients.mock.calls.pop()?.[0]).toBe(0);
  });

  it('reports a door that could not open, and listens to nothing', async () => {
    const x = host({ ok: false, code: 'EADDRINUSE', message: 'listen EADDRINUSE' });
    expect(await x.h.start({ port: 8790, key: '' })).toEqual({ ok: false, code: 'EADDRINUSE', message: 'listen EADDRINUSE' });
    expect(x.door.listeners.size).toBe(0);
  });
});

describe('what another device is told of a failure', () => {
  it('names no file of this computer', async () => {
    const { withoutPaths, wireError } = await import('./protocol');
    expect(withoutPaths('The speech recognition model could not load: ENOENT: no such file, open \'C:\\Users\\里兹\\AppData\\Roaming\\Kotomimi\\models\\x.onnx\'')).toBe('The speech recognition model could not load: ENOENT: no such file, open \'…\'');
    expect(withoutPaths('failed to read /Users/rizum/Library/Application Support/Kotomimi/model.gguf: denied')).toBe('failed to read … Support/Kotomimi/model.gguf: denied');
    expect(withoutPaths('could not fetch file:///S:/build/wasm/ort.wasm')).toBe('could not fetch …');
    expect(withoutPaths('D:/models/a.bin is not a model')).toBe('… is not a model');
    // What is no path stays: a route of the API, a ratio, a time.
    expect(withoutPaths('Kotomimi shares no POST /v1/audio/speech.')).toBe('Kotomimi shares no POST /v1/audio/speech.');
    expect(withoutPaths('The language is required: e.g. ja or zh-CN (3/4 done at 12:30).')).toBe('The language is required: e.g. ja or zh-CN (3/4 done at 12:30).');
    expect(wireError('server_error', 'open C:\\secret\\a.txt failed')).toEqual({ message: 'open … failed', type: 'invalid_request_error', code: 'server_error' });
  });
});

describe('a sharing Kotomimi\'s translations, when more models are wanted than it keeps', () => {
  it('is not let go while it is answering: a fourth model waits for room among those answering nobody', async () => {
    // The first model's answer is slow in coming.
    let release: () => void = () => {};
    const made: Array<ReturnType<typeof fakeTranslator>> = [];
    const t = new LanTranslator({
      translator: () => {
        const f = fakeTranslator();
        if (made.length === 0) f.translate = () => new Promise((resolve) => { release = () => resolve({ translatedText: 'slow' }); });
        made.push(f);
        return f;
      },
      resolve: (_s, _t, wanted) => wanted,
      clock: createVirtualClock(1_700_000_000_000),
    });
    const ask = (model: string) => t.complete({ model, source_language: 'zh-CN', target_language: 'ja', messages: [{ role: 'user', content: '你好' }] });
    const first = ask('m1');
    await ask('m2');
    await ask('m3');
    await ask('m4');
    // Four are wanted and three are kept: the one let go is the oldest that is answering nobody, not the first.
    expect(made[0].disposes).toBe(0);
    expect(made[1].disposes).toBe(1);
    release();
    expect((await first).status).toBe(200);
  });
});

describe('a sharing Kotomimi\u2019s feedback model', () => {
  const CHAT = { model: 'gemma-4-e2b', stream: false, temperature: 0.2, max_tokens: 9000, tools: [{ type: 'function' }], messages: [{ role: 'system', content: 'Check the grammar.' }, { role: 'user', content: '私は学生だ' }] };

  function coach(answer: (model: string, messages: unknown, extra: Record<string, unknown>) => Promise<string> = async () => 'OK') {
    const clock = createVirtualClock(1_700_000_000_000);
    const asked: Array<{ model: string; messages: unknown; extra: Record<string, unknown> }> = [];
    const holds = { held: 0, released: 0 };
    const c = new LanCoach({
      answer: async (model, messages, extra) => { asked.push({ model, messages, extra }); return answer(model, messages, extra); },
      hold: () => { holds.held += 1; return () => { holds.released += 1; }; },
      clock,
    });
    return { c, clock, asked, holds };
  }

  it('says what it is for: feedback, and nothing a translation or a recognition could be asked of', () => {
    const lent = [{ id: 'index-translate-2b', kind: 'translate' as const, languages: [] }, { id: 'gemma-4-e2b', kind: 'feedback' as const, languages: [] }];
    expect(capabilityList(lent).data.slice(1)).toEqual([
      { id: 'index-translate-2b', capabilities: ['translate'], languages: [] },
      { id: 'gemma-4-e2b', capabilities: ['feedback'], languages: [] },
    ]);
  });

  it('passes the device\u2019s own messages to the engine, with what is the device\u2019s to choose and no more', async () => {
    const x = coach(async () => 'The sentence is fine.');
    const answer = await x.c.complete('gemma-4-e2b', CHAT);
    expect(answer).toMatchObject({ status: 200, body: { object: 'chat.completion', model: 'gemma-4-e2b', choices: [{ message: { role: 'assistant', content: 'The sentence is fine.' }, finish_reason: 'stop' }] } });
    expect(x.asked).toEqual([{ model: 'gemma-4-e2b', messages: CHAT.messages, extra: { temperature: 0.2, max_tokens: 1024 } }]);
  });

  it('answers a client that asked for a stream with one, and one with no message with a refusal', async () => {
    const x = coach(async () => '好');
    const streamed = await x.c.complete('gemma-4-e2b', { ...CHAT, stream: true });
    expect(streamed.contentType).toBe('text/event-stream');
    expect(String(streamed.body)).toContain('"content":"好"');
    expect(String(streamed.body).trim().endsWith('data: [DONE]')).toBe(true);
    expect(await x.c.complete('gemma-4-e2b', { model: 'gemma-4-e2b', messages: [] })).toMatchObject({ status: 400 });
    expect(x.asked).toHaveLength(1);
  });

  it('holds the engine while devices ask, and lets it go once none has for a while', async () => {
    const x = coach();
    await x.c.complete('gemma-4-e2b', CHAT);
    await x.c.complete('gemma-4-e2b', CHAT);
    expect(x.holds).toEqual({ held: 1, released: 0 });
    x.clock.advance(COACH_IDLE_MS - 1);
    expect(x.holds.released).toBe(0);
    // Asked again before the while is over: the while begins again.
    await x.c.complete('gemma-4-e2b', CHAT);
    x.clock.advance(COACH_IDLE_MS - 1);
    expect(x.holds.released).toBe(0);
    x.clock.advance(2);
    expect(x.holds).toEqual({ held: 1, released: 1 });
    // The next request holds it anew.
    await x.c.complete('gemma-4-e2b', CHAT);
    expect(x.holds.held).toBe(2);
    x.c.dispose();
    expect(x.holds.released).toBe(2);
  });

  it('says so when the engine fails, and keeps answering', async () => {
    let fail = true;
    const x = coach(async () => { if (fail) throw new Error('The feedback engine of this computer could not start.'); return 'OK'; });
    expect(await x.c.complete('gemma-4-e2b', CHAT)).toMatchObject({ status: 500, body: { error: { code: 'server_error' } } });
    fail = false;
    expect((await x.c.complete('gemma-4-e2b', CHAT)).status).toBe(200);
  });

  it('is asked by the host only for a chat that names it: any other is a sentence to translate', async () => {
    const door = bridge();
    const feedback: string[] = [];
    const translators: Array<ReturnType<typeof fakeTranslator>> = [];
    const h = createLanHost({
      bridge: door.b,
      models: { ...MODELS, coach: (wanted) => (wanted === 'gemma-4-e2b' ? wanted : null) },
      engines: {
        recognizer: () => fakeRecognizer(),
        translator: () => { const t = fakeTranslator(); translators.push(t); return t; },
        coach: { answer: async (model) => { feedback.push(model); return 'fine'; }, hold: () => () => {} },
      },
      clock: createVirtualClock(0),
    });
    await h.start({ port: 8790, key: '' });
    door.deliver('lan:request', { id: 'f1', method: 'POST', path: '/v1/chat/completions', body: CHAT });
    door.deliver('lan:request', { id: 't1', method: 'POST', path: '/v1/chat/completions', body: { model: LAN_PIPELINE, source_language: 'zh', target_language: 'ja', messages: [{ role: 'user', content: '你好' }] } });
    await vi.waitFor(() => expect(door.of('lan:reply')).toHaveLength(2));
    expect(feedback).toEqual(['gemma-4-e2b']);
    expect(translators).toHaveLength(1);
    expect(door.of('lan:reply').find((r) => r.id === 'f1')).toMatchObject({ status: 200, body: { choices: [{ message: { content: 'fine' } }] } });
    await h.stop();
  });
});
