// Fork: a native recognition engine, downloaded and run by the app.
//
// The app's own recognizers run in the page, on WebGPU. That is where they
// are slow: the same Qwen3-ASR model that takes 3.5 s for a 15 s sentence
// there takes 0.4 s in a native runtime, and a streaming model — one that
// writes while the speaker is still talking — cannot keep up there at all.
// So this module fetches a native runtime (audio.cpp, a ggml engine; one
// program, no Python) and a model for it, keeps both under the app's own
// folder, and runs the runtime as a server that listens on this computer
// alone. Nobody has to know what it is: a model in the library is
// downloaded, and it works.
//
// The page asks for a model by id. Files are checked against the catalog's
// sizes and hashes, or the engine maker's current metadata for its own models.
//
// The first use after the computer starts is slow — the system reads
// gigabytes from disk and the graphics driver prepares itself — so a run is
// "warming" until one short stretch of sound has gone through, at a lower
// priority than whatever else the person has open, and only then "ready".
//
// A live recognition is one request to the runtime: sound goes up in chunks
// while it is spoken, text comes back in pieces on the same connection. The
// page cannot hold such a request (a browser uploads a stream only over
// HTTP/2), so it is held here, and the page sends the sound and receives the
// text over IPC.
//
// A model that reads a whole stretch at once (Qwen3-ASR) is given to the
// page the same way: the sound is kept here as it comes, and read again and
// again while it grows — each reading is what shows meanwhile — and once more
// when it is over (`openWindow`). In this runtime such a reading takes a
// fraction of a second, which is what makes that possible.
//
// The same goes for translation, with another runtime: llama.cpp's server
// and a translation model as a GGUF file — the models a LocalAI would run,
// without the LocalAI. It is asked over the OpenAI chat wire, which the page
// speaks itself, so nothing of it is held here but the process. One manager
// (`createNativeEngine`) runs either: what differs is what is fetched (the
// `catalog`) and how the runtime is started and warmed (the `runtime`).
//
// No Electron import, and everything it touches is handed in, so its tests
// run with no network, no runtime and no process.
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn: nodeSpawn, execFile } = require('child_process');
const bunzip2 = require('./bunzip2');
const { pullWhole, relaysOf, hfMirrorOf, inMainlandChina, ANSWER_WITHIN_MS } = require('./fetch-file');

const LOOPBACK = '127.0.0.1';
const AUDIO_RELEASE = 'https://github.com/0xShug0/audio.cpp/releases/download/v0.9.8/audio-v0.9.8';
const CUDA_ARCHIVES = [
  {
    url: `${AUDIO_RELEASE}-bin-windows-x64-cuda13.3.zip`, archive: 'engine.zip', bytes: 286834632,
    sha256: '2cc9080481dc3387dfec1ab61993b80b7ba322e90e4818969512fb7b7dbd7003',
  },
  {
    url: `${AUDIO_RELEASE}-cudart-windows-x64-cuda13.3.zip`, archive: 'cudart.zip', bytes: 575457454,
    sha256: 'fafd520e0c8b8183fe7fe7788cda21f4ae0afe011f0f939b2a846f8dd190c09d',
  },
];

/** The runtime: audio.cpp's own release archives, as published. */
const ENGINE = {
  version: '0.9.8',
  builds: {
    'win32-x64': {
      // The portable build: the plain one is compiled for the CPU of the machine that built it (AVX-512 there), and a
      // computer without it would crash (audio.cpp's own release notes, from v0.9.1).
      url: `${AUDIO_RELEASE}-bin-windows-x64-vulkan-portable.zip`,
      bytes: 57820788,
      sha256: '555af5f016e8bd7a00ec1f5d804f641fe48b52e757e9273b7eecebf3a43c35d4',
      archive: 'engine.zip',
      exe: 'audiocpp_server.exe',
      backend: 'vulkan',
      cuda: {
        backend: 'cuda', exe: 'audiocpp_server.exe', archives: CUDA_ARCHIVES,
        bytes: CUDA_ARCHIVES.reduce((sum, archive) => sum + archive.bytes, 0),
      },
    },
    'darwin-arm64': {
      url: `${AUDIO_RELEASE}-bin-macos-arm64-metal.tar.gz`,
      bytes: 44993254,
      sha256: '1382a6e0f0127e252b6fd2a9ceb1c7456d631b302b2c99ce7e1ef4183bb4b371',
      archive: 'engine.tar.gz',
      exe: 'audiocpp_server',
      backend: 'metal',
    },
  },
};

/** Nemotron's locales, by the app's base code: the one it is told where the app's own code is not of its list. */
const NEMOTRON_LOCALES = {
  ar: 'ar-AR', bg: 'bg-BG', cs: 'cs-CZ', da: 'da-DK', de: 'de-DE', el: 'el-GR', en: 'en-US', es: 'es-ES', et: 'et-EE', fi: 'fi-FI', fr: 'fr-FR', he: 'he-IL',
  hi: 'hi-IN', hr: 'hr-HR', hu: 'hu-HU', it: 'it-IT', ja: 'ja-JP', ko: 'ko-KR', lt: 'lt-LT', lv: 'lv-LV', mt: 'mt-MT', nb: 'nb-NO', nl: 'nl-NL', nn: 'nn-NO',
  no: 'nb-NO', pl: 'pl-PL', pt: 'pt-PT', ro: 'ro-RO', ru: 'ru-RU', sk: 'sk-SK', sl: 'sl-SI', sv: 'sv-SE', th: 'th-TH', tr: 'tr-TR', uk: 'uk-UA', vi: 'vi-VN', zh: 'zh-CN',
};
/** The regional ones it knows apart from those. */
const NEMOTRON_REGIONAL = { 'en-gb': 'en-GB', 'es-us': 'es-US', 'es-419': 'es-US', 'es-mx': 'es-US', 'fr-ca': 'fr-CA', 'pt-br': 'pt-BR' };

/** What Qwen3-ASR hears, either size, by the codes it is told a language with. */
const QWEN_LANGUAGES = ['zh', 'en', 'yue', 'ar', 'de', 'fr', 'es', 'pt', 'id', 'it', 'ko', 'ru', 'th', 'vi', 'ja', 'tr', 'hi', 'ms', 'nl', 'sv', 'da', 'fi', 'pl', 'cs', 'fil', 'fa', 'el', 'hu', 'mk', 'ro'];

/** What Cohere Transcribe 2 hears, either size, as its card lists them: the page's `COHERE_LANGUAGES` names the same ones. */
const COHERE_LANGUAGES = ['ar', 'de', 'el', 'en', 'es', 'fr', 'it', 'ja', 'ko', 'nl', 'pl', 'pt', 'vi', 'zh'];

/**
 * The models, by the id the page asks with. `options` are the runtime's
 * session options; R2T2's are the ones measured (docs/fork/native-engines.md).
 * `requestOptions` are what it is told with every reading (the server's
 * `default_request_options`), and `unspaced` says its text has spaces to be
 * taken out before it is shown (`unspaced`).
 */
const MODELS = {
  // Cohere Transcribe 2, from audio.cpp 0.9.8 on: the most accurate here on the stretches the app cuts (measured
  // 2026-12-13, RTX 5070 Ti, Vulkan): 13.0 % of the kana wrong where Qwen3-ASR 1.7B has 16.9, about 2.7 GB of video
  // memory where that one holds 3, a stretch in about 0.14 s. Of 59 stretches it left two lone "はい" empty. It takes
  // no words to expect, and told no language it writes the right one but does not say which.
  'cohere-transcribe-2-q8': {
    file: 'cohere-transcribe-2.0-q8_0.gguf',
    url: 'https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/d10b30545a7488e023baf7e34833c26a431734d7/Cohere-Transcribe-2-GGUF/cohere-transcribe-2.0-q8_0.gguf',
    mirror: 'https://modelscope.cn/models/audio-cpp/audio.cpp-gguf/resolve/master/Cohere-Transcribe-2-GGUF/cohere-transcribe-2.0-q8_0.gguf',
    bytes: 2365879904,
    sha256: 'a06f3d11426cc7bc380d056bb97f6e66dc6d34a0a0bbbca5b0426612ca5c03c4',
    family: 'cohere_asr2',
    mode: 'offline',
    languageAs: 'code',
    languages: COHERE_LANGUAGES,
  },
  // Its small one, Nano: 15.6 % wrong on the same stretches, still ahead of Qwen3-ASR 1.7B, in about 1 GB of video
  // memory and 0.08 s a stretch. On the processor alone (4 threads, Ryzen 5 5600X) a stretch takes about 1.1 s, a
  // sixth of its length: the one to hear by where the models run on the processor. The 2B takes half its length there.
  'cohere-transcribe-2-nano-q8': {
    file: 'cohere-transcribe-2.0-nano-q8_0.gguf',
    url: 'https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/d10b30545a7488e023baf7e34833c26a431734d7/Cohere-Transcribe-2-GGUF/cohere-transcribe-2.0-nano-q8_0.gguf',
    mirror: 'https://modelscope.cn/models/audio-cpp/audio.cpp-gguf/resolve/master/Cohere-Transcribe-2-GGUF/cohere-transcribe-2.0-nano-q8_0.gguf',
    bytes: 544394400,
    sha256: 'c2df7d2113cb12d230e04153ffc3610284f69d5eeb7b7f9735492ce5ef039fbe',
    family: 'cohere_asr2',
    mode: 'offline',
    languageAs: 'code',
    languages: COHERE_LANGUAGES,
  },
  'r2t2-q8': {
    file: 'r2t2-q8_0.gguf',
    url: 'https://huggingface.co/davidxifeng/Confucius4-R2T2-gguf/resolve/a8e6b385d7df7eae9519363e07034a209004797a/r2t2-q8_0.gguf',
    bytes: 2477512064,
    sha256: '19f5ccd624484bcb5d44301437de41560b0ecc40c430e8850dfeefefbe82ccf5',
    family: 'confucius4_r2t2',
    mode: 'streaming',
    // Where it keeps up with a voice. On an Apple M2 (Metal) it does not: a minute of speech took well over two
    // (measured 2026-10-05), so a Mac is not offered it.
    platforms: ['win32-x64'],
    options: { 'confucius4_r2t2.chunk_size_ms': '160', 'confucius4_r2t2.unfixed_chunk_num': '0', 'confucius4_r2t2.unfixed_token_num': '3' },
  },
  'qwen3-asr-1.7b-q8': {
    takesContext: true,
    file: 'qwen3-asr-1.7b-q8_0.gguf',
    url: 'https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/6ce7ba8b319aa35d385a9481d69fc03de14ac72f/Qwen3-ASR-1.7B-GGUF/qwen3-asr-1.7b-q8_0.gguf',
    mirror: 'https://modelscope.cn/models/audio-cpp/audio.cpp-gguf/resolve/master/Qwen3-ASR-1.7B-GGUF/qwen3-asr-1.7b-q8_0.gguf',
    bytes: 2473017600,
    sha256: '3bc2462eca3a3a8f56abcd860d0943ffdc0546547dde55a9d08589607d6f3936',
    family: 'qwen3_asr',
    // It reads a stretch at once (its own "streaming" writes once in thirty seconds): ten seconds of speech take
    // 0.2-0.5 s on an RTX 5070 Ti and about 1.5 s on an Apple M2 (measured 2026-10-05).
    mode: 'offline',
    // It is told the language by its code, and these are the ones it hears.
    languageAs: 'code',
    languages: QWEN_LANGUAGES,
    // Told none, it says which it heard (`DETAILS_PATH`).
    saysLanguage: true,
  },
  // SenseVoice-Small: a quarter of a gigabyte, and as right as the small Qwen3 below on the stretches the app cuts
  // (20.3 % of the kana wrong against 20.7 %, the 1.7B 16.9 %; none of its readings empty — docs/fork/measurements.md).
  // Another kind of model: it writes a stretch in one pass, not a letter at a time, so it cannot lose its way, and
  // a reading costs it next to nothing. Read a stretch at a time like the others here.
  // For every system the runtime is published for, each run with its own archive (2026-10-12/13): on Windows (Vulkan,
  // RTX 5070 Ti) through the server as the app starts it, 0.3-0.4 GB of video memory; on an Apple M2 (Metal) by the
  // archive's command-line program, the same stretches 19.9 % wrong and none empty, about 0.5 GB of memory.
  'sensevoice-small-q8': {
    file: 'sensevoice-small-q8-audiocpp-v1.gguf',
    // The makers' own file for this runtime. ModelScope has no copy of it (theirs there is another file), so it has
    // no `mirror`: where Hugging Face is not reached it comes by the public mirror every such file is also asked of.
    url: 'https://huggingface.co/FunAudioLLM/SenseVoiceSmall-GGUF-audiocpp/resolve/5c3fcfe748a8714216bc135476d5863084fddb72/sensevoice-small-q8-audiocpp-v1.gguf',
    bytes: 254211200,
    sha256: '4dedf169f625437fb336f2959674f399819729a765e184128c0e25a6e16ff0ec',
    family: 'sense_asr',
    mode: 'offline',
    // Left to itself the runtime first cuts a recording at its pauses, with a second model the app does not carry,
    // and fails for the lack of it. A stretch is read whole.
    requestOptions: { audio_chunk_mode: 'none' },
    // Told a language that is not one of these it does not refuse: it reads as though told none, and writes the
    // speech down as one of its five. So it is offered for these alone, and left to detect only among them.
    languageAs: 'code',
    languages: ['zh', 'yue', 'en', 'ja', 'ko'],
    unspaced: true,
    saysLanguage: true,
  },
  // The small one, for a computer that runs a game beside it: about 2 GB of video memory where the 1.7B holds 3, a
  // reading a quarter shorter, and more characters wrong (docs/fork/measurements.md). The same family, read the same way.
  'qwen3-asr-0.6b-q8': {
    takesContext: true,
    file: 'qwen3-asr-0.6b-q8_0.gguf',
    url: 'https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/6ce7ba8b319aa35d385a9481d69fc03de14ac72f/Qwen3-ASR-0.6B-GGUF/qwen3-asr-0.6b-q8_0.gguf',
    mirror: 'https://modelscope.cn/models/audio-cpp/audio.cpp-gguf/resolve/master/Qwen3-ASR-0.6B-GGUF/qwen3-asr-0.6b-q8_0.gguf',
    bytes: 1151279968,
    sha256: '5c53bbb9a6b2ade85c16c290c560658ca18b78a23c323378528f1f945683fcbe',
    family: 'qwen3_asr',
    mode: 'offline',
    languageAs: 'code',
    languages: QWEN_LANGUAGES,
    saysLanguage: true,
  },
  // The smallest: about 1 GB of video memory, and ten seconds of speech read in 0.15 s on an RTX 5070 Ti. As
  // accurate as the small Qwen3 on a whole clip, but of the sentences the app cuts it writes nothing for one short
  // one in five (docs/fork/measurements.md): the last choice, for a computer with no memory for another. Read a stretch at
  // a time, as Qwen3-ASR is: a reading costs it so little that its own streaming would save nothing worth a second
  // path.
  'nemotron-asr-0.6b-q8': {
    file: 'nemotron-3.5-asr-streaming-0.6b-q8_0.gguf',
    url: 'https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/e36610ac69b5262e914a52635324050bee8f1ad2/Nemotron-3.5-ASR-Streaming-0.6B-GGUF/nemotron-3.5-asr-streaming-0.6b-q8_0.gguf',
    mirror: 'https://modelscope.cn/models/audio-cpp/audio.cpp-gguf/resolve/master/Nemotron-3.5-ASR-Streaming-0.6B-GGUF/nemotron-3.5-asr-streaming-0.6b-q8_0.gguf',
    bytes: 930625888,
    sha256: 'c58b62c1bdd6c5d7b14b08126c5bd16c1289fee6e0d6ac0761dbd3aa6d714935',
    family: 'nemotron_asr',
    mode: 'offline',
    // It is told the language by a locale of its own list, and is not left to detect one: left to, it wrote the
    // first words of a Japanese stretch as an English letter.
    languageAs: 'locale',
    languages: Object.keys(NEMOTRON_LOCALES),
  },
};

/**
 * A model's `mirror` is the same file on ModelScope: Hugging Face is not reached from mainland China without a proxy
 * (a user's friend there, 2026-10-10), and ModelScope is. The repositories are the publishers' own or copies of them;
 * each file's size and SHA-256 there were compared with the ones here on that day, and a download is kept only if it
 * hashes right wherever it came from, so a mirror that changed costs a download, not a wrong model. R2T2 has no such
 * copy. Beyond these, every file on Hugging Face is also asked of a public mirror of it, and the runtimes (GitHub
 * releases) of public relays: where a file is asked for, in what order and how patiently is electron/fetch-file.js.
 */

/** llama.cpp's server, for the translation models: the project's own release archives, as published. */
const LLAMA = {
  version: 'b12182',
  builds: {
    'win32-x64': {
      url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12182/llama-b12182-bin-win-vulkan-x64.zip',
      bytes: 37709766,
      sha256: 'f75238d0cbd2a9e1ff66074ae368246f5bf91c8f6cd8c1f78b3bc6f6f3a1aa8f',
      archive: 'engine.zip',
      exe: 'llama-server.exe',
      backend: 'vulkan',
    },
    'darwin-arm64': {
      url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12182/llama-b12182-bin-macos-arm64.tar.gz',
      bytes: 16698597,
      sha256: '71cfee075e0c54852e225dafdc8dc79c32b26e8d45f052369b7d4f78d2ccf1a6',
      archive: 'engine.tar.gz',
      exe: 'llama-b12182/llama-server',
      backend: 'metal',
    },
  },
};

/**
 * The languages PLaMo 3 Translate takes, as its card lists them, by the app's codes (its own `tl` is the app's `fil`,
 * its `zh-hans`/`zh-hant` the app's `zh`): the page's `PLAMO` names the same ones. No Cantonese.
 */
const PLAMO_LANGUAGES = [
  'ja', 'en', 'zh', 'ko', 'ar', 'az', 'be', 'bg', 'bn', 'ca', 'ceb', 'de', 'es', 'et', 'eu', 'fa', 'fr', 'gu', 'he', 'hi',
  'hr', 'hu', 'hy', 'id', 'it', 'jv', 'ka', 'kk', 'km', 'lt', 'lv', 'ml', 'mr', 'ms', 'my', 'ne', 'nl', 'pa', 'pl', 'ru',
  'si', 'sk', 'sl', 'sr', 'sw', 'ta', 'te', 'th', 'fil', 'ur', 'uz', 'vi',
];

/** The languages the Hunyuan MT models take, as their card lists them: the page's `HUNYUAN` names the same ones. */
const HUNYUAN_LANGUAGES = [
  'zh', 'en', 'fr', 'pt', 'es', 'ja', 'tr', 'ru', 'ar', 'ko', 'th', 'it', 'de', 'vi', 'ms', 'id', 'fil', 'hi',
  'pl', 'cs', 'nl', 'km', 'my', 'fa', 'gu', 'ur', 'te', 'mr', 'he', 'bn', 'ta', 'uk', 'bo', 'kk', 'mn', 'ug', 'yue',
];

/**
 * Hunyuan MT 3's languages, as its card lists them, by the app's codes (its `tl` is `fil`, its `zh-TR` is `zh`, its
 * Cyrillic Kazakh and Mongolian `kk` and `mn`, its Norwegians also `no`): the page's `HUNYUAN3` names the same ones.
 */
const HUNYUAN3_LANGUAGES = [
  ...HUNYUAN_LANGUAGES,
  'el', 'ro', 'hu', 'bg', 'sr', 'hr', 'sk', 'sl', 'sq', 'mk', 'be', 'lt', 'lv', 'et', 'fi', 'sv', 'da', 'no', 'nb', 'nn', 'is', 'ga', 'gd', 'cy',
  'ca', 'gl', 'eu', 'af', 'lb', 'mt', 'eo', 'yi', 'hy', 'ka', 'az', 'uz', 'ky', 'tk', 'tg', 'tt', 'ba', 'ku', 'ckb', 'ps', 'ne', 'si', 'pa', 'sd',
  'as', 'or', 'kn', 'ml', 'sa', 'lo', 'jv', 'su', 'ceb', 'war', 'sw', 'am', 'so', 'mg', 'ht',
];

/** The translation models, by the id the page asks with: each a Q4_K_M file from its makers' own repository, at a fixed revision. */
const TRANSLATORS = {
  'index-translate-2b': {
    file: 'Index-Translate-2B.Q4_K_M.gguf',
    url: 'https://huggingface.co/IndexTeam/Index-Translate-2B-GGUF/resolve/449c9e6457b3632d328c6cbb78ae8e8e0c8059a5/Index-Translate-2B.Q4_K_M.gguf',
    mirror: 'https://modelscope.cn/models/IndexTeam/Index-Translate-2B-GGUF/resolve/master/Index-Translate-2B.Q4_K_M.gguf',
    bytes: 1312164352,
    sha256: '044b313d29342bd3b2c77cbb64023ca0d209bd9b3247763f9d162767ef2d746a',
    // Every language: it is asked what to translate from and into.
    languages: 'any',
  },
  'hy-mt2-1.8b': {
    file: 'Hy-MT2-1.8B-Q4_K_M.gguf',
    url: 'https://huggingface.co/tencent/Hy-MT2-1.8B-GGUF/resolve/a0c709d9fac510f2c807aa3af52872340dc37a4a/Hy-MT2-1.8B-Q4_K_M.gguf',
    mirror: 'https://modelscope.cn/models/Tencent-Hunyuan/Hy-MT2-1.8B-GGUF/resolve/master/Hy-MT2-1.8B-Q4_K_M.gguf',
    bytes: 1133080448,
    sha256: 'dc5f44fcf1fa496ee7ad725982c0c8c553a4de00259b53af84c4b89fb0c06699',
    languages: HUNYUAN_LANGUAGES,
  },
  'hy-mt3-1.8b': {
    file: 'Hy-MT3-1.8B-Q4_K_M.gguf',
    url: 'https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF/resolve/02969629feae5b30a9c084179517a5de188f8862/Hy-MT3-1.8B-Q4_K_M.gguf',
    mirror: 'https://modelscope.cn/models/Tencent-Hunyuan/Hy-MT3-1.8B-GGUF/resolve/master/Hy-MT3-1.8B-Q4_K_M.gguf',
    bytes: 1348432160,
    sha256: 'bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942',
    languages: HUNYUAN3_LANGUAGES,
  },
  // Hunyuan MT 2 1.8B tuned to translate a sentence while it is still being said (febilly, Apache 2.0): told its own
  // last answer, it keeps what still stands and writes on. Chinese, English and Japanese only. The page asks it both
  // ways (`reviseRequest` in src/providers/openai/nativeTranslators.ts).
  'hy-mt2-streamrevise-v4': {
    file: 'Hy-MT2-1.8B-StreamRevise-v4-Q4_K_M.gguf',
    url: 'https://huggingface.co/febilly/Hy-MT2-1.8B-StreamRevise-v4-GGUF/resolve/e831109ad7153a2476d298f2cb14ab930b5e9b4f/Hy-MT2-1.8B-StreamRevise-v4-Q4_K_M.gguf',
    bytes: 1069288640,
    sha256: '3bc3d83a15e9770338eee58183571f10b6af0adcef1bb65544feae4056266620',
    languages: ['zh', 'en', 'ja'],
  },
  // PLaMo 3 Translate (Preferred Networks), free for non-commercial use only (the PLaMo Community License): it needs
  // llama.cpp b12182 or later, which reads its tokenizer.
  'plamo-3-translate-2b': {
    file: 'plamo-3-translate-2b-Q4_K_M.gguf',
    url: 'https://huggingface.co/pfnet/plamo-3-translate-2b-GGUF/resolve/4e4500666915b3a2cc0d667b64d9745c0821b63c/plamo-3-translate-2b-Q4_K_M.gguf',
    mirror: 'https://modelscope.cn/models/pfnet/plamo-3-translate-2b-GGUF/resolve/master/plamo-3-translate-2b-Q4_K_M.gguf',
    bytes: 1807201888,
    accepted: [{ bytes: 1807203040, sha256: '1ffd9073afcc70e35ccc942428aa2b73d7aa2b9ea779bf504b775369e0276c13' }],
    sha256: 'ac60fbb2e392349a6d3b53c7903655005377cf543703ad3869b31ab5d96a7ffb',
    languages: PLAMO_LANGUAGES,
  },
  'plamo-3-translate-0.8b': {
    file: 'plamo-3-translate-0.8b-Q4_K_M.gguf',
    url: 'https://huggingface.co/pfnet/plamo-3-translate-0.8b-GGUF/resolve/e11a613b483edceab3450941f18cc79307fc93e9/plamo-3-translate-0.8b-Q4_K_M.gguf',
    mirror: 'https://modelscope.cn/models/pfnet/plamo-3-translate-0.8b-GGUF/resolve/master/plamo-3-translate-0.8b-Q4_K_M.gguf',
    bytes: 573125696,
    accepted: [{ bytes: 573126848, sha256: '70891ec70dc7ab4205745a38307867c2881b99239f20327927633abfe4bc9ec6' }],
    sha256: 'ff10c4aed0c478af8be61fe4d22fb463c0f639acfc168012062efba35ccbdd48',
    languages: PLAMO_LANGUAGES,
  },
  'hy-mt1.5-1.8b': {
    file: 'HY-MT1.5-1.8B-Q4_K_M.gguf',
    url: 'https://huggingface.co/tencent/HY-MT1.5-1.8B-GGUF/resolve/265b2e615a7dc9b06c435dc878829ad99a512ba2/HY-MT1.5-1.8B-Q4_K_M.gguf',
    mirror: 'https://modelscope.cn/models/Tencent-Hunyuan/HY-MT1.5-1.8B-GGUF/resolve/master/HY-MT1.5-1.8B-Q4_K_M.gguf',
    bytes: 1133080512,
    sha256: '4383ac0c3c8e476de98ff979c2a3f069f8c4fb385e7860cf2d28da896cc477c7',
    languages: HUNYUAN_LANGUAGES,
  },
};

/**
 * Whether a translator of the list above translates a pair: one that takes any language, or one whose list holds
 * both. A source left to be detected is no obstacle — the model reads what it is given. The page's
 * `nativeTranslates` (`src/providers/openai/nativeTranslators.ts`) is the same rule; a test holds the two lists
 * together.
 */
const translatorFits = (id, source, target) => {
  const model = TRANSLATORS[id];
  if (!model) return false;
  if (model.languages === 'any') return true;
  const base = (code) => languageCode(code) ?? (/^auto$/i.test(String(code ?? '').trim()) ? 'auto' : null);
  const from = base(source);
  const into = base(target);
  if (!into) return false;
  return (from === null || from === 'auto' || model.languages.includes(from)) && model.languages.includes(into);
};

/**
 * The chat models that give the grammar feedback, run by the same server: each a Q4_K_M file at a fixed revision.
 * Gemma 4 E2B is the one that, of the small models measured 2026-10-05, caught most mistakes without "correcting"
 * right casual speech (docs/fork/native-engines.md).
 */
const COACHES = {
  'gemma-4-e2b': {
    file: 'gemma-4-E2B-it-Q4_K_M.gguf',
    url: 'https://huggingface.co/unsloth/gemma-4-E2B-it-GGUF/resolve/0314792d7f1f7e229411f620751375812bb9faf2/gemma-4-E2B-it-Q4_K_M.gguf',
    mirror: 'https://modelscope.cn/models/unsloth/gemma-4-E2B-it-GGUF/resolve/master/gemma-4-E2B-it-Q4_K_M.gguf',
    bytes: 3106738272,
    sha256: '740185b21d22ceb83a11c3aa62ad5842ef32c70f6096d756bbee85a1e4ec34b8',
  },
};

/**
 * Fork: the voices — audio.cpp once more, with a model that speaks. A process of its own, since the recognition
 * engine runs one model and a run needs both. `mode`: `streaming`, its sound comes while it is made; `offline`, a
 * sentence comes whole. `sampleRate` is what a streamed sound comes at (a whole one says its own). `speech` is how a
 * request is worded for its family (`speechRequest`), and `voice` what speaks where none is named.
 *
 * Measured 2026-11-17 on an RTX 5070 Ti beside a running game: 36 everyday sentences in Japanese, Chinese and
 * English, read back with Qwen3-ASR 1.7B and compared by reading (kana, pinyin, words). Wrong readings ja/zh/en:
 * Qwen3-TTS 1.7B 0/0/0 %, about 3.1 GB of video memory; Irodori v4.1 Small 0 % (Japanese), about 1.7 GB; Edge's
 * online voices, for comparison, 0.7/0/0.8 %. Not offered: VoxCPM2 (19.5/0.6/0 %, and no voice of its own),
 * MOSS-TTS-Nano (31.5/4.2/0 %), and Kokoro, whose Japanese and English need libraries the runtime does not carry
 * (MeCab, eSpeak-ng) and whose Chinese took 59 s for a 3 s sentence on the processor.
 */
const QWEN_BASE = {
  family: 'qwen3_tts', mode: 'streaming', sampleRate: 24000,
  languages: ['zh', 'en', 'ja', 'ko', 'de', 'fr', 'ru', 'pt', 'es', 'it'],
  options: { 'qwen3_tts.voice_prompt_cache_slots': 8 },
  speech: { clone: true, languageAs: 'language' },
};
const QWEN_REPO = 'https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/047ec541cc3f7e50c583acd56e0177ae286c4078';
const QWEN_SMALL = 'Qwen3-TTS-12Hz-0.6B-Base-GGUF/qwen3-tts-12hz-0.6b-base-q8_0.gguf';
const VOICES = {
  'qwen3-tts-1.7b-customvoice-q8': {
    file: 'qwen3-tts-12hz-1.7b-customvoice-q8_0.gguf',
    url: 'https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/7a103b33f04120535bdfe97b5f65b79d3c90d708/Qwen3-TTS-12Hz-1.7B-CustomVoice-GGUF/qwen3-tts-12hz-1.7b-customvoice-q8_0.gguf',
    mirror: 'https://modelscope.cn/models/audio-cpp/audio.cpp-gguf/resolve/master/Qwen3-TTS-12Hz-1.7B-CustomVoice-GGUF/qwen3-tts-12hz-1.7b-customvoice-q8_0.gguf',
    bytes: 2817055200,
    sha256: 'c8ac3f94b6e73f137c0e7ecc9270bc8faec7a476ff799b87e48844d1d0987ac3',
    family: 'qwen3_tts',
    // Its first sound comes 40 ms after the request on an RTX 5070 Ti, and a sentence three times faster than it is said.
    mode: 'streaming',
    sampleRate: 24000,
    languages: ['zh', 'en', 'ja', 'ko', 'de', 'fr', 'ru', 'pt', 'es', 'it'],
    // A packaged voice by its name.
    speech: { voiceAs: 'voice_id', languageAs: 'language' },
    voice: 'vivian',
  },
  // Fork: the same packaged voices in the smaller model, from audio.cpp v0.9.7 on. It is not in audio.cpp's own
  // repository: its model list (`model_specs/qwen3_tts.json`) fetches it from a contributor's. Measured 2026-11-30
  // on the RTX 5070 Ti beside VRChat, engine 0.9.7, the 36 sentences four times (CUDA thrice, Vulkan once): first
  // sound about 40 ms, a sentence 3-6 times faster than it is said, 1.6-1.7 GB of video memory; wrong readings
  // ja/zh/en 3.9/0.2/1.0 % (one Japanese sentence of 144 garbled), where the 1.7B read 0.3/0.2/1.0 % in the same rounds.
  // On the M2 Mac (Metal) about as fast as it speaks, 2.2 GB.
  'qwen3-tts-0.6b-customvoice-q8': {
    file: 'qwen3-tts-12hz-0.6b-customvoice-q8_0.gguf',
    url: 'https://huggingface.co/estebanstifli/audio.cpp-gguf/resolve/ebba44113306dc996012876fda7ea0f0bd21b8f0/Qwen3-TTS-12Hz-0.6B-CustomVoice-GGUF/qwen3-tts-12hz-0.6b-customvoice-q8_0.gguf',
    bytes: 1710439392,
    sha256: '7ab6102b0192cc140473334ff69eaabb862b78e3472ee824419092f21859416d',
    family: 'qwen3_tts',
    mode: 'streaming',
    sampleRate: 24000,
    languages: ['zh', 'en', 'ja', 'ko', 'de', 'fr', 'ru', 'pt', 'es', 'it'],
    speech: { voiceAs: 'voice_id', languageAs: 'language' },
    voice: 'vivian',
  },
  'irodori-tts-v4.1-small-mf-q8': {
    file: 'irodori-tts-v4.1-small-mf-q8_0.gguf',
    url: 'https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/7a103b33f04120535bdfe97b5f65b79d3c90d708/Irodori-TTS-v4-Small-GGUF/irodori-tts-v4.1-small-mf-q8_0.gguf',
    mirror: 'https://modelscope.cn/models/audio-cpp/audio.cpp-gguf/resolve/master/Irodori-TTS-v4-Small-GGUF/irodori-tts-v4.1-small-mf-q8_0.gguf',
    bytes: 1368276320,
    sha256: 'a450c277a29b771bde3ceb21fd753bfb9a61c93aef952e0a3b20ad8d3facbbcd',
    family: 'irodori_tts',
    // A sentence comes whole, in about half a second.
    mode: 'offline',
    sampleRate: 48000,
    languages: ['ja'],
    // It has no packaged voices: asked with none, every sentence came in another voice. A voice is a description it
    // is told with each sentence, which keeps it the same one.
    speech: {
      voiceAs: 'instruct',
      languageAs: 'language',
      options: { no_ref: true },
      voices: { woman: '落ち着いた若い女性。やさしく自然に話している。', man: '落ち着いた大人の男性。穏やかに自然に話している。' },
    },
    voice: 'woman',
  },
  // Fork: the same family's cloning model: it has no voice of its own, and speaks in the one of a recording it is
  // handed with each sentence (`voice-library.js`). Measured 2026-11-24 on the RTX 5070 Ti beside a running game, a
  // 4 s Chinese sentence as the recording: first sound about 80 ms, a sentence 2.5 times faster than it is said,
  // about 3 GB of video memory. A recording is read once before the first sentence in it — about 2.7 s for each
  // second of it with its words, 4-6 s in all without — and kept, each way apart (`voice_prompt_cache_slots`).
  // A run may switch recordings for both tone and language. Spoken on from in another language than its own it
  // misreads: a Chinese recording's Japanese 6-37 % wrong, a Japanese one's Chinese garbled; from its sound
  // alone, 0 % (`speechRequest`).
  'qwen3-tts-1.7b-base-q8': {
    file: 'qwen3-tts-12hz-1.7b-base-q8_0_v2.gguf',
    url: 'https://huggingface.co/audio-cpp/audio.cpp-gguf/resolve/047ec541cc3f7e50c583acd56e0177ae286c4078/Qwen3-TTS-12Hz-1.7B-Base-GGUF/qwen3-tts-12hz-1.7b-base-q8_0_v2.gguf',
    mirror: 'https://modelscope.cn/models/audio-cpp/audio.cpp-gguf/resolve/master/Qwen3-TTS-12Hz-1.7B-Base-GGUF/qwen3-tts-12hz-1.7b-base-q8_0_v2.gguf',
    bytes: 2695186240,
    sha256: '92641a8022d521efd79a5db45e952589b3f2b781680f9abfcf26f075d37b86c6',
    ...QWEN_BASE,
  },
  'qwen3-tts-0.6b-base-q8': {
    file: 'qwen3-tts-12hz-0.6b-base-q8_0.gguf',
    url: `${QWEN_REPO}/${QWEN_SMALL}`,
    mirror: `https://modelscope.cn/models/audio-cpp/audio.cpp-gguf/resolve/master/${QWEN_SMALL}`,
    bytes: 1991217728,
    sha256: 'c7d0e6c9485a25ae1f6a4c0796f0023230a0051c44cbd2bd05d73770f2cce637',
    ...QWEN_BASE,
  },
};

/** The model the runtime is told the language by: its name in English, as R2T2 was trained to read it. Any other is left to detection. */
const LANGUAGE_NAMES = {
  ja: 'Japanese', zh: 'Chinese', en: 'English', ko: 'Korean', fr: 'French', de: 'German', it: 'Italian', pt: 'Portuguese', ru: 'Russian', es: 'Spanish', ar: 'Arabic',
};
/**
 * Fork: the language a recognizer left to detect says it heard, as the app's code. Qwen3-ASR names it in English
 * ("Japanese"; "None" for nothing heard), SenseVoice by its code; a language told is said back as told. Null: none.
 */
const HEARD_NAMES = {
  chinese: 'zh', english: 'en', cantonese: 'yue', arabic: 'ar', german: 'de', french: 'fr', spanish: 'es', portuguese: 'pt',
  indonesian: 'id', italian: 'it', korean: 'ko', russian: 'ru', thai: 'th', vietnamese: 'vi', japanese: 'ja', turkish: 'tr',
  hindi: 'hi', malay: 'ms', dutch: 'nl', swedish: 'sv', danish: 'da', finnish: 'fi', polish: 'pl', czech: 'cs', filipino: 'fil',
  persian: 'fa', greek: 'el', hungarian: 'hu', macedonian: 'mk', romanian: 'ro',
};
function heardLanguage(said) {
  const word = String(said ?? '').trim().toLowerCase();
  if (!word || word === 'none') return null;
  return HEARD_NAMES[word] ?? (/^[a-z]{2,3}$/.test(word) ? word : null);
}
/** audio.cpp's route that answers a stretch with what else the model said of it — the language it heard among it. */
const DETAILS_PATH = '/v1/audio/transcriptions/details';
const languageCode = (code) => /^[a-z]{2,8}$/.exec(String(code ?? '').trim().toLowerCase().split(/[-_]/)[0])?.[0] ?? null;
const languageName = (code) => LANGUAGE_NAMES[languageCode(code) ?? ''] ?? null;
/** The locale Nemotron is told for a language of the app: its own regional one where it has it, the language's usual one otherwise. */
const languageLocale = (code) => NEMOTRON_REGIONAL[String(code ?? '').trim().toLowerCase().replace('_', '-')] ?? NEMOTRON_LOCALES[languageCode(code) ?? ''] ?? null;
/** Whether a model of the list above hears a language: one that lists its languages by those, any other by the names it was taught. */
const modelHears = (id, code) => (MODELS[id]?.languages ? MODELS[id].languages.includes(languageCode(code) ?? '') : Boolean(MODELS[id]) && languageName(code) !== null);

/** How long the runtime may take to load a model and answer. */
const READY_TIMEOUT_MS = 240_000;
const READY_POLL_MS = 400;
/** How long the first stretch of sound may take to come back: the slow one, after the computer starts. */
const WARM_TIMEOUT_MS = 240_000;
const STOP_PATIENCE_MS = 3000;
/** Progress is told this often at most. */
const PROGRESS_MS = 300;
/** Kept free on the drive beyond what a download needs: the drive is not filled to its last byte. */
const ROOM_MARGIN = 256 * 1024 ** 2;
const TAIL_LINES = 30;

/** A file's SHA-256, read in pieces. */
function hashOf(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex'))).on('error', reject);
  });
}

/** A port nothing listens on, on this computer. */
function freePortOf() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, LOOPBACK, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/**
 * The system's own `tar`, by its full path: Windows 10 and later have one that reads zip, and whatever `tar` comes
 * first on the PATH may be another — Git's reads `C:\…` as a host named C (seen 2026-10-05).
 */
function systemTar(platform = process.platform, env = process.env) {
  return platform === 'win32' ? path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar';
}

/**
 * Unpacks an archive with it, from inside the folder it goes to, so that neither is spelled out: a user folder with
 * letters outside the system's code page reaches this program as question marks, and it opens nothing (seen
 * 2026-10-06 on Windows, a folder named in Korean on a Chinese system; from inside the folder it unpacked).
 */
async function untar(archive, into, { platform = process.platform, run = execFile, decompress = bunzip2 } = {}) {
  // Windows 10's tar has no bzip2 support. Give it a plain tar, beside the download.
  const tar = platform === 'win32' && archive.endsWith('.tar.bz2') ? archive.slice(0, -4) : null;
  try {
    if (tar) await decompress(archive, tar);
    await new Promise((resolve, reject) => {
      run(systemTar(platform), ['-xf', path.relative(into, tar ?? archive), '-C', '.'], { cwd: into, windowsHide: true }, (error) => (error ? reject(error) : resolve()));
    });
  } finally {
    if (tar) await fs.promises.rm(tar, { force: true });
  }
}

/** The name of the program a process runs, in small letters; null where there is no such process or it cannot be asked. */
function imageOfPid(pid, platform = process.platform, env = process.env) {
  return new Promise((resolve) => {
    if (platform === 'win32') {
      execFile(path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'tasklist.exe'), ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true }, (error, out) => {
        const found = error ? null : /^"([^"]+)","(\d+)"/m.exec(String(out));
        resolve(found && Number(found[2]) === pid ? found[1].toLowerCase() : null);
      });
      return;
    }
    execFile('/bin/ps', ['-p', String(pid), '-o', 'comm='], (error, out) => {
      const name = error ? '' : path.posix.basename(String(out).trim());
      resolve(name ? name.toLowerCase() : null);
    });
  });
}

/** GET on this computer: `{ status, body }`, or null when nothing answers. */
function loopGet(port, pathname, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const request = http.get({ host: LOOPBACK, port, path: pathname, timeout: timeoutMs }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { if (body.length < 100_000) body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body }));
      response.on('error', () => resolve(null));
    });
    request.on('timeout', () => { request.destroy(); resolve(null); });
    request.on('error', () => resolve(null));
  });
}

/** POST of a JSON body on this computer: `{ status, body }`, or null when nothing answers in time. */
function loopPost(port, pathname, json, timeoutMs = 60_000, key = null) {
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify(json));
    const request = http.request({ host: LOOPBACK, port, method: 'POST', path: pathname, timeout: timeoutMs, headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length, Authorization: `Bearer ${key || 'no-key'}` } }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { if (body.length < 100_000) body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body }));
      response.on('error', () => resolve(null));
    });
    request.on('timeout', () => { request.destroy(); resolve(null); });
    request.on('error', () => resolve(null));
    request.end(payload);
  });
}

/**
 * audio.cpp: started with a config that sits beside the model and names it by
 * its file alone — the runtime is started in that folder, so a user folder
 * whose name it could not read (Windows, letters outside the system's code
 * page) is never spelled out — and warmed by one second of faint noise.
 */
const AUDIO_RUNTIME = {
  launch({ id, model, port, build, modelsDir, files, threads }) {
    files.writeFileSync(path.join(modelsDir, 'server.json'), JSON.stringify({
      host: LOOPBACK,
      port,
      backend: build.backend,
      device: 0,
      lazy_load: false,
      models: [{ id, family: model.family, path: model.file, task: 'asr', mode: model.mode, session_options: model.options ?? {}, ...(model.requestOptions ? { default_request_options: model.requestOptions } : {}) }],
    }, null, 1));
    // On the card, one thread, as audio.cpp's server took by default before 0.9.8 made it four: the processor is VRChat's.
    return ['--config', 'server.json', '--no-ui', '--threads', String(threads ?? 1)];
  },
  warm({ port, id, model, live, window, timeoutMs }) {
    return new Promise((resolve) => {
      let timer = null;
      let stream = null;
      const done = (ok) => { clearTimeout(timer); resolve(ok); };
      timer = setTimeout(() => { stream?.abort(); done(false); }, timeoutMs);
      stream = (model?.mode === 'offline' ? window : live)({ port, model: id, sampleRate: 16000, language: null, timeoutMs }, (event) => {
        if (event.type === 'done') done(true);
        else if (event.type === 'error') done(false);
      });
      const pcm = Buffer.alloc(16000 * 2);
      for (let i = 0; i < 16000; i += 1) pcm.writeInt16LE(Math.round((Math.random() - 0.5) * 60), i * 2);
      stream.write(pcm);
      stream.end();
    });
  },
};

/**
 * llama.cpp's server: one model, named by its file (it too is started in the
 * models' folder), everything on the graphics card, no page of its own; and
 * warmed by one short answer.
 */
const LLAMA_RUNTIME = {
  /**
   * It answers only who has the key of this run. Without one it answers every page open in a browser of this
   * computer — its answers to another origin carry that origin's leave — and a name on the internet pointed at
   * 127.0.0.1 besides.
   */
  keyed: true,
  launch({ model, port, key, threads }) {
    // On the processor alone (`threads`): no layer on the card and no card to lend a layer to for a long prompt.
    const where = threads ? ['-ngl', '0', '--device', 'none', '-t', String(threads)] : ['-ngl', '99'];
    return ['-m', model.file, '--host', LOOPBACK, '--port', String(port), ...where, '-c', String(model.context ?? 4096), '--no-webui', '--no-slots', ...(key ? ['--api-key', key] : [])];
  },
  async warm({ port, post, timeoutMs, key }) {
    const answer = await post(port, '/v1/chat/completions', { messages: [{ role: 'user', content: 'Hello' }], max_tokens: 4, temperature: 0, chat_template_kwargs: { enable_thinking: false } }, timeoutMs, key);
    return answer?.status === 200;
  },
};

/**
 * Fork: the sound of a WAV the runtime answered with, and its rate: 16-bit mono, as every voice model here writes.
 * Null for anything else.
 */
function wavSound(bytes) {
  if (bytes.length < 44 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WAVE') return null;
  let rate = 0;
  let channels = 1;
  let bits = 16;
  for (let at = 12; at + 8 <= bytes.length;) {
    const id = bytes.toString('latin1', at, at + 4);
    const size = bytes.readUInt32LE(at + 4);
    if (id === 'fmt ') {
      if (size < 16 || at + 8 + size > bytes.length) return null;
      channels = bytes.readUInt16LE(at + 10); rate = bytes.readUInt32LE(at + 12); bits = bytes.readUInt16LE(at + 22);
    }
    if (id === 'data') {
      if (bits !== 16 || channels !== 1 || rate < 8000 || rate > 96000) return null;
      const sound = bytes.subarray(at + 8, Math.min(bytes.length, at + 8 + size));
      return { pcm: sound.subarray(0, sound.length - (sound.length % 2)), sampleRate: rate };
    }
    at += 8 + size + (size % 2);
  }
  return null;
}

/**
 * Fork: one sentence spoken by the runtime: the request, and its sound — raw 16-bit mono, handed to `onPcm` with its
 * rate. A model that speaks as it goes (`whole` unset) is asked for its sound as it is made, in the pieces the
 * runtime sends, each an even number of bytes; one that answers a sentence at once (`whole`) is asked for a WAV,
 * handed on in one piece. `done` resolves with the rate when it is over, and rejects with what the runtime said when
 * it refuses; `abort` drops the request.
 */
function speakLive({ host = LOOPBACK, port, model, input, voice, options = {}, fields = {}, sampleRate, whole = false, timeoutMs = 60_000 }, onPcm) {
  let request = null;
  let aborted = false;
  const done = new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify({
      model, input, ...(voice ? { voice } : {}), ...fields,
      ...(whole ? { response_format: 'wav' } : { stream: true, stream_format: 'audio', response_format: 'pcm' }),
      ...(Object.keys(options).length > 0 ? { options } : {}),
    }));
    request = http.request({ host, port, method: 'POST', path: '/v1/audio/speech', timeout: timeoutMs, headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length } }, (response) => {
      if (response.statusCode !== 200) {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { if (body.length < 2000) body += chunk; });
        response.on('end', () => reject(new Error(`The voice engine answered ${response.statusCode}: ${body.replace(/\s+/g, ' ').slice(0, 300)}`)));
        response.on('error', reject);
        return;
      }
      if (whole) {
        const parts = [];
        response.on('data', (chunk) => { parts.push(chunk); });
        response.on('end', () => {
          if (aborted) { reject(new Error('The voice was stopped.')); return; }
          const sound = wavSound(Buffer.concat(parts));
          if (!sound) { reject(new Error('The voice engine answered with no sound that can be read.')); return; }
          if (sound.pcm.length > 0) onPcm(sound.pcm, sound.sampleRate);
          resolve({ sampleRate: sound.sampleRate });
        });
        response.on('error', reject);
        return;
      }
      // The rate, where the answer names it (`audio/pcm;rate=24000`); else the model's own.
      const named = /rate=(\d+)/.exec(String(response.headers['content-type'] ?? ''))?.[1] ?? response.headers['x-sample-rate'];
      const rate = Number(named) >= 8000 && Number(named) <= 96000 ? Number(named) : sampleRate;
      /** A byte left over from a piece that ended in the middle of a sample. */
      let odd = null;
      response.on('data', (chunk) => {
        const bytes = odd ? Buffer.concat([odd, chunk]) : chunk;
        const even = bytes.length - (bytes.length % 2);
        odd = even < bytes.length ? bytes.subarray(even) : null;
        if (even > 0 && !aborted) onPcm(bytes.subarray(0, even), rate);
      });
      response.on('end', () => (aborted ? reject(new Error('The voice was stopped.')) : resolve({ sampleRate: rate })));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('The voice engine did not answer in time.')));
    request.on('error', (error) => reject(aborted ? new Error('The voice was stopped.') : error));
    request.end(payload);
  });
  return { done, abort() { aborted = true; request?.destroy(); } };
}

/**
 * What a voice model is asked with (`speech` in `VOICES`): the voice — a packaged one by its name (`voiceAs:
 * 'voice_id'`, also the request's own `voice`), or one of the model's described ones (`voices`: a name of ours → the
 * words that describe it, under the option `voiceAs` names) — the language's code under `languageAs`, and whatever
 * its family is always told (`options`). A voice that is none of the model's is its first.
 *
 * Fork: a cloning model (`clone`) has no voice of its own: `reference` is the recording it speaks from. In the
 * recording's own language it is handed the recording's words too and speaks on from it, which is the nearest
 * likeness. In any other language only the sound of the voice is taken (`x_vector_only_mode`): speaking on from a
 * Chinese recording carries its accent into Japanese and English (heard by the user, 2026-11-24). So too where the
 * words or their language are not known. The first sentence in a recording waits while it is read: `timeoutMs` says
 * how long that may take.
 *
 * Every Qwen3-TTS sentence is held to a length it can be (`max_tokens`): with a laugh in the recording, 2 of 9 cloned
 * sentences ran to 8192 codes (655 s), and the 0.6B CustomVoice once made 34 s of one English sentence (the Mac,
 * 2026-11-30). At 12.5 codes/s, max_tokens of 40 gave 3.1 s of sound. The engine ignores max_new_tokens.
 */
function speechRequest(model, voice, language, text, reference) {
  const { voiceAs, languageAs, voices, options, clone } = model?.speech ?? {};
  const code = languageCode(language);
  let cjk = 0;
  let other = 0;
  for (const character of text) {
    if (/[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}ーｰ]/u.test(character)) cjk++;
    else if (/[\p{L}\p{Nd}]/u.test(character)) other++;
  }
  const maxTokens = Math.ceil((4 + 0.5 * (cjk + other / 3)) * 12.5);
  if (clone) {
    const spokenOn = speaksFromWords(reference, language);
    return {
      fields: { voice_ref: reference.path, ...(spokenOn ? { reference_text: reference.text } : {}) },
      options: {
        ...options, ...(languageAs && code ? { [languageAs]: code } : {}),
        ...(spokenOn ? {} : { x_vector_only_mode: true }), max_tokens: maxTokens,
      },
      whole: false,
      timeoutMs: CLONE_TIMEOUT_MS,
    };
  }
  const named = voices ? (Object.hasOwn(voices, voice ?? '') ? voice : model.voice) : voice || model?.voice;
  const told = voices ? voices[named] : named;
  return {
    ...(voiceAs === 'voice_id' && told ? { voice: told } : {}),
    options: {
      ...(options ?? {}), ...(voiceAs && told ? { [voiceAs]: told } : {}), ...(languageAs && code ? { [languageAs]: code } : {}),
      ...(model?.family === 'qwen3_tts' ? { max_tokens: maxTokens } : {}),
    },
    whole: model?.mode === 'offline',
  };
}

function speaksFromWords(reference, language) {
  const code = languageCode(language);
  return Boolean(reference.text) && code !== null && languageCode(reference.language) === code;
}

/**
 * Threads for work on the processor beside a game: half the available processors, up to four. On a Ryzen 5 5600X,
 * Index-Translate 2B answered a sentence in 0.8-1.0 s at 4 threads and no faster at 6, and Qwen3-ASR 0.6B read a
 * stretch in 0.25-0.31 of its length at 4 (2026-12-03).
 */
const gameThreads = () => Math.max(1, Math.min(4, Math.floor(os.availableParallelism() / 2)));

/** How long a sentence of a cloning model may take: its recording is read before the first one in it. */
const CLONE_TIMEOUT_MS = 180_000;

/** One short sentence in a language the model speaks, for its warm-up: English where it has it, else its first. */
const WARM_WORDS = { en: 'Hello.', ja: 'こんにちは。', zh: '你好。' };
function warmWords(model) {
  const language = (model?.languages ?? ['en']).find((code) => code === 'en') ?? (model?.languages ?? []).find((code) => WARM_WORDS[code]) ?? 'en';
  return { language, text: WARM_WORDS[language] ?? WARM_WORDS.en };
}

/**
 * audio.cpp with a voice: the same config beside the model, its task the speaking one, and warmed by one short
 * sentence in the model's own voice.
 */
const VOICE_RUNTIME = {
  launch({ id, model, port, build, modelsDir, files }) {
    // No speed mode (`qwen3_tts.perf_mode`). On an RTX 5070 Ti the 1.7B took 0.36/0.21/0.15 of a sentence's
    // duration on Vulkan/CUDA/CUDA with cuda_perf: real time thrice over without it. And cuda_perf's memory grows as
    // a run goes: recordings read with their words in four sentence lengths took the 1.7B from 1.9 GB to 4.3 GB over
    // a dozen (plain CUDA: 2.7 GB throughout), which filled a 10 GB card beside VRChat (2026-11-26).
    const options = { ...model.options };
    files.writeFileSync(path.join(modelsDir, 'server.json'), JSON.stringify({
      host: LOOPBACK,
      port,
      backend: build.backend,
      device: 0,
      lazy_load: false,
      models: [{
        id, family: model.family, path: model.file, task: 'tts', mode: model.mode, session_options: options,
        ...(model.requestOptions ? { default_request_options: model.requestOptions } : {}),
      }],
    }, null, 1));
    // Both Qwen3-TTS prompt encoders run on the CPU even with Vulkan. On a Ryzen 5 5600X (6 cores, 12 logical),
    // a 10 s recording with words took 25.3/15.2/8.8/7.5/7.3 s at 1/2/4/6/8 threads (qwen3_tts.voice_prompt_ms).
    // Sound alone took 5.3/2.7/2.2 s at 1/4/6 threads. Sentence speed and likeness stayed the same.
    // Half the available processors, up to four, leaves CPU time for a game during warm-up.
    return ['--config', 'server.json', '--no-ui', '--threads', String(gameThreads())];
  },
  async warm({ port, id, model, say = speakLive, timeoutMs }) {
    // A cloning model has no voice to warm up in until it is handed a recording: the run's own are read as it
    // begins (`native-voice:warm` in main.js).
    if (model.speech?.clone) return true;
    let heard = 0;
    const { language, text } = warmWords(model);
    try {
      const request = speechRequest(model, model.voice, language, text);
      await say({ port, model: id, input: text, ...request, sampleRate: model.sampleRate, timeoutMs },
        (pcm) => { heard += pcm.length; }).done;
    } catch {
      return false;
    }
    return heard > 0;
  },
};

/**
 * A live recognition on the runtime: the request that carries the sound up
 * and the text back. `onEvent` is called with `{ type: 'delta', text }` for
 * each piece of text, `{ type: 'done', text }` with the whole of it, and
 * `{ type: 'error', message }`; `write` takes 16-bit mono PCM, `end` says the
 * sound is over, `abort` drops the request.
 */
function openLive({ port, model, sampleRate, language }, onEvent) {
  const query = new URLSearchParams({ model, sample_rate: String(sampleRate), channels: '1', sample_format: 's16le' });
  if (language) query.set('language', language);
  let over = false;
  const finish = (event) => {
    if (over) return;
    over = true;
    onEvent(event);
  };
  const request = http.request({ host: LOOPBACK, port, method: 'POST', path: `/v1/audio/transcriptions/live?${query}`, headers: { 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' } }, (response) => {
    response.setEncoding('utf8');
    let pending = '';
    let refused = '';
    let whole = null;
    response.on('data', (chunk) => {
      if (response.statusCode !== 200) { if (refused.length < 400) refused += chunk; return; }
      pending += chunk;
      let at;
      while ((at = pending.indexOf('\n\n')) >= 0) {
        const block = pending.slice(0, at);
        pending = pending.slice(at + 2);
        const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('');
        if (!data || data === '[DONE]') continue;
        let event;
        try { event = JSON.parse(data); } catch { continue; }
        if (event?.type === 'transcript.text.delta' && typeof event.delta === 'string' && event.delta) onEvent({ type: 'delta', text: event.delta });
        else if (event?.type === 'transcript.text.done') whole = typeof event.text === 'string' ? event.text : '';
        else if (event?.type === 'error' || event?.error) finish({ type: 'error', message: String(event?.error?.message ?? event?.message ?? 'The engine reported an error.').slice(0, 300) });
      }
    });
    response.on('end', () => {
      if (response.statusCode !== 200) finish({ type: 'error', message: `The engine answered HTTP ${response.statusCode}${refused ? `: ${refused.replace(/\s+/g, ' ').slice(0, 200)}` : ''}` });
      else if (whole === null) finish({ type: 'error', message: 'The engine closed the stream before it finished.' });
      else finish({ type: 'done', text: whole });
    });
    response.on('error', (error) => finish({ type: 'error', message: error.message }));
  });
  request.on('error', (error) => finish({ type: 'error', message: error.message }));
  // Sent as it comes: a held-back chunk is text that arrives late.
  request.setNoDelay?.(true);
  request.flushHeaders();
  return {
    write: (pcm) => { if (!over && !request.writableEnded) request.write(pcm); },
    end: () => { if (!request.writableEnded) request.end(); },
    abort: () => { over = true; request.destroy(); },
  };
}

/** A stretch of 16-bit mono sound as a WAV file. */
function wavOf(pcm, sampleRate) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(sampleRate, 24);
  head.writeUInt32LE(sampleRate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

/**
 * One stretch of sound read whole by the runtime (POST /v1/audio/transcriptions, a form): `done` resolves with
 * `{ ok, text, language? }` or `{ ok: false, message }`, and `abort` drops the request. `language`: the one a
 * recognizer told none says it heard (at `DETAILS_PATH`, or a phone's answer).
 */
function readWhole({ host = LOOPBACK, port, pathname = '/v1/audio/transcriptions', model, sampleRate, language, context, pcm, timeoutMs, key }) {
  const boundary = `----kotomimi${crypto.randomBytes(12).toString('hex')}`;
  const field = (name, value) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  const body = Buffer.concat([
    field('model', model),
    ...(language ? [field('language', language)] : []),
    ...(context ? [field('text', context)] : []),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="stretch.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
    wavOf(pcm, sampleRate),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  let request = null;
  const done = new Promise((resolve) => {
    request = http.request({ host, port, method: 'POST', path: pathname, timeout: timeoutMs, headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length, ...(key ? { Authorization: `Bearer ${key}` } : {}) } }, (response) => {
      let answer = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { if (answer.length < 400_000) answer += chunk; });
      response.on('end', () => {
        if (response.statusCode !== 200) { resolve({ ok: false, message: `The engine answered HTTP ${response.statusCode}: ${answer.replace(/\s+/g, ' ').slice(0, 200)}` }); return; }
        let text = answer;
        let said = null;
        try { const body = JSON.parse(answer); text = body?.text ?? ''; said = body?.language; } catch { /* the text itself */ }
        // The language it heard, where it was left to detect one and says (a language told is only said back).
        const heard = language ? null : heardLanguage(said);
        resolve({ ok: true, text: String(text).trim(), ...(heard ? { language: heard } : {}) });
      });
      response.on('error', (error) => resolve({ ok: false, message: error.message }));
    });
    request.on('timeout', () => { request.destroy(); resolve({ ok: false, message: 'The engine did not answer in time.' }); });
    request.on('error', (error) => resolve({ ok: false, message: error.message }));
    request.end(body);
  });
  return { done, abort: () => request?.destroy() };
}

/**
 * Where a reading begins to say one thing over and over, or -1. Such a model now and then loses its way at some
 * point of a stretch and writes the same few characters until it is stopped (measured 2026-10-05: 「波で」 two hundred
 * and fifty times, three seconds of writing, for one stretch in about a hundred — and for that stretch at some lengths
 * only). Nothing after that point is the speech.
 *
 * It is told from what people say by how it ends: a model that lost its way writes on until it is stopped, so the
 * repeating runs to the end of the reading and is long. A number written in digits (「1400000000人」), a laugh
 * (「哈哈哈哈哈哈哈哈」), a 「はいはいはいはい…」 are short, and more speech follows them.
 */
const LOOP = /(.{1,20}?)\1{7,}/gsu;
/** The repeating is at least this long in all… */
const LOOP_CHARS = 40;
/** …and no more than this follows it: a piece of the thing repeated, cut off. */
const LOOP_REST_CHARS = 20;
function lostAt(text) {
  // A model that lost its way can end in broken bytes (U+FFFD), however many, that no speech writes: they are past the
  // end of the reading. Cohere Transcribe 2 Nano on a phone wrote 40 characters of them after its 「户外户外…」
  // (2026-12-15).
  const broken = String(text).indexOf('\uFFFD');
  const read = broken >= 0 ? String(text).slice(0, broken) : String(text);
  for (const found of read.matchAll(LOOP)) {
    if (found[0].length >= LOOP_CHARS && read.length - (found.index + found[0].length) <= LOOP_REST_CHARS) return found;
  }
  return null;
}
function loopAt(text) {
  return lostAt(text)?.index ?? -1;
}
/** A reading up to where it lost its way, with the thing it repeated said once. */
function unloop(text) {
  const found = lostAt(text);
  return found ? (text.slice(0, found.index) + found[1]).trim() : text;
}

/** Two halves of a stretch, as one text: with a space between them, except where the writing has none between its words. */
const UNSPACED = /[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/u;
function joinHalves(first, second) {
  if (!first || !second) return first || second;
  return UNSPACED.test(first.at(-1)) || UNSPACED.test(second[0]) ? first + second : `${first} ${second}`;
}

/**
 * A text without the spaces a model put where the writing has none: between two characters of Japanese or Chinese
 * (`UNSPACED`), and between such a character and a figure (「あと 15 秒」). SenseVoice writes them now and then — a second or two
 * cut out of a sentence comes back a word at a time (「元 は 金持ち の 息子 でし たが。」). Korean keeps its spaces
 * (Hangul is not among these characters), and so do Latin words, also inside Japanese. The same rule as the phone's
 * (`Share.unspaced` in android/), so that a stretch reads the same whichever of the two read it.
 */
const SPACE_INSIDE = new RegExp(String.raw`(?<=${UNSPACED.source})\s+(?=${UNSPACED.source}|\d)|(?<=\d)\s+(?=${UNSPACED.source})`, 'gu');
function unspaced(text) {
  return String(text).replace(SPACE_INSIDE, '');
}

/** Words that carry nothing alone: a reading of them and a hinted word has heard only the hint. */
const FILLER = new Set(['the', 'a', 'an', 'and', 'of', 'to', 'in', 'on', 'at', 'is']);

/** The letters and figures of a text, for comparing how much two readings heard. */
const lettersOf = (text) => [...String(text)].filter((c) => /[\p{L}\p{N}]/u.test(c)).length;

/**
 * Fork: a reading that is nothing but hinted words. Told the words to expect, Qwen3-ASR given speech it does not
 * follow — Russian, read where Chinese was expected — wrote 「The VRC」 for a whole sentence (the user, 2026-11-04);
 * given a game's sound or a breath, a single word of the list (the user, 2026-11-06). Such a reading is suspect, not
 * wrong: someone may only have called a name.
 */
function hintOnly(text, hints) {
  const known = new Set(hints.map((hint) => String(hint).trim().toLowerCase()).filter(Boolean));
  const parts = String(text).split(/[、，,。.!?！？;；:：\s]+/u).map((part) => part.trim().toLowerCase()).filter(Boolean);
  const words = parts.filter((part) => !FILLER.has(part));
  return words.length > 0 && words.every((part) => known.has(part));
}
/**
 * The reading of a stretch with hints, made sure of: where it heard nothing but hinted words, however short, the
 * stretch is read again without them. Read so, it heard nothing: the words were the list said back over a sound, and
 * nothing is kept. It heard clearly more, or far less: the hints had stood in for words the model did not follow, or
 * been laid over a mumble, and that reading is kept. About as much: it was a name called, and the hinted reading — the
 * name as the list writes it — is kept. Where it heard more than the words, it is read again too, and a word with
 * nothing in its place in the plain reading is taken out (`withoutSlipped`).
 */
function hintChecked(read, hints) {
  return (asked) => {
    const first = read(asked);
    let second = null;
    const done = first.done.then((answer) => {
      if (!answer.ok || !asked.context) return answer;
      const only = hintOnly(answer.text, hints);
      const among = only ? [] : hintedAt(answer.text, hints);
      if (!only && among.length === 0) return answer;
      second = read({ ...asked, context: undefined });
      return second.done.then((plain) => {
        if (!plain.ok) return answer;
        if (!only) {
          const text = withoutSlipped(answer.text, plain.text, among);
          // What is left of them: each with what the plain reading has in its place, for the page to hear (`hinted`).
          const hinted = hintedAt(text, hints).map(([start, end]) => ({ start, end, plain: inPlaceOf(text, String(plain.text), start, end).text }));
          return { ...answer, text, ...(hinted.length > 0 ? { hinted } : {}) };
        }
        const heard = String(plain.text).split(/[、，,。.!?！？;；:：\s]+/u).filter((part) => lettersOf(part) > 0 && !FILLER.has(part.toLowerCase()));
        if (heard.length === 0) return { ...plain, text: '' };
        const got = lettersOf(plain.text);
        const hinted = lettersOf(answer.text);
        // Far less than the word the hints made of it: a mumble, a breath, a quiet sound they were laid over (a
        // friend of the user's, 2026-11-06) — what was heard is kept, not the word. A name called reads about as long
        // either way (「糖豆」, 「唐豆」).
        if (got * 2 < hinted) return plain;
        if (got > hinted * 1.5 + 2) return plain;
        // About as long: a name called, if the plain reading sounds like it — which the page says (`hinted`).
        return { ...answer, hinted: [{ start: 0, end: String(answer.text).length, plain: String(plain.text) }] };
      });
    });
    return { done, abort: () => { first.abort(); second?.abort(); } };
  };
}

const HINT_MARKS = /[、，,。.!?！？;；:：\s]+/u;
const isLetter = (c) => /[\p{L}\p{N}]/u.test(c);

/** The hinted words in a reading, as [start, end) of it: the longest first, none over another, in order. */
function hintedAt(text, hints) {
  const words = [...new Set(hints.flatMap((hint) => [String(hint), ...String(hint).split(HINT_MARKS)]).map((word) => word.trim().toLowerCase()).filter((word) => [...word].some(isLetter)))]
    .sort((a, b) => b.length - a.length);
  const lower = String(text).toLowerCase();
  if (lower.length !== String(text).length) return [];
  const found = [];
  for (const word of words) {
    for (let at = lower.indexOf(word); at >= 0; at = lower.indexOf(word, at + 1)) {
      const end = at + word.length;
      if (!found.some(([a, b]) => at < b && a < end)) found.push([at, end]);
    }
  }
  return found.sort((a, b) => a[0] - b[0]);
}

/** About how long a stretch is to say: a letter of an alphabet is less than a syllable, a kana or a Han character one. */
const sayLength = (chars) => chars.reduce((n, c) => n + (/\p{Script=Latin}/u.test(c) ? 0.4 : 1), 0);

/**
 * Fork: a reading with the hinted words in it, put beside the same stretch read without them. Told the words to expect,
 * Qwen3-ASR given voices over one another — a crowded room — writes one of the words into a sentence where nobody said
 * it: 「なんでもこうやってJackal。」 (the user, 2026-11-11). A word read without the hints as nothing, or as far too
 * little to be it, at its place in the sentence, was laid over noise and is taken out. One read as anything about its
 * length may be a name said and misheard — or other words the list was written over (「Nanachiki非常非常恐怖」 for a
 * sentence with no name in it; the user, 2026-11-15): which, the page says by how the two sound (`hinted`,
 * `src/lib/glossary/hinted.ts`).
 */
/** The letters of a stretch of a text, lower case. */
function lettersIn(text, from, to) {
  const out = [];
  for (let i = from; i < to; i++) if (isLetter(text[i])) out.push(text[i].toLowerCase());
  return out;
}

/**
 * What a plain reading has in the place of [start, end) of a hinted one: where the rest of the hinted sentence meets
 * the plain reading, what the plain one has between. Its letters, and the text they are in; null where the two are
 * too long to be laid side by side.
 */
function inPlaceOf(hinted, plain, start, end) {
  const heard = [];
  const at = [];
  for (let i = 0; i < plain.length; i++) if (isLetter(plain[i])) { heard.push(plain[i].toLowerCase()); at.push(i); }
  const before = lettersIn(hinted, 0, start);
  const after = lettersIn(hinted, end, hinted.length);
  const rest = [...before, ...after];
  const n = rest.length;
  const m = heard.length;
  if (n * m > 250000) return { letters: null, text: '' };
  const common = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) common[i][j] = rest[i] === heard[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
  let lastBefore = -1;
  let firstAfter = m;
  for (let i = 0, j = 0; i < n && j < m;) {
    if (rest[i] === heard[j]) {
      if (i < before.length) lastBefore = j;
      else if (firstAfter === m) firstAfter = j;
      i++; j++;
    } else if (common[i + 1][j] >= common[i][j + 1]) i++;
    else j++;
  }
  const letters = heard.slice(lastBefore + 1, firstAfter);
  return { letters, text: letters.length > 0 ? plain.slice(at[lastBefore + 1], at[firstAfter - 1] + 1) : '' };
}

function withoutSlipped(hinted, plain, among) {
  const slipped = among.filter(([start, end]) => {
    const between = inPlaceOf(hinted, String(plain), start, end).letters;
    return between !== null && sayLength(between) * 2 < sayLength(lettersIn(hinted, start, end));
  });
  if (slipped.length === 0) return hinted;
  let out = hinted;
  for (const [start, end] of [...slipped].reverse()) out = out.slice(0, start) + out.slice(end);
  out = out.replace(/\s{2,}/g, ' ').replace(/\s+([、，,。.!?！？;；:：])/gu, '$1').trim();
  return [...out].some(isLetter) ? out : '';
}

/** What Qwen3-ASR is told to expect, ahead of a stretch (`openStream`). */
const CONTEXT_LEAD = '可能出现的人名和词语：';

/**
 * Fork: a reading that is the context said back. Told the words to expect, Qwen3-ASR given a stretch with no clear
 * voice in it — a game's sound, someone mumbling far off — now and then writes the list itself: 「VRC、糖豆、吉庆、筱筱」
 * shown as the other side's sentence (the user, 2026-11-04). Such a reading is nothing heard: a run of two or more of
 * the words with little else, cut at the list's marks. A sentence that names them, written as speech is, is kept.
 */
function echoOf(hints) {
  // A word of the list written with a comma in it ("Jackal, ジャカル") comes back cut at the comma: its pieces count too.
  const known = new Set(hints.flatMap((hint) => [String(hint), ...String(hint).split(/[、，,。.!?！？;；:：\s]+/u)]).map((part) => part.trim().toLowerCase()).filter(Boolean));
  return (text) => {
    const body = endless(String(text)).replace(new RegExp(`^\\s*${CONTEXT_LEAD.slice(0, -1)}[：:]\\s*`), '');
    const parts = body.split(/[、，,。.!?！？;；:：\s]+/u).map((part) => part.trim().toLowerCase()).filter(Boolean);
    const hits = parts.filter((part) => known.has(part)).length;
    if (hits >= 2 && hits / parts.length >= 0.75) return '';
    return body;
  };
}

/**
 * Fork: a reading that runs on, saying the same again and again to its end — a small model lost in a stretch it does
 * not follow (Qwen3-ASR 0.6B wrote the list of words to expect three times over, 2026-11-05): kept up to the end of the
 * first time. A stretch said twice on purpose is short: a run is cut only where it goes on to the end, eight letters or
 * more said twice, or four or more said three times.
 */
function endless(text) {
  const n = text.length;
  for (let start = 0; start < n - 16; start++) {
    for (let period = 4; start + period * 2 <= n; period++) {
      let k = start + period;
      while (k < n && text[k] === text[k - period]) k++;
      if (k === n && (period >= 8 || n - start >= period * 3)) return text.slice(0, start + period);
    }
  }
  return text;
}

/**
 * Where to cut a stretch in two for reading the halves apart: the quietest fifth of a second in its middle third,
 * as a count of bytes from its start.
 */
function quietMiddle(pcm, sampleRate) {
  const frame = Math.round(sampleRate * 0.02) * 2;
  const frames = Math.floor(pcm.length / frame);
  const peaks = new Array(frames);
  for (let f = 0; f < frames; f += 1) {
    let peak = 0;
    for (let i = f * frame; i < (f + 1) * frame; i += 2) { const size = Math.abs(pcm.readInt16LE(i)); if (size > peak) peak = size; }
    peaks[f] = peak;
  }
  const span = 10;
  let best = Math.floor(frames / 2);
  let least = Infinity;
  for (let f = Math.floor(frames / 3); f + span <= Math.ceil((frames * 2) / 3); f += 1) {
    let loudest = 0;
    for (let k = f; k < f + span; k += 1) if (peaks[k] > loudest) loudest = peaks[k];
    if (loudest < least) { least = loudest; best = f + span / 2; }
  }
  return best * frame;
}

/** A stretch shorter than this is not cut in two: its halves would be too short to read. */
const LOOP_SPLIT_SECONDS = 4;
/** The silence put before a stretch that is read again. */
const LOOP_LEAD_SECONDS = 0.5;

/** A reading is asked for this long after the last one came back — or as long as that one took, where that is longer: a slow computer reads less often, and is never behind for it. */
const WINDOW_REST_MS = 600;
/** …and only once this much new sound has come. */
const WINDOW_NEW_SECONDS = 0.4;
/**
 * A reading that left out only this much of the end, with nothing loud in what it left out — the pause that ended
 * the stretch — is the last one: the stretch is not read again for its silence.
 */
const WINDOW_TAIL_SECONDS = 3;
const WINDOW_QUIET_PEAK = 600;
const WINDOW_QUIET_OF_PEAK = 0.1;
/**
 * …and "nothing loud" is never louder than this (about -30 dB of full scale), however loud the stretch was: a word
 * said softly after a laugh is a tenth of the laugh, and is still a word.
 */
const WINDOW_QUIET_MOST = 1000;
const WINDOW_READ_TIMEOUT_MS = 30_000;
/** Once the stretch has ended, a reading that lost its way is read in halves only while no more than this has passed: the page waits for the last words, not for ever. */
const WINDOW_LAST_MS = 8000;
/** A stretch is never longer than this: the page ends one long before, and what it never ends is not kept for ever. */
const WINDOW_MOST_SECONDS = 120;

/**
 * A recognition by a model that reads a whole stretch at once, with the
 * interface of a live one (`openLive`): `write` takes the sound as it comes,
 * and while it comes the stretch so far is read again and again — each reading
 * goes out as `{ type: 'partial', text }`, everything heard so far, which the
 * next may write otherwise. `end` has it read once more, to `{ type: 'done',
 * text }` — unless the last reading already had all but the closing silence.
 * `tidy`: what every reading's text goes through before anything is made of
 * it, for a model whose writing needs it (`unspaced`).
 */
/**
 * An answer with its text put right (`tidy`): the places of its hinted words are where the words now stand — each
 * looked for after the one before — and one no longer in the text has no place.
 */
function tidied(answer, text) {
  if (!answer.hinted || text === answer.text) return { ...answer, text };
  const { hinted: places, ...rest } = answer;
  const hinted = [];
  let from = 0;
  for (const place of places) {
    const word = String(answer.text).slice(place.start, place.end);
    const at = text.indexOf(word, from);
    if (at < 0) continue;
    hinted.push({ start: at, end: at + word.length, plain: place.plain });
    from = at + word.length;
  }
  return { ...rest, text, ...(hinted.length > 0 ? { hinted } : {}) };
}

function openWindow({ port, pathname, model, sampleRate, language, context, timeoutMs = WINDOW_READ_TIMEOUT_MS, read: readAsIs = readWhole, tidy = null, /** How much new sound a reading on the way waits for: more, for a model whose readings cost the processor. */ newSeconds = WINDOW_NEW_SECONDS, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout, note = () => {} }, onEvent) {
  const read = tidy ? (asked) => {
    const one = readAsIs(asked);
    return { done: one.done.then((answer) => (answer.ok ? tidied(answer, tidy(answer.text)) : answer)), abort: () => one.abort() };
  } : readAsIs;
  const chunks = [];
  let bytes = 0;
  /** The loudest sample so far, and the loudest that no reading has had yet. */
  let peak = 0;
  let unreadPeak = 0;
  /** How much of the sound the reading under way — or the last — was given, and what it wrote; null where it wrote nothing to keep (it failed, or lost its way). */
  let readBytes = 0;
  let lastText = null;
  /** The language the reading that wrote `lastText` says it heard. */
  let lastLanguage = null;
  /** A last reading, with the language it says it heard. */
  // `hinted`: the places of the hinted words in it, where it is the answer's own text.
  const said = (text, answer) => ({ type: 'done', text, ...(answer?.language ? { language: answer.language } : {}), ...(answer?.hinted && text === answer.text ? { hinted: answer.hinted } : {}) });
  let lastTook = 0;
  let reading = null;
  let timer = null;
  let ended = false;
  let endedAt = 0;
  let over = false;

  const finish = (event) => {
    if (over) return;
    over = true;
    if (timer) clearTimer(timer);
    timer = null;
    onEvent(event);
  };
  /** What no reading has had is the silence after the voice. */
  const restIsQuiet = () => bytes - readBytes <= WINDOW_TAIL_SECONDS * sampleRate * 2 && unreadPeak <= Math.max(WINDOW_QUIET_PEAK, Math.min(WINDOW_QUIET_MOST, peak * WINDOW_QUIET_OF_PEAK));

  /** One more reading, of this sound; `then` is given its answer unless the recognition was dropped meanwhile. */
  function ask(pcm, then) {
    const mine = read({ port, ...(pathname ? { pathname } : {}), model, sampleRate, language, context, pcm, timeoutMs });
    reading = mine;
    mine.done.then((answer) => {
      if (reading === mine) reading = null;
      if (!over) then(answer);
    });
  }

  /**
   * The last reading of a stretch the model lost its way in. Where it does that depends on where the stretch begins
   * and ends, so it is read again with half a second of silence before it, which was enough where this was measured;
   * and if it still repeats, in two halves cut at a quiet moment — a half that repeats is cut where it begins to,
   * and what the other half heard is kept.
   */
  function reread(sound, lost) {
    const whole = lost.text;
    ask(Buffer.concat([Buffer.alloc(Math.round(sampleRate * LOOP_LEAD_SECONDS) * 2), sound]), (again) => {
      if (again.ok && loopAt(again.text) < 0) { finish(said(again.text, again)); return; }
      const at = sound.length >= LOOP_SPLIT_SECONDS * sampleRate * 2 && now() - endedAt <= WINDOW_LAST_MS ? quietMiddle(sound, sampleRate) : 0;
      if (at <= 0 || at >= sound.length) { finish(said(unloop(whole), again.ok && again.language ? again : lost)); return; }
      ask(sound.subarray(0, at), (first) => {
        // A half that cannot be read leaves what the whole had before it lost its way.
        if (!first.ok) { finish(said(unloop(whole), lost)); return; }
        ask(sound.subarray(at), (second) => {
          finish(said(joinHalves(unloop(first.text), second.ok ? unloop(second.text) : '').trim(), first.language ? first : second.ok && second.language ? second : lost));
        });
      });
    });
  }

  function start(last) {
    const started = now();
    readBytes = bytes;
    unreadPeak = 0;
    const sound = Buffer.concat(chunks, bytes);
    const mine = read({ port, ...(pathname ? { pathname } : {}), model, sampleRate, language, context, pcm: sound, timeoutMs });
    reading = mine;
    mine.done.then((answer) => {
      if (reading === mine) reading = null;
      if (over) return;
      const took = now() - started;
      if (answer.ok) lastTook = took;
      const lost = answer.ok && loopAt(answer.text) >= 0;
      if (lost) note(`A reading of ${(sound.length / 2 / sampleRate).toFixed(1)} s lost its way after ${loopAt(answer.text)} characters, and took ${took} ms${last ? ': the last one, read again' : ''}.
`);
      // A reading that lost its way is not one to end on.
      lastText = answer.ok && !lost ? answer.text : null;
      lastLanguage = lastText !== null ? answer.language ?? null : null;
      // The stretch ended while this was read: it is the last reading if it had all the voice, else one more is.
      if (ended) {
        if (!answer.ok) { if (last) finish({ type: 'error', message: answer.message }); else start(true); }
        else if (lost) { if (last) reread(sound, answer); else start(true); }
        else if (last || restIsQuiet()) finish(said(answer.text, answer));
        else start(true);
        return;
      }
      if (answer.ok && answer.text) onEvent({ type: 'partial', text: unloop(answer.text) });
      plan();
    });
  }

  function plan() {
    if (over || ended || reading || timer) return;
    timer = setTimer(() => {
      timer = null;
      if (over || ended || reading) return;
      if (bytes - readBytes >= newSeconds * sampleRate * 2) start(false);
      else plan();
    }, Math.max(WINDOW_REST_MS, lastTook));
  }

  return {
    write(pcm) {
      if (over || ended || !pcm?.length) return;
      const sound = Buffer.from(pcm);
      for (let i = 0; i + 1 < sound.length; i += 2) {
        const size = Math.abs(sound.readInt16LE(i));
        if (size > unreadPeak) unreadPeak = size;
      }
      if (unreadPeak > peak) peak = unreadPeak;
      chunks.push(sound);
      bytes += sound.length;
      if (bytes > WINDOW_MOST_SECONDS * sampleRate * 2) {
        reading?.abort();
        finish({ type: 'error', message: 'The stretch of speech is too long to read.' });
        return;
      }
      plan();
    },
    end() {
      if (over || ended) return;
      ended = true;
      endedAt = now();
      if (timer) clearTimer(timer);
      timer = null;
      // A reading under way decides when it comes back.
      if (reading) return;
      if (bytes === 0) finish({ type: 'done', text: '' });
      else if (lastText !== null && restIsQuiet()) finish(said(lastText, { language: lastLanguage }));
      else start(true);
    },
    abort() {
      over = true;
      if (timer) clearTimer(timer);
      timer = null;
      reading?.abort();
    },
  };
}

/**
 * Both audio servers use the same decision, including after moving the models to another drive. `build` is the
 * user's own (Help's experimental picker, `audio-engine.json`): 'auto' leaves it to the card, the driver and what
 * failed before; 'cuda' or 'vulkan' holds to one.
 */
function audioBuildChoice(adapter, profile, version = ENGINE.version, prefs = {}) {
  const marker = path.join(profile, `audio-vulkan-${version}`);
  return {
    build: prefs.build ?? 'auto',
    /** The user has chosen with the picker: both builds of this version are kept from then on, to switch between. */
    chosen: prefs.build !== undefined,
    /** What failed in this run: the CUDA build is not tried again until the app starts afresh. */
    failed: false,
    fallback: fs.existsSync(marker),
    get cudaCapable() { return Boolean(adapter?.cuda13); },
    get cuda() {
      if (!this.cudaCapable || this.failed || this.build === 'vulkan') return false;
      return this.build === 'cuda' || !this.fallback;
    },
    useVulkan() {
      this.failed = true;
      // Only a choice left to the app is remembered: one the user made stays theirs to undo.
      if (this.build !== 'auto') return;
      this.fallback = true;
      try { fs.writeFileSync(marker, ''); } catch { /* The in-memory choice lasts for this run. */ }
    },
  };
}

function listsCudaDevice(exe) {
  return new Promise((resolve) => {
    execFile(exe, ['--backend', 'cuda', '--list-devices'], { windowsHide: true, timeout: 15_000 }, (error, out) => {
      resolve(!error && /^CUDA:\d+\s+"[^"]+"\s+\[GPU\]/m.test(out));
    });
  });
}

// Managers share an installation by its destination, including its in-flight transfer.
const runtimeInstalls = new Map();
const runningImages = new Map();

/** Only the engine maker's repository follows main. Both official hosts publish the file's digest. */
async function currentModel(file, fetch, signal) {
  const match = /^https:\/\/huggingface\.co\/(audio-cpp\/audio\.cpp-gguf)\/resolve\/[^/]+\/(.+)$/.exec(file.url);
  if (!match) return file;
  const [, repo, path] = match;
  const control = new AbortController();
  const lookup = AbortSignal.any([signal, control.signal]);
  const timeout = setTimeout(() => control.abort(), 4000);
  async function metadata(url, init, read) {
    const response = await fetch(url, { ...init, signal: lookup });
    if (!response.ok) throw new Error('Model metadata is unavailable.');
    const [bytes, sha256] = read(await response.json());
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || typeof sha256 !== 'string' || !/^[a-f\d]{64}$/i.test(sha256)) throw new Error('Invalid model metadata.');
    return { bytes, sha256: sha256.toLowerCase() };
  }
  try {
    const version = await Promise.any([
      metadata(`https://huggingface.co/api/models/${repo}/paths-info/main`, {
        method: 'POST', body: new URLSearchParams({ paths: path, expand: 'true' }),
      }, (rows) => {
        const file = rows.find((row) => row.path === path)?.lfs;
        return [file?.size, file?.oid];
      }),
      metadata(`https://modelscope.cn/api/v1/models/${repo}/repo/files?Recursive=true`, {}, (data) => {
        const file = data.Data.Files.find((row) => row.Path === path);
        return [file?.Size, file?.Sha256];
      }),
    ]);
    return { ...file, ...version, url: `https://huggingface.co/${repo}/resolve/main/${path}` };
  } catch {
    signal.throwIfAborted();
    return file;
  } finally {
    clearTimeout(timeout);
    control.abort();
  }
}

function createNativeEngine(deps = {}) {
  const {
    dir,
    runtimeRoot = dir,
    legacyRuntimeRoot,
    platform = process.platform,
    arch = process.arch,
    fetch: doFetch = (...args) => fetch(...args),
    spawn = nodeSpawn,
    audio,
    hasCudaDevice = listsCudaDevice,
    extract = untar,
    hash = hashOf,
    freePort = freePortOf,
    get = loopGet,
    post = loopPost,
    live = openLive,
    window = openWindow,
    /** Fork: how a voice runtime is asked for a sentence. */
    say = speakLive,
    /** How the runtime is started and warmed: audio.cpp's way, unless another is handed in. */
    runtime = AUDIO_RUNTIME,
    setPriority = (pid, priority) => { try { os.setPriority(pid, priority); } catch { /* a courtesy to the rest of the computer, never a condition */ } },
    /** What a process left by an earlier run of the app is known by, and how it is ended. */
    imageOf = imageOfPid,
    killPid = (pid) => process.kill(pid),
    /** A runtime told to stop is waited for this long, then told so that it cannot refuse. */
    stopPatienceMs = STOP_PATIENCE_MS,
    env = process.env,
    disableCoopmat = async () => false,
    /**
     * Fork: run on the processor alone, the card left to a game (Help's experimental switch). For a card whose driver
     * resets when a game and a model use it at once: an RX 9060 XT beside VRChat (2026-12-03).
     */
    processorOnly = async () => false,
    engineInfo = {},
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
    /** Whether a model's mirror is asked before the address it is published at. */
    mirrorFirst = inMainlandChina,
    answerWithinMs = ANSWER_WITHIN_MS,
    log = null,
    onChange = () => {},
    onStream = () => {},
    files = fs,
    readyTimeoutMs = READY_TIMEOUT_MS,
    warmTimeoutMs = WARM_TIMEOUT_MS,
    /** A folder to keep each recognition's sound in, as the engine was given it: for comparing a run with the engine's own client. */
    dumpDir = null,
    /** What is fetched: the lists above, unless a test brings its own. */
    catalog = { engine: ENGINE, models: MODELS },
    /** Fork: fetch this version's runtime by itself for models an earlier version left (`updateRuntime`): the app's engines. */
    autoUpdate = false,
  } = deps;
  const { engine: ENGINE_ } = catalog;
  const system = `${platform}-${arch}`;
  /**
   * The models this system is offered: one that names its systems is offered on those alone. A list with nothing
   * behind it: the page names a model by its id, and `constructor` is no model.
   */
  const MODELS_ = Object.assign(Object.create(null), Object.fromEntries(Object.entries(catalog.models).filter(([, model]) => !model.platforms || model.platforms.includes(system))));

  // A system with no model to run has no use for the runtime either.
  const standard = Object.keys(MODELS_).length > 0 ? ENGINE_.builds[system] ?? null : null;
  let build, engineDir, exe, unpackingMark;
  function selectBuild() {
    build = audio?.cuda && standard?.cuda ? standard.cuda : standard;
    engineDir = path.resolve(runtimeRoot, `engine-${ENGINE_.version}${build?.backend === 'cuda' ? '-cuda' : ''}`);
    exe = build && path.join(engineDir, build.exe);
    unpackingMark = path.join(engineDir, '.unpacking');
  }
  selectBuild();
  const modelsDir = path.join(dir, 'models');
  const partsOf = (id) => MODELS_[id].files ?? [MODELS_[id]];
  const modelHere = (id) => partsOf(id).every((part) => has(path.join(modelsDir, part.file)));
  const has = (file) => { try { return files.statSync(file).isFile(); } catch { return false; } };
  const sizeOf = (file) => { try { return files.statSync(file).size; } catch { return 0; } };
  if (legacyRuntimeRoot && standard) {
    const name = `engine-${ENGINE_.version}`;
    const old = path.join(legacyRuntimeRoot, name);
    const shared = path.join(runtimeRoot, name);
    if (!files.existsSync(shared) && has(path.join(old, standard.exe)) && !has(path.join(old, '.unpacking'))) {
      files.mkdirSync(runtimeRoot, { recursive: true });
      try { files.renameSync(old, shared); } catch { /* A locked legacy copy can be fetched again. */ }
    }
  }
  /** The bytes free on the drive `at` is on, asked of its nearest folder that is there; null where that cannot be told. */
  const freeBytes = (at) => {
    if (typeof files.statfsSync !== 'function') return null;
    let where = path.resolve(at);
    for (;;) {
      try { const s = files.statfsSync(where); return Number(s.bavail) * Number(s.bsize); } catch { /* not there: its parent */ }
      const up = path.dirname(where);
      if (up === where) return null;
      where = up;
    }
  };
  /**
   * The runtime is being unpacked while this file is beside it. An unpacking that stopped halfway — the app closed,
   * the disk full, the archive refused — can leave the program and not the libraries it needs: with this left
   * behind, that is not a runtime, and it is fetched again.
   */
  const engineReady = () => Boolean(exe) && has(exe) && !has(unpackingMark);
  /** The runtime that is up, written down: what the next run of the app ends, should this one go without ending it. */
  const runFile = path.join(dir, 'run.json');
  /** The runtime's own surroundings: none of the settings a person keeps for a llama.cpp of their own (a key among them, which it would then ask of the app). */
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !/^LLAMA_/i.test(name)));

  let child = null;
  let tail = '';
  let run = { state: 'stopped', model: null, port: 0, key: null, tail: '' };
  /** What is being fetched: id (or `engine`) → `{ received, total, abort }`. */
  const fetching = new Map();
  /** The model whose download is fetching the runtime: stopping another's leaves it. */
  let engineFor = null;
  let joinedInstall = null;
  /** A model whose download fetched the runtime first, and the runtime's bytes: counted into the model's progress. */
  const carried = new Map();
  const failed = new Map();
  const downloads = new Map();
  let lastTold = 0;

  const modelState = (id) => {
    const busy = fetching.get(id);
    // A download that fetched the runtime first goes on from it: one bar, runtime and model, rather than a bar that
    // fills for the runtime and starts again at nothing for the model (a friend, 2026-11-04).
    const before = carried.get(id) ?? 0;
    if (busy) return { state: busy.verifying ? 'verifying' : 'downloading', received: busy.received + before, total: busy.total + before };
    // The runtime comes first, and it is what the model asked for waits on: its bytes are that model's progress, and the
    // others wait. Every model used to say 0 % through it, with nothing moving (a friend, 2026-10-31).
    const install = runtimeInstalls.get(engineDir);
    if (joinedInstall && engineFor === id) {
      const model = modelHere(id) ? 0 : MODELS_[id].bytes;
      // `kept`: its own file is here, and only the runtime is coming — a new version of it, after the app's update.
      return {
        state: 'downloading', runtime: true, received: joinedInstall.received,
        total: build.bytes + model, ...(model === 0 ? { kept: true } : {}),
      };
    }
    const waiting = install ? { waiting: true } : {};
    if (modelHere(id)) return { state: 'downloaded', received: MODELS_[id].bytes, total: MODELS_[id].bytes, ...waiting };
    const error = failed.get(id);
    return { state: error ? 'failed' : 'absent', received: partsOf(id).reduce((sum, part) => sum + sizeOf(path.join(modelsDir, part.file)) + sizeOf(path.join(modelsDir, `${part.file}.part`)), 0), total: MODELS_[id].bytes, ...(error ? { error } : {}), ...waiting };
  };
  const status = () => ({
    supported: Boolean(build),
    engine: !build ? 'unsupported' : runtimeInstalls.has(engineDir) ? 'downloading' : engineReady() ? 'ready' : 'absent',
    engineBytes: build?.bytes ?? 0,
    models: Object.fromEntries(Object.keys(MODELS_).map((id) => [id, modelState(id)])),
    run: { ...run },
    // The models that can be asked now: the one the runtime is up with.
    up: run.state === 'ready' && run.model ? [run.model] : [],
  });
  const tell = (force = true) => {
    if (!force && now() - lastTold < PROGRESS_MS) return;
    lastTold = now();
    onChange(status());
  };
  const setRun = (patch) => { run = { ...run, ...patch }; tell(); return status(); };
  const note = (chunk) => {
    const text = String(chunk);
    log?.(text);
    tail = (tail + text).split(/\r?\n/).slice(-TAIL_LINES).join('\n');
  };

  /**
   * One file, from its address to its place: resumed where a stopped download left off, and kept only if it hashes
   * right. Where it has a mirror, the other address is asked when the first does not answer or breaks off — and goes
   * on from what the first brought, the file being the same.
   */
  async function fetchFile(key, file, dest, progressTotal = file.bytes, offset = 0, install = null) {
    const part = `${dest}.part`;
    const control = new AbortController();
    const state = { received: sizeOf(part), total: progressTotal, abort: () => control.abort(), verifying: false };
    state.received += offset;
    const notify = (force = true) => {
      if (!install) return tell(force);
      install.received = state.received;
      for (const listener of install.listeners) listener(force);
    };
    if (install) install.abort = state.abort;
    else fetching.set(key, state);
    failed.delete(key);
    notify();
    try {
      const version = await currentModel(file, doFetch, control.signal);
      const versions = [version, ...(version.accepted ?? [])];
      const mirrors = [...[].concat(version.mirror ?? []), ...hfMirrorOf(version.url)];
      const sources = mirrorFirst() ? [...mirrors, version.url] : [version.url, ...mirrors];
      let resumed = sizeOf(part) > 0;
      for (;;) {
        await pullWhole({
          sources, part, bytes: version.bytes, acceptedBytes: versions.map((one) => one.bytes), files, answerWithinMs,
          fetch: doFetch, signal: control.signal, name: path.basename(dest),
          onReceived: (count, total = version.bytes) => {
            state.received = offset + count;
            state.total = progressTotal - file.bytes + total;
            notify(false);
          },
          onTurn: () => notify(),
          log: (line) => log?.(`[native-engine] ${line}\n`),
        });
        state.verifying = true;
        notify();
        const size = sizeOf(part);
        const digest = await hash(part);
        if (versions.some((one) => one.bytes === size && one.sha256 === digest)) break;
        files.rmSync(part, { force: true });
        // A previous version can leave a prefix even when the server accepts the offset.
        if (!resumed) throw new Error('The downloaded file is not the one expected, and was discarded.');
        resumed = false;
        state.verifying = false;
      }
      files.renameSync(part, dest);
    } finally {
      fetching.delete(key);
    }
  }

  async function installEngine(install) {
    files.mkdirSync(engineDir, { recursive: true });
    const archives = build.archives ?? [build];
    let offset = 0;
    for (const archive of archives) {
      const dest = path.join(engineDir, archive.archive);
      // A previous download may have finished this archive before the next one stopped. Verify it again on reuse.
      if (has(dest)) files.renameSync(dest, `${dest}.part`);
      const mirror = archive.mirror ?? relaysOf(archive.url);
      await fetchFile('engine', { ...archive, mirror }, dest, build.bytes, offset, install);
      if (!install.listeners.size) return;
      offset += archive.bytes;
    }
    let whole = false;
    try {
      // What an unpacking that stopped halfway left is not built upon.
      for (const name of files.readdirSync(engineDir)) {
        if (!archives.some((part) => part.archive === name)) {
          files.rmSync(path.join(engineDir, name), { recursive: true, force: true });
        }
      }
      files.writeFileSync(unpackingMark, '');
      for (const archive of archives) await extract(path.join(engineDir, archive.archive), engineDir);
      // The program itself, not a link to one somewhere else.
      whole = files.lstatSync(exe).isFile();
      if (whole) files.rmSync(unpackingMark, { force: true });
    } catch (error) {
      note(`The engine could not be unpacked: ${String(error?.message ?? error)}\n`);
    } finally {
      for (const archive of archives) files.rmSync(path.join(engineDir, archive.archive), { force: true });
    }
    if (!whole) throw new Error('The engine could not be unpacked.');
    if (platform !== 'win32') { try { files.chmodSync(exe, 0o755); } catch { /* already runnable, or it will say so when run */ } }
    removeEarlierRuntimes();
  }

  async function ensureEngine(download) {
    const destination = engineDir;
    let install = runtimeInstalls.get(destination);
    if (install?.aborted) {
      await install.done.catch(() => {});
      if (!download.cancelled) await ensureEngine(download);
      return;
    }
    if (!install && engineReady()) return;
    if (!install) {
      install = { listeners: new Set(), received: 0, abort: null, aborted: false, done: null };
      runtimeInstalls.set(destination, install);
      install.done = Promise.resolve().then(() => {
        if (!install.aborted) return installEngine(install);
      }).finally(() => runtimeInstalls.delete(destination));
    }
    joinedInstall = install;
    install.listeners.add(tell);
    try {
      tell();
      await install.done;
    } finally {
      install.listeners.delete(tell);
      joinedInstall = null;
    }
  }

  /**
   * The runtimes of earlier versions: no model runs on them any more, and each holds a hundred megabytes or more.
   * Once the user has chosen a build (Help's experimental pickers), this version's other one stays, to switch back to
   * without fetching it again (the CUDA one is 855 MB); never having chosen, only the one in use is kept.
   */
  function removeEarlierRuntimes() {
    if (build.backend === 'cuda' && !audio?.cuda) return;
    const thisVersion = new RegExp(`^engine-${ENGINE_.version.replace(/\./g, '\\.')}(-cuda)?$`);
    for (const root of [runtimeRoot, legacyRuntimeRoot].filter(Boolean)) {
      try {
        for (const name of files.readdirSync(root)) {
          const candidate = path.resolve(root, name);
          const kept = root === runtimeRoot && thisVersion.test(name) && Boolean(audio?.chosen);
          if (!name.startsWith('engine-') || kept || candidate === engineDir || runtimeInstalls.has(candidate)
              || [...runningImages.values()].includes(candidate)) continue;
          files.rmSync(candidate, { recursive: true, force: true });
        }
      } catch { /* a courtesy to the drive, never a condition */ }
    }
  }

  /** The runtime and a model, fetched: resolves with the state of things, which says what failed. */
  /**
   * Fork: models kept from an earlier version of the app, whose runtime is not this version's: the new runtime is
   * fetched for them by itself (`autoUpdate`), so that a model already downloaded is not shown as missing. Null where
   * nothing is to be done: the runtime is here or on its way, or no model is.
   */
  function updateRuntime() {
    if (!child && !starting && !downloads.size) selectBuild();
    // This version's runtime is here already (fetched by an earlier start): what an earlier one left goes.
    if (build && engineReady() && !runtimeInstalls.has(engineDir)) removeEarlierRuntimes();
    if (!build || engineReady() || joinedInstall) return null;
    const kept = Object.keys(MODELS_).find(modelHere);
    return kept ? download(kept) : null;
  }

  async function download(id) {
    if (!build || !MODELS_[id] || downloads.has(id) || fetching.has(id) || joinedInstall) return status();
    const download = { cancelled: false, done: null };
    let settled;
    download.done = new Promise((resolve) => { settled = resolve; });
    downloads.set(id, download);
    try {
      if (!child && !starting) selectBuild();
      const joining = runtimeInstalls.has(engineDir);
      const fetchesEngine = joining || !engineReady();
      if (fetchesEngine) engineFor = id;
      // Room for it, asked first: a drive that fills halfway through leaves a broken file and an error of the disk's.
      // The runtime counts twice (its archive, then what it unpacks to).
      const needed = (fetchesEngine && !joining ? build.bytes * 2 : 0) + (modelHere(id) ? 0 : MODELS_[id].bytes - modelState(id).received);
      const room = freeBytes(dir);
      if (room !== null && needed + ROOM_MARGIN > room) {
        throw new Error(`There is not enough room on the drive: ${(room / 1024 ** 3).toFixed(1)} GB free, ${(needed / 1024 ** 3).toFixed(1)} GB needed.`);
      }
      await ensureEngine(download);
      if (!download.cancelled && !modelHere(id)) {
        let before = fetchesEngine ? build.bytes : 0;
        files.mkdirSync(modelsDir, { recursive: true });
        for (const part of partsOf(id)) {
          if (download.cancelled) break;
          const dest = path.join(modelsDir, part.file);
          carried.set(id, before);
          if (!has(dest)) await fetchFile(id, part, dest, MODELS_[id].bytes + (fetchesEngine ? build.bytes : 0) - before);
          before += part.bytes;
        }
      }
    } catch (error) {
      // Stopped by the person: nothing failed.
      if (error?.name !== 'AbortError') failed.set(id, String(error?.message ?? error).slice(0, 300));
    } finally {
      carried.delete(id);
      downloads.delete(id);
      settled();
    }
    tell();
    return status();
  }

  function cancel(id) {
    if (downloads.has(id)) downloads.get(id).cancelled = true;
    fetching.get(id)?.abort();
    if (engineFor === id && joinedInstall) {
      joinedInstall.listeners.delete(tell);
      if (!joinedInstall.listeners.size) {
        joinedInstall.aborted = true;
        joinedInstall.abort?.();
      }
    }
    return status();
  }

  async function remove(id) {
    if (!MODELS_[id]) return status();
    cancel(id);
    await downloads.get(id)?.done;
    // Up with it, or on the way up: the runtime has ended before its file is deleted — Windows deletes no file a process holds.
    if (run.model === id || starting?.id === id) await stop();
    for (const part of partsOf(id)) {
      files.rmSync(path.join(modelsDir, part.file), { force: true });
      files.rmSync(path.join(modelsDir, `${part.file}.part`), { force: true });
    }
    failed.delete(id);
    tell();
    return status();
  }

  const streams = new Map();
  let nextStream = 1;

  /** A start under way, and the model it is for: asked again meanwhile, the same start answers. */
  let starting = null;

  /** The runtime, up with this model and warmed. Asked again for the model it has, it answers what it is doing. */
  function start(id) {
    if (!build || !MODELS_[id]) return Promise.resolve(status());
    if (starting?.id === id) return starting.done;
    if (run.model === id && (run.state === 'starting' || run.state === 'warming' || run.state === 'ready')) return Promise.resolve(status());
    const mine = { id, done: null };
    mine.done = bringUp(id).finally(() => { if (starting === mine) starting = null; });
    starting = mine;
    return mine.done;
  }

  /**
   * Each start and each stop is a turn. A start waits more than once — for the runtime before it to end, for a port —
   * and another start, or a stop, may come meanwhile: the one that finds it is no longer the last gives way, and
   * starts nothing. Two starts that crossed would otherwise each start a runtime, and only the second be known of:
   * the first would hold its video memory until the computer is restarted.
   */
  let turn = 0;

  /** A runtime told to end, and waited for: told again so that it cannot refuse when it has not gone in a while, and not waited for beyond that. */
  function letGo(proc) {
    return new Promise((resolve) => {
      let hard = null;
      let last = null;
      const done = () => { clearTimeout(hard); clearTimeout(last); forget(proc.pid); resolve(); };
      proc.once('exit', done);
      hard = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone already */ } }, stopPatienceMs);
      last = setTimeout(done, stopPatienceMs + 2000);
      hard.unref?.();
      last.unref?.();
      try { proc.kill(); } catch { done(); }
    });
  }

  /** The note of the runtime that is up, taken away once that one has ended. */
  function forget(pid) {
    try {
      if (JSON.parse(files.readFileSync(runFile, 'utf8'))?.pid === pid) files.rmSync(runFile, { force: true });
    } catch { /* none, or not this one's */ }
  }

  /**
   * A runtime an earlier run of the app left running — it crashed, or was ended from the task manager, and its
   * runtimes are processes of their own — is ended: it holds gigabytes of video memory that nothing else would
   * give back. Only a process that still runs this engine's program: the number alone may be another's by now.
   */
  async function reap() {
    let left = null;
    try { left = JSON.parse(files.readFileSync(runFile, 'utf8')); } catch { return; }
    try {
      if (exe && Number.isInteger(left?.pid) && left.pid > 0 && (await imageOf(left.pid)) === path.basename(exe).toLowerCase()) {
        killPid(left.pid);
        note(`A runtime left by an earlier run (process ${left.pid}) was ended.\n`);
      }
    } catch { /* gone already, or not ours to end */ }
    try { files.rmSync(runFile, { force: true }); } catch { /* a note, not a condition */ }
  }
  const reaped = reap();
  /** Every runtime that was told to end has ended. */
  let leaving = Promise.resolve();

  /** The runtime let go, with every recognition it had open told so: resolves once its process has ended — its video memory is free, and its files can be deleted. */
  function halt(failure = null) {
    const mine = child;
    child = null;
    // Told, as when the runtime goes by itself: the page otherwise sends sound into nothing and waits for last words that never come.
    for (const [streamId, stream] of streams) {
      stream.abort();
      undump(streamId);
      onStream({ id: streamId, type: 'error', message: 'The recognition engine was stopped.' });
    }
    streams.clear();
    for (const one of speaking.values()) one.abort();
    speaking.clear();
    // Whatever is still on its way out is waited for too: a stop and a start asked at once are two halts, and the second finds nothing to end.
    if (mine) leaving = Promise.all([leaving, letGo(mine)]).then(() => {});
    if (failure) setRun({ state: 'failed', tail: failure, port: 0, key: null });
    else if (run.state !== 'stopped') setRun({ state: 'stopped', model: null, port: 0, key: null });
    return leaving;
  }

  async function bringUp(id) {
    turn += 1;
    const myTurn = turn;
    await halt();
    await reaped;
    if (myTurn !== turn) return status();
    // The other audio server may already have given up on CUDA while this one was idle, or the user chose otherwise.
    if (standard.cuda && build.backend === 'cuda' && !audio?.cuda && modelHere(id)) {
      await Promise.all([...downloads.values()].map((one) => one.done));
      if (myTurn !== turn) return status();
      selectBuild();
      if (!engineReady()) {
        setRun({ state: 'starting', model: id, tail: '' });
        await download(id);
        if (myTurn !== turn) return status();
        if (!engineReady()) return setRun({ state: 'failed', tail: failed.get(id) ?? 'The engine is not downloaded.' });
      }
      removeEarlierRuntimes();
    }
    if (!engineReady() || !modelHere(id)) return setRun({ state: 'failed', model: id, tail: 'The model is not downloaded.' });
    tail = '';
    const onProcessor = await processorOnly().catch(() => false);
    if (myTurn !== turn) return status();
    // On the processor the build makes no difference, and the card is not asked whether it runs CUDA.
    const cuda = build.backend === 'cuda' && !onProcessor;
    const fallBack = () => {
      note('The CUDA runtime could not start. Using Vulkan.\n');
      audio.useVulkan();
      return bringUp(id);
    };
    if (cuda) {
      const found = await hasCudaDevice(exe);
      if (myTurn !== turn) return status();
      if (!found) return fallBack();
    }
    let port;
    let coopmatOff;
    let card;
    try {
      port = await freePort();
      coopmatOff = await disableCoopmat();
      card = await engineInfo.card;
    } catch (error) {
      if (myTurn !== turn) return status();
      return setRun({ state: 'failed', model: id, tail: String(error?.message ?? error) });
    }
    if (myTurn !== turn) return status();
    if (cuda && !audio.cuda) return bringUp(id);
    const key = runtime.keyed ? crypto.randomBytes(24).toString('hex') : null;
    setRun({ state: 'starting', model: id, port, key, tail: '' });
    const model = MODELS_[id];
    let args;
    try {
      args = runtime.launch({ id, model, port, key, build: onProcessor ? { ...build, backend: 'cpu' } : build, modelsDir, files, threads: onProcessor ? gameThreads() : null });
    } catch (error) {
      return setRun({ state: 'failed', tail: String(error?.message ?? error) });
    }
    // On the processor the card is hidden from the runtime as well (no device index is valid), so its driver is
    // never asked to open the card; both builds then run on the processor alone (measured 2026-12-03).
    const env = onProcessor ? { ...childEnv, GGML_VK_VISIBLE_DEVICES: '-1', CUDA_VISIBLE_DEVICES: '-1' }
      : coopmatOff && build.backend !== 'cpu' ? { ...childEnv, GGML_VK_DISABLE_COOPMAT: '1' } : childEnv;
    let mine;
    try {
      // A runtime of several programs says which one runs this model (`program`): else the build's own.
      mine = spawn(runtime.program?.({ id, model, build, engineDir }) ?? exe, args, {
        cwd: modelsDir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      if (cuda) return fallBack();
      return setRun({ state: 'failed', tail: String(error?.message ?? error) });
    }
    child = mine;
    runningImages.set(mine, engineDir);
    if (mine.pid) { try { files.writeFileSync(runFile, JSON.stringify({ pid: mine.pid })); } catch { /* a note, not a condition */ } }
    const startedAt = now();
    const { role, runtime: runtimeName, appVersion } = engineInfo;
    log?.line?.(`Engine started: app=${appVersion} engine=${role} runtime=${runtimeName} ${ENGINE_.version} ${onProcessor ? 'cpu' : build.backend} model=${id} file=${model.file} card=${card?.name ?? 'unknown'} driver=${card?.driverVersion ?? 'unknown'} AMD switch=${coopmatOff ? 'on' : 'off'}`);
    let deviceLost = false;
    let exited = false;
    let healthy = false;
    const ended = (code, signal) => {
      if (exited) return;
      exited = true;
      log?.line?.(`Engine ended: engine=${role} code=${code ?? 'none'} signal=${signal ?? 'none'} duration=${now() - startedAt}ms deviceLost=${deviceLost}`);
      runningImages.delete(mine);
      forget(mine.pid);
      if (child !== mine) return;
      child = null;
      if (cuda && !healthy) return;
      for (const [streamId, stream] of streams) { stream.abort(); undump(streamId); onStream({ id: streamId, type: 'error', message: 'The recognition engine stopped.' }); }
      streams.clear();
      if (run.state !== 'stopped') setRun({ state: code === 0 ? 'stopped' : 'failed', tail: tail.trimEnd() });
    };
    for (const pipe of [mine.stdout, mine.stderr]) {
      pipe?.setEncoding?.('utf8');
      let suffix = '';
      pipe?.on('data', (chunk) => {
        note(chunk);
        if (child !== mine || deviceLost) return;
        const text = suffix + chunk;
        suffix = text.slice(-64);
        if (!/\b(?:ErrorDeviceLost|VK_ERROR_DEVICE_LOST|Device lost detected)\b/i.test(text)) return;
        deviceLost = true;
        turn += 1;
        void halt(tail.trimEnd());
      });
    }
    mine.stdout?.on('error', () => {});
    mine.stderr?.on('error', () => {});
    mine.on('error', (error) => { note(error.message); ended(1); });
    mine.on('exit', ended);
    // Loading and warming give way to whatever else is going on; hearing does not. On Windows only: elsewhere a
    // process that has stepped back may not step forward again unless it is the system's own, and would hear at a
    // disadvantage for good.
    const yields = platform === 'win32' && Boolean(mine.pid);
    if (yields) setPriority(mine.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);

    const deadline = now() + readyTimeoutMs;
    for (;;) {
      if (myTurn !== turn) return status();
      if (exited) return cuda ? fallBack() : status();
      const answer = await get(port, '/health');
      if (myTurn !== turn) return status();
      if (exited) return cuda ? fallBack() : status();
      if (answer?.status === 200) { healthy = true; break; }
      if (now() > deadline) {
        note('The engine did not answer in time.');
        void halt(tail.trimEnd());
        return status();
      }
      await sleep(READY_POLL_MS);
    }
    setRun({ state: 'warming' });
    // One short piece of work through the model: what makes the first real sentence as quick as the rest.
    const warmed = await Promise.resolve(runtime.warm({ port, id, model, key, live, window, post, say, timeoutMs: warmTimeoutMs })).catch(() => false);
    if (child !== mine) return status();
    if (yields) setPriority(mine.pid, os.constants.priority.PRIORITY_NORMAL);
    // A warm-up that did not come back is not a reason to refuse: the first sentence will be the slow one.
    if (!warmed) note('The warm-up did not finish.');
    return setRun({ state: 'ready' });
  }

  async function stop() {
    turn += 1;
    starting = null;
    await halt();
    return status();
  }

  /** A live recognition opened for the page: its id, or null while the runtime is not ready — or is up with another model than the one asked for. */
  const dumps = new Map();
  function openStream({ language, sampleRate, model: asked, hints = [] } = {}) {
    if (run.state !== 'ready' || !run.model) return null;
    if (typeof asked === 'string' && asked && asked !== run.model) return null;
    const id = nextStream++;
    const rate = Number.isInteger(sampleRate) && sampleRate >= 8000 && sampleRate <= 48000 ? sampleRate : 16000;
    const model = MODELS_[run.model];
    // A model that reads a stretch at once is given it as it grows; one told the language by its code, or by a
    // locale, is told that.
    const windowed = model?.mode === 'offline';
    const said = model?.languageAs === 'code' ? languageCode(language) : model?.languageAs === 'locale' ? languageLocale(language) : languageName(language);
    // Fork: Qwen3-ASR takes words to expect as its context, and writes them: 1 of 10 rare names right without, 7 with
    // three hundred words told, and nothing invented with forty (measured 2026-10-31).
    const context = model?.takesContext && hints.length > 0 ? `${CONTEXT_LEAD}${hints.join('、')}` : undefined;
    // Told none, a model that says what it heard is asked where it says so.
    const target = { port: run.port, model: run.model, sampleRate: rate, language: said, ...(context ? { context } : {}), ...(!said && model?.saysLanguage ? { pathname: DETAILS_PATH } : {}) };
    // What it wrote is put right before anything sees it: its spaces taken out where it puts them, the context it
    // said back for want of a voice dropped.
    const echo = context ? echoOf(hints) : null;
    const tidy = echo && model?.unspaced ? (text) => echo(unspaced(text)) : echo ?? (model?.unspaced ? unspaced : null);
    const checked = context ? { read: hintChecked(readWhole, hints) } : {};
    const stream = (windowed ? window : live)(windowed ? { ...target, note, ...checked, ...(tidy ? { tidy } : {}) } : target, (event) => {
      if (event.type !== 'delta' && event.type !== 'partial') streams.delete(id);
      onStream({ id, ...event });
    });
    streams.set(id, stream);
    if (dumpDir) {
      try {
        files.mkdirSync(dumpDir, { recursive: true });
        dumps.set(id, files.createWriteStream(path.join(dumpDir, `stream-${String(id).padStart(4, '0')}-${rate}.pcm`)));
      } catch { /* a convenience */ }
    }
    return id;
  }
  function writeStream(id, pcm) {
    const stream = streams.get(id);
    if (!stream || !pcm) return false;
    const bytes = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm.buffer ?? pcm, pcm.byteOffset ?? 0, pcm.byteLength);
    stream.write(bytes);
    dumps.get(id)?.write(bytes);
    return true;
  }
  const undump = (id) => { dumps.get(id)?.end(); dumps.delete(id); };
  function endStream(id) { streams.get(id)?.end(); undump(id); return true; }
  function abortStream(id) { streams.get(id)?.abort(); streams.delete(id); undump(id); return true; }

  /**
   * Fork: a sentence spoken by a voice runtime, for the page: its sound to `onPcm` as it is made. Resolves `{ ok }`
   * when it is over, `{ error }` with why not: the runtime is not up with this model, it refused, or it was stopped
   * (`stopSpeaking`, by the id the page gave). Never rejects.
   *
   * One sentence at a time, in the order they were asked: this computer's own run and the devices it lends its voice
   * to (`lan:reply-voice` in main.js) ask the one model, which makes two sentences no faster for making them at once.
   */
  const speaking = new Map();
  let speakTurn = Promise.resolve();
  async function speak({ id, model: asked, text, voice, language, reference } = {}, onPcm = () => {}) {
    const up = () => run.state === 'ready' && run.model && !(typeof asked === 'string' && asked && asked !== run.model);
    if (!up()) return { error: 'The voice engine is not up with this model.' };
    const input = typeof text === 'string' ? text.trim().slice(0, 2000) : '';
    if (!input) return { error: 'There is nothing to say.' };
    // Stopped while it waits its turn, it is never asked.
    const mine = { stopped: false, abort() { this.stopped = true; } };
    speaking.set(id, mine);
    const before = speakTurn;
    let done = () => {};
    speakTurn = new Promise((resolve) => { done = resolve; });
    try {
      await before;
      if (mine.stopped) return { error: 'The voice was stopped.' };
      // The engine may have been stopped, or started with another model, while this one waited.
      if (!up()) return { error: 'The voice engine is not up with this model.' };
      const model = MODELS_[run.model];
      // A cloning model speaks from a recording, or not at all.
      if (model.speech?.clone && !reference?.path) return { error: 'This voice model has no recording to speak from.' };
      const named = typeof voice === 'string' && /^[\w.()+-]{1,80}$/.test(voice) ? voice : model.voice;
      const request = speechRequest(model, named, language, input, reference);
      const one = say({ port: run.port, model: run.model, input, ...request, sampleRate: model.sampleRate }, onPcm);
      mine.abort = () => one.abort();
      await one.done;
      return { ok: true };
    } catch (error) {
      return { error: String(error?.message ?? error).slice(0, 300) };
    } finally {
      if (speaking.get(id) === mine) speaking.delete(id);
      done();
    }
  }
  function stopSpeaking(id) { speaking.get(id)?.abort(); return true; }

  // Fork: the runtime of a new version fetched for the models an earlier one left (`updateRuntime`), when asked to.
  if (autoUpdate) setTimeout(() => { void updateRuntime(); }, 0);
  /** The process running a model now, for what it holds on the graphics card (the diagnostic log). */
  const pid = () => child?.pid ?? null;
  return { status, download, cancel, remove, start, stop, openStream, writeStream, endStream, abortStream, updateRuntime, speak, stopSpeaking, pid };
}

module.exports = {
  audioBuildChoice,
  createNativeEngine, openLive, openWindow, readWhole, wavOf, loopAt, unloop, unspaced, echoOf, endless, hintChecked,
  tidied, CONTEXT_LEAD, joinHalves, imageOfPid, quietMiddle, languageName, languageCode, languageLocale, modelHears,
  translatorFits, systemTar, untar, ENGINE, MODELS, LLAMA, TRANSLATORS, COACHES, VOICES, AUDIO_RUNTIME, LLAMA_RUNTIME,
  VOICE_RUNTIME, speakLive, speechRequest, speaksFromWords, wavSound, LOOPBACK,
};
