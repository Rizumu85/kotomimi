import CryptoKit
import Foundation
import os

/// The text models: the desktop app's own translation and feedback models — the same files, by the same checksums,
/// under the desktop's own names for them (`id`), which is what a computer asks for them by (`TEXT_MODELS` in the
/// Android app's Models.kt, `TRANSLATORS` and `COACHES` in electron/native-engine.js).
nonisolated struct TextModel: Identifiable, Sendable, Equatable {
    /// `hear`: a recognition model of the desktop's engine, audio.cpp (`HearingEngine`), kept and fetched as the text
    /// models are; lent beside the device's own recognition. `voice`: a voice model of the same engine (`VoiceEngine`).
    enum Kind: String, Sendable { case translate, coach, hear, voice }
    let id: String
    let name: String
    let kind: Kind
    let file: String
    let bytes: Int64
    let sha256: String
    /// Hugging Face repository and revision, and the same file's repository on ModelScope where it has one.
    let repository: String
    let revision: String
    let modelScope: String?
    /// What its engine keeps for itself once loaded, in megabytes, roughly: what is held against the memory free.
    let holdsMb: Int
    /// Where the file lies in its repository, where not at the top.
    var remote: String? = nil
    /// A recognition model's: its audio.cpp family, the languages it hears (the app's codes), and how it is told one.
    var family: String? = nil
    var languages: [String] = []
    var languageAs: LanguageAs = .code
    /// A recognition model's: whether it tells the language itself where it is told none.
    var detects = false
    /// A recognition model's: what its every request is told besides (audio.cpp's request options).
    var options: [String: String] = [:]
    /// A recognition model's: it puts spaces where Japanese and Chinese have none, which are taken out (`HearingEngine.unspaced`).
    var unspaced = false
    /// A voice model's: the rate it speaks at; its voices (a name of the desktop's → the packaged voice, or the words
    /// that describe it to Irodori) and the one where none is named; whether it speaks in a recording's voice
    /// instead; what its session is opened with.
    var rate = 0
    var voices: [String: String] = [:]
    var voice: String? = nil
    var clones = false
    var sessionOptions: [String: String] = [:]

    enum LanguageAs: Sendable { case code, name }

    /// Where it can be had, best first for where this device is: in mainland China (by its time zone) ModelScope
    /// and the mirror before Hugging Face, which is not reached there without a proxy; elsewhere Hugging Face first.
    var sources: [URL] {
        let huggingFace = URL(string: "https://huggingface.co/\(repository)/resolve/\(revision)/\(remote ?? file)")!
        let mirror = URL(string: "https://hf-mirror.com/\(repository)/resolve/\(revision)/\(remote ?? file)")!
        let scope = modelScope.map { URL(string: "https://modelscope.cn/models/\($0)/resolve/master/\(remote ?? file)")! }
        let china = ["Asia/Shanghai", "Asia/Chongqing", "Asia/Harbin", "Asia/Urumqi", "Asia/Kashgar"].contains(TimeZone.current.identifier)
        return china ? [scope, mirror, huggingFace].compactMap { $0 } : [huggingFace, scope, mirror].compactMap { $0 }
    }

    static let all: [TextModel] = [
        // Hunyuan MT 3: level with Index-Translate on the desktop's measurement (2026-12-02), in 102 languages; its
        // memory is MT 2's scaled by the file.
        TextModel(id: "hy-mt3-1.8b", name: "Hunyuan MT 3 1.8B", kind: .translate, file: "Hy-MT3-1.8B-Q4_K_M.gguf", bytes: 1_348_432_160,
                  sha256: "bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942",
                  repository: "tencent/Hy-MT3-1.8B-GGUF", revision: "02969629feae5b30a9c084179517a5de188f8862", modelScope: "Tencent-Hunyuan/Hy-MT3-1.8B-GGUF", holdsMb: 1650),
        TextModel(id: "hy-mt2-1.8b", name: "Hunyuan MT 2 1.8B", kind: .translate, file: "Hy-MT2-1.8B-Q4_K_M.gguf", bytes: 1_133_080_448,
                  sha256: "dc5f44fcf1fa496ee7ad725982c0c8c553a4de00259b53af84c4b89fb0c06699",
                  repository: "tencent/Hy-MT2-1.8B-GGUF", revision: "a0c709d9fac510f2c807aa3af52872340dc37a4a", modelScope: "Tencent-Hunyuan/Hy-MT2-1.8B-GGUF", holdsMb: 1400),
        // Hunyuan MT 2 tuned to translate a sentence while it is still said (febilly): the desktop asks it for its live
        // drafts (`reviseRequest`). Chinese, English and Japanese; on Hugging Face only.
        TextModel(id: "hy-mt2-streamrevise-v4", name: "Hunyuan MT 2 StreamRevise", kind: .translate, file: "Hy-MT2-1.8B-StreamRevise-v4-Q4_K_M.gguf", bytes: 1_069_288_640,
                  sha256: "3bc3d83a15e9770338eee58183571f10b6af0adcef1bb65544feae4056266620",
                  repository: "febilly/Hy-MT2-1.8B-StreamRevise-v4-GGUF", revision: "e831109ad7153a2476d298f2cb14ab930b5e9b4f", modelScope: nil, holdsMb: 1400),
        TextModel(id: "index-translate-2b", name: "Index-Translate 2B", kind: .translate, file: "Index-Translate-2B.Q4_K_M.gguf", bytes: 1_312_164_352,
                  sha256: "044b313d29342bd3b2c77cbb64023ca0d209bd9b3247763f9d162767ef2d746a",
                  repository: "IndexTeam/Index-Translate-2B-GGUF", revision: "449c9e6457b3632d328c6cbb78ae8e8e0c8059a5", modelScope: "IndexTeam/Index-Translate-2B-GGUF", holdsMb: 1600),
        // PLaMo 3 Translate (Preferred Networks), free for non-commercial use only: the 2B reads the most natural of the
        // desktop's translators, the 0.8B is the lightest. llama.cpp b12182 or later reads its tokenizer; it is told the
        // languages by its template's options (`source_lang`, `target_lang` in `chat_template_kwargs`).
        TextModel(id: "plamo-3-translate-2b", name: "PLaMo 3 Translate 2B", kind: .translate, file: "plamo-3-translate-2b-Q4_K_M.gguf", bytes: 1_807_201_888,
                  sha256: "ac60fbb2e392349a6d3b53c7903655005377cf543703ad3869b31ab5d96a7ffb",
                  repository: "pfnet/plamo-3-translate-2b-GGUF", revision: "4e4500666915b3a2cc0d667b64d9745c0821b63c", modelScope: "pfnet/plamo-3-translate-2b-GGUF", holdsMb: 2200),
        TextModel(id: "plamo-3-translate-0.8b", name: "PLaMo 3 Translate 0.8B", kind: .translate, file: "plamo-3-translate-0.8b-Q4_K_M.gguf", bytes: 573_125_696,
                  sha256: "ff10c4aed0c478af8be61fe4d22fb463c0f639acfc168012062efba35ccbdd48",
                  repository: "pfnet/plamo-3-translate-0.8b-GGUF", revision: "e11a613b483edceab3450941f18cc79307fc93e9", modelScope: "pfnet/plamo-3-translate-0.8b-GGUF", holdsMb: 800),
        TextModel(id: "gemma-4-e2b", name: "Gemma 4 E2B", kind: .coach, file: "gemma-4-E2B-it-Q4_K_M.gguf", bytes: 3_106_738_272,
                  sha256: "740185b21d22ceb83a11c3aa62ad5842ef32c70f6096d756bbee85a1e4ec34b8",
                  repository: "unsloth/gemma-4-E2B-it-GGUF", revision: "0314792d7f1f7e229411f620751375812bb9faf2", modelScope: "unsloth/gemma-4-E2B-it-GGUF", holdsMb: 3400),
        // The desktop's own recognition models (MODELS in electron/native-engine.js), by the same files and ids. Not
        // asked of ModelScope: its copies of the Qwen3 files are newer files than these (seen 2026-10-26 by the
        // Android app), and R2T2 has none there.
        // Cohere Transcribe 2, first as on the desktop: the most right of them on its 59 stretches of Japanese talk
        // (the 2B 13.0 % of the kana wrong, Nano 15.6 %, Qwen3-ASR 1.7B 16.9 %; 2026-12-13). Fourteen languages; told
        // none it writes the language but does not say which. ModelScope keeps the same files.
        TextModel(id: "cohere-transcribe-2-q8", name: "Cohere Transcribe 2", kind: .hear, file: "cohere-transcribe-2.0-q8_0.gguf", bytes: 2_365_879_904,
                  sha256: "a06f3d11426cc7bc380d056bb97f6e66dc6d34a0a0bbbca5b0426612ca5c03c4",
                  repository: "audio-cpp/audio.cpp-gguf", revision: "d10b30545a7488e023baf7e34833c26a431734d7", modelScope: "audio-cpp/audio.cpp-gguf", holdsMb: 2800,
                  remote: "Cohere-Transcribe-2-GGUF/cohere-transcribe-2.0-q8_0.gguf", family: "cohere_asr2", languages: TextModel.cohereLanguages, detects: true),
        TextModel(id: "cohere-transcribe-2-nano-q8", name: "Cohere Transcribe 2 Nano", kind: .hear, file: "cohere-transcribe-2.0-nano-q8_0.gguf", bytes: 544_394_400,
                  sha256: "c2df7d2113cb12d230e04153ffc3610284f69d5eeb7b7f9735492ce5ef039fbe",
                  repository: "audio-cpp/audio.cpp-gguf", revision: "d10b30545a7488e023baf7e34833c26a431734d7", modelScope: "audio-cpp/audio.cpp-gguf", holdsMb: 1000,
                  remote: "Cohere-Transcribe-2-GGUF/cohere-transcribe-2.0-nano-q8_0.gguf", family: "cohere_asr2", languages: TextModel.cohereLanguages, detects: true),
        TextModel(id: "qwen3-asr-1.7b-q8", name: "Qwen3-ASR 1.7B", kind: .hear, file: "qwen3-asr-1.7b-q8_0.gguf", bytes: 2_473_010_048,
                  sha256: "da4fc2ac7f24dee784d1684eb1f35836cdbf559519452ae11777670734c0a4f8",
                  repository: "audio-cpp/audio.cpp-gguf", revision: "e36610ac69b5262e914a52635324050bee8f1ad2", modelScope: nil, holdsMb: 3000,
                  remote: "Qwen3-ASR-1.7B-GGUF/qwen3-asr-1.7b-q8_0.gguf", family: "qwen3_asr", languages: TextModel.qwenLanguages, detects: true),
        TextModel(id: "qwen3-asr-0.6b-q8", name: "Qwen3-ASR 0.6B", kind: .hear, file: "qwen3-asr-0.6b-q8_0.gguf", bytes: 1_151_272_416,
                  sha256: "6c44ec2fb4cee513892d7863c1fcc3ea6b699ffa4d899b0ef4ab19956d9544f7",
                  repository: "audio-cpp/audio.cpp-gguf", revision: "e36610ac69b5262e914a52635324050bee8f1ad2", modelScope: nil, holdsMb: 1500,
                  remote: "Qwen3-ASR-0.6B-GGUF/qwen3-asr-0.6b-q8_0.gguf", family: "qwen3_asr", languages: TextModel.qwenLanguages, detects: true),
        // SenseVoice-Small, the desktop's and the Android app's `sensevoice-small-q8`: a quarter of a gigabyte, read in
        // one pass, five languages and no other. Its makers publish it on Hugging Face alone (ModelScope's file of
        // that name is another one). Left to itself the engine first cuts a recording at its pauses, with a model the
        // app does not carry: it is read whole.
        TextModel(id: "sensevoice-small-q8", name: "SenseVoice-Small", kind: .hear, file: "sensevoice-small-q8-audiocpp-v1.gguf", bytes: 254_211_200,
                  sha256: "4dedf169f625437fb336f2959674f399819729a765e184128c0e25a6e16ff0ec",
                  repository: "FunAudioLLM/SenseVoiceSmall-GGUF-audiocpp", revision: "5c3fcfe748a8714216bc135476d5863084fddb72", modelScope: nil, holdsMb: 400,
                  family: "sense_asr", languages: ["zh", "yue", "en", "ja", "ko"], detects: true, options: ["audio_chunk_mode": "none"], unspaced: true),
        // Read a stretch at once: on an M2 it reads one five times as fast as it is spoken, where its own streaming,
        // the desktop's way, falls behind (measured on the Mac, 2026-11-05).
        TextModel(id: "r2t2-q8", name: "Confucius4 R2T2", kind: .hear, file: "r2t2-q8_0.gguf", bytes: 2_477_512_064,
                  sha256: "19f5ccd624484bcb5d44301437de41560b0ecc40c430e8850dfeefefbe82ccf5",
                  repository: "davidxifeng/Confucius4-R2T2-gguf", revision: "a8e6b385d7df7eae9519363e07034a209004797a", modelScope: nil, holdsMb: 3000,
                  family: "confucius4_r2t2", languages: ["ja", "zh", "en", "ko", "fr", "de", "it", "pt", "ru", "es", "ar"], languageAs: .name),
        // The desktop's voices (VOICES in electron/native-engine.js), by the same files and ids. Qwen3-TTS CustomVoice
        // speaks in its packaged voices; Irodori in one described with each sentence; the two Base models in the voice
        // of a recording the computer hands over (`LentVoices`).
        TextModel(id: "qwen3-tts-1.7b-customvoice-q8", name: "Qwen3-TTS 1.7B", kind: .voice, file: "qwen3-tts-12hz-1.7b-customvoice-q8_0.gguf", bytes: 2_817_055_200,
                  sha256: "c8ac3f94b6e73f137c0e7ecc9270bc8faec7a476ff799b87e48844d1d0987ac3",
                  repository: "audio-cpp/audio.cpp-gguf", revision: "7a103b33f04120535bdfe97b5f65b79d3c90d708", modelScope: "audio-cpp/audio.cpp-gguf", holdsMb: 3400,
                  remote: "Qwen3-TTS-12Hz-1.7B-CustomVoice-GGUF/qwen3-tts-12hz-1.7b-customvoice-q8_0.gguf", family: "qwen3_tts", languages: TextModel.ttsLanguages,
                  rate: 24000, voices: Dictionary(uniqueKeysWithValues: ["vivian", "serena", "uncle_fu", "ryan", "aiden", "ono_anna", "sohee"].map { ($0, $0) }), voice: "vivian"),
        TextModel(id: "qwen3-tts-0.6b-customvoice-q8", name: "Qwen3-TTS 0.6B", kind: .voice, file: "qwen3-tts-12hz-0.6b-customvoice-q8_0.gguf", bytes: 1_710_439_392,
                  sha256: "7ab6102b0192cc140473334ff69eaabb862b78e3472ee824419092f21859416d",
                  repository: "estebanstifli/audio.cpp-gguf", revision: "ebba44113306dc996012876fda7ea0f0bd21b8f0", modelScope: nil, holdsMb: 2300,
                  remote: "Qwen3-TTS-12Hz-0.6B-CustomVoice-GGUF/qwen3-tts-12hz-0.6b-customvoice-q8_0.gguf", family: "qwen3_tts", languages: TextModel.ttsLanguages,
                  rate: 24000, voices: Dictionary(uniqueKeysWithValues: ["vivian", "serena", "uncle_fu", "ryan", "aiden", "ono_anna", "sohee"].map { ($0, $0) }), voice: "vivian"),
        TextModel(id: "irodori-tts-v4.1-small-mf-q8", name: "Irodori-TTS v4.1", kind: .voice, file: "irodori-tts-v4.1-small-mf-q8_0.gguf", bytes: 1_368_276_320,
                  sha256: "a450c277a29b771bde3ceb21fd753bfb9a61c93aef952e0a3b20ad8d3facbbcd",
                  repository: "audio-cpp/audio.cpp-gguf", revision: "7a103b33f04120535bdfe97b5f65b79d3c90d708", modelScope: "audio-cpp/audio.cpp-gguf", holdsMb: 2100,
                  remote: "Irodori-TTS-v4-Small-GGUF/irodori-tts-v4.1-small-mf-q8_0.gguf", family: "irodori_tts", languages: ["ja"],
                  rate: 48000, voices: ["woman": "落ち着いた若い女性。やさしく自然に話している。", "man": "落ち着いた大人の男性。穏やかに自然に話している。"], voice: "woman"),
        TextModel(id: "qwen3-tts-1.7b-base-q8", name: "Qwen3-TTS 1.7B Base", kind: .voice, file: "qwen3-tts-12hz-1.7b-base-q8_0_v2.gguf", bytes: 2_695_186_240,
                  sha256: "92641a8022d521efd79a5db45e952589b3f2b781680f9abfcf26f075d37b86c6",
                  repository: "audio-cpp/audio.cpp-gguf", revision: "047ec541cc3f7e50c583acd56e0177ae286c4078", modelScope: "audio-cpp/audio.cpp-gguf", holdsMb: 3400,
                  remote: "Qwen3-TTS-12Hz-1.7B-Base-GGUF/qwen3-tts-12hz-1.7b-base-q8_0_v2.gguf", family: "qwen3_tts", languages: TextModel.ttsLanguages,
                  rate: 24000, clones: true, sessionOptions: ["qwen3_tts.voice_prompt_cache_slots": "8"]),
        TextModel(id: "qwen3-tts-0.6b-base-q8", name: "Qwen3-TTS 0.6B Base", kind: .voice, file: "qwen3-tts-12hz-0.6b-base-q8_0.gguf", bytes: 1_991_217_728,
                  sha256: "c7d0e6c9485a25ae1f6a4c0796f0023230a0051c44cbd2bd05d73770f2cce637",
                  repository: "audio-cpp/audio.cpp-gguf", revision: "047ec541cc3f7e50c583acd56e0177ae286c4078", modelScope: "audio-cpp/audio.cpp-gguf", holdsMb: 2600,
                  remote: "Qwen3-TTS-12Hz-0.6B-Base-GGUF/qwen3-tts-12hz-0.6b-base-q8_0.gguf", family: "qwen3_tts", languages: TextModel.ttsLanguages,
                  rate: 24000, clones: true, sessionOptions: ["qwen3_tts.voice_prompt_cache_slots": "8"]),
    ]

    static let ttsLanguages = ["zh", "en", "ja", "ko", "de", "fr", "ru", "pt", "es", "it"]

    static let cohereLanguages = ["ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh"]
    static let qwenLanguages = ["zh", "en", "yue", "ar", "de", "fr", "es", "pt", "id", "it", "ko", "ru", "th", "vi", "ja", "tr", "hi", "ms", "nl", "sv", "da", "fi", "pl", "cs", "fil", "fa", "el", "hu", "mk", "ro"]

    /// The names R2T2 is told a language by (`LANGUAGE_NAMES` in electron/native-engine.js).
    static let languageNames = ["ja": "Japanese", "zh": "Chinese", "en": "English", "ko": "Korean", "fr": "French", "de": "German", "it": "Italian",
                                "pt": "Portuguese", "ru": "Russian", "es": "Spanish", "ar": "Arabic"]
}

/// Where the text models are kept, which of them are here, and their downloads.
///
/// A download is the system's (`Downloader`, a background session): a model is a gigabyte or three, which takes
/// minutes, and an app's own download stops when the screen locks or the app leaves the front — on the first iPad,
/// every source of the first model timed out that way (the user, 2026-11-04). The system's goes on meanwhile, and
/// the app hears how it went when it is back.
@Observable
final class TextStore {
    enum State: Equatable { case missing, fetching(Double, String), checking, ready, failed(String) }

    private(set) var states: [String: State] = [:]
    let folder: URL
    private let downloader = Downloader.shared
    /// Per model, why each source it was asked of did not give it, for when none does.
    private var why: [String: [String]] = [:]
    /// What a source that broke off had given, to go on from: per model, the source and the system's resume data.
    private var resume: [String: (source: Int, data: Data)] = [:]
    /// Downloads the person stopped: their end is not a failure.
    private var stopped: Set<String> = []

    var downloading: Bool { states.values.contains { if case .fetching = $0 { true } else { $0 == .checking } } }

    init() {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        folder = support.appending(path: "models", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        // Kept off backups: they are downloads, and large.
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var marked = folder
        try? marked.setResourceValues(values)
        for model in TextModel.all {
            states[model.id] = FileManager.default.fileExists(atPath: path(model).path) ? .ready : .missing
            // What the app's own downloads left before the system's took over.
            try? FileManager.default.removeItem(at: path(model).appendingPathExtension("part"))
        }
        downloader.folder = folder
        downloader.onEvent = { [weak self] event in Task { @MainActor in self?.heard(event) } }
        // Downloads the system went on with while the app was not running.
        downloader.running { [weak self] going in
            Task { @MainActor in
                guard let self else { return }
                for (id, source) in going {
                    guard let model = TextModel.all.first(where: { $0.id == id }), self.states[id] != .ready else { continue }
                    self.states[id] = .fetching(0, model.sources[safe: source]?.host() ?? "")
                }
            }
        }
    }

    #if DEBUG
    func pretend() { states["hy-mt2-1.8b"] = .ready; states["gemma-4-e2b"] = .fetching(0.42, "modelscope.cn") }
    #endif

    func path(_ model: TextModel) -> URL { folder.appending(path: model.file) }
    func state(_ model: TextModel) -> State { states[model.id] ?? .missing }
    var ready: [TextModel] { TextModel.all.filter { states[$0.id] == .ready } }

    func delete(_ model: TextModel) {
        cancel(model)
        try? FileManager.default.removeItem(at: path(model))
        states[model.id] = .missing
    }

    func cancel(_ model: TextModel) {
        stopped.insert(model.id)
        resume[model.id] = nil
        downloader.cancel(model.id)
        states[model.id] = .missing
    }

    /// Fetches a model: from its first source, then the next where one does not give it, going on from what a
    /// source that broke off had given, and kept only if its SHA-256 is the one expected.
    func fetch(_ model: TextModel) {
        if case .fetching = state(model) { return }
        stopped.remove(model.id)
        why[model.id] = []
        let from = resume[model.id]
        start(model, source: from?.source ?? 0, resume: from?.data)
    }

    private func start(_ model: TextModel, source: Int, resume data: Data?) {
        guard let url = model.sources[safe: source] else { return }
        states[model.id] = .fetching(0, url.host() ?? "")
        downloader.start(id: model.id, source: source, url: url, resume: data)
    }

    private func heard(_ event: Downloader.Event) {
        guard let model = TextModel.all.first(where: { $0.id == event.id }) else { return }
        let host = model.sources[safe: event.source]?.host() ?? ""
        switch event.kind {
        case .progress(let written, let total):
            guard !stopped.contains(model.id) else { return }
            states[model.id] = .fetching(Double(written) / Double(total > 0 ? total : model.bytes), host)
        case .finished(let file):
            resume[model.id] = nil
            states[model.id] = .checking
            Task {
                let sum = try? await Fetch.sha256(of: file)
                if sum == model.sha256 {
                    try? FileManager.default.removeItem(at: path(model))
                    do {
                        try FileManager.default.moveItem(at: file, to: path(model))
                        states[model.id] = .ready
                    } catch {
                        states[model.id] = .failed("存不下：\(error.localizedDescription)")
                    }
                } else {
                    try? FileManager.default.removeItem(at: file)
                    tryNext(model, after: event.source, because: "\(host)：下载的文件不对，已删除")
                }
            }
        case .failed(let reason, let data):
            if stopped.contains(model.id) { return }
            if let data { resume[model.id] = (event.source, data) }
            tryNext(model, after: event.source, because: "\(host)：\(reason)")
        }
    }

    private func tryNext(_ model: TextModel, after source: Int, because reason: String) {
        why[model.id, default: []].append(reason)
        if source + 1 < model.sources.count {
            start(model, source: source + 1, resume: nil)
        } else {
            states[model.id] = .failed((why[model.id] ?? [reason]).joined(separator: "\n"))
        }
    }
}

/// The system's downloads, in a background session: they go on while the app is suspended, the screen locked, or
/// the app not running at all. A finished file is moved out of the system's hands at once, beside the models.
nonisolated final class Downloader: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    static let shared = Downloader()

    struct Event: Sendable {
        enum Kind: Sendable { case progress(Int64, Int64), finished(URL), failed(String, Data?) }
        let id: String
        let source: Int
        let kind: Kind
    }

    /// Set once, before the first download.
    var onEvent: @Sendable (Event) -> Void = { _ in }
    var folder: URL?
    private var told: [Int: Date] = [:]
    private let lock = NSLock()

    private var session: URLSession!

    private override init() {
        super.init()
        let configuration = URLSessionConfiguration.background(withIdentifier: "io.github.rizumu85.kotomimi.node.models")
        configuration.isDiscretionary = false
        configuration.sessionSendsLaunchEvents = true
        configuration.timeoutIntervalForRequest = 60
        session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
    }

    func start(id: String, source: Int, url: URL, resume: Data?) {
        cancel(id)
        let task = resume.map { session.downloadTask(withResumeData: $0) } ?? session.downloadTask(with: url)
        task.taskDescription = "\(id)|\(source)"
        task.resume()
    }

    func cancel(_ id: String) {
        session.getAllTasks { tasks in
            for task in tasks where task.taskDescription?.hasPrefix("\(id)|") == true { task.cancel() }
        }
    }

    /// The downloads under way: each model's id and source.
    func running(_ then: @escaping @Sendable ([(String, Int)]) -> Void) {
        session.getAllTasks { tasks in
            then(tasks.filter { $0.state == .running }.compactMap { Downloader.named($0) })
        }
    }

    private static func named(_ task: URLSessionTask) -> (String, Int)? {
        guard let parts = task.taskDescription?.split(separator: "|"), parts.count == 2, let source = Int(parts[1]) else { return nil }
        return (String(parts[0]), source)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard let (id, source) = Downloader.named(downloadTask) else { return }
        // A few times a second is all the screen needs.
        let now = Date()
        let due = lock.withLock { () -> Bool in
            if let last = told[downloadTask.taskIdentifier], now.timeIntervalSince(last) < 0.3 { return false }
            told[downloadTask.taskIdentifier] = now
            return true
        }
        if due { onEvent(Event(id: id, source: source, kind: .progress(totalBytesWritten, totalBytesExpectedToWrite))) }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard let (id, source) = Downloader.named(downloadTask), let folder else { return }
        if let http = downloadTask.response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            onEvent(Event(id: id, source: source, kind: .failed("HTTP \(http.statusCode)", nil)))
            return
        }
        // The system deletes the file once this returns: it is moved now.
        let kept = folder.appending(path: "\(id).downloaded")
        try? FileManager.default.removeItem(at: kept)
        do {
            try FileManager.default.moveItem(at: location, to: kept)
            onEvent(Event(id: id, source: source, kind: .finished(kept)))
        } catch {
            onEvent(Event(id: id, source: source, kind: .failed(error.localizedDescription, nil)))
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        lock.withLock { _ = told.removeValue(forKey: task.taskIdentifier) }
        guard let error, let (id, source) = Downloader.named(task) else { return }
        let ns = error as NSError
        if ns.code == NSURLErrorCancelled && ns.userInfo[NSURLSessionDownloadTaskResumeData] == nil { return }
        onEvent(Event(id: id, source: source, kind: .failed(error.localizedDescription, ns.userInfo[NSURLSessionDownloadTaskResumeData] as? Data)))
    }
}

nonisolated extension Array {
    subscript(safe index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}

nonisolated enum Fetch {
    @concurrent static func sha256(of file: URL) async throws -> String {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var hash = SHA256()
        while let chunk = try handle.read(upToCount: 8 << 20), !chunk.isEmpty { hash.update(data: chunk) }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }
}

/// The text models' engine: llama.cpp in this process (TextShim). A model is loaded when it is first asked for and
/// stays, unless the memory free is too little for the next one, when the one asked longest ago goes first. One
/// answer at a time, on a thread of its own: an answer holds its thread for a second or more, which neither the main
/// actor nor the shared pool should give.
nonisolated final class TextEngine: @unchecked Sendable {
    /// The room a model is given: the longest request the desktop sends (the feedback model's instructions, under
    /// six kilobytes) and its answer.
    static let context: Int32 = 4096
    /// What is to be over once a model is loaded beside others, for the recognizer and the rest of the app.
    static let reserveMb = 800

    private let queue = DispatchQueue(label: "text-engine", qos: .userInitiated)
    /// Only touched on `queue`.
    private var loaded: [String: (model: OpaquePointer, usedAt: Date)] = [:]
    private let cancel = UnsafeMutablePointer<Int32>.allocate(capacity: 1)
    private let names = OSAllocatedUnfairLock(initialState: Set<String>())

    /// Whether llama.cpp's backends are up: brought up with the first model, since bringing up Metal compiles its
    /// kernels, which nothing should wait for before a text model is asked for. Only touched on `queue`.
    private var started = false

    init() { cancel.initialize(to: 0) }

    /// The models that are loaded now.
    var up: Set<String> { names.withLock { $0 } }

    struct Answer: Sendable {
        let text: String
        let finish: String
        let read: Int
        let written: Int
        let tookMs: Double
    }

    struct Asked: Sendable {
        var messages: [(role: String, content: String)]
        var temperature: Float = 0.8
        var topP: Float = 0.95
        var topK: Int32 = 40
        var repeatPenalty: Float = 1
        var seed: UInt32 = 0xFFFF_FFFF
        var maxTokens: Int32 = 512
        var thinking: Int32 = -1
        var stops: [String] = []
        /// PLaMo 3 Translate's languages, for its template: codes such as `ja`, `zh-hans`; nil where not told.
        var sourceLang: String?
        var targetLang: String?
        /// The sentence the answer is to: one that loses its way is cut there (`runaway_at` in TextShim.cpp); nil: never cut so.
        var sentence: String?
    }

    func answer(_ model: TextModel, at path: URL, _ asked: Asked) async throws -> Answer {
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<Answer, Error>) in
            queue.async { [self] in
                do { done.resume(returning: try answerHere(model, at: path, asked)) } catch { done.resume(throwing: error) }
            }
        }
    }

    /// Lets every model go: when the system says memory is short.
    func release() {
        queue.async { [self] in
            for (_, entry) in loaded { kt_model_free(entry.model) }
            loaded.removeAll()
            names.withLock { $0.removeAll() }
        }
    }

    /// The same, done once this returns.
    func releaseNow() async {
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            queue.async { [self] in
                for (_, entry) in loaded { kt_model_free(entry.model) }
                loaded.removeAll()
                names.withLock { $0.removeAll() }
                done.resume()
            }
        }
    }

    private func answerHere(_ model: TextModel, at path: URL, _ asked: Asked) throws -> Answer {
        let engine = try loadedHere(model, at: path)
        let began = Date()
        cancel.pointee = 0
        var error = [CChar](repeating: 0, count: 512)
        var outcome = kt_outcome()
        let roles = asked.messages.map { strdup($0.role) }
        let contents = asked.messages.map { strdup($0.content) }
        let stops = asked.stops.map { UnsafePointer(strdup($0)) }
        let source: UnsafeMutablePointer<CChar>? = asked.sourceLang.flatMap { strdup($0) }
        let target: UnsafeMutablePointer<CChar>? = asked.targetLang.flatMap { strdup($0) }
        let sentence: UnsafeMutablePointer<CChar>? = asked.sentence.flatMap { strdup($0) }
        defer {
            roles.forEach { free($0) }; contents.forEach { free($0) }; stops.forEach { free(UnsafeMutablePointer(mutating: $0)) }
            free(source); free(target); free(sentence)
        }
        var messages = zip(roles, contents).map { kt_message(role: $0.0, content: $0.1) }
        let text: UnsafeMutablePointer<CChar>? = stops.withUnsafeBufferPointer { stopList in
            let settings = kt_settings(temperature: asked.temperature, top_p: asked.topP, top_k: asked.topK, repeat_penalty: asked.repeatPenalty,
                                       seed: asked.seed, max_tokens: asked.maxTokens, enable_thinking: asked.thinking,
                                       stops: stopList.baseAddress.map { UnsafePointer($0) }, stop_count: Int32(stopList.count),
                                       source_lang: source.map { UnsafePointer($0) }, target_lang: target.map { UnsafePointer($0) },
                                       sentence: sentence.map { UnsafePointer($0) })
            return messages.withUnsafeMutableBufferPointer { list in
                kt_answer(engine, list.baseAddress, Int32(list.count), settings, &outcome, cancel, &error, Int32(error.count))
            }
        }
        guard let text else { throw Refusal(String(cString: error)) }
        defer { kt_free(text) }
        return Answer(text: String(cString: text), finish: outcome.finish == 1 ? "length" : "stop",
                      read: Int(outcome.read_tokens), written: Int(outcome.written_tokens), tookMs: Date().timeIntervalSince(began) * 1000)
    }

    private func loadedHere(_ model: TextModel, at path: URL) throws -> OpaquePointer {
        if !started { kt_backend_init(); started = true }
        if let had = loaded[model.id] {
            loaded[model.id]?.usedAt = Date()
            return had.model
        }
        // Room: the model asked longest ago goes while what is free would not hold this one and a reserve.
        while !loaded.isEmpty, Int(os_proc_available_memory() / 1_048_576) - model.holdsMb < TextEngine.reserveMb,
              let oldest = loaded.min(by: { $0.value.usedAt < $1.value.usedAt }) {
            kt_model_free(oldest.value.model)
            let gone = oldest.key
            loaded[gone] = nil
            names.withLock { _ = $0.remove(gone) }
        }
        let free = Int(os_proc_available_memory() / 1_048_576)
        guard free >= model.holdsMb else {
            throw Refusal("This device has not the memory for \(model.name) now: it needs about \(model.holdsMb) MB, and \(free) MB can be had.")
        }
        var error = [CChar](repeating: 0, count: 512)
        guard let made = kt_model_load(path.path, TextEngine.context, &error, Int32(error.count)) else {
            throw Refusal("The engine did not start with \(model.name): \(String(cString: error)).")
        }
        loaded[model.id] = (made, Date())
        let id = model.id
        names.withLock { _ = $0.insert(id) }
        return made
    }
}
