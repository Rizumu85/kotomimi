/**
 * Fork: what each model a LocalAI check found is for, and which a slot of
 * the settings may choose from. Apart from `localai.ts` so the settings view
 * can read it without importing the provider that imports the view. Pure.
 */
import type { ModelOption } from '../../lib/provider/types';

/**
 * What a model on the Realtime server is for: a pipeline the socket runs, a
 * recognizer, a text model, a translation model that is no chat model
 * (another Kotomimi's own, `src/lib/lan`), a voice, or something no stage
 * uses (a VAD).
 */
export type LocalAIModelKind = 'pipeline' | 'asr' | 'text' | 'translate' | 'feedback' | 'voice' | 'other';

/** The name another Kotomimi gives as the owner of every model it shares. */
export const KOTOMIMI_HOST = 'kotomimi';

/** A model the check found: the Realtime server's own — with its kind, when the server says — or one a stage's other server lists (`from`). */
export interface LocalAIModel extends ModelOption {
  kind?: LocalAIModelKind;
  /** Listed by the translation or the feedback model's own server, or by the speech recognition API — not the Realtime server. */
  from?: 'translate' | 'coach' | 'asr' | 'voice';
  /** Served by another Kotomimi: it translates a named pair, and takes any of its recognizers in any session. */
  host?: typeof KOTOMIMI_HOST;
  /** The languages it takes, as another Kotomimi lists them (`src/lib/lan/protocol.ts`); empty or absent: any. */
  languages?: readonly string[];
  /** Can arbitrate between two installed language models of this family. */
  bilingual?: boolean;
  /** And between three (`src/lib/lan/protocol.ts`). */
  trilingual?: boolean;
  /** A translation model that translates one way only, `[source, target]` (`src/lib/lan/protocol.ts`); absent: both ways. */
  pair?: readonly string[];
}

/**
 * A model's kind from LocalAI's `/v1/models/capabilities`: `transcript` is a
 * recognizer, `chat` or `completion` a text model, `translate` a translation
 * model, `tts` a voice, and a model with no capability of its own is a
 * pipeline — it only strings other models together. Anything else (`vad`,
 * `embeddings`) no stage here uses.
 */
export function kindOf(capabilities: unknown): LocalAIModelKind {
  const list = Array.isArray(capabilities) ? capabilities.filter((c): c is string => typeof c === 'string') : [];
  if (list.includes('transcript')) return 'asr';
  if (list.includes('chat') || list.includes('completion')) return 'text';
  if (list.includes('translate')) return 'translate';
  // Another Kotomimi's feedback model (`src/lib/lan/protocol.ts`): lent for grammar feedback, and for that alone.
  if (list.includes('feedback')) return 'feedback';
  if (list.includes('tts')) return 'voice';
  return list.length === 0 ? 'pipeline' : 'other';
}

/** The slots a model is chosen for. */
export type LocalAIModelSlot = 'pipeline' | 'asr' | 'translate' | 'coach' | 'voice';

/** The kinds that can do a slot's work: a translation model translates, and gives no feedback. */
const KINDS: Readonly<Record<LocalAIModelSlot, readonly LocalAIModelKind[]>> = {
  pipeline: ['pipeline'],
  asr: ['asr'],
  translate: ['text', 'translate'],
  coach: ['text', 'feedback'],
  voice: ['voice'],
};

/**
 * The models a slot may choose from: only the ones that can do its work. The
 * text slots read their own server's list when they name one. A server that
 * says nothing of its models' kinds (not a LocalAI) leaves every model in
 * every slot, as before — nothing is hidden on a guess.
 */
export function modelsFor(models: readonly LocalAIModel[], slot: LocalAIModelSlot, ownServer = true): LocalAIModel[] {
  if ((slot === 'translate' || slot === 'coach') && !ownServer) return models.filter((m) => m.from === slot && (m.kind === undefined || KINDS[slot].includes(m.kind)));
  const server = models.filter((m) => m.from === undefined);
  if (!server.some((m) => m.kind !== undefined)) return server;
  return server.filter((m) => m.kind !== undefined && KINDS[slot].includes(m.kind));
}

/**
 * Whether a model another Kotomimi lists translates a pair. Its `pair` (a directional model) decides when it has
 * one; otherwise its languages: none means any, or a server that says nothing of them — nothing is hidden on a
 * guess. This is the page's side of `nativeTranslates` and `isTranslationModelCompatible`, for what the device
 * itself chose.
 */
export function fitsPair(model: Pick<LocalAIModel, 'languages' | 'pair'>, source: string, target: string): boolean {
  const base = (code: string): string => code.trim().toLowerCase().split(/[-_]/)[0];
  if (model.pair && model.pair.length === 2) return base(model.pair[0]!) === base(source) && base(model.pair[1]!) === base(target);
  const languages = (model.languages ?? []).map(base);
  if (languages.length === 0) return true;
  // The catalog's marker for a model of every language (`modelManifest.ts`): a device older than this page may send it.
  if (languages.includes('multilingual')) return true;
  return languages.includes(base(source)) && languages.includes(base(target));
}

/**
 * What the other device runs for the feedback slot left blank: the first text model it lists that can do the
 * work. Only a device that says what its models are for is asked this way (a LocalAI, another Kotomimi): on any
 * other, nothing is run on a guess, and the model has to be named. The translation has `translationDefault`,
 * which does not pick among several.
 */
export function serverDefaultModel(models: readonly LocalAIModel[]): string {
  if (!models.some((m) => m.from === undefined && m.kind !== undefined)) return '';
  return modelsFor(models, 'coach')[0]?.id ?? '';
}

/**
 * The translation model another device runs when none is named: the one it lists, where it lists exactly one
 * that translates. Several are not a choice — the server's list order is no reason to translate with one of
 * them (it changes as models are installed or removed), and nothing of the device says which takes this pair —
 * so the card asks for a model instead (`translate_unnamed`). A server that says nothing of its models is
 * never guessed at. The device's own pipeline is another matter (`translateInSession`): that is its choice.
 */
export function translationDefault(models: readonly LocalAIModel[]): string {
  if (!models.some((m) => m.from === undefined && m.kind !== undefined)) return '';
  const candidates = modelsFor(models, 'translate');
  return candidates.length === 1 ? candidates[0]!.id : '';
}

/** The Realtime server is another Kotomimi: every model it lists says so. */
export function isKotomimiServer(models: readonly LocalAIModel[]): boolean {
  return models.some((m) => m.from === undefined && m.host === KOTOMIMI_HOST);
}

/** How a readiness check's reason starts when the other device's address did not answer (`localai.ts`'s check; read by the stage cards). */
export const SERVER_SILENT = 'The other device could not be reached';
