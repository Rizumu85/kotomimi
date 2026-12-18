import { describe, expect, it, vi } from 'vitest';
import type { SessionContext } from '../../lib/contract/adapter';
import { recordEvents, type AdapterEvent } from '../../lib/contract/events';
import { fakeSockets } from '../../lib/contract/testing/fakeSocket';
import { trackedClock } from '../../lib/contract/testing/trackedClock';
import { coachPrompt } from './coachPrompt';
import { buildLocalAI, LOCALAI_DEFAULTS, localaiProvider, type LocalAIConfig, type LocalAICredentials, type LocalAISettings } from './localai';
import { createPipelineAdapter, FIRST_REF, tidyAnswer, type AnswerStage } from './pipeline';
import { SHARED } from './testing';
import { SETTLE_MS } from './sentenceCut';

const K: LocalAICredentials = { apiKey: '', endpoint: 'ws://192.168.1.10:8080/v1/realtime' };
// "I read Chinese, the other side speaks Japanese": the speaker leg is zh → ja, the participant leg its reverse.
const SPEAKER: SessionContext = { direction: { source: 'zh-CN', target: 'ja' }, speech: false, turns: 'auto' };
const PARTICIPANT: SessionContext = { direction: { source: 'ja', target: 'zh-CN' }, speech: false, turns: 'auto' };
const shared = { ...SHARED, reversed: (d: SessionContext['direction']) => d.source === 'ja', models: [{ id: 'gpt-realtime' }, { id: 'hy-mt2-1.8b' }] };
// A model of the other device's, named: the leg only transcribes there, and the model is asked over chat.
const VIA_MODEL: Partial<LocalAISettings> = { translateServerModel: 'hy-mt2-1.8b' };

const frame = (e: Record<string, unknown>) => JSON.stringify(e);
const SERVER = {
  created: () => frame({ type: 'session.created', session: { id: 'sess_1', type: 'realtime', model: 'gpt-realtime' } }),
  updated: (type: string) => frame({ type: 'session.updated', session: { id: 'sess_1', type } }),
  committed: (id: string) => frame({ type: 'input_audio_buffer.committed', item_id: id }),
  inputDelta: (id: string, delta: string) => frame({ type: 'conversation.item.input_audio_transcription.delta', item_id: id, content_index: 0, delta }),
  inputDone: (id: string, transcript: string) => frame({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, content_index: 0, transcript }),
};
/** One heard utterance as a transcription session frames it. */
const heard = (id: string, text: string) => [SERVER.committed(id), SERVER.inputDelta(id, text), SERVER.inputDone(id, text)];

const sse = (...pieces: string[]) => new Response(
  `${pieces.map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`).join('')}data: [DONE]\n\n`,
  { headers: { 'Content-Type': 'text/event-stream' } },
);
type Call = { url: string; body: { model: string; messages: Array<{ role: string; content: string }> }; headers: Record<string, string>; signal: AbortSignal | undefined };

/** A leg over a `FakeSocket` and a scripted text model: started, opened, created and configured. */
/** Whether a phone in use answers when asked if it is there; a frozen app takes the connection and says nothing. */
let phoneAwake = true;

async function live(context: SessionContext, patch: Partial<LocalAISettings>, answers: Array<Response | Error | 'hang'> = [], credentials: LocalAICredentials = K, tweak: (config: LocalAIConfig) => void = () => {}) {
  const settings = { ...LOCALAI_DEFAULTS, ...patch };
  const config = buildLocalAI(context, settings, shared);
  if ('refused' in config) throw new Error(config.refused);
  tweak(config);
  const sockets = fakeSockets();
  const { clock } = trackedClock();
  const { events, log } = recordEvents();
  const calls: Call[] = [];
  const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    // A phone in use is asked now and then whether it is there (`phoneWatch.ts`): it is.
    if (!init?.body && String(input).endsWith('/models')) return phoneAwake ? Promise.resolve(new Response('{"data":[]}')) : new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    calls.push({ url: String(input), body: JSON.parse(init?.body as string), headers: init?.headers as Record<string, string>, signal: init?.signal ?? undefined });
    const next = answers.shift();
    if (next === undefined) return Promise.reject(new Error('no answer scripted'));
    if (next === 'hang') return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
  const starting = createPipelineAdapter({ openSocket: sockets.create, fetch }).start({ context, config, credentials, clock, signal: new AbortController().signal }, events);
  const socket = sockets.last();
  socket.open('');
  socket.receive(SERVER.created());
  socket.receive(SERVER.updated(config.transcribeOnly ? 'transcription' : 'realtime'));
  const session = await starting;
  const of = <T extends AdapterEvent['kind']>(kind: T) => log.filter((e): e is Extract<AdapterEvent, { kind: T }> => e.kind === kind);
  const lastText = (ref: number) => of('segmentText').filter((e) => e.payload.ref === ref).pop()?.payload;
  const settled = () => vi.waitFor(() => expect(of('busy').map((e) => e.payload).pop()).toBe(false));
  return { config, socket, session, calls, log, of, lastText, settled, clock, sent: () => socket.sentJson<Record<string, unknown>>(), receive: (...m: string[]) => { for (const x of m) socket.receive(x); } };
}

describe('a leg heard in the language it is shown in (fork)', () => {
  const SAME: SessionContext = { direction: { source: 'zh-CN', target: 'zh-CN' }, speech: false, turns: 'auto' };

  it('is shown as said: the session only transcribes, and nothing is translated, spoken or typed', async () => {
    const h = await live(SAME, VIA_MODEL);
    expect(h.config).toMatchObject({ transcribeOnly: true, stages: { speech: null, typed: null, asIs: true } });
    h.receive(...heard('item_1', '今天天气很好。'));
    h.session.appendText('你好');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.calls).toHaveLength(0);
    expect(h.of('segmentOpened').map((e) => e.payload.side)).toEqual(['source', 'source']);
    expect(h.lastText(1)?.text).toBe('今天天气很好。');
    // Typed, it is in the leg's language as well: the chatbox sends it as said.
    expect(h.of('segmentText').map((e) => e.payload).find((p) => p.text === '你好')).toMatchObject({ language: 'zh-CN' });
    expect(h.of('degraded')).toHaveLength(0);
    expect(h.sent().map((m) => m.type)).toEqual(['session.update']);
  });

  it('is still translated between two scripts of one language, and coached as ever', () => {
    const settings = { ...LOCALAI_DEFAULTS, ...VIA_MODEL };
    const traditional = buildLocalAI({ ...SAME, direction: { source: 'zh-CN', target: 'zh-TW' } }, settings, shared);
    expect(traditional).toMatchObject({ stages: { speech: { kind: 'translate' } } });
    const coached = buildLocalAI(SAME, { ...settings, coach: true, coachServerModel: 'qwen3-4b' }, shared);
    expect(coached).toMatchObject({ stages: { speech: { kind: 'coach' } } });
  });

  it.each([false, true])('runs Simplified to Traditional conversion with language detection %s', async (detect) => {
    const context = { ...SPEAKER, direction: { source: 'zh-CN', target: 'zh-TW' } };
    const h = await live(context, VIA_MODEL, [sse('這個世界真漂亮。')], K, (config) => {
      delete config.stages!.leakCheck;
      if (detect) config.stages!.heard = 'auto';
    });
    h.receive(SERVER.committed('script'), frame({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'script', content_index: 0, transcript: '这个世界真漂亮。', language: 'zh' }));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    await h.settled();
    expect(h.lastText(FIRST_REF + 1)?.text).toBe('這個世界真漂亮。');
    await h.session.stop();
  });
});

describe('a language the recognizer named that the writing rules out (fork)', () => {
  it.each([true, false])('routes unlabelled speech on a told leg (recognizer names the language: %s)', async (named) => {
    const h = await live(SPEAKER, VIA_MODEL, [sse('Translation')], K, (config) => {
      if (named) config.stages!.named = 'recognizer';
      delete config.stages!.leakCheck;
    });
    h.receive(...heard('market', 'お昼は何を食べますか。'));
    expect(h.lastText(1)?.language).toBe(named ? 'zh-CN' : 'ja');
    if (named) await h.settled();
    expect(h.calls).toHaveLength(named ? 1 : 0);
    await h.session.stop();
  });
  const context = { ...SPEAKER, direction: { source: 'zh-CN', target: 'en' } };
  const both = (config: LocalAIConfig) => {
    config.stages = {
      ...config.stages!, heard: 'auto', whole: true, requiresLanguage: true,
      back: { own: 'zh-CN', language: 'en', languages: ['en'], stage: { kind: 'translate', model: 'back', baseUrl: '', system: 'Translate into Chinese', language: 'zh-CN' } },
    };
    delete config.stages.leakCheck;
  };
  const named = (id: string, transcript: string, language: string) =>
    [SERVER.committed(id), frame({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, content_index: 0, transcript, language })];

  it('takes a sentence in Latin letters alone for the speaker’s English, though it was named Chinese', async () => {
    const h = await live(context, VIA_MODEL, [sse('你很奇怪吗？')], K, both);
    h.receive(...named('english', 'Are you wead?', 'zh'));
    expect(h.lastText(1)).toMatchObject({ text: 'Are you wead?', language: 'en' });
    await vi.waitFor(() => expect(h.calls.map((call) => call.body.model)).toEqual(['back']));
    await h.settled();
    await h.session.stop();
  });

  it('leaves a Chinese sentence that has English words in it as it was named', async () => {
    const h = await live(context, VIA_MODEL, [sse('"No cap" means no joking.')], K, both);
    h.receive(...named('mixed', 'No cap是没开玩笑的意思。', 'zh'));
    expect(h.lastText(1)).toMatchObject({ language: 'zh' });
    await vi.waitFor(() => expect(h.calls.map((call) => call.body.model)).toEqual(['hy-mt2-1.8b']));
    await h.settled();
    await h.session.stop();
  });
});

describe('a stretch the recognizer read in none of the speaker’s languages (fork)', () => {
  /** What this computer's recognizer hands the leg: no wire carries the mark. */
  const inner = (h: Awaited<ReturnType<typeof live>>, event: AdapterEvent) => (h.session as unknown as { onInner(e: AdapterEvent): void }).onInner(event);

  it('is shown as it was read, in the language named for it and said to be a mishearing, and nothing answers it', async () => {
    for (const patch of [VIA_MODEL, { coach: true, coachServerModel: 'qwen3-4b', translateServerModel: 'hy-mt2-1.8b' }]) {
      const h = await live(SPEAKER, patch, [], K, (config) => { delete config.stages!.leakCheck; });
      inner(h, { kind: 'segmentOpened', payload: { ref: 1, side: 'source', origin: 'u1' } });
      inner(h, { kind: 'segmentText', payload: { ref: 1, text: 'Kir Kir' } });
      inner(h, { kind: 'segmentText', payload: { ref: 1, text: 'Kir Kirhum.', language: 'en', misheard: true } });
      inner(h, { kind: 'segmentClosed', payload: { ref: 1, origin: 'u1' } });
      h.clock.advance(10_000);
      await Promise.resolve();
      expect(h.lastText(1)).toEqual({ ref: 1, text: 'Kir Kirhum.', language: 'en', misheard: true });
      expect(h.of('segmentClosed').map((e) => e.payload.ref)).toEqual([1]);
      expect(h.calls).toEqual([]);
      expect(h.of('segmentOpened').filter((e) => e.payload.side === 'translation')).toEqual([]);
      await h.session.stop();
    }
  });

  it('leaves the sentences closed from it as they are, and shows what is left as the mishearing, unanswered', async () => {
    const h = await live(SPEAKER, VIA_MODEL, [sse('皆さんこんにちは。')], K, (config) => { delete config.stages!.leakCheck; });
    inner(h, { kind: 'segmentOpened', payload: { ref: 1, side: 'source', origin: 'u1' } });
    inner(h, { kind: 'segmentText', payload: { ref: 1, text: 'Hola a todos mis queridos amigos de la ciudad. Como estan ustedes esta noche en el parque' } });
    h.clock.advance(SETTLE_MS);
    inner(h, { kind: 'segmentText', payload: { ref: 1, text: 'Hola a todos mis queridos amigos de la ciudad. Como estan ustedes esta noche en el parque' } });
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    inner(h, { kind: 'segmentText', payload: { ref: 1, text: 'Hola a todos mis queridos amigos de la ciudad. Como estan ustedes esta noche en el parque central.', language: 'es', misheard: true } });
    inner(h, { kind: 'segmentClosed', payload: { ref: 1, origin: 'u1' } });
    await h.settled();
    h.clock.advance(10_000);
    await Promise.resolve();
    // The first sentence had gone to be translated before the recognizer said so; nothing is asked of the rest.
    expect(h.calls).toHaveLength(1);
    const rest = h.of('segmentOpened').map((e) => e.payload).filter((p) => p.side === 'source').pop()!;
    expect(rest.ref).not.toBe(1);
    expect(h.lastText(rest.ref)).toEqual({ ref: rest.ref, text: 'Como estan ustedes esta noche en el parque central.', language: 'es', misheard: true });
    expect(h.of('segmentClosed').map((e) => e.payload.ref)).toContain(rest.ref);
    await h.session.stop();
  });
});

describe('a bilingual sentence whose language needs text detection', () => {
  const text = 'Vraiment magnifique cette exposition photographique';
  const context = { ...SPEAKER, direction: { source: 'en', target: 'fr' } };
  const bilingual = (config: LocalAIConfig) => {
    config.stages = {
      ...config.stages!, heard: 'auto', whole: true,
      back: { own: 'en', language: 'fr', languages: ['fr'], stage: { kind: 'translate', model: 'back', baseUrl: '', system: 'Translate into English', language: 'en' } },
    };
    delete config.stages.leakCheck;
  };

  it('uses the same French detection for the source label and its translation into English', async () => {
    const h = await live(context, VIA_MODEL, [sse('A magnificent photography exhibition')], K, bilingual);
    h.receive(...heard('french', text));
    expect(h.lastText(1)).toMatchObject({ language: 'fr' });
    await vi.waitFor(() => expect(h.calls.map((call) => call.body.model)).toEqual(['back']));
    await h.settled();
    await h.session.stop();
  });

  it('labels typed French with the language used to choose its answer', async () => {
    const h = await live(context, VIA_MODEL, [sse('A magnificent photography exhibition')], K, bilingual);
    h.session.appendText(text);
    await h.settled();
    expect(h.lastText(FIRST_REF + 1)).toMatchObject({ text, language: 'fr' });
    expect(h.calls.map((call) => call.body.model)).toEqual(['back']);
    await h.session.stop();
  });
});

describe('a leg whose translation runs on a text model', () => {
  it('opens a transcription session: the input\'s settings alone, no answering switches, no conversation model', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL);
    expect(h.config).toMatchObject({ transcribeOnly: true, anchor: false, commitAnswers: true });
    const update = h.sent()[0].session as { type: string; audio: { input: { turn_detection: Record<string, unknown>; transcription: unknown } } };
    expect(update.type).toBe('transcription');
    expect(update.audio.input.turn_detection).toEqual({ type: 'semantic_vad', eagerness: 'high' });
    expect(update.audio.input.transcription).toEqual({ language: 'ja' });
    expect(update).not.toHaveProperty('instructions');
    expect(update).not.toHaveProperty('output_modalities');
  });

  it('cuts a translation that repeats itself without end, and bounds its tokens by the sentence (fork)', async () => {
    const said = '咕噜咕噜咕噜噜咕噜咕噜噜噜咕噜咕噜咕噜';
    const h = await live(SPEAKER, VIA_MODEL, [sse(...Array.from({ length: 200 }, () => 'ゴロ'))], K, (config) => {
      const stages = config.stages as { speech: { extra?: Record<string, unknown> } };
      stages.speech.extra = { temperature: 0, max_tokens: 512 };
    });
    h.receive(...heard('item_1', said));
    await h.settled();
    expect(h.calls[0].body).toMatchObject({ max_tokens: 162, temperature: 0 });
    const answer = h.of('segmentText').map((e) => e.payload).filter((p) => p.ref === FIRST_REF + 1).pop();
    expect(answer?.text).toBe('ゴロ'.repeat(9));
    expect(h.calls[0].signal?.aborted).toBe(true);
    expect(h.of('degraded')).toEqual([]);
  });

  it('hands each finished source to the text model on the Realtime server, and pairs the answer with it', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('今天', '天气很好。')]);
    h.receive(...heard('item_1', '今日は天気がいいですね。'));
    await h.settled();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].url).toBe('http://192.168.1.10:8080/v1/chat/completions');
    expect(h.calls[0].body.model).toBe('hy-mt2-1.8b');
    expect(h.calls[0].body.messages[1]).toEqual({ role: 'user', content: '今日は天気がいいですね。' });
    // The leg's own instructions are the model's: the interpreter's prompt, in this direction.
    expect(h.calls[0].body.messages[0].content).toContain('Japanese');
    // No key of the user's: the placeholder a keyless server takes.
    expect(h.calls[0].headers.Authorization).toBe('Bearer no-key');
    expect(h.of('segmentOpened').map((e) => e.payload)).toEqual([
      { ref: 1, side: 'source', origin: 'item_1' },
      { ref: FIRST_REF + 1, side: 'translation', purpose: 'translation', origin: 'item_1' },
    ]);
    // Streamed: each snapshot is the whole text so far.
    expect(h.of('segmentText').filter((e) => e.payload.ref === FIRST_REF + 1).map((e) => e.payload.text)).toEqual(['今天', '今天天气很好。']);
    expect(h.of('segmentClosed').map((e) => e.payload.ref)).toEqual([1, FIRST_REF + 1]);
    expect(h.of('busy').map((e) => e.payload)).toEqual([true, false]);
    // No response is ever asked of the Realtime server.
    expect(h.sent().map((m) => m.type)).toEqual(['session.update']);
  });

  it('calls another server, with its key, when one is named', async () => {
    const h = await live(PARTICIPANT, { translateAt: 'api', translateModel: 'gpt-4.1-mini', translateBaseUrl: 'https://api.openai.com/v1/', translateNeedsKey: true }, [sse('好')], { ...K, translateKey: 'sk-test-1' });
    h.receive(...heard('item_1', 'いいね'));
    await h.settled();
    expect(h.calls[0].url).toBe('https://api.openai.com/v1/chat/completions');
    expect(h.calls[0].headers.Authorization).toBe('Bearer sk-test-1');
    expect(h.calls[0].body.model).toBe('gpt-4.1-mini');
    // The key is never framed.
    expect(JSON.stringify(h.of('frame'))).not.toContain('sk-test-1');
  });

  it('answers one source at a time, in the order they finished', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('一'), sse('二')]);
    h.receive(...heard('item_1', 'いち'), ...heard('item_2', 'に'));
    await h.settled();
    expect(h.calls.map((c) => c.body.messages[1].content)).toEqual(['いち', 'に']);
    const translations = h.of('segmentOpened').map((e) => e.payload).filter((p) => p.side === 'translation');
    expect(translations.map((p) => p.origin)).toEqual(['item_1', 'item_2']);
    expect(h.of('busy').map((e) => e.payload)).toEqual([true, false]);
  });

  it('answers typed text itself: shown at once as its own source, then translated', async () => {
    const h = await live(SPEAKER, VIA_MODEL, [sse('経費精算')]);
    h.session.appendText('  报销 ');
    await h.settled();
    expect(h.sent().map((m) => m.type)).toEqual(['session.update']);
    expect(h.of('segmentOpened').map((e) => e.payload)).toEqual([
      { ref: FIRST_REF + 1, side: 'source', origin: 'sokuji_typed_1' },
      { ref: FIRST_REF + 2, side: 'translation', purpose: 'translation', origin: 'sokuji_typed_1' },
    ]);
    expect(h.lastText(FIRST_REF + 1)?.text).toBe('报销');
    expect(h.lastText(FIRST_REF + 2)?.text).toBe('経費精算');
    expect(h.calls[0].body.messages[1].content).toBe('报销');
  });

  it('keeps the session through a model that fails, and says so: a lost translation, or typed text that cannot be answered', async () => {
    const h = await live(SPEAKER, VIA_MODEL, [new TypeError('Failed to fetch'), new Response('{"error":{"message":"model not found"}}', { status: 404 }), sse('好')]);
    h.receive(...heard('item_1', '一'));
    await h.settled();
    h.session.appendText('二');
    await h.settled();
    expect(h.of('degraded').map((e) => [e.payload.code, e.payload.message])).toEqual([
      ['translation_failed', 'The translation model (hy-mt2-1.8b) did not answer: Failed to fetch'],
      ['typed_translation_failed', 'The translation model (hy-mt2-1.8b) did not answer: HTTP 404: model not found'],
    ]);
    expect(h.of('failed')).toEqual([]);
    // The next one is answered.
    h.receive(...heard('item_3', '三'));
    await h.settled();
    expect(h.of('segmentOpened').map((e) => e.payload).filter((p) => p.side === 'translation').map((p) => p.origin)).toEqual(['item_3']);
  });

  it('on stop aborts the answer in flight, closes the socket, and says nothing more', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, ['hang']);
    h.receive(...heard('item_1', 'いち'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    const before = h.log.length;
    await h.session.stop();
    expect(h.calls[0].signal?.aborted).toBe(true);
    expect(h.socket.closedByClient).not.toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(h.log.length).toBe(before);
  });

  it('passes the inner session\'s failure on, and answers nothing after it', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, ['hang']);
    h.receive(...heard('item_1', 'いち'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    h.socket.serverClose(1011, 'boom');
    // The fake delivers a close as a browser does: after the current task.
    await vi.waitFor(() => expect(h.of('failed')).toHaveLength(1));
    expect(h.calls[0].signal?.aborted).toBe(true);
  });
});

describe('a speaker who speaks the other side\'s language too (fork)', () => {
  const ES: SessionContext = { direction: { source: 'zh-CN', target: 'es' }, speech: false, turns: 'auto' };
  /** What `speakBoth` builds, put on a leg the fake socket hears: either language heard, Spanish answered the other way. */
  const both = (config: LocalAIConfig) => {
    if (!config.stages?.speech) return;
    config.stages.heard = 'auto';
    config.stages.back = { stage: { ...config.stages.speech, model: 'back-model', language: 'zh-CN' } as AnswerStage, language: 'es', own: 'zh-CN' };
  };

  it('translates their own language as ever, and the other side\'s back into their own, spoken or typed', async () => {
    const h = await live(ES, VIA_MODEL, [sse('Vamos.'), sse('有人想去吗？'), sse('你好')], K, both);
    h.receive(...heard('item_1', '我们去下一个世界吧。'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    h.receive(...heard('item_2', '¿Alguien quiere venir conmigo?'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(2));
    h.session.appendText('hola amigos');
    await h.settled();
    expect(h.calls.map((c) => c.body.model)).toEqual(['hy-mt2-1.8b', 'back-model', 'back-model']);
    expect(h.lastText(1)).toMatchObject({ language: 'zh' });
    expect(h.lastText(2)).toMatchObject({ language: 'es' });
    // The answer to the Spanish one is said to be Chinese.
    const answers = h.of('segmentText').filter((e) => e.payload.ref > FIRST_REF && e.payload.text === '有人想去吗？');
    expect(answers.pop()?.payload.language).toBe('zh-CN');
  });

  it('is built where what hears tells languages apart, alongside feedback, but not on the other side\'s leg', () => {
    const api = { ...VIA_MODEL, speakBoth: true, asrVia: 'api' as const, asrApiBaseUrl: 'http://127.0.0.1:9000/v1', asrApiModel: 'whisper' };
    const built = buildLocalAI(ES, { ...LOCALAI_DEFAULTS, ...api }, shared);
    expect(built).toMatchObject({ stages: { heard: 'auto', back: { language: 'es', own: 'zh-CN', stage: { kind: 'translate', language: 'zh-CN' } } } });
    const coached = buildLocalAI(ES, { ...LOCALAI_DEFAULTS, ...api, coach: true, coachServerModel: 'qwen3-4b' }, shared) as LocalAIConfig;
    expect(coached.stages).toMatchObject({ heard: 'auto', back: { language: 'es' }, feedback: { language: 'es', stage: { kind: 'coach' } } });
    const theirs = buildLocalAI({ ...ES, direction: { source: 'ja', target: 'zh-CN' } }, { ...LOCALAI_DEFAULTS, ...api }, shared) as LocalAIConfig;
    expect(theirs.stages?.back).toBeUndefined();
  });
});

describe('translation and feedback for the same utterance', () => {
  const combined = (config: LocalAIConfig) => {
    config.stages = {
      ...config.stages!, heard: 'auto',
      back: { own: 'zh-CN', language: 'ja', stage: { kind: 'translate', model: 'reverse', baseUrl: '', system: 'Translate into Chinese', language: 'zh-CN' } },
      feedback: { language: 'ja', stage: { kind: 'coach', model: 'feedback', baseUrl: '', system: 'Give grammar feedback', language: 'zh-CN' } },
    };
  };

  it('keeps translations moving while feedback is pending and cancels both queues on stop', async () => {
    const h = await live(SPEAKER, VIA_MODEL, [sse('昨天看了电影。'), 'hang', sse('明天再去。')], K, combined);
    h.receive(...heard('first', '昨日映画を見ます。'));
    await vi.waitFor(() => expect(h.of('segmentClosed').map((e) => e.payload.ref)).toContain(FIRST_REF + 1));
    h.receive(...heard('second', '明日も行きます。'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(3));
    await vi.waitFor(() => expect(h.lastText(FIRST_REF + 3)?.text).toBe('明天再去。'));
    expect(h.calls.map((call) => call.body.model)).toEqual(['reverse', 'feedback', 'reverse']);
    expect(h.of('segmentOpened').filter((e) => e.payload.side === 'translation').map((e) => e.payload)).toEqual([
      { ref: FIRST_REF + 1, side: 'translation', purpose: 'translation', origin: 'first' },
      { ref: FIRST_REF + 3, side: 'translation', purpose: 'translation', origin: 'second' },
    ]);
    expect(h.of('busy').slice(-1)[0]?.payload).toBe(true);
    await h.session.stop();
    expect(h.calls[1].signal?.aborted).toBe(true);
    expect(h.calls).toHaveLength(3);
    expect(h.of('degraded')).toEqual([]);
  });

  it.each(['translate', 'coach'] as const)('keeps the other result when %s fails', async (failed) => {
    const h = await live(SPEAKER, VIA_MODEL, failed === 'translate'
      ? [new Error('translator offline'), sse('✓')]
      : [sse('昨天看了电影。'), new Error('feedback offline')], K, combined);
    h.receive(...heard('first', '昨日映画を見ます。'));
    await h.settled();
    expect(h.calls).toHaveLength(2);
    expect(h.of('degraded').map((e) => e.payload.code)).toEqual([failed === 'translate' ? 'translation_failed' : 'feedback_failed']);
    expect(h.of('failed')).toEqual([]);
    expect(h.of('segmentOpened').filter((e) => e.payload.side === 'translation').map((e) => e.payload)).toEqual([
      { ref: FIRST_REF + (failed === 'translate' ? 2 : 1), side: 'translation', purpose: failed === 'translate' ? 'feedback' : 'translation', ...(failed === 'translate' ? { accompaniesTranslation: true } : {}), origin: 'first' },
    ]);
    await h.session.stop();
  });

  it('aborts both active requests without reporting errors after the session stops', async () => {
    const h = await live(SPEAKER, VIA_MODEL, ['hang', 'hang'], K, combined);
    h.receive(...heard('first', '昨日映画を見ます。'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(2));
    await h.session.stop();
    expect(h.calls.every((call) => call.signal?.aborted)).toBe(true);
    expect(h.of('segmentOpened').map((e) => e.payload.side)).toEqual(['source']);
    expect(h.of('degraded')).toEqual([]);
  });

  it('translates native speech and typed foreign text without asking for feedback', async () => {
    const h = await live(SPEAKER, VIA_MODEL, [sse('明日会いましょう。'), sse('明天见。')], K, combined);
    h.receive(...heard('first', '我们明天见。'));
    await h.settled();
    h.session.appendText('明日会いましょう。');
    await h.settled();
    expect(h.calls.map((call) => call.body.model)).toEqual(['hy-mt2-1.8b', 'reverse']);
    expect(h.of('segmentOpened').filter((e) => e.payload.side === 'translation').every((e) => e.payload.purpose === 'translation')).toBe(true);
    await h.session.stop();
  });


});

describe('a leg on the server\'s own pipeline', () => {
  it('is the Realtime adapter untouched: a conversation session, and typed text asked of the server', async () => {
    const h = await live(SPEAKER, {});
    expect(h.config).not.toHaveProperty('stages');
    expect(h.config).not.toHaveProperty('transcribeOnly');
    expect((h.sent()[0].session as { type: string }).type).toBe('realtime');
    h.session.appendText('你好');
    expect(h.sent().slice(1).map((m) => m.type)).toEqual(['conversation.item.create', 'response.create']);
    expect(h.calls).toEqual([]);
  });
});

describe('a leg whose language is left to be detected', () => {
  // The leg's stages say so (`heard: 'auto'`): here it is said to a leg heard over a socket, which shows what the wrapper does with it.
  const detected = (config: LocalAIConfig) => { if (config.stages) config.stages.heard = 'auto'; };

  /** A sentence and the language the recognizer says it heard (a sharing Kotomimi's, Qwen3-ASR told none). */
  const said = (id: string, text: string, language: string) => [SERVER.committed(id), SERVER.inputDelta(id, text), JSON.stringify({ ...JSON.parse(SERVER.inputDone(id, text)), language })];

  it('takes the language the recognizer says it heard over its writing: a short line in Han characters alone', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('真的。')], K, detected);
    h.receive(...said('item_1', '本当本当', 'ja'));
    await h.settled();
    expect(h.lastText(1)).toMatchObject({ text: '本当本当', language: 'ja' });
  });

  it('reads the writing instead where the recognizer names a language the leg is not to be heard in', async () => {
    const among = (config: LocalAIConfig) => {
      detected(config);
      if (config.stages?.speech) config.stages.back = { stage: config.stages.speech, language: 'ko', own: 'ja', languages: ['ko'] };
    };
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('你好。')], K, among);
    h.receive(...said('item_1', '안녕하세요.', 'es'));
    await h.settled();
    expect(h.lastText(1)).toMatchObject({ text: '안녕하세요.', language: 'ko' });
  });

  it('gives each sentence the language its writing shows, and translates it', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('你好。'), sse('你好！')], K, detected);
    h.receive(...heard('item_1', '안녕하세요.'));
    await h.settled();
    expect(h.lastText(1)).toMatchObject({ text: '안녕하세요.', language: 'ko' });
    h.receive(...heard('item_2', 'Привет!'));
    await h.settled();
    // A short sentence in a shared script remains unnamed, but is still translated.
    expect(h.lastText(2)).toMatchObject({ text: 'Привет!', language: 'auto' });
    expect(h.calls).toHaveLength(2);
  });

  it('names no language for a few words in Latin letters — the leg\u2019s own is not assumed — and still translates them', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('你好。')], K, detected);
    h.receive(...heard('item_1', 'Hello there.'));
    await h.settled();
    expect(h.lastText(1)).toMatchObject({ text: 'Hello there.', language: 'en' });
    expect(h.calls).toHaveLength(1);
  });

  it('does not translate what was said in the reader\u2019s own language', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('こんにちは')], K, detected);
    h.receive(...heard('item_1', '你好，今天天气真不错。'));
    await vi.waitFor(() => expect(h.lastText(1)).toMatchObject({ language: 'zh' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.calls).toHaveLength(0);
    // The next one, in another language, is translated as ever.
    h.receive(...heard('item_2', '今日は天気がいいですね。'));
    await h.settled();
    expect(h.calls).toHaveLength(1);
    expect(h.lastText(2)).toMatchObject({ language: 'ja' });
  });
});

describe('a sentence already in the language the leg translates into', () => {
  it('is shown as said, in that language, and not translated: the other side speaking the reader\u2019s own', async () => {
    // Seen 2026-10-06: the other side, set to Japanese, spoke Chinese; each sentence was shown twice, the first marked JA.
    const h = await live(PARTICIPANT, { translateServerModel: 'hy-mt2-1.8b' }, [sse('今天天气真好。')]);
    h.receive(...heard('item_1', '毕竟VRC的朋友都是年轻人吧。'));
    await vi.waitFor(() => expect(h.of('segmentClosed')).toHaveLength(1));
    expect(h.lastText(1)).toMatchObject({ text: '毕竟VRC的朋友都是年轻人吧。', language: 'zh-CN' });
    // A Japanese sentence after it is translated as ever, and is the only one asked.
    h.receive(...heard('item_2', '今日は天気がいいですね。'));
    await h.settled();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].body.messages.slice(-1)[0]).toMatchObject({ content: expect.stringContaining('今日は天気がいいですね。') });
  });

  it('is never Cantonese for a Chinese reader: the two are written alike, and Cantonese is translated', async () => {
    const h = await live({ direction: { source: 'yue', target: 'zh-CN' }, speech: false, turns: 'auto' }, VIA_MODEL, [sse('你吃饭了吗？')]);
    h.receive(...heard('item_1', '你食咗飯未呀？'));
    await h.settled();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].body.messages.slice(-1)[0]).toMatchObject({ content: expect.stringContaining('你食咗飯未呀？') });
  });
});

describe('a coached speaker', () => {
  const COACH: Partial<LocalAISettings> = { coach: true, coachServerModel: 'qwen3-4b', translateServerModel: 'hy-mt2-1.8b' };

  /** The request that went to the feedback model: the translation back is asked beside it. */
  const coachCall = (h: Awaited<ReturnType<typeof live>>) => h.calls.find((call) => call.body.model === 'qwen3-4b')!;
  /** The last text of the answer segments, by what each is for. */
  const answers = (h: Awaited<ReturnType<typeof live>>) => Object.fromEntries(h.of('segmentOpened').map((e) => e.payload).filter((p) => p.side === 'translation').map((p) => [p.purpose, h.lastText(p.ref)]));

  it('is heard in the language they practise, and their speech is answered with feedback in their own, a translation beside it', async () => {
    const h = await live(SPEAKER, COACH, [sse('昨天看了电影。'), sse('昨日映画を見ました。\n', '“见”要用过去式。')]);
    expect((h.sent()[0].session as { type: string; audio: { input: { transcription: unknown } } }).audio.input.transcription).toEqual({ language: 'ja' });
    h.receive(...heard('item_1', '昨日映画を見ます。'));
    await h.settled();
    // The source is Japanese, though the leg's source language is Chinese: the row is told so.
    expect(h.lastText(1)).toMatchObject({ text: '昨日映画を見ます。', language: 'ja' });
    // Fork: translated back into their own by the translation model, the feedback asked beside it.
    expect(h.calls.map((call) => call.body.model)).toEqual(['hy-mt2-1.8b', 'qwen3-4b']);
    expect(h.config.stages).toMatchObject({ heard: 'ja', back: { language: 'ja', own: 'zh-CN', stage: { kind: 'translate', language: 'zh-CN' } }, feedback: { language: 'ja', stage: { kind: 'coach' } } });
    // The prompt for this pair — a Chinese speaker practising Japanese — and its worked examples as earlier turns, then what was said.
    const prompt = coachPrompt('ja', 'zh-CN');
    expect(coachCall(h).body.messages).toEqual([
      { role: 'system', content: prompt.system },
      ...prompt.shots.flatMap((shot) => [{ role: 'user', content: shot.said }, { role: 'assistant', content: shot.answer }]),
      { role: 'user', content: '昨日映画を見ます。' },
    ]);
    expect(answers(h).feedback).toMatchObject({ text: '昨日映画を見ました。\n“见”要用过去式。', language: 'zh-CN' });
    expect(answers(h).translation).toMatchObject({ text: '昨天看了电影。', language: 'zh-CN' });
    // The feedback is beside a translation, whose caption keeps its turn.
    expect(h.of('segmentOpened').map((e) => e.payload).find((p) => p.purpose === 'feedback')).toMatchObject({ accompaniesTranslation: true });
  });

  it('is answered with feedback alone where nothing translates', async () => {
    const alone = { coach: true, coachAt: 'api' as const, coachModel: 'qwen3-4b', coachBaseUrl: 'http://localhost:11434/v1' };
    const h = await live(SPEAKER, alone, [sse('✓')]);
    expect(h.config.stages).not.toHaveProperty('back');
    h.receive(...heard('item_1', '昨日映画を見ました。'));
    await h.settled();
    expect(h.calls.map((call) => call.body.model)).toEqual(['qwen3-4b']);
    expect(h.of('segmentOpened').map((e) => e.payload).find((p) => p.purpose === 'feedback')).not.toHaveProperty('accompaniesTranslation');
  });

  it('is not given feedback on a sentence in their own language: that one is translated, and said to be in their language', async () => {
    // Asked by the user 2026-10-06: with feedback on, a sentence said in Chinese went to the feedback model too.
    const h = await live(SPEAKER, COACH, [sse('ちょっとソフトを更新しないと。')]);
    h.receive(...heard('item_1', '我得更新一下这个软件。'));
    await h.settled();
    expect(h.lastText(1)).toMatchObject({ text: '我得更新一下这个软件。', language: 'zh-CN' });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].body.model).toBe('hy-mt2-1.8b');
    expect(h.lastText(FIRST_REF + 1)).toMatchObject({ text: 'ちょっとソフトを更新しないと。' });
  });

  it('is not coached on the voice of the other side come back through the microphone: that sentence is taken off the screen', async () => {
    // Asked by the user 2026-10-06: with loudspeakers on, what the other side said went to the feedback as the user's.
    const theirs = await live(PARTICIPANT, { translateServerModel: 'hy-mt2-1.8b' }, [sse('never mind')]);
    const mine = await live(SPEAKER, COACH, [sse('昨天看了电影。'), sse('OK')]);
    // The other side is speaking; the microphone hears the same words, a little worse.
    theirs.receive(SERVER.committed('item_1'), SERVER.inputDelta('item_1', 'そうそうそう、それが好きなんですよ。'));
    mine.receive(...heard('item_1', 'そうそうそれが好きなんですよ'));
    await vi.waitFor(() => expect(mine.of('segmentClosed')).toHaveLength(1));
    expect(mine.lastText(1)).toMatchObject({ text: '' });
    expect(mine.calls).toHaveLength(0);
    // The other leg's writing may come after the microphone's: the sentence waits for it, and is dropped when it does.
    mine.receive(...heard('item_9', '今日は天気がいいですね'));
    expect(mine.of('segmentClosed')).toHaveLength(1);
    theirs.receive(SERVER.inputDelta('item_1', 'そうそうそう、それが好きなんですよ。今日は天気がいいですね。'));
    mine.clock.advance(500);
    expect(mine.of('segmentClosed')).toHaveLength(2);
    expect(mine.lastText(2)).toMatchObject({ text: '' });
    expect(mine.calls).toHaveLength(0);
    // What the user says over them is their own: coached once the other leg's writing has had its time to catch up.
    mine.receive(...heard('item_2', '昨日映画を見ました。'));
    const closedSoFar = mine.of('segmentClosed').length;
    mine.clock.advance(4900);
    expect(mine.calls).toHaveLength(0);
    expect(mine.of('segmentClosed')).toHaveLength(closedSoFar);
    mine.clock.advance(200);
    await mine.settled();
    expect(mine.calls).toHaveLength(2);
    expect(coachCall(mine).body.messages.slice(-1)[0]).toMatchObject({ content: '昨日映画を見ました。' });
    await theirs.session.stop();
    await mine.session.stop();
  });

  it('does not translate the other side come back through loudspeakers into the microphone, and translates the user’s own', async () => {
    // Asked by the user 2026-11-06: echo cancellation of every sound took their own voice down with the other side's;
    // with it on Kotomimi's alone, what the loudspeakers played was written and translated as theirs.
    const theirs = await live(PARTICIPANT, { translateServerModel: 'hy-mt2-1.8b' }, [sse('never mind')]);
    const mine = await live(SPEAKER, { translateServerModel: 'hy-mt2-1.8b' }, [sse('先に行くね'), sse('またね')]);
    theirs.receive(SERVER.committed('item_1'), SERVER.inputDelta('item_1', '我们明天一起去公园吧，好不好？'));
    mine.receive(...heard('item_1', '我们明天一起去公园吧好不好'));
    await vi.waitFor(() => expect(mine.of('segmentClosed')).toHaveLength(1));
    expect(mine.lastText(1)).toMatchObject({ text: '' });
    expect(mine.of('frame').filter((e) => e.payload.type === 'speech.dropped')).toHaveLength(1);
    expect(mine.calls).toHaveLength(0);
    // Said over them, and reading otherwise: their own, translated once the other leg has had its time to write.
    mine.receive(...heard('item_2', '我先走了。'));
    expect(mine.calls).toHaveLength(0);
    mine.clock.advance(2100);
    await vi.waitFor(() => expect(mine.calls).toHaveLength(1));
    expect(mine.calls[0].body.messages.slice(-1)[0].content).toContain('我先走了。');
    // With nobody else heard, nothing waits.
    theirs.receive(SERVER.inputDone('item_1', '我们明天一起去公园吧，好不好？'));
    mine.clock.advance(31_000);
    mine.receive(...heard('item_3', '回头见。'));
    await vi.waitFor(() => expect(mine.calls).toHaveLength(2));
    await theirs.session.stop();
    await mine.session.stop();
  });

  it('is coached on a sentence repeated after the other side has finished it', async () => {
    const theirs = await live(PARTICIPANT, { translateServerModel: 'hy-mt2-1.8b' }, [sse('对对对，我就是喜欢这个。')]);
    const mine = await live(SPEAKER, COACH, [sse('对对对，我就是喜欢这个。'), sse('OK')]);
    theirs.receive(...heard('item_1', 'そうそうそう、それが好きなんですよ。'));
    await theirs.settled();
    // Their sentence is over; the user says it after them, to practise.
    mine.receive(...heard('item_1', 'そうそうそう、それが好きなんですよ。'));
    await mine.settled();
    expect(mine.calls.map((call) => call.body.model)).toEqual(['hy-mt2-1.8b', 'qwen3-4b']);
    await theirs.session.stop();
    await mine.session.stop();
  });

  it('is coached with the user\'s own prompt when there is one: the pair filled in, no examples', async () => {
    const h = await live(SPEAKER, { ...COACH, coachPrompt: '只检查{{SPOKEN}}的敬语，用{{NATIVE}}回答。' }, [sse('谢谢'), sse('✓')]);
    h.receive(...heard('item_1', 'ありがとう'));
    await h.settled();
    expect(coachCall(h).body.messages).toHaveLength(2);
    expect(coachCall(h).body.messages[0].content).toMatch(/^只检查日语的敬语，用.*中文.*回答。$/);
  });

  it('still translates what they type, with the translation model', async () => {
    const h = await live(SPEAKER, COACH, [sse('経費精算')]);
    h.session.appendText('报销');
    await h.settled();
    expect(h.calls[0].body.model).toBe('hy-mt2-1.8b');
    expect(h.lastText(FIRST_REF + 2)).toEqual({ ref: FIRST_REF + 2, text: '経費精算' });
  });

  it('is refused while the feedback has no model to run on, and takes typed text whenever something can translate it', () => {
    // The other device does not say what its models are for: nothing is run on a guess.
    expect(buildLocalAI(SPEAKER, { ...LOCALAI_DEFAULTS, coach: true }, shared)).toMatchObject({ code: 'coach_unnamed' });
    // One that does: its first text model gives the feedback, and translates what is typed.
    const told = { ...shared, models: [{ id: 'gpt-realtime', kind: 'pipeline' as const }, { id: 'hy-mt2-1.8b', kind: 'text' as const }] };
    expect(buildLocalAI(SPEAKER, { ...LOCALAI_DEFAULTS, coach: true }, told)).toMatchObject({ stages: { speech: { kind: 'coach', model: 'hy-mt2-1.8b', baseUrl: '' }, typed: { kind: 'translate', model: 'hy-mt2-1.8b' } } });
    // An API of its own, with its own key; nothing then translates what is typed, and the run still starts.
    expect(buildLocalAI(SPEAKER, { ...LOCALAI_DEFAULTS, coach: true, coachAt: 'api', coachModel: 'gpt-x', coachBaseUrl: 'http://localhost:11434/v1', coachNeedsKey: true }, shared))
      .toMatchObject({ stages: { speech: { kind: 'coach', model: 'gpt-x', baseUrl: 'http://localhost:11434/v1', key: 'coachKey' }, typed: null } });
    // A service whose models think before they answer is asked not to: with the feedback, and with a translation.
    const deepseek = buildLocalAI(SPEAKER, { ...LOCALAI_DEFAULTS, coach: true, coachAt: 'api', coachModel: 'deepseek-flash', coachBaseUrl: 'https://api.deepseek.com/v1', coachNeedsKey: true, translateAt: 'api', translateBaseUrl: 'https://api.deepseek.com/v1', translateModel: 'deepseek-flash', translateNeedsKey: true }, shared);
    expect(deepseek).toMatchObject({ stages: { speech: { kind: 'coach', extra: { thinking: { type: 'disabled' } } }, typed: { kind: 'translate', extra: { thinking: { type: 'disabled' } } } } });
    const other = buildLocalAI(SPEAKER, { ...LOCALAI_DEFAULTS, coach: true, coachAt: 'api', coachModel: 'gpt-x', coachBaseUrl: 'https://api.openai.com/v1', coachNeedsKey: true }, shared);
    if ('refused' in other) throw new Error(other.refused);
    expect(other.stages?.speech).not.toHaveProperty('extra');
    expect(localaiProvider.textInput({ ...LOCALAI_DEFAULTS, coach: true })).toBe(true);
    expect(localaiProvider.textInput({ ...LOCALAI_DEFAULTS, coach: true, translateAt: 'api' })).toBe(false);
    expect(localaiProvider.textInput(LOCALAI_DEFAULTS)).toBe(true);
  });

  it('leaves the participant leg alone: it hears the other side and translates, by the device\'s pipeline or the model named', () => {
    const server = buildLocalAI(PARTICIPANT, { ...LOCALAI_DEFAULTS, coach: true, coachServerModel: 'qwen3-4b' }, shared);
    expect(server).not.toHaveProperty('stages');
    expect(server).toMatchObject({ transcription: { language: 'ja' } });
    const model = buildLocalAI(PARTICIPANT, { ...LOCALAI_DEFAULTS, ...COACH }, shared);
    expect(model).toMatchObject({ transcribeOnly: true, stages: { speech: { kind: 'translate', model: 'hy-mt2-1.8b' } } });
  });

  it('shows feedback that only approves as a bare ✓, and leaves a translation as written', () => {
    expect(tidyAnswer('coach', '✓')).toBe('✓');
    expect(tidyAnswer('coach', '✓ 很自然。')).toBe('✓');
    expect(tidyAnswer('coach', 'OK')).toBe('✓');
    expect(tidyAnswer('coach', '\n昨日映画を見ました。\n\n  “见”要用过去式。 ')).toBe('昨日映画を見ました。\n“见”要用过去式。');
    expect(tidyAnswer('coach', '1. 昨日映画を見ました。  \n2. 动词时态与过去时间不符。')).toBe('昨日映画を見ました。\n动词时态与过去时间不符。');
    expect(tidyAnswer('translate', ' こんにちは ')).toBe('こんにちは');
    expect(tidyAnswer('translate', '{"translation":"こんにちは"}')).toBe('こんにちは');
  });
});

describe('a stage one of this computer\u2019s native engines answers', () => {
  it('asks where the engine is before each request: a restart on another port loses nothing', async () => {
    const config = buildLocalAI(SPEAKER, { ...LOCALAI_DEFAULTS, ...VIA_MODEL }, shared);
    if ('refused' in config) throw new Error(config.refused);
    const speech = config.stages?.speech as { engine?: string; baseUrl: string; model: string };
    speech.engine = 'translator';
    speech.baseUrl = 'http://127.0.0.1:4200/v1';
    const sockets = fakeSockets();
    const { clock } = trackedClock();
    const { events, log } = recordEvents();
    const urls: string[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => { urls.push(String(input)); keys.push(new Headers(init?.headers).get('Authorization')); return sse('你好。'); });
    let port = 4200;
    const keys: Array<string | null> = [];
    const base = vi.fn(async (_engine: 'translator' | 'coach', _model: string) => ({ base: `http://127.0.0.1:${port}/v1`, key: `key-of-${port}` }));
    const starting = createPipelineAdapter({ openSocket: sockets.create, fetch: fetch as unknown as typeof globalThis.fetch, native: { bridge: {} as never, start: async () => { throw new Error('unused'); }, base } }).start({ context: SPEAKER, config, credentials: K, clock, signal: new AbortController().signal }, events);
    const socket = sockets.last();
    socket.open('');
    socket.receive(SERVER.created());
    socket.receive(SERVER.updated(config.transcribeOnly ? 'transcription' : 'realtime'));
    const session = await starting;
    for (const frame of heard('item_1', '今天天气真好。')) socket.receive(frame);
    await vi.waitFor(() => expect(urls).toHaveLength(1));
    expect(urls[0]).toBe('http://127.0.0.1:4200/v1/chat/completions');
    expect(base).toHaveBeenLastCalledWith('translator', speech.model);
    // The engine came back on another port: the next sentence goes there.
    port = 4311;
    for (const frame of heard('item_2', '谢谢你。')) socket.receive(frame);
    await vi.waitFor(() => expect(urls).toHaveLength(2));
    expect(urls[1]).toBe('http://127.0.0.1:4311/v1/chat/completions');
    // …with the key of that run: each start of the engine makes another.
    expect(keys.slice(0, 2)).toEqual(['Bearer key-of-4200', 'Bearer key-of-4311']);
    // A failed engine is reported without sending the sentence to its old port.
    base.mockRejectedValue(new Error('not up'));
    for (const frame of heard('item_3', '好的。')) socket.receive(frame);
    await vi.waitFor(() => expect(log).toContainEqual({ kind: 'degraded', payload: expect.objectContaining({ code: 'translation_failed' }) }));
    expect(urls).toHaveLength(2);
    await session.stop();
  });
});

describe('a stage a phone lends its model for', () => {
  const PHONE: Partial<LocalAISettings> = { translateOther: '192.168.4.28:8792', translateOtherModel: 'hy-mt2-1.8b' };
  const busy = (status: number, after: string) => new Response(JSON.stringify({ error: { message: 'busy' } }), { status, headers: { 'Content-Type': 'application/json', 'Retry-After': after } });

  it('is asked at the phone, in the model’s own form, and again after the wait a busy phone names', async () => {
    const h = await live(PARTICIPANT, PHONE, [busy(429, '2'), busy(503, '5'), sse('今天天气很好。')]);
    h.receive(...heard('item_1', '今日は天気がいいですね。'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    expect(h.calls[0].url).toBe('http://192.168.4.28:8792/v1/chat/completions');
    // One user message in Hunyuan MT's own words, with its sampling; no system message.
    expect(h.calls[0].body.messages).toEqual([{ role: 'user', content: '将以下文本翻译为中文，注意只需要输出翻译后的结果，不要额外解释：\n\n今日は天気がいいですね。' }]);
    expect(h.calls[0].body).toMatchObject({ model: 'hy-mt2-1.8b', temperature: 0.7, top_k: 20 });
    // The wait is armed once the refusal is read: the clock is moved on until it has passed.
    await vi.waitFor(() => { h.clock.advance(500); expect(h.calls).toHaveLength(2); });
    await vi.waitFor(() => { h.clock.advance(500); expect(h.calls).toHaveLength(3); });
    await h.settled();
    expect(h.calls).toHaveLength(3);
    expect(h.of('segmentText').map((e) => e.payload.text)).toContain('今天天气很好。');
    expect(h.of('degraded')).toEqual([]);
    expect(h.of('frame').find((e) => e.payload.type === 'text.request')?.payload.payload).toMatchObject({ phone: true });
    await h.session.stop();
  });

  it('is given longer than a text model of this computer: a first answer waits for the phone to load the model', async () => {
    const h = await live(PARTICIPANT, PHONE, ['hang']);
    h.receive(...heard('item_1', '今日は天気がいいですね。'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    h.clock.advance(60_000);
    await Promise.resolve();
    expect(h.of('degraded')).toEqual([]);
    h.clock.advance(60_000);
    await vi.waitFor(() => expect(h.of('degraded')).toHaveLength(1));
    expect(h.of('degraded')[0].payload.message).toContain('did not finish within 120 s');
    await h.session.stop();
  });

  // A 4 GB phone refuses a model it has not the memory for (2026-10-23): said as that, not as a model that failed.
  it('says a phone has not the memory for the model, where it refuses every try', async () => {
    const full = () => new Response(JSON.stringify({ error: { message: 'This phone has not the memory for Index-Translate 2B now: it keeps 1.5 GB for itself, and 1.4 GB can be had.' } }), { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } });
    const h = await live(PARTICIPANT, PHONE, [full(), full(), full(), full()]);
    h.receive(...heard('item_1', '今日は天気がいいですね。'));
    await vi.waitFor(() => { h.clock.advance(500); expect(h.of('degraded').map((e) => e.payload.code)).toEqual(['phone_no_memory']); });
    await h.session.stop();
  });

  // Locked or in the background, some phones' systems freeze the app (2026-10-20): the user is told within seconds,
  // not after the sentence's two minutes.
  it('says when the phone stops answering mid-run', async () => {
    const h = await live(PARTICIPANT, PHONE, ['hang']);
    h.receive(...heard('item_1', '今日は天気がいいですね。'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    phoneAwake = false;
    try {
      // Advance the virtual clock independently of how often a wall-clock assertion happens to run under load.
      for (let step = 0; step < 20; step++) {
        h.clock.advance(1_000);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(h.of('degraded').map((e) => e.payload.code)).toEqual(['phone_quiet']);
      expect(h.clock.now()).toBeLessThan(30_000);
    } finally {
      phoneAwake = true;
      await h.session.stop();
    }
  });
});

describe('a stretch of several sentences, of a leg that translates what it hears', () => {
  // The recognizer goes on hearing one stretch; the leg closes its finished sentences as they come (`sentenceCut.ts`).
  const delta = (text: string) => SERVER.inputDelta('item_1', text);

  it('closes a finished sentence once a good deal more has been said and it has stood a moment, and answers it at once', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('这个季节的东西是什么来着？'), sse('对啊，会想到新年呢。')]);
    h.receive(SERVER.committed('item_1'), delta('でこの季節のものなんだっけ？'));
    // The last thing said: its mark may yet be rewritten.
    expect(h.calls).toHaveLength(0);
    h.receive(delta('そうだね、やっぱり'));
    h.clock.advance(1000);
    h.receive(delta('お'));
    // Gone on from, but not far: what is left would be a scrap.
    expect(h.calls).toHaveLength(0);
    h.receive(delta('正'));
    // Far enough — but only just seen so.
    expect(h.calls).toHaveLength(0);
    h.clock.advance(400);
    h.receive(delta('月'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    expect(h.calls[0].body.messages[1].content).toBe('でこの季節のものなんだっけ？');
    // The sentence is the stretch's own segment, closed with its text; what follows shows in a new one.
    expect(h.lastText(1)?.text).toBe('でこの季節のものなんだっけ？');
    const sources = h.of('segmentOpened').map((e) => e.payload).filter((p) => p.side === 'source').map((p) => p.ref);
    expect(sources).toHaveLength(2);
    const rest = sources[1];
    expect(rest).toBeGreaterThan(FIRST_REF);
    expect(h.lastText(rest)?.text).toBe('そうだね、やっぱりお正月');
    // The stretch ends: what is left of it is the last sentence, answered as any.
    h.receive(SERVER.inputDone('item_1', 'でこの季節のものなんだっけ？そうだね、やっぱりお正月だね。'));
    await h.settled();
    expect(h.calls.map((c) => c.body.messages[1].content)).toEqual(['でこの季節のものなんだっけ？', 'そうだね、やっぱりお正月だね。']);
    expect(h.lastText(rest)?.text).toBe('そうだね、やっぱりお正月だね。');
    // Each answer is paired with its own sentence.
    const opened = h.of('segmentOpened').map((e) => e.payload);
    const closedOrigin = (ref: number) => h.of('segmentClosed').find((e) => e.payload.ref === ref)?.payload.origin ?? opened.find((p) => p.ref === ref)?.origin;
    const answers = opened.filter((p) => p.side === 'translation');
    expect(answers.map((p) => p.origin)).toEqual([closedOrigin(1), closedOrigin(rest)]);
    expect(new Set(answers.map((p) => p.origin)).size).toBe(2);
    // The recognizer's last word began as the closed sentence did: nothing to say of it.
    expect(h.of('frame').filter((e) => e.payload.type === 'speech.rewritten')).toHaveLength(0);
  });

  it('does not close a sentence the recognizer is still rewriting', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('一'), sse('二')]);
    h.receive(SERVER.committed('item_1'), delta('今日は本当に寒いですね。明日もきっと寒いでしょ'));
    h.clock.advance(300);
    h.receive(delta('う'));
    // Stood 300 ms: not yet.
    expect(h.calls).toHaveLength(0);
    h.clock.advance(300);
    h.receive(delta('ね'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    expect(h.calls[0].body.messages[1].content).toBe('今日は本当に寒いですね。');
  });

  it('closes nothing more where the stretch ends right after its last sentence', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('一')]);
    h.receive(SERVER.committed('item_1'), delta('今日は本当に寒いですね。それでどうしようかなと'));
    h.clock.advance(400);
    h.receive(delta('思'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    // The recognizer's last word on the stretch takes what followed back.
    h.receive(SERVER.inputDone('item_1', '今日は本当に寒いですね。'));
    await h.settled();
    expect(h.calls).toHaveLength(1);
    const rest = h.of('segmentOpened').map((e) => e.payload).filter((p) => p.side === 'source')[1].ref;
    expect(h.lastText(rest)?.text).toBe('');
    expect(h.of('segmentClosed').map((e) => e.payload.ref)).toContain(rest);
  });

  it('finds what is left by its letters where the recognizer\u2019s last word rewrote the closed sentence, and says so in a frame', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('一'), sse('二')]);
    h.receive(SERVER.committed('item_1'), delta('今日は本当に寒いですね。それでどうしようかなと'));
    h.clock.advance(400);
    h.receive(delta('思'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    // A comma came and the full stop became another mark: the closed sentence stands as it was closed.
    h.receive(SERVER.inputDone('item_1', '今日は、本当に寒いですね！それでどうしようかなと思って。'));
    await h.settled();
    expect(h.calls.map((c) => c.body.messages[1].content)).toEqual(['今日は本当に寒いですね。', 'それでどうしようかなと思って。']);
    expect(h.of('frame').filter((e) => e.payload.type === 'speech.rewritten')).toHaveLength(1);
  });

  it('takes marks alone for nothing left: no caption of a full stop', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('一')]);
    h.receive(SERVER.committed('item_1'), delta('今日は本当に寒いですね。それでどうしようかなと'));
    h.clock.advance(400);
    h.receive(delta('思'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    // The recognizer's last word drops what followed and moves its full stop: all that is "left" is a mark.
    h.receive(SERVER.inputDone('item_1', '今日は本当に寒いですね！。'));
    await h.settled();
    expect(h.calls).toHaveLength(1);
    const rest = h.of('segmentOpened').map((e) => e.payload).filter((p) => p.side === 'source')[1].ref;
    expect(h.lastText(rest)?.text).toBe('');
    expect(h.of('segmentOpened').filter((e) => e.payload.side === 'translation')).toHaveLength(1);
  });

  it('answers a stretch whole where the recognizer writes it all at once', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('好')]);
    h.receive(...heard('item_1', '今日は本当に寒いですね。明日も寒いそうです。'));
    await h.settled();
    expect(h.calls.map((c) => c.body.messages[1].content)).toEqual(['今日は本当に寒いですね。明日も寒いそうです。']);
    expect(h.of('segmentOpened').map((e) => e.payload)).toEqual([
      { ref: 1, side: 'source', origin: 'item_1' },
      { ref: FIRST_REF + 1, side: 'translation', purpose: 'translation', origin: 'item_1' },
    ]);
  });
});

describe('a stretch in two languages, of a speaker who speaks both (fork)', () => {
  const delta = (text: string) => SERVER.inputDelta('item_1', text);
  const both = (config: LocalAIConfig) => {
    config.stages = {
      ...config.stages!, heard: 'auto',
      back: { own: 'zh-CN', language: 'ja', languages: ['ja'], stage: { kind: 'translate', model: 'back', baseUrl: '', system: 'Translate into Chinese', language: 'zh-CN' } },
    };
    delete config.stages.leakCheck;
  };
  const CHINESE = '今天我们去哪里吃饭比较好呢？';

  it('answers each sentence by its own writing, not by the stretch’s', async () => {
    const h = await live(SPEAKER, VIA_MODEL, [sse('今日はどこで食べるのがいいかな？'), sse('我想吃拉面，正在想怎么办。')], K, both);
    // Their own language, then the other side's without a pause: the stretch so far is mostly kana.
    h.receive(SERVER.committed('item_1'), delta(`${CHINESE}ラーメンがたべたいんですけどね、どうしようかなとおもっ`));
    expect(h.lastText(1)).toMatchObject({ language: 'ja' });
    h.clock.advance(400);
    h.receive(delta('て'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    // Chinese: translated forward, and labelled as what it is.
    expect(h.calls[0].body.model).toBe('hy-mt2-1.8b');
    expect(h.lastText(1)).toMatchObject({ text: CHINESE, language: 'zh' });
    h.receive(SERVER.inputDone('item_1', `${CHINESE}ラーメンがたべたいんですけどね、どうしようかなとおもっています。`));
    await h.settled();
    // What is left is Japanese: translated back into their own.
    expect(h.calls.map((c) => c.body.model)).toEqual(['hy-mt2-1.8b', 'back']);
    const rest = h.of('segmentOpened').map((e) => e.payload).filter((p) => p.side === 'source')[1].ref;
    expect(h.lastText(rest)).toMatchObject({ language: 'ja' });
    await h.session.stop();
  });

  it('does not close a sentence written in a script of neither: the recognizer reads the stretch again at its end', async () => {
    const h = await live(SPEAKER, VIA_MODEL, [sse('今日はどこで食べるのがいいかな？')], K, both);
    h.receive(SERVER.committed('item_1'), delta('क्यों हो आप कहाँ जा रहे हैं？आज हम कहाँ खाना खाएँगे यह सोच रहा'));
    h.clock.advance(400);
    h.receive(delta(' हूँ'));
    h.clock.advance(400);
    h.receive(delta('।'));
    expect(h.calls).toHaveLength(0);
    expect(h.of('segmentOpened').map((e) => e.payload).filter((p) => p.side === 'source')).toHaveLength(1);
    h.receive(SERVER.inputDone('item_1', CHINESE));
    await h.settled();
    expect(h.calls.map((c) => c.body.messages[1].content)).toEqual([CHINESE]);
    expect(h.lastText(1)).toMatchObject({ text: CHINESE, language: 'zh' });
    await h.session.stop();
  });

  it('still answers a stretch in one language as before, where two languages share their letters', async () => {
    const context = { ...SPEAKER, direction: { source: 'en', target: 'fr' } };
    const latin = (config: LocalAIConfig) => {
      config.stages = {
        ...config.stages!, heard: 'auto',
        back: { own: 'en', language: 'fr', languages: ['fr'], stage: { kind: 'translate', model: 'back', baseUrl: '', system: 'Translate into English', language: 'en' } },
      };
      delete config.stages.leakCheck;
    };
    const h = await live(context, VIA_MODEL, [sse('one'), sse('two')], K, latin);
    h.receive(SERVER.committed('item_1'), delta('Non merci pas maintenant vraiment pas. Je passerai demain matin vers neuf heur'));
    h.clock.advance(400);
    h.receive(delta('es'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    expect(h.calls[0].body.model).toBe('back');
    await h.session.stop();
  });
});

describe('a coached speaker’s stretch of several sentences', () => {
  it('is answered whole: the feedback is on what they said', async () => {
    const h = await live(SPEAKER, { coach: true, coachServerModel: 'qwen3-4b', translateServerModel: 'hy-mt2-1.8b' }, [sse('✓')]);
    h.receive(SERVER.committed('item_1'), SERVER.inputDelta('item_1', '昨日映画を見ました。とても'));
    h.clock.advance(500);
    h.receive(SERVER.inputDelta('item_1', '面白かった'));
    h.clock.advance(500);
    h.receive(SERVER.inputDelta('item_1', 'です。'));
    expect(h.calls).toHaveLength(0);
    expect(h.of('segmentOpened').filter((e) => e.payload.side === 'source')).toHaveLength(1);
  });
});

describe('a sentence the speaker stops at, the stretch still open', () => {
  it('is not closed, however long the stop: the recognizer ends whatever it has heard so far with a full stop', async () => {
    // Closing it after 0.9 s was tried and cut "お正月の。" from "イメージあるよね。" (measured 2026-10-06).
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('是啊，会想到新年呢。')]);
    h.receive(SERVER.committed('item_1'), SERVER.inputDelta('item_1', 'そうだね、やっぱりお正月の。'));
    h.clock.advance(5000);
    expect(h.calls).toHaveLength(0);
    expect(h.clock.pending()).toBe(0);
    expect(h.of('segmentClosed')).toHaveLength(0);
    h.receive(SERVER.inputDone('item_1', 'そうだね、やっぱりお正月のイメージあるよね。'));
    await h.settled();
    expect(h.calls.map((c) => c.body.messages[1].content)).toEqual(['そうだね、やっぱりお正月のイメージあるよね。']);
  });
});

describe('a translator that takes the sentence said before', () => {
  const taking = (config: LocalAIConfig) => {
    const speech = config.stages?.speech as { wrap?: string; wrapAfter?: string } | null | undefined;
    if (speech) { speech.wrap = 'T:{{TEXT}}'; speech.wrapAfter = 'B:{{BEFORE}}|T:{{TEXT}}'; }
  };

  it('is told what this side said last, while that is recent — and asked alone otherwise', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('一'), sse('二'), sse('三')], K, taking);
    h.receive(...heard('item_1', '彼女は医者です。'));
    await h.settled();
    // The first of a talk: nothing before it.
    expect(h.calls[0].body.messages.slice(-1)[0]?.content).toBe('T:彼女は医者です。');
    h.clock.advance(3000);
    h.receive(...heard('item_2', '去年から働いています。'));
    await h.settled();
    expect(h.calls[1].body.messages.slice(-1)[0]?.content).toBe('B:彼女は医者です。|T:去年から働いています。');
    // Long after: it is no longer what this is said about.
    h.clock.advance(16_000);
    h.receive(...heard('item_3', 'そうですか。'));
    await h.settled();
    expect(h.calls[2].body.messages.slice(-1)[0]?.content).toBe('T:そうですか。');
  });

  it('is asked alone where its request has no place for one', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('一'), sse('二')]);
    h.receive(...heard('item_1', '彼女は医者です。'), ...heard('item_2', '去年から働いています。'));
    await h.settled();
    expect(h.calls.map((c) => c.body.messages.slice(-1)[0]?.content)).toEqual(['彼女は医者です。', '去年から働いています。']);
  });
});

describe('a leg told to answer a stretch whole', () => {
  it('closes no sentence before the recognizer closes the stretch: the user\u2019s switch', async () => {
    const whole = (config: LocalAIConfig) => { if (config.stages) config.stages.whole = true; };
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('一')], K, whole);
    h.receive(SERVER.committed('item_1'), SERVER.inputDelta('item_1', '今日は本当に寒いですね。明日もきっと寒いでしょ'));
    h.clock.advance(1000);
    h.receive(SERVER.inputDelta('item_1', 'うね'));
    h.clock.advance(1000);
    expect(h.calls).toHaveLength(0);
    h.receive(SERVER.inputDone('item_1', '今日は本当に寒いですね。明日もきっと寒いでしょうね。'));
    await h.settled();
    expect(h.calls.map((c) => c.body.messages.slice(-1)[0]?.content)).toEqual(['今日は本当に寒いですね。明日もきっと寒いでしょうね。']);
    expect(h.of('segmentOpened').filter((e) => e.payload.side === 'source')).toHaveLength(1);
  });

  it('is what the setting builds: sentence by sentence unless switched off', () => {
    const on = buildLocalAI(PARTICIPANT, { ...LOCALAI_DEFAULTS, ...VIA_MODEL }, shared);
    const off = buildLocalAI(PARTICIPANT, { ...LOCALAI_DEFAULTS, ...VIA_MODEL, translateBySentence: false }, shared);
    if ('refused' in on || 'refused' in off) throw new Error('refused');
    expect(LOCALAI_DEFAULTS.translateBySentence).toBe(true);
    expect(on.stages?.whole).toBeUndefined();
    expect(off.stages?.whole).toBe(true);
  });
});


describe('retired app-model recognition', () => {
  it('rejects a local hearing config with no native engine or API', async () => {
    const { events, log } = recordEvents();
    const { clock } = trackedClock();
    const config = buildLocalAI(SPEAKER, { ...LOCALAI_DEFAULTS, ...VIA_MODEL }, shared);
    if ('refused' in config) throw new Error(config.refused);
    config.device = { modelId: 'sensevoice-int8', streaming: false, vad: { threshold: 0.5, minSilenceDuration: 0.5, minSpeechDuration: 0.1, maxSpeechDuration: 10 } };
    const fetch = vi.fn();
    await expect(createPipelineAdapter({ fetch }).start({ context: SPEAKER, config, credentials: K, clock, signal: new AbortController().signal }, events))
      .rejects.toThrow('Recognition requires a native engine or an API');
    expect(fetch).not.toHaveBeenCalled();
    expect(log.some((e) => e.kind === 'segmentOpened')).toBe(false);
  });
});

describe('the other side’s second language, lit by hand (fork)', () => {
  const LIT: Partial<LocalAISettings> = { ...VIA_MODEL, theyAlso: ['en'], theyLit: 'en', asrDetectOther: true };

  it('is built on the user’s leg alone, and not into "any language" or none', () => {
    expect(buildLocalAI(SPEAKER, { ...LOCALAI_DEFAULTS, ...LIT }, shared)).toMatchObject({ stages: { into: { kind: 'translate', language: 'en' } } });
    expect((buildLocalAI(PARTICIPANT, { ...LOCALAI_DEFAULTS, ...LIT }, shared) as LocalAIConfig).stages?.into).toBeUndefined();
    expect((buildLocalAI(SPEAKER, { ...LOCALAI_DEFAULTS, ...LIT, theyLit: 'auto', theyAlso: ['auto'] }, shared) as LocalAIConfig).stages?.into).toBeUndefined();
    expect((buildLocalAI(SPEAKER, { ...LOCALAI_DEFAULTS, ...LIT, theyLit: '', asrDetectOther: false }, shared) as LocalAIConfig).stages?.into).toBeUndefined();
  });

  it('translates what is said, and what is typed, into it too: a second answer beside the first, after it', async () => {
    // Without the loudspeaker check, which earlier legs in this file, never stopped, would hold the sentence for.
    const h = await live(SPEAKER, LIT, [sse('次のワールドに行こう'), sse("Let's go to the next world"), sse('はい'), sse('Yes')], K, (config) => { delete config.stages!.leakCheck; });
    h.receive(...heard('first', '我们去下一个世界吧'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(2));
    await h.settled();
    const answers = h.of('segmentOpened').filter((e) => e.payload.side === 'translation').map((e) => e.payload);
    expect(answers).toEqual([
      { ref: FIRST_REF + 1, side: 'translation', purpose: 'translation', origin: 'first' },
      { ref: FIRST_REF + 2, side: 'translation', purpose: 'translation', origin: 'first' },
    ]);
    expect(h.lastText(FIRST_REF + 2)).toMatchObject({ text: "Let's go to the next world", language: 'en' });
    h.session.appendText('是');
    await vi.waitFor(() => expect(h.calls).toHaveLength(4));
    await h.settled();
    expect(h.of('segmentText').filter((e) => e.payload.ref > FIRST_REF + 2 && e.payload.language === 'en').pop()?.payload.text).toBe('Yes');
  });
});

describe('a sentence in one of two lit languages of theirs, which the user speaks too (fork)', () => {
  const api = { ...VIA_MODEL, asrVia: 'api' as const, asrApiBaseUrl: 'http://127.0.0.1:9000/v1', asrApiModel: 'whisper' };

  it('is built to go into the other lit one and back into the user’s own; nothing is built for a language not lit', () => {
    const lit = { ...api, speakAlso: ['en', 'ko'], theyAlso: ['ja', 'en'], theyLit: 'en', asrDetectOther: true };
    const built = buildLocalAI(SPEAKER, { ...LOCALAI_DEFAULTS, ...lit }, shared) as LocalAIConfig;
    expect(built.stages?.cross).toEqual([{ language: 'en', stage: expect.objectContaining({ kind: 'translate', language: 'ja' }) }]);
    expect(built.stages?.back?.stage).toMatchObject({ kind: 'translate', language: 'zh-CN' });
    expect(built.stages?.back?.languages).toEqual(['en']);
    // Korean is one the user speaks, and not lit for them: the user is not heard in it.
    const dark = buildLocalAI(SPEAKER, { ...LOCALAI_DEFAULTS, ...api, speakAlso: ['ko'] }, shared) as LocalAIConfig;
    expect(dark.stages?.back).toBeUndefined();
    expect(dark.stages?.heard).toBeUndefined();
  });

  it.each([
    { language: 'en', target: 'ja', said: "Let's go to the next world, everyone", translated: '次のワールドに行こう' },
    { language: 'ja', target: 'en', said: '次のワールドに行こう', translated: "Let's go to the next world, everyone" },
  ])('answers $language with the other lit language first and the user’s own second', async ({ language, target, said, translated }) => {
    const crossing = (config: LocalAIConfig) => {
      config.stages = {
        ...config.stages!, heard: 'auto',
        back: { own: 'zh-CN', language, languages: [language], stage: { kind: 'translate', model: 'back', baseUrl: '', system: 'Translate into Chinese', language: 'zh-CN' } },
        cross: [{ language, stage: { kind: 'translate', model: 'across', baseUrl: '', system: `Translate into ${target}`, language: target } }],
      };
      delete config.stages.leakCheck;
    };
    const h = await live(SPEAKER, VIA_MODEL, [sse(translated), sse('我们去下一个世界吧'), sse('次へ'), sse(translated), sse('我们去下一个世界吧')], K, crossing);
    h.receive(...heard('first', said));
    await h.settled();
    expect(h.calls.map((c) => c.body.model)).toEqual(['across', 'back']);
    expect(h.calls.map((c) => c.body.messages.slice(-1)[0]?.content)).toEqual([said, said]);
    expect(h.of('segmentOpened').filter((e) => e.payload.side === 'translation').map((e) => e.payload)).toEqual([
      { ref: FIRST_REF + 1, side: 'translation', purpose: 'translation', origin: 'first' },
      { ref: FIRST_REF + 2, side: 'translation', purpose: 'translation', accompaniesTranslation: true, origin: 'first' },
    ]);
    expect(h.lastText(FIRST_REF + 1)).toMatchObject({ text: translated, language: target });
    expect(h.lastText(FIRST_REF + 2)).toMatchObject({ text: '我们去下一个世界吧', language: 'zh-CN' });
    h.receive(...heard('second', '我们走吧大家一起去'));
    await h.settled();
    expect(h.calls.map((c) => c.body.model)).toEqual(['across', 'back', 'hy-mt2-1.8b']);
    expect(h.of('segmentOpened').filter((e) => e.payload.side === 'translation' && e.payload.origin === 'second')).toHaveLength(1);
    h.session.appendText(said);
    await h.settled();
    expect(h.calls.slice(3).map((c) => c.body.model)).toEqual(['across', 'back']);
    expect(h.calls.slice(3).map((c) => c.body.messages.slice(-1)[0]?.content)).toEqual([said, said]);
    const typed = h.of('segmentOpened').filter((e) => e.payload.side === 'translation' && e.payload.origin === 'sokuji_typed_1').map((e) => e.payload);
    expect(typed).toEqual([
      { ref: expect.any(Number), side: 'translation', purpose: 'translation', origin: 'sokuji_typed_1' },
      { ref: expect.any(Number), side: 'translation', purpose: 'translation', accompaniesTranslation: true, origin: 'sokuji_typed_1' },
    ]);
    expect(h.lastText(typed[0].ref)).toMatchObject({ text: translated, language: target });
    expect(h.lastText(typed[1].ref)).toMatchObject({ text: '我们去下一个世界吧', language: 'zh-CN' });
    await h.session.stop();
  });
});

describe('a sentence translated while it is still being said (fork)', () => {
  const delta = (text: string) => SERVER.inputDelta('item_1', text);
  const revising = (config: LocalAIConfig) => {
    config.stages = { ...config.stages!, speech: { ...config.stages!.speech!, revise: { source: 'Japanese', target: 'Chinese' } } };
    delete config.stages.leakCheck;
  };
  const user = (call: { body: { messages: Array<{ role: string; content: string }> } }) => call.body.messages.filter((m) => m.role === 'user').pop()!.content;
  const translations = (h: Awaited<ReturnType<typeof live>>) => h.of('segmentOpened').map((e) => e.payload).filter((p) => p.side === 'translation');

  it('shows what the model writes meanwhile, tells it its last answer, and translates the closed sentence whole in the same place', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('药。'), sse('药。先吃一点比较好'), sse('药。先吃一点可能比较好。')], K, revising);
    h.receive(SERVER.committed('item_1'), delta('薬を。一応'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    // The first time: its plain request, with nothing before.
    expect(user(h.calls[0])).toBe('Translate the following text from Japanese into Chinese. Note that you should only output the translated result without any additional explanation:\n\n薬を。一応');
    await vi.waitFor(() => expect(translations(h)).toHaveLength(1));
    const shown = translations(h)[0];
    expect(shown.origin).toBe(h.of('segmentOpened')[0].payload.origin);
    expect(h.lastText(shown.ref)?.text).toBe('药。');
    // More of it: told what it was given and what it answered.
    h.receive(delta('飲んどいた方がいい'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(2));
    expect(user(h.calls[1])).toContain('Previous version of the current source:\n薬を。一応\n\nPrevious translation of the current source:\n药。\n\n');
    expect(user(h.calls[1]).endsWith('[Source Text]\n薬を。一応飲んどいた方がいい')).toBe(true);
    await vi.waitFor(() => expect(h.lastText(shown.ref)?.text).toBe('药。先吃一点比较好'));
    expect(h.of('segmentClosed').some((e) => e.payload.ref === shown.ref)).toBe(false);
    // Closed: asked once more, whole, as any sentence is — and its answer takes the place of what was shown.
    h.receive(SERVER.inputDone('item_1', '薬を。一応飲んどいた方がいいかもしれない。'));
    await h.settled();
    expect(h.calls).toHaveLength(3);
    expect(JSON.stringify(h.calls[2].body)).not.toContain('Previous translation');
    expect(translations(h)).toHaveLength(1);
    expect(h.lastText(shown.ref)?.text).toBe('药。先吃一点可能比较好。');
    expect(h.of('segmentClosed').some((e) => e.payload.ref === shown.ref)).toBe(true);
    await h.session.stop();
  });

  it('asks only about the newest text while a request is under way, and nothing once the sentence has closed', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, ['hang', sse('整句的翻译。')], K, revising);
    h.receive(SERVER.committed('item_1'), delta('今日は'), delta('いい天気'), delta('ですね'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(1));
    expect(user(h.calls[0]).endsWith('今日は')).toBe(true);
    h.receive(SERVER.inputDone('item_1', '今日はいい天気ですね。'));
    await h.settled();
    // The request under way was dropped with the sentence's closing; what waited behind it was never sent.
    expect(h.calls[0].signal?.aborted).toBe(true);
    expect(h.calls).toHaveLength(2);
    expect(translations(h)).toHaveLength(1);
    expect(h.lastText(translations(h)[0].ref)?.text).toBe('整句的翻译。');
    await h.session.stop();
  });

  it('keeps what shows when the model says nothing yet, and takes away what it showed of a sentence nothing translates', async () => {
    // Detected, and it turns out to be in the reader's own language: shown as said, its early translation gone.
    const detecting = (config: LocalAIConfig) => {
      config.stages = { ...config.stages!, heard: 'auto', speech: { ...config.stages!.speech!, revise: { target: 'Chinese' } } };
      delete config.stages.leakCheck;
    };
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('拉面'), sse('')], K, detecting);
    h.receive(SERVER.committed('item_1'), delta('ラーメンがたべ'));
    await vi.waitFor(() => expect(translations(h)).toHaveLength(1));
    const shown = translations(h)[0];
    // The sentence's own language is told, where the leg's is left to be detected.
    expect(user(h.calls[0])).toContain('from Japanese into Chinese');
    h.receive(delta('たいんです'));
    await vi.waitFor(() => expect(h.calls).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.lastText(shown.ref)?.text).toBe('拉面');
    h.receive(SERVER.inputDone('item_1', '今天我们去哪里吃饭比较好呢？'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.calls).toHaveLength(2);
    expect(h.lastText(shown.ref)?.text).toBe('');
    expect(h.of('segmentClosed').some((e) => e.payload.ref === shown.ref)).toBe(true);
    await h.session.stop();
  });

  it('does the same of a stretch answered whole, when it closes', async () => {
    const whole = (config: LocalAIConfig) => { revising(config); config.stages = { ...config.stages!, whole: true }; };
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('今天'), sse('今天天气很好。')], K, whole);
    h.receive(SERVER.committed('item_1'), delta('今日はいい'));
    await vi.waitFor(() => expect(translations(h)).toHaveLength(1));
    expect(h.lastText(translations(h)[0].ref)?.text).toBe('今天');
    h.receive(SERVER.inputDone('item_1', '今日はいい天気ですね。'));
    await h.settled();
    expect(h.calls).toHaveLength(2);
    expect(translations(h)).toHaveLength(1);
    expect(h.lastText(translations(h)[0].ref)?.text).toBe('今天天气很好。');
    await h.session.stop();
  });

  it('says so when the whole translation says nothing, though what was written meanwhile stays (fork)', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('今天'), sse('')], K, revising);
    h.receive(SERVER.committed('item_1'), delta('今日はいい'));
    await vi.waitFor(() => expect(translations(h)).toHaveLength(1));
    h.receive(SERVER.inputDone('item_1', '今日はいい天気ですね。'));
    await h.settled();
    expect(h.lastText(translations(h)[0].ref)?.text).toBe('今天');
    expect(h.of('degraded').map((e) => e.payload.code)).toEqual(['translation_failed']);
    await h.session.stop();
  });

  it('asks nothing meanwhile of a model that does not revise', async () => {
    const h = await live(PARTICIPANT, VIA_MODEL, [sse('今天天气很好。')], K, (config) => { delete config.stages!.leakCheck; });
    h.receive(SERVER.committed('item_1'), delta('今日はいい天気'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.calls).toHaveLength(0);
    h.receive(SERVER.inputDone('item_1', '今日はいい天気ですね。'));
    await h.settled();
    expect(h.calls).toHaveLength(1);
    await h.session.stop();
  });
});
