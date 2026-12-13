/**
 * A notice put into the user's words (spec: "Notices reach the user
 * localized"): `message` is diagnostic English; a surface looks the text up
 * by `code`, under `notices.<code>` — or, for a code in `NOTICE_ALIASES`,
 * under the existing key it names. `{{detail}}` is the notice's own
 * message — the provider's error text, which today's error bubbles show.
 */
import type { TFunction } from 'i18next';
import i18next from 'i18next';
import { languageLabel } from '../language/label';

export interface NoticeWords {
  code?: string;
  params?: Record<string, string | number>;
  message: string;
}

/** Params that carry a language code: shown by the name every language menu uses (`no_asr`'s `{{source}}`, roadmap 1e-2 → 1e-3). */
const LANGUAGE_PARAMS = new Set(['source', 'target']);

function named(params: Record<string, string | number> | undefined): Record<string, string | number> | undefined {
  if (!params) return params;
  return Object.fromEntries(Object.entries(params).map(([key, value]) => [key, LANGUAGE_PARAMS.has(key) && typeof value === 'string' ? languageLabel(value, i18next.language) : value]));
}

/**
 * Fork: another device a notice is about, named as it names itself at its address (`{{device}}`), its address alone
 * where it gave no name — never "phone" for an iPad or a Mac. Only these two carry its name; in the others `name` is a
 * model's.
 */
const DEVICE_NAMED = new Set(['phone_unreachable', 'phone_quiet']);
const DEVICE_AT = new Set([...DEVICE_NAMED, 'phone_model_too_big', 'phone_model_gone', 'phone_no_language']);
function withDevice(t: TFunction, code: string | undefined, params: Record<string, string | number> | undefined): Record<string, string | number> | undefined {
  if (code === undefined || !DEVICE_AT.has(code) || !params) return params;
  const address = String(params.address ?? '');
  const name = DEVICE_NAMED.has(code) && typeof params.name === 'string' ? params.name.trim() : '';
  return { ...params, device: name && address ? t('providers.localai.deviceAt', { name, address }) : name || t('providers.localai.deviceUnnamed', { address }) };
}

/** The English for every code a surface puts into words; `src/locales/en/translation.json`'s `notices` holds the same, word for word. */
export const NOTICE_WORDS: Readonly<Record<string, string>> = {
  // The runner's own (RUN_NOTICE_CODES).
  no_provider: 'Choose a provider in Settings before starting.',
  no_legs: 'Choose what to translate before starting.',
  turn_mode_unsupported: "This provider doesn't offer the chosen talk mode.",
  participant_source_unavailable: "Translating other participants isn't available here.",
  participant_unsupported: "This provider can't translate the other participants for this language pair.",
  credentials_missing: 'Enter your API key in Settings before starting.',
  not_ready: 'The provider is not ready: {{detail}}',
  build_refused: "The provider can't start with these settings: {{detail}}",
  admit_refused: "The provider can't run this combination: {{detail}}",
  start_failed: "The session didn't start: {{detail}}",
  leg_failed: 'The session stopped: {{detail}}',
  leg_closed: 'The provider ended the session.',
  source_ended: 'The audio source went away (unplugged, closed or stopped).',
  still_stopping: 'The last session is still stopping; try again in a moment.',
  // The capture's degradations.
  app_capture_lost_using_system_audio: 'The app capture stopped, so all system audio is being translated instead.',
  app_capture_monitor_missing: "The app capture didn't start, so all system audio is being translated instead.",
  silent_no_permission: 'No audio has come through from the selected source yet. If it is playing and nothing is translated, allow Sokuji under System Settings > Privacy & Security > System Audio Recording Only (macOS), then start the session again.',
  loopback_denied: "Other's audio requires Screen Recording permission to capture system audio.",
  // The microphone's device changing under it (#593).
  mic_lost_using_other: 'The microphone “{{lost}}” went away, so “{{device}}” is being used instead.',
  mic_lost_waiting: 'The microphone went away. Translation of your speech resumes when a microphone is connected.',
  mic_now_using: 'Now using the microphone “{{device}}”.',
  noise_suppression_fallback: 'The selected noise suppression is unavailable. A lower level is in use; check the microphone settings.',
  // A Windows microphone that would not open at Start (spec 2026-10-13 §3).
  mic_in_use: 'The microphone “{{device}}” is in use by {{apps}}. Close {{apps}} and start again, or choose another microphone.',
  mic_unreadable: 'Windows could not open the microphone “{{device}}”. Another app may be holding it, or its driver stopped responding. Close apps that use it or reconnect it, then start again.',
  mic_blocked: 'Windows is not letting Sokuji use the microphone. Turn on microphone access for desktop apps in Settings › Privacy & security › Microphone, then start again.',
  no_microphone: 'Configure devices for this mode to start.',
  // Readiness (a provider's check).
  local_models_missing: 'Please download the required models in Settings to start.',
  // The adapters' degradations (CLIENT_DIAGNOSTICS).
  parse_error: "A message from the provider couldn't be read; the session continues.",
  tts_degraded: 'Speech playback is degraded; the translated text still arrives.',
  tts_slow: 'Spoken translation cannot keep up, so each sentence now plays once it is complete. The graphics card may be busy.',
  resume_attempt_failed: 'Reconnecting failed; trying again.',
  voice_fallback: 'The chosen voice was unavailable, so another voice is used.',
  // A failed leg's API error type (the adapter's code).
  auth: 'The provider did not accept the credentials: {{detail}}',
  rate_limit: 'The provider is limiting requests; try again shortly: {{detail}}',
  network: 'The connection to the provider failed: {{detail}}',
  server: 'The provider had a problem: {{detail}}',
  client: 'The provider rejected the request: {{detail}}',
  // Local engines (LocalInference).
  no_asr: 'No speech recognition model is installed for {{source}}.',
  memory_exceeded: 'These models together need more memory than this device has.',
  gpu_out_of_memory: 'GPU out of memory — the selected model is too large for your GPU. Please switch to a smaller model.',
  transcription_failed: 'Some speech could not be transcribed: {{detail}}',
  translation_failed: 'A translation failed: {{detail}}',
  translation_unavailable: 'No translation model for this direction: its speech is transcribed only.',
};

/**
 * Codes worded by a sentence every locale already has (controller ruling
 * 4): the notice reuses that key rather than a `notices.<code>` of its own,
 * so no catalog changes. A code is here or in `NOTICE_WORDS`, never both. A
 * plan whose provider emits a new code with an existing sentence adds its
 * row; a sentence that names a vendor stays that vendor's (choice 9).
 */
export const NOTICE_ALIASES: Readonly<Record<string, string>> = {
  // A managed provider signed out: its `credentials.read` answers with this code (F3).
  sign_in_required: 'auth.signedOut',
  // A managed lease refused a start, or ended the run.
  insufficient_balance: 'mainPanel.sonioxInsufficientBalance',
  wallet_frozen: 'mainPanel.walletFrozen',
  session_conflict: 'mainPanel.sonioxSessionConflict',
  budget_exhausted: 'mainPanel.sonioxBudgetExhausted',
  // A provider ended the session under the user, and a new Start continues it.
  segment_ended: 'mainPanel.sonioxSegmentEnded',
  // Fork: the other device ended a session nobody had spoken in for a long while, to let its models go.
  session_idle: 'fork.lan.sessionIdle',
  // Fork: this computer's models are moving to another folder; its engines start once they are there.
  models_moving: 'fork.storage.errors.busy',
  // Fork: a stage of the Kotomimi provider has no model to run — told by the card it is chosen in, not as a key to validate.
  asr_unnamed: 'providers.localai.asrUnnamed',
  translate_unnamed: 'providers.localai.translateUnnamed',
  coach_unnamed: 'providers.localai.coachUnnamed',
  // Fork: the Kotomimi provider's other device is not chosen yet, or its access key is blank — no API key is involved.
  server_address_missing: 'providers.localai.addressMissing',
  server_key_missing: 'providers.localai.serverKeyMissing',
  // Fork: Auto Detect where nothing on the Kotomimi provider's way detects the language — a language to choose, not a model to download.
  source_auto: 'providers.localai.sourceAuto',
  // Fork: the Kotomimi provider's other device or a stage's API did not answer as it should — where to look, not the check's English.
  server_unreachable: 'providers.localai.serverUnreachable',
  check_slow: 'providers.localai.checkSlow',
  server_http: 'providers.localai.serverHttp',
  server_no_models: 'providers.localai.serverNoModels',
  server_key_needed: 'providers.localai.serverKeyNeeded',
  server_key_refused: 'providers.localai.serverKeyRefused',
  api_unreachable: 'providers.localai.apiUnreachable',
  // Fork: a phone a stage was given does not answer, no longer lends the model chosen there, or lends one that does not translate the pair.
  phone_unreachable: 'providers.localai.phoneUnreachable',
  phone_model_gone: 'providers.localai.phoneModelGone',
  phone_no_language: 'providers.localai.phoneNoLanguage',
  // Fork: a phone in use stopped answering mid-run — locked or in the background, its system may have paused the app.
  phone_quiet: 'providers.localai.phoneQuiet',
  // Fork: the phone has not the memory for the model chosen there — before the run (the check) and during it.
  phone_model_too_big: 'providers.localai.phoneModelTooBigCheck',
  phone_no_memory: 'providers.localai.phoneNoMemory',
  phone_translator_unfit: 'providers.localai.translatorUnfit',
  // Fork: a translation model named for the other device that does not translate one of this run's directions.
  server_translator_unfit: 'providers.localai.translatorUnfit',
  localai_here_down: 'providers.localai.hereDown',
  // Fork: the native recognition engine of this computer — not downloaded, coming up, or failed to.
  native_run_too_big: 'fork.fit.runTooBig',
  native_unsupported: 'providers.localai.nativeUnsupported',
  native_missing: 'providers.localai.nativeMissing',
  native_updating: 'providers.localai.nativeUpdating',
  native_translator_updating: 'providers.localai.translatorUpdating',
  native_coach_updating: 'providers.localai.nativeCoachUpdating',
  native_unchosen: 'providers.localai.nativeUnchosen',
  native_two_models: 'providers.localai.nativeTwoModels',
  native_warming: 'providers.localai.nativeWarming',
  native_failed: 'providers.localai.nativeFailed',
  native_interrupted: 'providers.localai.nativeInterrupted',
  // Fork: one sentence the text model did not answer, said as what it was (the detail stays in the logs).
  typed_translation_failed: 'providers.localai.typedFailed',
  feedback_failed: 'providers.localai.feedbackFailed',
  native_busy: 'providers.localai.nativeBusy',
  native_translator_busy: 'providers.localai.nativeBusy',
  native_translator_unsupported: 'providers.localai.translatorUnsupported',
  native_translator_missing: 'providers.localai.translatorMissing',
  native_translator_warming: 'providers.localai.translatorWarming',
  native_translator_failed: 'providers.localai.translatorFailed',
  native_coach_unsupported: 'providers.localai.nativeCoachUnsupported',
  native_coach_missing: 'providers.localai.nativeCoachMissing',
  native_coach_warming: 'providers.localai.nativeCoachWarming',
  native_coach_failed: 'providers.localai.nativeCoachFailed',
  // Fork: the native voice engine of this computer, and a voice API with no model named.
  native_voice_unsupported: 'providers.localai.nativeVoiceUnsupported',
  native_voice_missing: 'providers.localai.nativeVoiceMissing',
  native_voice_updating: 'providers.localai.nativeVoiceUpdating',
  native_voice_failed: 'providers.localai.nativeVoiceFailed',
  // Fork: a cloning voice model with no recording of the user's chosen for a language it reads.
  native_voice_unrecorded: 'fork.voice.unrecorded',
  voice_unnamed: 'providers.localai.voiceUnnamed',
  // Fork: the voice is on the other device, which lends no voice model.
  server_no_voice: 'fork.voice.serverNone',
  api_key_needed: 'providers.localai.apiKeyNeeded',
  api_key_refused: 'providers.localai.apiKeyRefused',
  // Fork: another Kotomimi hears a leg's language with none of its recognizers.
  server_no_asr: 'providers.localai.serverNoAsr',
  server_no_detect: 'providers.localai.serverNoDetect',
  server_asr_busy: 'providers.localai.serverAsrBusy',
  connection_lost: 'mainPanel.sonioxConnectionLost',
  // Kizuna Soniox's lease refused a start (Stage 2 Kizuna Soniox, ruling 11): the sentences name Soniox, so the codes keep it.
  soniox_service_unavailable: 'mainPanel.sonioxServiceUnavailable',
  soniox_service_busy: 'mainPanel.sonioxServiceBusy',
  // Its voice claim fell back to a built-in voice (choice 17): the sentences name no vendor.
  voice_clip_missing: 'mainPanel.sonioxVoiceClipMissing',
  voice_pool_busy: 'mainPanel.sonioxVoicePoolBusy',
  voice_build_failed: 'mainPanel.sonioxVoiceBuildFailed',
  voice_unavailable: 'mainPanel.sonioxVoiceUnavailable',
  // The start gate's balance floor (ruling 6): the old gate's sentence, with the balance.
  balance_below_floor: 'mainPanel.insufficientBalance',
  // A managed provider while the sign-in still loads at launch (choice 10): a generic word every locale has.
  sign_in_pending: 'update.checking',
  // The wallet (ruling 5): still loading at launch, no failure words; failed to load, the old gate's sentence (`oldGate:254-261`).
  quota_pending: 'update.checking',
  quota_unknown: 'tokenUsage.unableToLoadQuota',
  // A leg's speech failed (Stage 2 Soniox, choice 9): the sentences name no vendor.
  tts_segment_lost: 'mainPanel.sonioxTtsSegmentLost',
  tts_stopped: 'mainPanel.sonioxTtsFailed',
  // Gemini (Stage 2 Gemini, ruling 13): a key that lists no Live model, and a start with no model to run — the old client's sentences, which name no vendor.
  no_realtime_model: 'settings.realtimeModelNotAvailable',
  models_required: 'mainPanel.modelsRequired',
  // OpenAI Translate (Stage 2 OpenAI Translate, choice 11): a key that lists no gpt-realtime-translate model, and a region OpenAI does not serve — the old validation's sentences, which every locale already has.
  no_translate_model: 'settings.translateModelNotAvailable',
  region_unsupported: 'settings.regionNotSupported',
  // The panel notes (spec 2026-10-05 §5): a result about the conversation,
  // worded by the export menu's own sentences.
  export_copied: 'mainPanel.export.copySuccess',
  export_copy_failed: 'mainPanel.export.copyFailed',
  autosave_saved: 'mainPanel.export.autoSave.saved',
  autosave_failed: 'mainPanel.export.autoSave.failed',
};

/** The notice in the user's words; the message itself for a code with no words, as today's bubbles show it. */
export function noticeText(t: TFunction, notice: NoticeWords): string {
  const alias = notice.code === undefined ? undefined : NOTICE_ALIASES[notice.code];
  // A catalog lacking the key shows the diagnostic English, as a code with no words does.
  const params = withDevice(t, notice.code, named(notice.params));
  if (alias !== undefined) return t(alias, { defaultValue: notice.message, ...params, detail: notice.message });
  const words = notice.code === undefined ? undefined : NOTICE_WORDS[notice.code];
  if (words === undefined) return notice.message;
  return t(`notices.${notice.code}`, { defaultValue: words, ...params, detail: notice.message });
}
