/**
 * Fork: the native recognition engine as one more runner of the hearing
 * stage on this computer — beside the app's own models and a LocalAI
 * installed here. It is a runtime the app downloads and runs next to itself
 * (`electron/native-engine.js`), for a model the app's own workers cannot
 * run this fast: it writes while it listens.
 *
 * This module is what the settings and the readiness check read of it: the
 * models it has, which languages they hear, and — for a run that would use
 * it — whether it is ready, with the engine brought up when it is not.
 */
import { AdapterStartError } from '../../lib/contract/adapter';
import type { CheckResult } from '../../lib/provider/types';
import type { NativeEngineStatus } from '../../lib/native/nativeEngine';
import type { NativeLimits } from './nativeAsr';
import { useNativeCoachStore, useNativeEngineStore, useNativeTranslatorStore, useNativeVoiceStore } from '../../stores/nativeEngineStore';
import { useVoiceLibraryStore } from '../../stores/voiceLibraryStore';
import { useModelStorageStore } from '../../lib/native/modelStorage';
import { nativeVoice } from './nativeVoices';
import { nativeCoach } from './nativeCoaches';
import { nativeTranslates, nativeTranslator } from './nativeTranslators';

/** A model of the engine, as the settings show it. Its file, address and checksum are the main process's. */
export interface NativeModel {
  id: string;
  name: string;
  /** The whole download: the model, in bytes. The runtime itself is fetched with the first one. 0: the system fetches it, and does not say how large it is. */
  bytes: number;
  /** Estimated video memory while loaded, in MB. */
  vramMB: number;
  /** What it hears, in the app's base codes. */
  languages: readonly string[];
  /** How long one recognition of it may run, where that is not the default (`nativeAsr.ts`). */
  limits?: Partial<NativeLimits>;
  /**
   * It finds the language itself when told none: it can hear a leg whose language is left to be detected — among its
   * own `languages` (SenseVoice's five: told none, it writes any other as one of them).
   */
  detects?: boolean;
  /** The downloaded engine, when it is not audio.cpp. Apple Speech is identified by its prefix. */
  engine?: 'sherpa-onnx';
  /** False: CPU inference, with no graphics memory required. Absent: no promise about graphics memory. */
  usesGpu?: boolean;
  /** False: recognition terms must not be sent to this model. */
  takesHints?: boolean;
}

/**
 * The Mac's own speech recognition (`electron/apple-speech.js`): one model to
 * a language, since the system fetches each language's assets apart. Its
 * settled text comes ten seconds late while a recognition runs, and all at
 * once when it is closed: so one that has run ten seconds is closed at the
 * next gap between words — not where the detector cuts, which is in the
 * middle of one (measured: 「すごい大きいやつ」 came out as 「すごく。」 and
 * 「いやつ」) — and at a cut only once it has run twice as long.
 */
export const APPLE_PREFIX = 'apple-speech:';
const APPLE_LANGUAGES = ['ja', 'en', 'ko', 'zh', 'es', 'fr', 'de', 'it', 'pt', 'hi', 'yue'] as const;
const APPLE_LIMITS: Partial<NativeLimits> = { rollAfter: 10, rollAt: 20, rollHard: 28 };
export const isApple = (id: string | null | undefined): boolean => typeof id === 'string' && id.startsWith(APPLE_PREFIX);

/**
 * Qwen3-ASR in the native engine reads a stretch at a time, and the engine
 * keeps it live by reading the stretch again as it grows (`openWindow` in
 * `electron/native-engine.js`). A reading takes longer the longer the stretch,
 * and nothing of a stretch is translated before it ends: so a recognition is
 * begun again at a gap between words once it has run eight seconds, and where
 * the detector cuts once it is that old. Measured 2026-10-05 on the seven
 * clips, in the app: begun again after 10 s and at cuts after 20 s, 17.2 %;
 * after 8 s and at every cut, about the same but for one stretch cut short
 * enough to be read badly; after 8 s and at cuts after 8 s, 16.4 %, a line
 * every fifteen seconds at most. Its last words are a reading of the whole
 * stretch, which a slow computer takes seconds over: they are waited for
 * longer.
 */
const QWEN_LANGUAGES = ['zh', 'en', 'yue', 'ar', 'de', 'fr', 'es', 'pt', 'id', 'it', 'ko', 'ru', 'th', 'vi', 'ja', 'tr', 'hi', 'ms', 'nl', 'sv', 'da', 'fi', 'pl', 'cs', 'fil', 'fa', 'el', 'hu', 'mk', 'ro'] as const;
const WINDOW_LIMITS: Partial<NativeLimits> = { rollAfter: 8, rollAt: 8, rollHard: 24, lastWordsMs: 15_000 };
/** Nemotron's languages (`NEMOTRON_LOCALES` in `electron/native-engine.js`). */
const NEMOTRON_LANGUAGES = ['ar', 'bg', 'cs', 'da', 'de', 'el', 'en', 'es', 'et', 'fi', 'fr', 'he', 'hi', 'hr', 'hu', 'it', 'ja', 'ko', 'lt', 'lv', 'mt', 'nb', 'nl', 'nn', 'no', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'sv', 'th', 'tr', 'uk', 'vi', 'zh'] as const;
/** SenseVoice-Small's: the five it is told by their codes, and no other (`MODELS` in `electron/native-engine.js`). */
const SENSEVOICE_LANGUAGES = ['zh', 'yue', 'en', 'ja', 'ko'] as const;
/** Cohere Transcribe 2's fourteen, either size (`COHERE_LANGUAGES` in `electron/native-engine.js`). No Cantonese. */
const COHERE_LANGUAGES = ['ar', 'de', 'el', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'vi', 'zh'] as const;

/**
 * In the order they are offered, the one measured best for a language first
 * (Japanese VRChat talk, in the app, 2026-10-05): the Mac's own recognition
 * 12.5 % of the characters wrong; Qwen3-ASR 16.4 %, its text a second behind
 * the voice; R2T2 18.2 %, two and a half seconds behind — and R2T2 has to keep
 * up with the voice, where Qwen3-ASR only refreshes less often on a busy card.
 * Then the light ones, measured 2026-10-13 on the 59 stretches the app cut
 * from those clips: SenseVoice-Small 20.3 %, the small Qwen3-ASR 20.7 % (the
 * large one 16.9 % that way) — level, so the far lighter of the two is first.
 * Cohere Transcribe 2, measured 2026-12-13 on the same 59 stretches, leads
 * where it hears the language: the 2B 13.0 %, its Nano 15.6 % in a third of
 * the memory — both ahead of Qwen3-ASR 1.7B. Neither takes words to expect.
 * A system is offered the ones it can run.
 */
export const NATIVE_MODELS: readonly NativeModel[] = [
  ...APPLE_LANGUAGES.map((language) => ({ id: `${APPLE_PREFIX}${language}`, name: 'Apple Speech', bytes: 0, vramMB: 0, languages: [language], limits: APPLE_LIMITS })),
  // It reads a whole stretch before it writes, and names the language right from that: measured 2026-10-05 on
  // Korean, Russian, Spanish, English, Chinese and noisy Japanese with no language given. (R2T2 can be left to
  // detect too, but writes the first words of a stretch in the wrong language: it is not offered for that.)
  // Told no language, both write Japanese, Chinese and English right (measured 2026-12-13), but do not say which they
  // heard: the pipeline reads it from the text.
  { id: 'cohere-transcribe-2-q8', vramMB: 2816, name: 'Cohere Transcribe 2 GGUF', bytes: 2365879904, languages: COHERE_LANGUAGES, limits: WINDOW_LIMITS, detects: true, takesHints: false },
  { id: 'cohere-transcribe-2-nano-q8', vramMB: 1024, name: 'Cohere Transcribe 2 Nano GGUF', bytes: 544394400, languages: COHERE_LANGUAGES, limits: WINDOW_LIMITS, detects: true, takesHints: false },
  { id: 'qwen3-asr-1.7b-q8', vramMB: 3072, name: 'Qwen3-ASR 1.7B GGUF', bytes: 2473017600, languages: QWEN_LANGUAGES, limits: WINDOW_LIMITS, detects: true },
  { id: 'r2t2-q8', vramMB: 3072, name: 'Confucius4 R2T2 GGUF', bytes: 2477512064, languages: ['ja', 'zh', 'en', 'ko', 'fr', 'de', 'it', 'pt', 'ru', 'es', 'ar'] },
  // The lightest and the quickest: 0.3-0.4 GB of video memory, a stretch read in a twentieth of a second, and as
  // right as the small Qwen3 below. Read a stretch at a time, as that one is, and begun again as often: its
  // measurement is of stretches cut that way. Five languages, and told none it tells them apart (measured
  // 2026-11-06 on whole clips of each); it has no way to say that what it hears is none of them, and writes any other
  // language as one of its five — so it detects among those five, and the settings say which they are.
  { id: 'sensevoice-small-q8', vramMB: 410, name: 'SenseVoice-Small GGUF', bytes: 254211200, languages: SENSEVOICE_LANGUAGES, limits: WINDOW_LIMITS, detects: true },
  // The small one of thirty languages: for a computer that runs a game beside it. Two thirds of the video memory of
  // the two at the top, and about 22 % of the characters wrong where the 1.7B has 16 (measured 2026-10-06 on the
  // stretches the app cuts). Told none it wrote Korean, Japanese, English, Chinese, Spanish, Portuguese, French,
  // German and Russian each in its own language, as the 1.7B did (measured 2026-11-06 on whole clips of each).
  { id: 'qwen3-asr-0.6b-q8', vramMB: 1843, name: 'Qwen3-ASR 0.6B GGUF', bytes: 1151279968, languages: QWEN_LANGUAGES, limits: WINDOW_LIMITS, detects: true },
  // The last choice: half the video memory of the small Qwen3 again, and about 27 % of the characters wrong in the
  // app — of the sentences the app cuts, it writes nothing for one short one in five. What it has over
  // SenseVoice-Small, which is lighter and more right, is its languages.
  { id: 'nemotron-asr-0.6b-q8', vramMB: 1024, name: 'Nemotron 3.5 ASR 0.6B GGUF', bytes: 930625888, languages: NEMOTRON_LANGUAGES, limits: WINDOW_LIMITS },
  { id: 'x-asr-zh-en', vramMB: 0, name: 'X-ASR-zh-en', bytes: 614596718, languages: ['zh', 'en'], detects: true, engine: 'sherpa-onnx', usesGpu: false, takesHints: false },
  // SenseVoice-Small on the processor (`electron/sherpa-engine.js`): the five languages of the graphics card's own,
  // 21.2 % of the characters wrong against its 20.3 (measured 2026-11-15, the stretches the app cuts). For a side heard
  // here while the graphics card's model hears the other; with X-ASR it shares the engine, one model at a time.
  { id: 'sensevoice-small-cpu', vramMB: 0, name: 'SenseVoice-Small CPU', bytes: 239549735, languages: SENSEVOICE_LANGUAGES, limits: WINDOW_LIMITS, detects: true, engine: 'sherpa-onnx', usesGpu: false, takesHints: false },
];

/** Models on different engines can hear together; each downloaded engine holds one model at a time. */
export const nativeEngineOf = (id: string): string => isApple(id) ? 'apple-speech' : NATIVE_MODELS.find((model) => model.id === id)?.engine ?? 'audio.cpp';

/** The one every system the engine is published for can run. */
export const NATIVE_DEFAULT_MODEL = 'qwen3-asr-1.7b-q8';

/** The model a setting names; the default for a name the app no longer has. */
export const nativeModel = (id: string): NativeModel => NATIVE_MODELS.find((m) => m.id === id) ?? NATIVE_MODELS.find((m) => m.id === NATIVE_DEFAULT_MODEL)!;

const baseOf = (code: string): string => code.trim().toLowerCase().split(/[-_]/)[0];
/** A leg's language left to be detected. */
export const isAutoLanguage = (code: string): boolean => baseOf(code) === 'auto';

/**
 * The model that hears a language, for a setting: the one it names — or, where
 * it names the Mac's recognition, that recognition's model for the language,
 * since each language there is a model of its own. Null: none of them hears it.
 */
export function nativeModelFor(id: string, language: string): NativeModel | null {
  const named = nativeModel(id);
  // A language left to be detected is heard by a model that detects one, and by no other.
  if (isAutoLanguage(language)) return named.detects ? named : null;
  const model = isApple(named.id) ? NATIVE_MODELS.find((m) => m.id === `${APPLE_PREFIX}${baseOf(language)}`) : named;
  return model && model.languages.includes(baseOf(language)) ? model : null;
}

/**
 * Which native model hears what: the one in use, and — language by language —
 * the one that was chosen for it.
 */
export interface NativePick {
  /** Concrete languages an auto row must hear; best effort never relaxes this coverage. */
  autoLanguages?: readonly string[];
  /** Per-leg selections where both legs ask for auto on independent engines. */
  selections?: ReadonlyArray<{ pick: NativePick; language: string }>;
  model: string;
  byLanguage?: Readonly<Record<string, string>>;
  /**
   * The other side's language is detected. Its detector also hears the user's language where both choices use
   * one downloaded engine; a choice on a separate downloaded engine stays independent.
   */
  detecting?: boolean;
  /**
   * Fork: the speaker is heard in either of two languages (`speakBoth`): their own, and the other side's. Their
   * stretch is heard by the Mac's recognition where it is the one chosen for their own language and the other's is
   * downloaded too: in both at once, the surer kept (`nativeEither`); else by the model that tells languages apart.
   */
  either?: { own: string; others: readonly string[] };
  /** Fork: an auto leg may use a model that does not name the language; the pipeline guesses each sentence. */
  bestEffort?: boolean;
}

/** A model is on this computer now, as the engine's store has it. */
const hereNow = (id: string): boolean => nativeDownloaded(useNativeEngineStore.getState().status, id);

/** Whether the system's recognition has this language at all, on any device: one it has not is never asked of it. */
export const appleOffers = (language: string): boolean => (APPLE_LANGUAGES as readonly string[]).includes(baseOf(language));

export const downloadedAppleLanguages = (): string[] => APPLE_LANGUAGES.filter((language) => hereNow(`${APPLE_PREFIX}${language}`));

export function appleExtraGap(model: NativeModel, required: readonly string[], has = hereNow) {
  const language = required.find((code) => !has(`${APPLE_PREFIX}${baseOf(code)}`));
  if (!language) return null;
  return { ok: false as const, reason: `${model.name} is not downloaded for ${language}.`, code: 'native_missing', params: { name: model.name } };
}

/**
 * Fork: the Mac's recognition hearing a speaker in several languages (`NativePick.either`): the model of their own
 * language, and each extra it hears beside it. Null where the model chosen for their own language is not the Mac's,
 * or none of the requested extras is downloaded.
 */
export function nativeEither(pick: NativePick, has: (id: string) => boolean = hereNow): { model: NativeModel; also: string[] } | null {
  if (!pick.either) return null;
  const mine = nativePicked({ model: pick.model, byLanguage: pick.byLanguage }, pick.either.own, has);
  const also = mine && has(mine.id) ? appleAlso(mine, pick.either.others, has) : [];
  return mine && also.length > 0 ? { model: mine, also } : null;
}

/**
 * Fork: the pair's extra languages, which the Mac's recognition hears beside a leg's own where it has them — so that
 * a sentence in one is known for what it is. Each downloaded extra's base code is returned.
 */
export function appleAlso(model: NativeModel, others: readonly string[], has: (id: string) => boolean = hereNow): string[] {
  if (!isApple(model.id)) return [];
  const seen = new Set<string>();
  return others.flatMap((other) => {
    if (isAutoLanguage(other)) return [];
    const theirs = nativeModelFor(model.id, other);
    const code = baseOf(other);
    if (!theirs || theirs.id === model.id || !has(theirs.id) || seen.has(code)) return [];
    seen.add(code);
    return [code];
  });
}

/**
 * Fork: what hears a run's languages, from the settings: the models chosen, the speaker in either of two languages
 * where they speak both (`both`, for the pair `pair`), and — the engine running one model for every leg — the model
 * that tells languages apart for every language where one is left to be detected: the other side's (`detecting`), or
 * the speaker's own where the Mac's recognition does not hear both. With the other side's detected, that model hears
 * the speaker too: "either of two" and "whatever it is" are one language to a pick (`AUTO`).
 */
export function hearingPick(s: { asrNativeModel: string; asrNativeByLanguage?: Readonly<Record<string, string>> }, pair: { source: string; target: string }, kinds: { detecting: boolean; both: boolean; bestEffort?: boolean }, has: (id: string) => boolean = hereNow): NativePick {
  // Best effort is for a model that cannot name the language; a detector keeps naming it, and the Mac's pair stays a pair.
  const autoChoice = s.asrNativeByLanguage?.auto;
  const detectionModel = autoChoice && NATIVE_MODELS.some((model) => model.id === autoChoice) ? autoChoice : s.asrNativeModel;
  const bestEffort = kinds.bestEffort === true && !nativeModel(detectionModel).detects && !isApple(detectionModel);
  const pick: NativePick = { model: s.asrNativeModel, byLanguage: s.asrNativeByLanguage, ...(bestEffort ? { bestEffort: true } : {}) };
  if (kinds.detecting) return { ...pick, detecting: true };
  if (!kinds.both) return pick;
  const either: NativePick = { ...pick, either: { own: pair.source, others: [pair.target] } };
  return nativeEither(either, has) ? either : { ...pick, detecting: true };
}

/**
 * The model a language is heard by: the one chosen for that language; else
 * the one in use, where it hears it; else the best one on this computer that
 * does — the first downloaded, in the order the models are recommended. So a
 * language has a model by default, as each has its own: Japanese the one in
 * use, a language it does not hear the one that does, and a language left to
 * be detected the one that can tell languages apart. Null: no model here
 * hears it, and one has to be downloaded. `has`: what is downloaded (the
 * store's answer by default).
 */
export function nativePicked(pick: NativePick, language: string, has: (id: string) => boolean = hereNow): NativeModel | null {
  // Fork: the speaker in either of two languages, heard by the Mac's recognition in both (`nativeEither`).
  // Never where a language is left to be detected: that is the model that tells languages apart, for every leg.
  const either = isAutoLanguage(language) && !pick.detecting ? nativeEither(pick, has) : null;
  if (either) return either.model;
  if (pick.detecting && !isAutoLanguage(language)) {
    const detects = nativePicked({ ...pick, detecting: false }, 'auto', has);
    const own = nativePicked({ ...pick, detecting: false }, language, has);
    if (detects && !isApple(detects.id) && nativeHears(detects, language)
      && (!own || isApple(own.id) || nativeEngineOf(own.id) === nativeEngineOf(detects.id))) return detects;
  }
  const chosen = pick.byLanguage?.[baseOf(language)];
  // A name the app no longer has is no choice.
  const known = chosen !== undefined && NATIVE_MODELS.some((m) => m.id === chosen);
  // Fork: best effort — the named model stays, though it cannot name the language; the pipeline guesses.
  if (pick.bestEffort && isAutoLanguage(language)) {
    const named = NATIVE_MODELS.find((m) => m.id === (known ? chosen : pick.model));
    if (named && !named.detects && !isApple(named.id)) return named;
  }
  return (known ? nativeModelFor(chosen, language) : null)
    ?? nativeModelFor(pick.model, language)
    ?? NATIVE_MODELS.find((m) => nativeHears(m, language) && has(m.id))
    ?? null;
}

/**
 * An atomic choice: every row on this downloaded engine follows, provided the
 * model hears them all. Other engines keep their models. Invalid choices are unchanged.
 */
export function chooseNative(pick: NativePick, id: string, languages: readonly string[], heard: readonly string[] = languages): Required<Pick<NativePick, 'model' | 'byLanguage'>> {
  const choice = nativeChoice(pick, id, languages, heard);
  if (!choice.ok) return { model: pick.model, byLanguage: { ...pick.byLanguage } };
  const byLanguage: Record<string, string> = { ...pick.byLanguage };
  const chosenFor = new Set(languages.map(baseOf));
  for (const language of heard) {
    const base = baseOf(language);
    if (chosenFor.has(base) || byLanguage[base]) continue;
    // Pin independent defaults before changing the fallback model.
    const now = nativePicked({ ...pick, detecting: false }, language);
    if (now) byLanguage[base] = now.id;
  }
  for (const language of languages) {
    // Fork: best effort — an auto leg may name a model that cannot name the language.
    const model = nativeModelFor(id, language)
      ?? (pick.bestEffort && isAutoLanguage(language) ? nativeModel(id) : null);
    if (model) byLanguage[baseOf(language)] = model.id;
  }
  for (const language of choice.moves) byLanguage[baseOf(language)] = id;
  return { model: id, byLanguage };
}

export type NativeChoice = { ok: true; moves: string[] } | { ok: false; unheard: string };

/** Preview the same atomic choice chooseNative applies. Moves exclude the requested rows. */
export function nativeChoice(pick: NativePick, id: string, languages: readonly string[], heard: readonly string[] = languages): NativeChoice {
  const model = NATIVE_MODELS.find((one) => one.id === id);
  if (!model || languages.length === 0) return { ok: false, unheard: baseOf(languages[0] ?? 'auto') };
  const requested = new Set(languages.map(baseOf));
  const moves: string[] = [];
  for (const language of [...new Set([...languages, ...heard].map(baseOf))]) {
    const current = nativePicked({ ...pick, detecting: false }, language);
    const follows = !isApple(id) && current && !isApple(current.id) && nativeEngineOf(current.id) === nativeEngineOf(id);
    if (!requested.has(language) && !follows) continue;
    const needed = isAutoLanguage(language) ? pick.autoLanguages ?? [] : [language];
    const unheard = needed.find((code) => !model || !nativeModelFor(id, code));
    if (unheard) return { ok: false, unheard: baseOf(unheard) };
    if (!model || (!nativeModelFor(id, language) && !(pick.bestEffort && isAutoLanguage(language) && !isApple(id)))) return { ok: false, unheard: language };
    if (!requested.has(language) && current?.id !== id) moves.push(language);
  }
  return { ok: true, moves };
}

/** Whether a model hears speech in this language. */
export const nativeHears = (model: NativeModel, language: string): boolean => (isAutoLanguage(language) ? model.detects === true : model.languages.includes(baseOf(language)));

/** The engine is this model's and ready to hear. The Mac's recognition, once asked for, is ready for every language of its own. */
export const nativeReady = (status: NativeEngineStatus, id: string): boolean => status.up.includes(id) || (status.run.state === 'ready' && (status.run.model === id || (isApple(id) && isApple(status.run.model))));

/** The model is on disk, with the runtime that runs it. */
export const nativeDownloaded = (status: NativeEngineStatus, id: string): boolean => status.engine === 'ready' && status.models[id]?.state === 'downloaded';

/**
 * Fork: a model kept from an earlier version of the app whose runtime is not this version's yet: the main process
 * fetches the new runtime by itself (`updateRuntime` in electron/native-engine.js), and the model is not missing.
 */
export const nativeUpdating = (status: NativeEngineStatus, id: string): boolean =>
  (status.engine === 'absent' || status.engine === 'downloading') && (status.models[id]?.state === 'downloaded' || status.models[id]?.kept === true);

/**
 * The refusal while a kept model's runtime is being updated: said as that, not as a model to download. One that is
 * not on its way (the update failed, or the app was offline) is asked for again here.
 */
function updating(status: NativeEngineStatus, id: string, fetch: (id: string) => unknown, code: string, what: string): Extract<CheckResult, { ok: false }> {
  if (status.engine === 'absent') void fetch(id);
  return { ok: false, reason: `The ${what} engine is being updated.`, code };
}


export interface NativeCheckDeps {
  /** The engine's state now, and its stop; the store's by default. */
  status?: () => Promise<NativeEngineStatus>;
  stop?: () => void;
}

/**
 * What a run that hears by the engine would be refused for, or null when it
 * could start: its models chosen, downloaded, and not two of the one engine
 * at once. The engine itself is not asked to be up: it is brought up when a
 * run begins (`nativeUp`) and let go a minute after the last one ends
 * (`restNative`), so that no model holds video memory while nothing listens.
 * A start that failed is said, and not tried again by itself: the stage's
 * card offers it.
 */
export async function nativeGap(chosen: NativePick | string, heard: readonly string[], deps: NativeCheckDeps = {}): Promise<Extract<CheckResult, { ok: false }> | null> {
  const pick: NativePick = typeof chosen === 'string' ? { model: chosen } : chosen;
  const store = useNativeEngineStore.getState();
  const status = await (deps.status ?? store.refresh)();
  if (!status.supported) return { ok: false, reason: 'The native recognition engine is not available for this system.', code: 'native_unsupported' };
  // The model of each language heard: the one chosen for it, or the one in use.
  const has = (id: string) => nativeDownloaded(status, id);
  const unchosen = pick.selections
    ? pick.selections.find((side) => !nativePicked(side.pick, side.language, has))?.language
    : heard.find((language) => !nativePicked(pick, language, has));
  if (unchosen !== undefined) return { ok: false, reason: `No native recognition model is chosen for ${unchosen}.`, code: 'native_unchosen', params: { source: unchosen } };
  const models = nativeHearingModels(pick, heard, has);
  const kept = models.find((one) => nativeUpdating(status, one.id));
  if (kept) return updating(status, kept.id, (id) => store.download(id), 'native_updating', 'recognition');
  const absent = models.find((one) => !nativeDownloaded(status, one.id));
  for (const { pick: side, language } of pick.selections ?? heard.map((language) => ({ pick, language }))) {
    if (!side.either) continue;
    const primary = nativePicked(side, language, has);
    if (primary && isApple(primary.id) && has(primary.id)) {
      const gap = appleExtraGap(primary, side.either.others, has);
      if (gap) return gap;
    }
  }
  if (absent) return { ok: false, reason: `${absent.name} is not downloaded.`, code: 'native_missing', params: { name: absent.name } };
  // Each downloaded engine runs one model at a time; models on different engines can hear in one run.
  const run = models.filter((one) => !isApple(one.id));
  for (const first of run) {
    const other = run.find((one) => one.id !== first.id && nativeEngineOf(one.id) === nativeEngineOf(first.id));
    if (other) return { ok: false, reason: `${first.name} and ${other.name} cannot run at the same time.`, code: 'native_two_models', params: { name: first.name, other: other.name } };
  }
  const failed = models.find((one) => !nativeReady(status, one.id) && status.run.state === 'failed' && status.run.model === one.id);
  if (failed) return { ok: false, reason: `The native recognition engine could not start: ${status.run.tail.trim().split('\n').pop() ?? ''}`, code: 'native_failed' };
  return null;
}

/** The models that hear a run's languages: each once. */
export const nativeHearingModels = (pick: NativePick, heard: readonly string[], has?: (id: string) => boolean): NativeModel[] => [...new Map((pick.selections ?? heard.map((language) => ({ pick, language }))).flatMap((side) => {
  const one = nativePicked(side.pick, side.language, has);
  if (!one) return [];
  const extras = side.pick.either?.others.flatMap((language) => nativeModelFor(one.id, language) ?? []) ?? [];
  return [one, ...extras].map((model) => [model.id, model] as const);
})).values()];

/** What brings an engine up, and says how it went: the store's by default. */
export interface NativeUpDeps {
  start?: (id: string) => Promise<NativeEngineStatus>;
}

/**
 * An engine that did not come up, in the words its notice is looked up by.
 * One that failed says so (its card offers to try again); one that is merely
 * not up — stopped while it started, or up with another model — is another
 * thing to be told: starting again is all it takes.
 */
const notUp = (code: string, status: NativeEngineStatus, id: string): AdapterStartError => (status.run.state === 'failed' && status.run.model === id
  ? new AdapterStartError(`The engine could not start: ${status.run.tail.trim().split('\n').pop() ?? ''}`, code)
  : new AdapterStartError(`The engine was not up when its start ended (${status.run.state}).`, 'native_interrupted'));

/** A downloaded model up now or coming up, optionally restricted to its engine. Null: none. */
const downloadedUp = (status: NativeEngineStatus, engine?: string): string | null => {
  const coming = status.run.state === 'starting' || status.run.state === 'warming' || status.run.state === 'ready' ? status.run.model : null;
  return [...status.up, ...(coming ? [coming] : [])].find((id) => !isApple(id) && (!engine || nativeEngineOf(id) === engine)) ?? null;
};

/** An engine in use with another model: who asks is told, and what is using it is left alone. */
const busy = (code: string, name: string): AdapterStartError => new AdapterStartError(`The engine is in use with ${name}.`, code, { name });

/**
 * The engine brought up for a run that hears by it, and waited for: one start
 * for the system's recognition, whatever its languages, and one for each
 * downloaded engine. Rejects with the notice a failed start is told
 * by.
 */
export async function nativeUp(chosen: NativePick | string, heard: readonly string[], deps: NativeUpDeps = {}): Promise<void> {
  const pick: NativePick = typeof chosen === 'string' ? { model: chosen } : chosen;
  const start = deps.start ?? ((id: string) => useNativeEngineStore.getState().start(id));
  const asked = new Set<string>();
  await Promise.all(nativeHearingModels(pick, heard).map(async (one) => {
    const engine = nativeEngineOf(one.id);
    if (asked.has(engine)) return;
    asked.add(engine);
    // A device this computer shares with is listening through another of the engine's models: starting this one
    // would stop that one under it, and the device's next sentence would start it again under this run.
    const up = isApple(one.id) ? null : downloadedUp(useNativeEngineStore.getState().status, engine);
    if (up && up !== one.id && asrHeld(one.id, true)) throw busy('native_busy', nativeModel(up).name);
    const status = await start(one.id);
    if (!nativeReady(status, one.id)) throw notUp('native_failed', status, one.id);
  }));
}

/** The same, for the native translation engine. */
export async function translatorUp(id: string, deps: NativeUpDeps = {}): Promise<void> {
  const model = nativeTranslator(id);
  const up = downloadedUp(useNativeTranslatorStore.getState().status);
  if (up && up !== model.id && using.translation > 0) throw busy('native_translator_busy', nativeTranslator(up).name);
  const status = await (deps.start ?? ((which: string) => useNativeTranslatorStore.getState().start(which)))(model.id);
  if (!nativeReady(status, model.id)) throw notUp('native_translator_failed', status, model.id);
}

/** And for the native feedback engine. */
export async function coachUp(id: string, deps: NativeUpDeps = {}): Promise<void> {
  const model = nativeCoach(id);
  const status = await (deps.start ?? ((which: string) => useNativeCoachStore.getState().start(which)))(model.id);
  if (!nativeReady(status, model.id)) throw notUp('native_coach_failed', status, model.id);
}

/** And for the native voice engine. */
export async function voiceUp(id: string, deps: NativeUpDeps = {}): Promise<void> {
  const model = nativeVoice(id);
  const status = await (deps.start ?? ((which: string) => useNativeVoiceStore.getState().start(which)))(model.id);
  if (!nativeReady(status, model.id)) throw notUp('native_voice_failed', status, model.id);
}

/**
 * Fork: the user's own voices a run reads in, of a cloning voice model: a refusal where a language it reads has none
 * chosen, or one chosen is no longer in the library. Null: every one is there.
 */
export function voiceUnrecorded(cloned: { voices: readonly string[]; missing: boolean }, library: readonly { id: string }[] = useVoiceLibraryStore.getState().voices): Extract<CheckResult, { ok: false }> | null {
  const gone = cloned.voices.some((voice) => !library.some((one) => one.id === voice));
  return cloned.missing || gone ? { ok: false, reason: 'No voice of the user\'s own is chosen to read in.', code: 'native_voice_unrecorded' } : null;
}

/**
 * Fork: the recordings a run will speak from, read by the engine as the run begins (`native-voice:warm`): the first
 * sentence in a voice would else wait while its recording is read. Not waited for, and never a run's failure.
 */
export function warmCloned(model: string, reads: readonly { voice: string; language: string }[]): void {
  const api = (typeof window === 'undefined' ? undefined : (window as unknown as { electron?: { invoke(channel: string, data?: unknown): Promise<unknown> } }).electron);
  void api?.invoke('native-voice:warm', { model, reads: reads.map(({ voice, language }) => ({ voice, language })) }).catch(() => undefined);
}

/** How long the engines stay up after the last run or device that used them: a stop and a start a moment later load nothing twice. */
export const NATIVE_REST_MS = 60_000;

/**
 * The runs of this computer that are open now, and the devices it shares its models with that are listening or
 * translating through an engine (`src/lib/lan/nativeShare.ts`). `runAsr`, `runTranslation`: of the runs, those that
 * hear by the engine the app downloads, or translate by the native translator — a run that hears by the Mac's own
 * recognition, or translates elsewhere, keeps the engines up but leaves their model free to switch.
 */
const using = { runs: 0, asr: 0, translation: 0, coach: 0, voice: 0, runAsr: 0, runTranslation: 0 };
let resting: ReturnType<typeof setTimeout> | null = null;

export interface NativeRestDeps {
  delayMs?: number;
  setTimer?: (run: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  /** The engines' stops; the stores' by default. */
  stop?: { asr(): void; translation(): void; coach(): void; voice?(): void };
}

/**
 * The engines nobody is using give their memory back, a while after the last
 * use: none while a run of this computer is open, and not the one a device is
 * listening or translating through. Asked again before the while is over, it
 * begins the while again.
 */
export function restNative(deps: NativeRestDeps = {}): void {
  const setTimer = deps.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer));
  if (resting) clearTimer(resting);
  resting = setTimer(() => {
    resting = null;
    if (using.runs > 0) return;
    const stop = deps.stop ?? {
      asr: () => { if (useNativeEngineStore.getState().status.run.state !== 'stopped') void useNativeEngineStore.getState().stop(); },
      translation: () => { if (useNativeTranslatorStore.getState().status.run.state !== 'stopped') void useNativeTranslatorStore.getState().stop(); },
      coach: () => { if (useNativeCoachStore.getState().status.run.state !== 'stopped') void useNativeCoachStore.getState().stop(); },
      voice: () => { if (useNativeVoiceStore.getState().status.run.state !== 'stopped') void useNativeVoiceStore.getState().stop(); },
    };
    if (using.asr === 0) stop.asr();
    if (using.translation === 0) stop.translation();
    if (using.coach === 0) stop.coach();
    if (using.voice === 0) stop.voice?.();
  }, deps.delayMs ?? NATIVE_REST_MS);
}

const release = (kind: keyof typeof using, deps?: NativeRestDeps): (() => void) => {
  using[kind] += 1;
  let let_go = false;
  return () => {
    if (let_go) return;
    let_go = true;
    using[kind] -= 1;
    restNative(deps);
  };
};

// Counts by engine keep a shared CPU recognizer from reserving an idle audio.cpp model (and vice versa).
const sharedAsr = new Map<string, number>();
const runningAsr = new Map<string, number>();
const asrHeld = (model: string, sharedOnly = false): boolean => [sharedAsr, ...(sharedOnly ? [] : [runningAsr])]
  .some((held) => (held.get(nativeEngineOf(model)) ?? 0) > 0 || (held.get('*') ?? 0) > 0);
function holdAsr(held: Map<string, number>, models?: readonly string[]): () => void {
  const engines = models ? [...new Set(models.map(nativeEngineOf))] : ['*'];
  for (const engine of engines) held.set(engine, (held.get(engine) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const engine of engines) {
      const left = (held.get(engine) ?? 1) - 1;
      if (left) held.set(engine, left); else held.delete(engine);
    }
  };
}

/**
 * Whether an engine is someone's now — a run of this computer, or a device it
 * shares with — and with which model. While it is, nobody else's request
 * starts another model on it (`src/lib/lan/nativeShare.ts`): the engine the
 * app downloads runs one at a time, and a start of another ends what the
 * first is doing.
 */
export function nativeTaken(kind: 'asr' | 'translation', model?: string): string | null {
  if (using[kind] === 0 && using[kind === 'asr' ? 'runAsr' : 'runTranslation'] === 0) return null;
  if (kind === 'asr') {
    const status = useNativeEngineStore.getState().status;
    const coming = status.run.state !== 'stopped' && status.run.state !== 'failed' ? status.run.model : null;
    return [...status.up, ...(coming ? [coming] : [])].find((id) => !isApple(id) && (!model || nativeEngineOf(id) === nativeEngineOf(model)) && asrHeld(id)) ?? null;
  }
  return downloadedUp(useNativeTranslatorStore.getState().status);
}

/**
 * Fork: the voice engine is someone's now — a run of this computer, a line being said, a device it lends its voice to
 * (`src/lib/lan/voice.ts`) — and with which model. Null: nobody's, and a device's request may start another.
 */
export function voiceTaken(): string | null {
  if (using.voice === 0 && using.runs === 0) return null;
  return downloadedUp(useNativeVoiceStore.getState().status);
}

/**
 * The models this computer's own settings name, as the check last saw them:
 * what a device is given when it names none, so that the owner's next run
 * finds the engine already on its own model, not on another to be switched.
 */
const preferred: { asr: NativePick | null; translation: string | null } = { asr: null, translation: null };
export function preferNative(choice: { asr?: NativePick | null; translation?: string | null }): void {
  if (choice.asr !== undefined) preferred.asr = choice.asr;
  if (choice.translation !== undefined) preferred.translation = choice.translation;
}
export const nativePreference = (): Readonly<typeof preferred> => preferred;

/**
 * A run of this computer is open: its engines stay up until what is returned is called, and a while longer. `uses`:
 * the engines whose model it runs by, which nobody else's request switches meanwhile (`nativeTaken`).
 */
export function holdNativeForRun(deps?: NativeRestDeps, uses: { asr?: boolean; asrModels?: readonly string[]; translation?: boolean } = {}): () => void {
  const held = [release('runs', deps), ...(uses.asr ? [release('runAsr', deps), holdAsr(runningAsr, uses.asrModels)] : []), ...(uses.translation ? [release('runTranslation', deps)] : [])];
  return () => { for (const one of held) one(); };
}

/** Whether a run that hears these languages by this pick runs by the engine the app downloads, not only the Mac's own recognition. */
export function hearsByDownloaded(chosen: NativePick | string, heard: readonly string[]): boolean {
  return nativeHearingModels(typeof chosen === 'string' ? { model: chosen } : chosen, heard).some((one) => !isApple(one.id));
}

/**
 * A device this computer shares its models with is using an engine
 * (`src/lib/lan/nativeShare.ts`): while it does, the engine is not stopped —
 * not for being unused by this computer, and not for not being its choice.
 */
export function holdNative(kind: 'asr' | 'translation' | 'coach' | 'voice', deps?: NativeRestDeps, model?: string): () => void {
  const done = release(kind, deps);
  const asr = kind === 'asr' ? holdAsr(sharedAsr, model ? [model] : undefined) : null;
  return () => { asr?.(); done(); };
}

/** A run that does not hear by the engine has no use for it: it gives its memory back. */
export function nativeIdle(deps: NativeCheckDeps = {}): void {
  const store = useNativeEngineStore.getState();
  if (using.asr > 0 || using.runs > 0) return;
  if (store.status.run.state === 'stopped') return;
  (deps.stop ?? (() => { void store.stop(); }))();
}

/**
 * The same, for a run that translates by the native translation engine: its
 * model downloaded, and one that translates the pairs the legs translate.
 */
export async function translatorGap(id: string, pairs: ReadonlyArray<{ source: string; target: string }>, deps: NativeCheckDeps = {}): Promise<Extract<CheckResult, { ok: false }> | null> {
  const store = useNativeTranslatorStore.getState();
  const status = await (deps.status ?? store.refresh)();
  const model = nativeTranslator(id);
  if (!status.supported) return { ok: false, reason: 'The native translation engine is not available for this system.', code: 'native_translator_unsupported' };
  const untranslated = pairs.find((pair) => !nativeTranslates(model, pair.source, pair.target));
  if (untranslated) return { ok: false, reason: `${model.name} does not translate ${untranslated.source} → ${untranslated.target}.`, code: 'local_models_missing' };
  if (nativeUpdating(status, model.id)) return updating(status, model.id, (one) => store.download(one), 'native_translator_updating', 'translation');
  if (!nativeDownloaded(status, model.id)) return { ok: false, reason: `${model.name} is not downloaded.`, code: 'native_translator_missing', params: { name: model.name } };
  if (!nativeReady(status, model.id) && status.run.state === 'failed' && status.run.model === model.id) return { ok: false, reason: `The native translation engine could not start: ${status.run.tail.trim().split('\n').pop() ?? ''}`, code: 'native_translator_failed' };
  return null;
}

/** A run that does not translate by the engine has no use for it. */
export function translatorIdle(deps: NativeCheckDeps = {}): void {
  const store = useNativeTranslatorStore.getState();
  if (using.translation > 0 || using.runs > 0) return;
  if (store.status.run.state === 'stopped') return;
  (deps.stop ?? (() => { void store.stop(); }))();
}

/**
 * The same, for a run whose grammar feedback is given by the native feedback
 * engine: its model downloaded.
 */
export async function coachGap(id: string, deps: NativeCheckDeps = {}): Promise<Extract<CheckResult, { ok: false }> | null> {
  const store = useNativeCoachStore.getState();
  const status = await (deps.status ?? store.refresh)();
  const model = nativeCoach(id);
  if (!status.supported) return { ok: false, reason: 'The native feedback engine is not available for this system.', code: 'native_coach_unsupported' };
  if (nativeUpdating(status, model.id)) return updating(status, model.id, (one) => store.download(one), 'native_coach_updating', 'feedback');
  if (!nativeDownloaded(status, model.id)) return { ok: false, reason: `${model.name} is not downloaded.`, code: 'native_coach_missing', params: { name: model.name } };
  if (!nativeReady(status, model.id) && status.run.state === 'failed' && status.run.model === model.id) return { ok: false, reason: `The native feedback engine could not start: ${status.run.tail.trim().split('\n').pop() ?? ''}`, code: 'native_coach_failed' };
  return null;
}

/** A run with no feedback by the engine has no use for it. */
export function coachIdle(deps: NativeCheckDeps = {}): void {
  const store = useNativeCoachStore.getState();
  // …unless a device this computer shares with is asking it for feedback (`src/lib/lan/coach.ts`).
  if (using.coach > 0 || using.runs > 0) return;
  if (store.status.run.state === 'stopped') return;
  (deps.stop ?? (() => { void store.stop(); }))();
}

/**
 * The same, for a run whose translations are spoken by the native voice engine: its model downloaded.
 */
export async function voiceGap(id: string, deps: NativeCheckDeps = {}): Promise<Extract<CheckResult, { ok: false }> | null> {
  const store = useNativeVoiceStore.getState();
  const status = await (deps.status ?? store.refresh)();
  const model = nativeVoice(id);
  if (!status.supported) return { ok: false, reason: 'The native voice engine is not available for this system.', code: 'native_voice_unsupported' };
  if (nativeUpdating(status, model.id)) return updating(status, model.id, (one) => store.download(one), 'native_voice_updating', 'voice');
  if (!nativeDownloaded(status, model.id)) return { ok: false, reason: `${model.name} is not downloaded.`, code: 'native_voice_missing', params: { name: model.name } };
  if (!nativeReady(status, model.id) && status.run.state === 'failed' && status.run.model === model.id) return { ok: false, reason: `The native voice engine could not start: ${status.run.tail.trim().split('\n').pop() ?? ''}`, code: 'native_voice_failed' };
  return null;
}

/** A run that does not speak by the engine has no use for it — unless a line is being played by it (`holdNative('voice')`). */
export function voiceIdle(deps: NativeCheckDeps = {}): void {
  const store = useNativeVoiceStore.getState();
  if (using.voice > 0 || using.runs > 0) return;
  if (store.status.run.state === 'stopped') return;
  (deps.stop ?? (() => { void store.stop(); }))();
}

/** Where the feedback engine answers now: its chat base URL; a port of 0 while it is not up. */
export const coachBaseUrl = (): string => `http://127.0.0.1:${useNativeCoachStore.getState().status.run.port}/v1`;
/** The key the feedback engine's present run answers to; empty while it is not up. */
export const coachKey = (): string => useNativeCoachStore.getState().status.run.key ?? '';

/** Where the translation engine answers now: its chat base URL; a port of 0 while it is not up. */
export const translatorBaseUrl = (): string => `http://127.0.0.1:${useNativeTranslatorStore.getState().status.run.port}/v1`;
/** The key the translation engine's present run answers to; empty while it is not up. */
export const translatorKey = (): string => useNativeTranslatorStore.getState().status.run.key ?? '';

const stamp = (state: { status: NativeEngineStatus }): string => `${state.status.engine}|${state.status.run.state}|${state.status.run.model ?? ''}|${Object.entries(state.status.models).map(([id, m]) => `${id}:${m.state}`).join(',')}`;

/** Calls back when an engine's readiness may have changed: it came up, a download ended, a model was deleted. */
/** Fork: this computer's models are being moved to another folder: no engine starts until they are there. */
export const modelsMoving = (): boolean => useModelStorageStore.getState().progress !== null;

export function watchNativeEngine(onChange: () => void): () => void {
  let moving = modelsMoving();
  const stops = [useNativeEngineStore.subscribe(stamp, () => onChange()), useNativeTranslatorStore.subscribe(stamp, () => onChange()), useNativeCoachStore.subscribe(stamp, () => onChange()), useNativeVoiceStore.subscribe(stamp, () => onChange()),
    // Fork: a move of the models' folder begun or ended (`modelStorage.ts`): the engines refuse to start meanwhile.
    useModelStorageStore.subscribe(() => { if (modelsMoving() !== moving) { moving = !moving; onChange(); } })];
  return () => { for (const stop of stops) stop(); };
}
