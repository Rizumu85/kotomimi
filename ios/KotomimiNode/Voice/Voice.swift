import CryptoKit
import Foundation
import audiocpp
import os

/// The desktop's voice engine, audio.cpp v0.9.7 again (audiocpp.framework), with a model that speaks: a sentence in,
/// its sound out, as the desktop asks its own (`speechRequest` in electron/native-engine.js). A session of its own,
/// beside the recognizer's; one model at a time, one sentence at a time, on a thread of its own.
///
/// Qwen3-TTS speaks as it goes: its sound is handed on in pieces while it is made (the build's patch,
/// `audiocpp_stream_set_event_callback`). Irodori makes a sentence at once, as on the desktop.
nonisolated final class VoiceEngine: @unchecked Sendable {
    typealias Refusal = HearingEngine.Refusal

    /// A sentence to say. `language`: its base code (`ja`), or nil. `reference`: for a cloning model, the recording
    /// it speaks in, and its words where it speaks on from them.
    struct Asked: Sendable {
        var text: String
        var voice: String?
        var language: String?
        var reference: (file: URL, words: String?)?
    }

    private let queue = DispatchQueue(label: "voice-engine", qos: .userInitiated)
    /// Only touched on `queue`.
    private var registry: OpaquePointer?
    private var loaded: (id: String, model: OpaquePointer, session: OpaquePointer)?
    private let up = OSAllocatedUnfairLock<String?>(initialState: nil)

    /// The model loaded now, if any: read from any thread.
    var loadedId: String? { up.withLock { $0 } }

    /// Whether a model's sound comes as it is made.
    static func streams(_ model: TextModel) -> Bool { model.family == "qwen3_tts" }

    /// Says a sentence: its sound, 16-bit little-endian mono, handed to `onPiece` with its rate on the engine's
    /// thread, piece by piece as it is made (or whole, for a model that does not stream). Returns how much was handed
    /// on, in bytes, and the rate, once the sentence is over.
    func speak(_ model: TextModel, at path: URL, _ asked: Asked, onPiece: @escaping @Sendable (Data, Int) -> Void) async throws -> (bytes: Int, rate: Int) {
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<(bytes: Int, rate: Int), Error>) in
            queue.async { [self] in
                do { done.resume(returning: try speakHere(model, at: path, asked, onPiece)) } catch { done.resume(throwing: error) }
            }
        }
    }

    func release() {
        queue.async { [self] in freeHere() }
    }

    func releaseNow() async {
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            queue.async { [self] in
                freeHere()
                done.resume()
            }
        }
    }

    private func freeHere() {
        if let held = loaded {
            audiocpp_session_free(held.session)
            audiocpp_model_free(held.model)
        }
        loaded = nil
        up.withLock { $0 = nil }
    }

    private static func failure(_ what: String, _ status: audiocpp_status) -> Refusal {
        let detail = String(cString: audiocpp_last_error())
        return Refusal(description: "\(what): \(detail.isEmpty ? String(cString: audiocpp_status_string(status)) : detail)")
    }

    private func sessionHere(_ model: TextModel, at path: URL) throws -> OpaquePointer {
        if let held = loaded, held.id == model.id { return held.session }
        freeHere()
        if registry == nil {
            var made: OpaquePointer?
            let status = audiocpp_registry_create(nil, &made)
            guard status == AUDIOCPP_OK, let made else { throw VoiceEngine.failure("The engine did not start", status) }
            registry = made
        }
        // Nothing is known of it in the simulator, which says 0.
        let free = Int(os_proc_available_memory() / 1_048_576)
        guard free == 0 || free >= model.holdsMb else {
            throw Refusal(description: "This device has not the memory for \(model.name) now: it needs about \(model.holdsMb) MB, and \(free) MB can be had.")
        }
        var made: OpaquePointer?
        let status: audiocpp_status = model.family!.withCString { family in
            var config = audiocpp_model_config(family_hint: family, config_id: nil, weight_id: nil, model_spec_override: nil)
            return audiocpp_model_load(registry, path.path, &config, nil, &made)
        }
        guard status == AUDIOCPP_OK, let made else { throw VoiceEngine.failure("\(model.name) could not be loaded", status) }
        // As the recognizer: Metal on a device, the processor in the simulator.
        #if targetEnvironment(simulator)
        let backendName = "cpu"
        #else
        let backendName = "metal"
        #endif
        let options = audiocpp_options_create()
        defer { audiocpp_options_free(options) }
        for (name, value) in model.sessionOptions { _ = audiocpp_options_set(options, name, value) }
        var session: OpaquePointer?
        let opened: audiocpp_status = backendName.withCString { backend in
            var config = audiocpp_backend_config(backend: backend, device: 0, threads: 4)
            return audiocpp_session_create(made, "tts", VoiceEngine.streams(model) ? "streaming" : "offline", &config, options, &session)
        }
        guard opened == AUDIOCPP_OK, let session else {
            audiocpp_model_free(made)
            throw VoiceEngine.failure("\(model.name) could not be started", opened)
        }
        loaded = (model.id, made, session)
        up.withLock { $0 = model.id }
        return session
    }

    private func speakHere(_ model: TextModel, at path: URL, _ asked: Asked, _ onPiece: @escaping @Sendable (Data, Int) -> Void) throws -> (bytes: Int, rate: Int) {
        let session = try sessionHere(model, at: path)
        guard let request = audiocpp_request_create() else { throw Refusal(description: "The engine has no memory for the request.") }
        defer { audiocpp_request_free(request) }
        _ = audiocpp_request_set_text(request, asked.text, nil)
        func option(_ name: String, _ value: String) { _ = audiocpp_request_set_option(request, name, value) }
        if let language = asked.language { option("language", language) }
        if model.family == "qwen3_tts" { option("max_tokens", String(VoiceEngine.mostTokens(asked.text))) }
        if model.clones {
            // The recording it speaks in, read here rather than on the main thread: up to half a minute of it.
            guard let reference = asked.reference, let bytes = try? Data(contentsOf: reference.file), let wav = Wav(bytes) else {
                throw Refusal(description: "The recording to speak from is gone.")
            }
            let samples = wav.samples.map { Float($0) / 32768 }
            let given = samples.withUnsafeBufferPointer { audiocpp_request_set_voice_audio(request, $0.baseAddress, $0.count, Int32(wav.rate), 1) }
            guard given == AUDIOCPP_OK else { throw VoiceEngine.failure("The recording could not be handed over", given) }
            if let words = reference.words { option("reference_text", words) } else { option("x_vector_only_mode", "true") }
        } else if model.family == "irodori_tts" {
            // The voice described.
            option("instruct", model.voices[asked.voice ?? ""] ?? model.voices[model.voice!]!)
            option("no_ref", "true")
        } else {
            let voice = model.voices[asked.voice ?? ""] ?? model.voice!
            _ = audiocpp_request_set_voice_id(request, voice)
            option("voice_id", voice)
        }
        let pieces = Pieces(onPiece)
        var result: OpaquePointer?
        if VoiceEngine.streams(model) {
            let held = Unmanaged.passRetained(pieces)
            defer { held.release() }
            let hooked = audiocpp_stream_set_event_callback(session, { user, event in
                guard let user, let event, let result = audiocpp_event_as_result(event) else { return }
                Unmanaged<Pieces>.fromOpaque(user).takeUnretainedValue().take(result)
            }, held.toOpaque())
            guard hooked == AUDIOCPP_OK else { throw VoiceEngine.failure("\(model.name) could not be asked", hooked) }
            defer { _ = audiocpp_stream_set_event_callback(session, nil, nil) }
            let started = audiocpp_stream_start(session, request)
            guard started == AUDIOCPP_OK else {
                _ = audiocpp_stream_reset(session)
                throw VoiceEngine.failure("\(model.name) could not say it", started)
            }
            let finished = audiocpp_stream_finish(session, &result)
            guard finished == AUDIOCPP_OK else { throw VoiceEngine.failure("\(model.name) could not say it", finished) }
        } else {
            let ran = audiocpp_session_run(session, request, &result)
            guard ran == AUDIOCPP_OK else { throw VoiceEngine.failure("\(model.name) could not say it", ran) }
        }
        defer { if let result { audiocpp_result_free(result) } }
        // Nothing came while it was made: the sentence whole, from its result.
        if pieces.bytes == 0, let result { pieces.take(result) }
        guard pieces.bytes > 0 else { throw Refusal(description: "\(model.name) gave no sound.") }
        return (pieces.bytes, pieces.rate)
    }

    /// The sound of a sentence as it comes, handed on as 16-bit samples of its first channel. Only touched on the
    /// engine's thread.
    private final class Pieces {
        let onPiece: @Sendable (Data, Int) -> Void
        var bytes = 0
        var rate = 0

        init(_ onPiece: @escaping @Sendable (Data, Int) -> Void) { self.onPiece = onPiece }

        func take(_ result: OpaquePointer) {
            var samples: UnsafePointer<Float>?
            var frames = 0
            var rate: Int32 = 0
            var channels: Int32 = 0
            guard audiocpp_result_audio(result, &samples, &frames, &rate, &channels) == AUDIOCPP_OK, let samples, frames > 0, rate > 0 else { return }
            let step = Int(max(channels, 1))
            var pcm = Data(count: frames * 2)
            pcm.withUnsafeMutableBytes { raw in
                let out = raw.bindMemory(to: Int16.self)
                for i in 0..<frames {
                    let value = max(-1, min(1, samples[i * step]))
                    out[i] = Int16(value * 32767).littleEndian
                }
            }
            bytes += pcm.count
            self.rate = Int(rate)
            onPiece(pcm, Int(rate))
        }
    }

    /// How long a Qwen3-TTS sentence may go on (`max_tokens`), as the desktop bounds it: a recording with a laugh in it
    /// once ran a cloned sentence to ten minutes, and the 0.6B CustomVoice one English sentence to 34 s. About 12.5 codes a second, for four seconds and half a second a character
    /// of Chinese, Japanese or Korean (a third of that for a letter or figure of any other writing).
    static func mostTokens(_ text: String) -> Int {
        var cjk = 0
        var other = 0
        for character in text {
            let one = String(character)
            if one.wholeMatch(of: /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}ーｰ]/) != nil { cjk += 1 }
            else if one.wholeMatch(of: /[\p{L}\p{Nd}]/) != nil { other += 1 }
        }
        return Int(((4 + 0.5 * (Double(cjk) + Double(other) / 3)) * 12.5).rounded(.up))
    }
}

/// The recordings computers hand this device to speak from with a cloning voice model (`POST /v1/audio/voices`), as
/// a computer keeps them (electron/lent-voices.js): under the SHA-256 of their bytes, worked out here, in the caches
/// folder; the twelve most lately used, and none once sharing stops or the app starts again. They are the
/// borrower's own voice: never shown, never sent anywhere.
final class LentVoices {
    /// What a computer may hand over: the desktop's longest recording, and the base64 of it in a JSON body.
    static let wavMost = 9_204_608
    static let bodyMost = (wavMost + 2) / 3 * 4 + 64 * 1024
    static let wordsMost = 801
    private static let most = 12

    private let folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appending(path: "lent-voices", directoryHint: .isDirectory)
    /// id → its words and their language, the last used last.
    private var kept: [(id: String, words: String, language: String)] = []

    init() { clear() }

    /// Keeps a recording, already read as a WAV: its id. Handed over again, it is the same one, used now.
    func keep(_ bytes: Data, words: String, language: String) throws -> String {
        let id = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        // The system may empty the caches folder: one kept whose file is gone is written again.
        if let at = kept.firstIndex(where: { $0.id == id }), FileManager.default.fileExists(atPath: file(id).path) {
            kept.append(kept.remove(at: at))
            return id
        }
        kept.removeAll { $0.id == id }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try bytes.write(to: file(id))
        kept.append((id, words, language))
        while kept.count > LentVoices.most { try? FileManager.default.removeItem(at: file(kept.removeFirst().id)) }
        return id
    }

    /// A recording kept here, used now: where it is, its words and their language. Nil: never handed over, or gone.
    func get(_ id: String) -> (file: URL, words: String, language: String)? {
        guard let at = kept.firstIndex(where: { $0.id == id }) else { return nil }
        let one = kept.remove(at: at)
        guard FileManager.default.fileExists(atPath: file(id).path) else { return nil }
        kept.append(one)
        return (file(id), one.words, one.language)
    }

    func clear() {
        kept.removeAll()
        try? FileManager.default.removeItem(at: folder)
    }

    private func file(_ id: String) -> URL { folder.appending(path: "\(id).wav") }
}
