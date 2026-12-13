/**
 * Fork: one answer from a text model over OpenAI's chat-completions wire —
 * the protocol LocalAI, Ollama, LM Studio, llama.cpp's server and most
 * hosted APIs speak. Streamed when the server streams, so a translation
 * shows as it is written; a server that answers whole is read whole. Pure
 * but for the `fetch` and the clock it is handed.
 */
import type { Clock } from '../../lib/contract/clock';
import { phoneKey } from '../../lib/lan/phoneKeys';

/** How long one answer may take, from the request to its last token. */
/**
 * What a request with no key carries as its Bearer token. A server that asks
 * for no key takes any — the OpenAI clients always send one — and a LocalAI
 * needs to see one: a POST from a page with no Authorization header is asked
 * for a CSRF token and refused (`missing csrf token in request header`,
 * measured 2026-10-04 on the Mac: with any Bearer token it answers).
 */
export const NO_KEY = 'no-key';

export const TEXT_TIMEOUT_MS = 60_000;

export interface TextRequest {
  /** The chat-completions URL (`chatUrl`). */
  url: string;
  model: string;
  /** Sent as a Bearer token when present; never framed or worded. */
  key?: string;
  /** Blank: no system message is sent — a translation model asked in its own form, all of it in `user`. */
  system: string;
  /** Worked examples, sent as earlier turns of the chat: what was said, and the answer shown as the model's own. */
  shots?: ReadonlyArray<{ said: string; answer: string }>;
  user: string;
  /**
   * The pair being translated, for a server that runs a translation model
   * and has to be told it — another Kotomimi sharing its own models
   * (`src/lib/lan`). Sent as `source_language` and `target_language`, and
   * only when set: a hosted API may refuse a field it does not know.
   */
  pair?: { source: string; target: string };
  /** With `pair`: the sentence this side said just before, as `previous_text` — another Kotomimi words it into the request of a model that takes one, as this computer does (`wrapAfter`). */
  previous?: string;
  /** What else the body carries: the sampling a model's makers name (`nativeTranslators.ts`). Never the model, the stream or the messages. */
  extra?: Readonly<Record<string, unknown>>;
  /** How long the answer may take, retries and their waits included. Absent: `TEXT_TIMEOUT_MS`. */
  timeoutMs?: number;
  /**
   * How many times a "busy" (429) or "no memory now" (503) is asked again, after the wait its `Retry-After` names.
   * Absent: none — the refusal is thrown, as from any other server. Only a phone that lends its models is given any
   * (`phoneText.ts`): it does one thing at a time and loads a model on demand, and says when to come back.
   */
  busyRetries?: number;
}

export interface TextDeps {
  fetch: typeof fetch;
  clock: Clock;
  /** Aborts the request: the session stopped. */
  signal: AbortSignal;
  /** The answer so far, each time it grows: what is shown, reasoning already taken out. */
  onText?(text: string): void;
  /**
   * Fork: where the answer so far is to be cut and the request ended, as a count of its UTF-16 units; -1 to go on.
   * For a model that has lost its way (`runaway.ts`): what it would still write is not waited for.
   */
  cutAt?(text: string): number;
}

export interface TextAnswer {
  text: string;
  /** From the request to the first visible text; absent when none came before the end. */
  firstMs?: number;
  totalMs: number;
  /**
   * The model the server says answered, where it says: another Kotomimi leaves a blank model to itself
   * (`src/lib/lan/translator.ts`), so the one that ran is only known from its answer. Absent: the server
   * named none (the request's own model is what it ran).
   */
  model?: string;
}

/** An OpenAI-style base URL as its chat-completions URL: `http://host:11434/v1` → `http://host:11434/v1/chat/completions`. A URL that already names the path is kept. */
export function chatUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  return /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
}

/** The base URL of the text models a Realtime server serves beside its socket: `ws://host:8080/v1/realtime` → `http://host:8080/v1`. */
export function httpBaseOf(realtimeEndpoint: string): string {
  return realtimeEndpoint.replace(/^ws/, 'http').replace(/\/realtime$/, '');
}

/**
 * What of an answer is shown: a reasoning model's `<think>…</think>` is not,
 * nor one still open at the end (it is mid-thought), and the rest is
 * trimmed.
 */
export function visibleText(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<think>[\s\S]*$/, '').trim();
}

interface Chunk { model?: unknown; choices?: Array<{ delta?: { content?: unknown }; message?: { content?: unknown } }>; error?: { message?: unknown } }

/** The server's own words for a refusal, when it sent any. */
async function refusal(response: Response): Promise<string> {
  const body = (await response.json().catch(() => null)) as Chunk | null;
  const said = typeof body?.error?.message === 'string' ? body.error.message : '';
  return `HTTP ${response.status}${said ? `: ${said}` : ''}`;
}

/** The wait a `Retry-After` of seconds names, held between half a second and ten; two seconds where it names none (or a date). */
export function retryAfterMs(header: string | null): number {
  const seconds = header !== null && /^\s*\d+(\.\d+)?\s*$/.test(header) ? Number(header) : 2;
  return Math.min(Math.max(seconds * 1000, 500), 10_000);
}

/** Waits `ms` on the clock; rejects as soon as `signal` aborts. */
function pause(clock: Clock, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const onAbort = () => { cancel(); reject(signal.reason ?? new Error('aborted')); };
    const cancel = clock.setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function completeText(request: TextRequest, deps: TextDeps): Promise<TextAnswer> {
  const { clock, signal } = deps;
  if (signal.aborted) throw signal.reason ?? new Error('aborted');
  const started = clock.now();
  const controller = new AbortController();
  let timedOut = false;
  const limit = request.timeoutMs ?? TEXT_TIMEOUT_MS;
  const cancelTimer = clock.setTimeout(() => { timedOut = true; controller.abort(); }, limit);
  const onAbort = () => controller.abort(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  let raw = '';
  let shown = '';
  let firstMs: number | undefined;
  /** Cut by `cutAt`: the answer is what was kept, and the request is over. */
  let cut = false;
  const grow = (piece: string) => {
    if (cut) return;
    raw += piece;
    const now = visibleText(raw);
    if (now === shown) return;
    const at = deps.cutAt?.(now) ?? -1;
    shown = at < 0 ? now : now.slice(0, at).trimEnd();
    if (firstMs === undefined && shown) firstMs = clock.now() - started;
    deps.onText?.(shown);
    if (at >= 0) { cut = true; controller.abort(); }
  };
  const body = JSON.stringify({
    ...(request.extra ?? {}),
    model: request.model,
    stream: true,
    ...(request.pair ? { source_language: request.pair.source, target_language: request.pair.target, ...(request.previous ? { previous_text: request.previous } : {}) } : {}),
    messages: [
      ...(request.system ? [{ role: 'system', content: request.system }] : []),
      ...(request.shots ?? []).flatMap((shot) => [{ role: 'user', content: shot.said }, { role: 'assistant', content: shot.answer }]),
      { role: 'user', content: request.user },
    ],
  });
  try {
    let response: Response;
    // Asked again after a busy answer, as many times as allowed, all within the one bound above.
    for (let tries = 0; ; tries += 1) {
      response = await deps.fetch(request.url, {
        method: 'POST',
        // A phone's own key where it asks for one (`phoneKeys.ts`): its base is the request's address.
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${request.key || phoneKey(request.url) || NO_KEY}` },
        body,
        signal: controller.signal,
      });
      if ((response.status !== 429 && response.status !== 503) || tries >= (request.busyRetries ?? 0)) break;
      // The refusal's own body is not wanted: let it go before waiting.
      await response.body?.cancel().catch(() => undefined);
      await pause(clock, retryAfterMs(response.headers.get('retry-after')), controller.signal);
    }
    if (!response.ok) throw new Error(await refusal(response));
    // The model the server says it ran, where it says (another Kotomimi chooses a blank request's model itself).
    let served: string | undefined;
    const named = (chunk: Chunk): void => {
      if (typeof chunk.model === 'string' && chunk.model.trim()) served = chunk.model.trim();
    };
    if (!(response.headers.get('content-type') ?? '').includes('text/event-stream') || !response.body) {
      // A server that does not stream: the whole answer in one body.
      const body = (await response.json()) as Chunk;
      named(body);
      const content = body.choices?.[0]?.message?.content;
      if (typeof content === 'string') grow(content);
    } else {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      let finished = false;
      const take = (line: string): void => {
        const data = line.startsWith('data:') ? line.slice(5).trim() : '';
        if (!data) return;
        if (data === '[DONE]') { finished = true; return; }
        let chunk: Chunk;
        try { chunk = JSON.parse(data) as Chunk; } catch { return; }
        if (typeof chunk.error?.message === 'string') throw new Error(chunk.error.message);
        named(chunk);
        const piece = chunk.choices?.[0]?.delta?.content;
        if (typeof piece === 'string' && piece) grow(piece);
      };
      try {
        while (!finished && !cut) {
          const { done, value } = await reader.read();
          if (done) {
            // The last line may have no line break.
            take(pending + decoder.decode());
            break;
          }
          pending += decoder.decode(value, { stream: true });
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          for (const line of lines) {
            take(line);
            if (finished || cut) break;
          }
        }
      } finally {
        // A terminal event or a refusal can arrive before the HTTP body ends.
        void reader.cancel().catch(() => undefined);
      }
    }
    return { text: shown, ...(firstMs !== undefined ? { firstMs } : {}), totalMs: clock.now() - started, ...(served ? { model: served } : {}) };
  } catch (error) {
    // Ended here on purpose: the reading that the abort broke off is not a failure.
    if (cut) return { text: shown, ...(firstMs !== undefined ? { firstMs } : {}), totalMs: clock.now() - started };
    if (timedOut) throw new Error(`The model did not finish within ${limit / 1000} s.`);
    throw error;
  } finally {
    cancelTimer();
    signal.removeEventListener('abort', onAbort);
  }
}
