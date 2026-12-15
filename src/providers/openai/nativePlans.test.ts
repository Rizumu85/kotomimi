import { describe, expect, it } from 'vitest';
import { LOCALAI_DEFAULTS } from './localai';
import { NATIVE_MODELS } from './localaiNative';
import { NATIVE_TRANSLATORS } from './nativeTranslators';
import { currentNativeModels, selectedNativeModels, nativeLanguageGap, nativeModelFit, nativeModelsMB, nativePlans, nativeSideLanguages, planRecognizer, planTranslator, recommendedNativePlan, type NativePlanInputs } from './nativePlans';
import { recommendNativeModel } from './nativeRecommendation';

const qwen = 'qwen3-asr-0.6b-q8';
const big = 'qwen3-asr-1.7b-q8';
const sense = 'sensevoice-small-q8';
const x = 'x-asr-zh-en';
const cohere = 'cohere-transcribe-2-q8';
const nano = 'cohere-transcribe-2-nano-q8';
const index = 'index-translate-2b';
const plamo = 'plamo-3-translate-0.8b';
export const input = (over: Partial<NativePlanInputs> = {}): NativePlanInputs => ({
  settings: { ...LOCALAI_DEFAULTS, asrVia: 'device', translateAt: 'device', coach: false },
  pair: { source: 'zh-CN', target: 'ja' }, platform: 'win32', memoryMB: null, lending: false, downloaded: [], ...over,
});

describe('native plans', () => {
  it.each([
    [undefined, false, 'balanced'], [null, false, 'balanced'], [0, false, 'light'], [7679, false, 'light'],
    [7680, false, 'balanced'], [15359, false, 'balanced'], [15360, false, 'accurate'], [0, true, 'accurate'],
  ] as const)('recommends at %s MB, lending %s', (memory, lending, expected) => {
    expect(recommendedNativePlan(memory, lending)).toBe(expected);
  });

  it('keeps only spoken languages currently in use, and treats open-ended detection as unknown', () => {
    const s = { ...input().settings, speakAlso: ['en', 'ja', 'fr'], theyAlso: ['en'], theyLit: 'en', asrDetectOther: true };
    expect(nativeSideLanguages(s, input().pair, 'speaker')).toEqual(['zh', 'en', 'ja']);
    expect(nativeSideLanguages(s, input().pair, 'participant')).toEqual(['ja', 'en']);
    expect(nativeSideLanguages({ ...s, theyAlso: [], theyLit: 'auto' }, input().pair, 'participant')).toBeNull();
  });

  it.each([
    ['light', ['en-US', 'zh-TW'], x], ['balanced', ['en'], nano], ['light', ['ja', 'yue'], sense],
    ['light', ['fr'], nano], ['balanced', ['ja'], nano], ['accurate', ['ja'], cohere], ['accurate', ['yue'], big],
    ['accurate', ['zh'], big], ['balanced', ['zh', 'ja'], big], ['light', ['zh'], x], ['light', ['zh', 'ja'], qwen],
    ['light', null, qwen], ['balanced', null, qwen], ['accurate', null, big], ['light', ['uk'], 'nemotron-asr-0.6b-q8'], ['accurate', ['xx'], null],
  ] as const)('selects %s recognition for %j', (plan, languages, model) => {
    expect(planRecognizer(plan, languages, 'win32')).toBe(model);
  });

  it('hears by Nano where the models run on the processor, where the 2B would fall behind', () => {
    expect(planRecognizer('accurate', ['ja'], 'win32', true)).toBe(nano);
    expect(planRecognizer('accurate', ['yue'], 'win32', true)).toBe(qwen);
    expect(nativePlans(input({ onProcessor: true })).plans.map((p) => p.participant.model)).toEqual([nano, nano, nano]);
  });

  it('uses separate CPU and GPU engines and counts shared assets only once', () => {
    const { plans } = nativePlans(input());
    expect(plans.map((p) => [p.speaker.model, p.participant.model, p.translation])).toEqual([
      [x, nano, plamo], [big, big, index], [big, big, index],
    ]);
    expect(plans[2].vramMB).toBe(3072 + 1536);
    expect(plans[2].downloadBytes).toBe(NATIVE_MODELS.find((m) => m.id === big)!.bytes + NATIVE_TRANSLATORS[0].bytes);
    expect(nativePlans(input({ downloaded: [big, index] })).plans[2].downloadBytes).toBe(0);
    // Without Chinese, Cohere hears both sides.
    expect(nativePlans(input({ pair: { source: 'en', target: 'ja' } })).plans[2].participant.model).toBe(cohere);
  });

  it('promotes two audio.cpp sides to the larger model which hears their union', () => {
    const { plans } = nativePlans(input({ pair: { source: 'ja', target: 'th' } }));
    expect(planRecognizer('light', ['ja'], 'win32')).toBe(nano);
    expect(plans[0].speaker.model).toBe(qwen);
    expect(plans[0].participant.model).toBe(qwen);
  });

  it('does not put an unknown language inside SenseVoice or X-ASR language sets', () => {
    const settings = { ...input().settings, asrDetectOther: true };
    const { plans } = nativePlans(input({ settings, pair: { source: 'ja', target: 'en' } }));
    expect(plans[0].participant.languages).toBeNull();
    expect(plans[0].speaker.model).toBe(qwen);
    expect(plans[0].participant.model).toBe(qwen);
  });

  it('uses Apple for every supported side and includes each language asset', () => {
    const settings = { ...input().settings, speakAlso: ['ja'], speakBoth: true };
    const { plans } = nativePlans(input({ settings, platform: 'darwin' }));
    for (const p of plans) {
      expect(p.speaker.model).toBe('apple-speech:zh');
      expect(p.speaker.models).toEqual(['apple-speech:zh', 'apple-speech:ja']);
      expect(p.participant.model).toBe('apple-speech:ja');
      expect(p.vramMB).toBe(NATIVE_TRANSLATORS.find((m) => m.id === p.translation)!.vramMB);
    }
    expect(nativePlans(input({ settings: { ...settings, asrDetectOther: true }, platform: 'darwin' })).plans[0].participant.model).toBe(qwen);
  });

  it('serves all required translation directions including secondary lit languages', () => {
    expect(planTranslator('light', [{ source: 'ja', target: 'en' }])).toBe(plamo);
    expect(planTranslator('light', [{ source: 'yue', target: 'en' }])).toBe(index);
    expect(planTranslator('balanced', [])).toBe(index);
    const settings = { ...input().settings, theyAlso: ['yue'], theyLit: 'yue', asrDetectOther: true };
    expect(nativePlans(input({ settings })).plans[0].translation).toBe(index);
  });

  it('matches current explicit stages, reports custom for remote stages, and prefers the recommended matching plan', () => {
    const settings = { ...input().settings, asrNativeByLanguage: { zh: big, ja: big }, translateNativeModel: index };
    expect(currentNativeModels(settings, input().pair)).toEqual({ speaker: big, participant: big, translation: index });
    expect(nativePlans(input({ settings })).current).toBe('balanced');
    expect(nativePlans(input({ settings: { ...settings, asrVia: 'api' } })).current).toBeNull();
    expect(currentNativeModels({ ...settings, translateAt: 'server' }, input().pair).translation).toBeNull();
  });

  it('identifies unsupported chips and suggests the recommended plan replacement', () => {
    const settings = { ...input().settings, asrNativeModel: x, speakBoth: true };
    const gap = nativeLanguageGap(input({ settings }), 'speaker');
    expect(gap.unsupported).toEqual(['ja']);
    expect(gap.replacement?.model).toBe(big);
    expect(nativeLanguageGap(input({ settings: { ...settings, asrVia: 'api' } }), 'speaker')).toEqual({ unsupported: [], replacement: null });
    expect(nativeLanguageGap(input(), 'participant').unsupported).toEqual([]);
    expect(nativeLanguageGap(input({ settings: { ...settings, asrDetectOther: true } }), 'participant').unsupported).toEqual(['ja', 'auto']);
    const mac = input({ settings: { ...settings, asrNativeModel: 'apple-speech:zh' }, platform: 'darwin', downloaded: ['apple-speech:zh'] });
    expect(nativeLanguageGap(mac, 'speaker').unsupported).toEqual(['ja']);
    expect(nativeLanguageGap({ ...mac, downloaded: ['apple-speech:zh', 'apple-speech:ja'] }, 'speaker').unsupported).toEqual([]);
  });

  it('uses the plan for the library row, including a shared-engine promotion and lending translation', () => {
    const result = nativePlans(input({ pair: { source: 'ja', target: 'fr' }, memoryMB: 4096 }));
    const p = result.plans.find((p) => p.recommended)!;
    expect(recommendNativeModel('asr', [sense, nano], 4096, false, ['ja'], { plan: p, stage: 'speaker' }).id).toBe(nano);
    expect(recommendNativeModel('asr', [sense], 4096, false, ['ja'], { plan: p, stage: 'speaker' }).id).toBeNull();
    expect(recommendNativeModel('translation', [plamo, index], 4096, true, ['ja']).id).toBe(index);
    expect(recommendNativeModel('asr', ['apple-speech:ja', big], 16000, false, ['ja']).id).toBe('apple-speech:ja');
  });
});

describe('native model fit', () => {
  it('shows CPU independently of known memory, and leaves Apple and unknown memory unclassified', () => {
    expect(nativeModelFit(x, 'speaker', {}, null)).toEqual({ fit: 'cpu', needMB: 0, leftMB: null });
    expect(nativeModelFit('apple-speech:ja', 'participant', {}, 8192).fit).toBeNull();
    expect(nativeModelFit(qwen, 'speaker', {}, undefined).fit).toBeNull();
    expect(nativeModelFit('unknown', 'speaker', {}, 10000).fit).toBeNull();
  });
  it('reserves the game budget and counts a shared recognizer once', () => {
    expect(nativeModelFit(big, 'speaker', { participant: big, translation: index }, 10752)).toEqual({ fit: 'smooth', needMB: 3072, leftMB: 9216 });
    expect(nativeModelFit(big, 'speaker', { participant: big, translation: index }, 10751).fit).toBe('maybe-slow');
    expect(nativeModelFit(big, 'speaker', { participant: sense, translation: index }, 5000)).toEqual({ fit: 'cannot', needMB: 3072, leftMB: 3054 });
    expect(nativeModelFit(index, 'translation', { speaker: big, participant: big }, 11000).leftMB).toBe(7928);
  });
  it('counts the local voice and coach alongside both recognizers and the translator', () => {
    const { settings, pair } = input();
    const voice = 'qwen3-tts-1.7b-customvoice-q8';
    const coach = 'gemma-4-e2b';
    const s = { ...settings, asrNativeByLanguage: { zh: big, ja: sense }, translateNativeModel: index,
      speak: { ...settings.speak, on: true, at: 'device' as const, nativeModel: voice }, coach: true, coachAt: 'device' as const, coachNativeModel: coach };
    const all = selectedNativeModels(s, pair);
    expect(all).toEqual({ speaker: big, participant: sense, translation: index, voice, coach });
    const total = 3072 + 410 + 1536 + 3500 + 1536;
    for (const [stage, id, need] of [['speaker', big, 3072], ['participant', sense, 410], ['translation', index, 1536],
      ['voice', voice, 3500], ['coach', coach, 1536]] as const) {
      expect(nativeModelFit(id, stage, all, total - 1, [], 0)).toEqual({ fit: 'cannot', needMB: need, leftMB: need - 1 });
      // Short only because of what other programs hold: it still runs, slower.
      expect(nativeModelFit(id, stage, all, total + 7999, [], 8000)).toEqual({ fit: 'maybe-slow', needMB: need, leftMB: need - 1 });
    }
    expect(nativeModelFit('qwen3-tts-0.6b-customvoice-q8', 'voice', all, total, [], 0).fit).toBe('smooth');
    expect(selectedNativeModels({ ...s, coach: false, speak: { ...s.speak, on: false } }, pair)).toMatchObject({ voice: null, coach: null });
    expect(selectedNativeModels({ ...s, coachAt: 'server', speak: { ...s.speak, at: 'server' } }, pair)).toMatchObject({ voice: null, coach: null });
  });
  it('counts only the voice on the card when the models run on the CPU', () => {
    const { settings, pair } = input();
    const voice = 'qwen3-tts-1.7b-customvoice-q8';
    const s = { ...settings, asrNativeByLanguage: { zh: big, ja: sense }, translateNativeModel: index,
      speak: { ...settings.speak, on: true, at: 'device' as const, nativeModel: voice }, coach: true, coachAt: 'device' as const, coachNativeModel: 'gemma-4-e2b' };
    const all = selectedNativeModels(s, pair);
    for (const [stage, id] of [['speaker', big], ['participant', sense], ['translation', index], ['coach', 'gemma-4-e2b']] as const) {
      expect(nativeModelFit(id, stage, all, 4000, [], 0, true)).toEqual({ fit: 'cpu', needMB: 0, leftMB: 4000 - 3500 });
    }
    expect(nativeModelFit(voice, 'voice', all, 3500 + 1536, [], 0, true)).toEqual({ fit: 'smooth', needMB: 3500, leftMB: 3500 + 1536 });
    expect(nativeModelFit(voice, 'voice', all, 3500 + 1536, [], 0)).toMatchObject({ fit: 'cannot' });
    expect(nativeModelsMB(Object.values(all).filter((id): id is string => !!id), true)).toBe(3500);
  });
  it('uses the smaller margin even when other programs hold zero', () => {
    expect(nativeModelFit(big, 'speaker', {}, 4608, [], 0).fit).toBe('smooth');
    expect(nativeModelFit(big, 'speaker', {}, 4608, [], 1).fit).toBe('maybe-slow');
    expect(nativeModelFit(big, 'speaker', {}, 4608, [], null).fit).toBe('maybe-slow');
    expect(nativeModelFit(big, 'speaker', {}, 4608, [big], 0).fit).toBe('maybe-slow');
  });
  it('never rules a model out for what other programs hold', () => {
    expect(nativeModelFit(sense, 'speaker', {}, 16384, [], 16300)).toEqual({ fit: 'maybe-slow', needMB: 410, leftMB: 84 });
  });
  it('respects measured slowness without downgrading cannot, and handles exact capacity', () => {
    expect(nativeModelFit(big, 'speaker', {}, 20000, [big]).fit).toBe('maybe-slow');
    expect(nativeModelFit(big, 'speaker', {}, 2000, [big]).fit).toBe('cannot');
    expect(nativeModelFit(big, 'speaker', {}, 3072).fit).toBe('maybe-slow');
    expect(nativeModelFit(big, 'speaker', { translation: 'hy-mt1.5-1.8b' }, 20000).fit).toBeNull();
  });
});
