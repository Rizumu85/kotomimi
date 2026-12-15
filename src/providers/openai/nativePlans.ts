import type { LanguagePair } from '../../lib/provider/types';
import type { LocalAISettings } from './localai';
import { alsoLit, alsoSpoken, alsoInto, backInto, coachesNatively, crossings, hearingOf, theirLitLanguages, theyLitOf } from './localaiDevice';
import { isApple, NATIVE_MODELS, nativeEngineOf } from './localaiNative';
import { speaksNatively } from './localaiVoice';
import { NATIVE_COACHES } from './nativeCoaches';
import { NATIVE_TRANSLATORS, nativeTranslates } from './nativeTranslators';
import { NATIVE_VOICES } from './nativeVoices';

export type NativePlanId = 'light' | 'balanced' | 'accurate';
export type NativeSide = 'speaker' | 'participant';
export type NativeStage = NativeSide | 'translation';
export type NativeFitStage = NativeStage | 'voice' | 'coach';
export type NativePlatform = 'darwin' | 'win32' | 'linux';
export interface PlanRecognition {
  model: string | null;
  /** All assets required, including each Apple Speech language. */
  models: string[];
  /** null means the other side may speak an unknown language. */
  languages: string[] | null;
}
export interface NativePlan {
  id: NativePlanId;
  speaker: PlanRecognition;
  participant: PlanRecognition;
  translation: string | null;
  vramMB: number;
  downloadBytes: number;
  recommended: boolean;
}
export interface NativePlanInputs {
  settings: LocalAISettings;
  pair: LanguagePair;
  platform: NativePlatform;
  memoryMB: number | null | undefined;
  lending: boolean;
  downloaded: readonly string[];
  /** The models run on the processor (`processor-only:get`): the recognizer is picked for its speed there. */
  onProcessor?: boolean;
}
const base = (code: string) => code.trim().toLowerCase().split(/[-_]/)[0];
const unique = (codes: readonly string[]) => [...new Set(codes.map(base))];

/** Languages in use, independent of the capabilities of the current recognizer. */
export function nativeSideLanguages(s: LocalAISettings, pair: LanguagePair, side: NativeSide): string[] | null {
  if (side === 'speaker') return unique([pair.source, ...alsoLit(s, pair)]);
  return theyLitOf(s, pair.target) === 'auto' || base(pair.target) === 'auto' ? null : unique(theirLitLanguages(s, pair));
}

export function recommendedNativePlan(memoryMB: number | null | undefined, lending: boolean): NativePlanId {
  return lending || (memoryMB != null && memoryMB >= 15360) ? 'accurate'
    : memoryMB != null && memoryMB < 7680 ? 'light' : 'balanced';
}

/**
 * Chinese is heard by Qwen3-ASR (on the graphics card). On a speaker's own Chinese, live and casual, Cohere Transcribe 2
 * missed more than Qwen3-ASR of either size and wrote Chinese fillers as Japanese (measured 2026-12-14).
 */
const qwenHearsChinese = (codes: readonly string[] | null, onProcessor: boolean) => !onProcessor && !!codes?.includes('zh');

/**
 * One side's choice before the shared-engine constraint. Cohere Transcribe 2 where it hears every language of the side
 * (the 2B for accurate, Nano for the others: the most accurate of each weight on Japanese, measured 2026-12-13), but
 * Qwen3-ASR for a side that hears Chinese (`qwenHearsChinese`: the 1.7B, the 0.6B in light); a side whose language
 * is unknown keeps Qwen3-ASR's thirty. On the processor the 2B reads a stretch in half its length and Nano in a
 * sixth, so there accurate hears by Nano too.
 */
export function planRecognizer(plan: NativePlanId, languages: readonly string[] | null, platform: NativePlatform, onProcessor = false): string | null {
  const codes = languages?.length ? unique(languages) : null;
  if (platform === 'darwin' && codes?.every((code) => NATIVE_MODELS.some((m) => m.id === `apple-speech:${code}`))) return `apple-speech:${codes[0]}`;
  const hears = (id: string) => codes !== null && codes.every((code) => NATIVE_MODELS.find((m) => m.id === id)!.languages.includes(code));
  const accurate = plan === 'accurate' && !onProcessor;
  const id = qwenHearsChinese(codes, onProcessor)
    ? plan === 'light' ? (hears('x-asr-zh-en') ? 'x-asr-zh-en' : 'qwen3-asr-0.6b-q8') : 'qwen3-asr-1.7b-q8'
    : accurate ? (hears('cohere-transcribe-2-q8') ? 'cohere-transcribe-2-q8' : 'qwen3-asr-1.7b-q8')
    : plan === 'light' && hears('x-asr-zh-en') ? 'x-asr-zh-en'
      : hears('cohere-transcribe-2-nano-q8') ? 'cohere-transcribe-2-nano-q8'
        : hears('x-asr-zh-en') ? 'x-asr-zh-en'
          : plan === 'light' && hears('sensevoice-small-q8') ? 'sensevoice-small-q8' : 'qwen3-asr-0.6b-q8';
  return codes === null || hears(id) ? id : NATIVE_MODELS.find((m) => !isApple(m.id) && codes.every((code) => m.languages.includes(code)))?.id ?? null;
}

export function planTranslator(plan: NativePlanId, directions: readonly LanguagePair[]): string | null {
  const serves = (id: string) => NATIVE_TRANSLATORS.find((m) => m.id === id && directions.every((d) => nativeTranslates(m, d.source, d.target)));
  return (plan === 'light' && serves('plamo-3-translate-0.8b') || serves('index-translate-2b')
    || NATIVE_TRANSLATORS.find((m) => !m.retired && directions.every((d) => nativeTranslates(m, d.source, d.target))))?.id ?? null;
}

/** Settings' explicitly selected stages, including remote stages (null). No downloaded fallback hides an unusable choice. */
export function currentNativeModels(s: LocalAISettings, pair: LanguagePair): Record<NativeStage, string | null> {
  const forSide = (side: NativeSide) => {
    if (hearingOf(s, side).asrVia !== 'device') return null;
    const language = side === 'speaker' ? pair.source : s.asrDetectOther ? 'auto' : pair.target;
    return s.asrNativeByLanguage[base(language)] ?? s.asrNativeModel;
  };
  return { speaker: forSide('speaker'), participant: forSide('participant'), translation: s.translateAt === 'device' ? s.translateNativeModel : null };
}

export function selectedNativeModels(s: LocalAISettings, pair: LanguagePair): Record<NativeFitStage, string | null> {
  return { ...currentNativeModels(s, pair), voice: speaksNatively(s.speak) ? s.speak.nativeModel : null,
    coach: coachesNatively(s) ? s.coachNativeModel : null };
}

export function nativePlans(input: NativePlanInputs): { plans: NativePlan[]; recommended: NativePlanId; current: NativePlanId | null } {
  const { settings: s, pair, platform, downloaded } = input;
  const recommended = recommendedNativePlan(input.memoryMB, input.lending);
  const directions: LanguagePair[] = [pair, { source: s.asrDetectOther ? 'auto' : pair.target, target: pair.source },
    ...backInto(s, pair).map((source) => ({ source, target: pair.source })), ...crossings(s, pair)];
  const into = alsoInto(s, pair);
  if (into) directions.push({ source: pair.source, target: into });
  const plans = (['light', 'balanced', 'accurate'] as const).map((id): NativePlan => {
    const recognition = (side: NativeSide): PlanRecognition => {
      const languages = nativeSideLanguages(s, pair, side);
      return { model: planRecognizer(id, languages, platform, input.onProcessor), languages, models: [] };
    };
    const speaker = recognition('speaker');
    const participant = recognition('participant');
    if (speaker.model && participant.model && nativeEngineOf(speaker.model) === 'audio.cpp' && nativeEngineOf(participant.model) === 'audio.cpp') {
      const languages = speaker.languages && participant.languages ? unique([...speaker.languages, ...participant.languages]) : null;
      const known = unique([...(speaker.languages ?? []), ...(participant.languages ?? [])]);
      // The larger first, and Qwen3-ASR first where either side hears Chinese.
      const chineseFirst = (id: string) => qwenHearsChinese(known, !!input.onProcessor) && id.startsWith('qwen3-asr') ? 0 : 1;
      const candidates = [speaker.model, participant.model].sort((a, b) => chineseFirst(a) - chineseFirst(b)
        || NATIVE_MODELS.find((m) => m.id === b)!.bytes - NATIVE_MODELS.find((m) => m.id === a)!.bytes);
      const shared = candidates.find((candidate) => {
        const m = NATIVE_MODELS.find((m) => m.id === candidate)!;
        return known.every((code) => m.languages.includes(code)) && (languages !== null || m.detects && m.languages.length > 5);
      }) ?? NATIVE_MODELS.find((m) => !isApple(m.id) && known.every((code) => m.languages.includes(code)) && (languages !== null || m.detects && m.languages.length > 5))?.id ?? null;
      speaker.model = participant.model = shared;
    }
    for (const side of [speaker, participant]) side.models = !side.model ? [] : isApple(side.model) ? side.languages!.map((code) => `apple-speech:${code}`) : [side.model];
    const translation = planTranslator(id, directions);
    const assets = [...new Set([...speaker.models, ...participant.models, ...(translation ? [translation] : [])])];
    const catalog = [...NATIVE_MODELS, ...NATIVE_TRANSLATORS];
    return { id, speaker, participant, translation, recommended: id === recommended,
      vramMB: assets.reduce((sum, id) => sum + (catalog.find((m) => m.id === id)?.vramMB ?? 0), 0),
      downloadBytes: assets.filter((id) => !downloaded.includes(id)).reduce((sum, id) => sum + (catalog.find((m) => m.id === id)?.bytes ?? 0), 0) };
  });
  const current = currentNativeModels(s, pair);
  const matches = plans.filter((p) => p.speaker.model === current.speaker && p.participant.model === current.participant && p.translation === current.translation
    && current.speaker !== null && current.participant !== null && current.translation !== null);
  return { plans, recommended, current: matches.find((p) => p.id === recommended)?.id ?? matches[0]?.id ?? null };
}

/** Known languages the chosen model cannot hear, and a complete on-computer replacement. */
export function nativeLanguageGap(input: NativePlanInputs, side: NativeSide): { unsupported: string[]; replacement: PlanRecognition | null } {
  // The user's own side: what its recognizer is asked to hear (`alsoSpoken`), not everything a plan would cover.
  const languages = side === 'speaker' ? unique([input.pair.source, ...alsoSpoken(input.settings, input.pair)]) : nativeSideLanguages(input.settings, input.pair, side);
  const id = currentNativeModels(input.settings, input.pair)[side];
  const model = NATIVE_MODELS.find((m) => m.id === id);
  if (!model) return { unsupported: [], replacement: null };
  const known = languages ?? unique(theirLitLanguages(input.settings, input.pair)).filter((code) => code !== 'auto');
  const unsupported = known.filter((code) => isApple(model.id)
    ? !NATIVE_MODELS.some((m) => m.id === `apple-speech:${code}`) || (model.id !== `apple-speech:${code}` && !input.downloaded.includes(`apple-speech:${code}`))
    : !model.languages.includes(code));
  if (languages === null && (!model.detects || model.languages.length <= 5)) unsupported.push('auto');
  const result = nativePlans(input);
  const replacement = result.plans.find((p) => p.recommended)![side];
  return { unsupported, replacement: unsupported.length && replacement.model ? replacement : null };
}

export interface NativeFit { fit: 'smooth' | 'maybe-slow' | 'cannot' | 'cpu' | null; needMB: number | null; leftMB: number | null }
const catalog = [...NATIVE_MODELS, ...NATIVE_TRANSLATORS, ...NATIVE_VOICES, ...NATIVE_COACHES];
const voices = new Set<string>(NATIVE_VOICES.map((m) => m.id));
/**
 * A model that holds no video memory: one made for the processor, or, with "Run models on the CPU" on
 * (`onProcessor`, electron/main.js), every model but the voice, which keeps the card.
 */
const offCard = (model: typeof catalog[number] | undefined, onProcessor: boolean) =>
  !!model && (('usesGpu' in model && model.usesGpu === false) || (onProcessor && !voices.has(model.id)));

/** Two sides using the same model share its memory. */
export function nativeModelsMB(ids: readonly string[], onProcessor = false): number | null {
  let total = 0;
  for (const id of new Set(ids)) {
    const model = catalog.find((m) => m.id === id);
    if (offCard(model, onProcessor)) continue;
    if (model?.vramMB === undefined) return null;
    total += model.vramMB;
  }
  return total;
}

export function nativeModelFit(id: string, stage: NativeFitStage, current: Partial<Record<NativeFitStage, string | null>>, memoryMB: number | null | undefined, fallingBehind: readonly string[] = [], othersMB: number | null = null, onProcessor = false): NativeFit {
  const model = catalog.find((m) => m.id === id);
  const cpu = offCard(model, onProcessor);
  const needMB = cpu ? 0 : model?.vramMB ?? null;
  const otherStagesMB = nativeModelsMB(Object.entries(current).flatMap(([key, value]) => key !== stage && value && value !== id ? [value] : []), onProcessor);
  const cardMB = memoryMB != null && otherStagesMB !== null ? memoryMB - otherStagesMB : null;
  const leftMB = cardMB !== null ? cardMB - (othersMB ?? 0) : null;
  const margin = othersMB === null ? 6144 : 1536;
  // Only the card itself rules a model out. What other programs hold comes and goes (a game in VR can fill the
  // card), and a model squeezed by it still runs, slower: that is a "maybe slow".
  const fit = cpu ? 'cpu' : isApple(id) || leftMB === null || cardMB === null || needMB === null ? null
    : needMB > cardMB ? 'cannot' : needMB > leftMB - margin || fallingBehind.includes(id) ? 'maybe-slow' : 'smooth';
  return { fit, needMB, leftMB };
}
