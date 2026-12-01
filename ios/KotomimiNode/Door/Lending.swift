import Foundation
import os
import UIKit

/// Sharing: the door, and what it answers. It answers what a Kotomimi on a computer asks of a phone — the Android
/// app's interface (`Share.kt`), unchanged, so that a published desktop finds this device in its "another device"
/// search and reads through it as it reads through a phone:
///
/// - `GET /v1/models` — in `data`, the one recognition model lent, with the device's name in `X-Kotomimi-Name`,
///   `X-Kotomimi-Node: engine`, and `X-Kotomimi-Form: tablet` on an iPad. The desktop takes every id in `data` for a
///   recognizer, so nothing else goes there; the text models are listed apart, in `text`.
/// - `POST /v1/audio/transcriptions` — one stretch of sound read whole: a form with a WAV recording and perhaps the
///   language. What goes back is `{"text": …}`.
///
/// The model's id is `apple-speech`. The desktop knows no model by it, and so tells the language by its code (`ja`),
/// and shows it as "Apple Speech". (Not `apple-speech:ja`: that is the desktop's name for the Mac's own recognizer
/// run on that computer.)
///
/// As a computer's door does, it turns away a request a web page made (one carrying an `Origin` that is not the
/// app's own) and one whose `Host` is a public name: the device is for the devices around it.
@Observable
final class Lending {
    enum Phase: Equatable { case off, starting, waiting, working, failed(String) }

    static let modelId = "apple-speech"
    /// The longest stretch read at once. A computer reading live sends a quarter of a minute at most.
    static let mostSeconds = 90.0
    /// Shorter than this is no sound: a click of a twentieth of a second has no word in it.
    static let leastSeconds = 0.05
    /// Whether it is working is told by whether anything was asked of it lately: as long as a pause in a talk, so
    /// that the status does not flip to standby between two sentences.
    private static let workingFor: TimeInterval = 30

    private(set) var phase: Phase = .off
    private(set) var address: String?
    /// The last computer that asked anything, and when.
    private(set) var seen: String?
    private(set) var seenAt: Date?
    /// What the last stretch was heard as, how long it was and how long it took, in which language.
    private(set) var lastText: String?
    private(set) var lastSeconds: Double = 0
    private(set) var lastTook: Double = 0
    private(set) var lastLanguage: String?
    private(set) var heardCount = 0

    enum Work: Equatable { case hear, translate, coach, voice }
    /// What the device did last, which the big widget shows: a stretch heard, a sentence translated, a line of
    /// feedback written, a sentence said.
    private(set) var focus: Work = .hear
    /// What the wallpaper is coloured by: the work done last, while lent.
    var mood: Mood {
        guard phase == .waiting || phase == .working else { return .idle }
        // A sentence said is a translation spoken: its colours.
        return switch focus { case .hear: .hear; case .translate, .voice: .translate; case .coach: .coach }
    }
    /// When a stretch was last asked to be heard.
    private(set) var heardAt = Date.distantPast

    /// A kind of text work's last answer: what it was asked about, what it wrote, into which language, how long it
    /// took; how many there were, and when the last was.
    struct TextWork: Equatable {
        var said: String?
        var answer: String?
        var into: String?
        var ms: Double = 0
        var count = 0
        /// When it was last asked for, answered or not.
        var at = Date.distantPast
        /// Why the last request was not answered, for the screen; nil where it was.
        var failed: String?
    }
    private(set) var translated = TextWork()
    private(set) var coached = TextWork()
    private(set) var voiced = TextWork()
    func work(_ kind: TextModel.Kind) -> TextWork {
        switch kind { case .translate: translated; case .coach: coached; default: voiced }
    }

    /// When sharing began: a tablet shows a big widget for each kind of work a computer asked for since, so a widget
    /// does not come and go with the pauses of a talk.
    private(set) var sharedSince = Date.distantFuture

    /// The kinds of work going on, in the widgets' order: what was done last, and what else was asked for since
    /// sharing began.
    func going() -> [Work] {
        guard phase == .waiting || phase == .working else { return [focus] }
        return [Work.hear, .translate, .coach, .voice].filter { work in
            work == focus || (work == .hear ? heardAt : work == .translate ? translated.at : work == .coach ? coached.at : voiced.at) >= sharedSince
        }
    }

    /// Whether the owner wants it lent: the door is opened again whenever the app comes back to the front.
    var wanted: Bool {
        get { UserDefaults.standard.bool(forKey: "share.wanted") }
        set { UserDefaults.standard.set(newValue, forKey: "share.wanted") }
    }

    let hearing: Hearing
    let text: TextStore
    let engine = TextEngine()
    /// The desktop's recognition models, where one is downloaded and lent (`lentModel`).
    let hearEngine = HearingEngine()
    /// The voice models (`POST /v1/audio/speech`), and the recordings handed over to speak in.
    let voiceEngine = VoiceEngine()
    private let lentVoices = LentVoices()
    /// Lets the voice model go once no computer has asked for a sentence for a while.
    private var voiceIdle: Task<Void, Never>?
    private static let voiceIdleFor: Duration = .seconds(600)
    private var door: Door?
    private var lastUse = Date.distantPast
    private var watch: Task<Void, Never>?
    /// The text requests in the door, waiting or being answered.
    private var asking = 0
    private static let mostAsking = 4

    init(hearing: Hearing, text: TextStore) {
        self.hearing = hearing
        self.text = text
    }

    /// The recognizer the owner chose to lend: the device's own (`apple-speech`) or a downloaded model's id.
    var chosenRecognizer: String = UserDefaults.standard.string(forKey: "hearing.lent") ?? Lending.modelId {
        didSet {
            UserDefaults.standard.set(chosenRecognizer, forKey: "hearing.lent")
            Task { await freeIdleRecognizer() }
        }
    }

    /// The downloaded recognition model lent, or nil where the device's own recognition is: the one chosen where it
    /// is here, else the device's own where it has a language, else the first model downloaded. A computer takes the
    /// first recognizer listed for the one a device lends, so one is listed, as the Android app lists one.
    var lentModel: TextModel? {
        let models = text.ready.filter { $0.kind == .hear }
        if let chosen = models.first(where: { $0.id == chosenRecognizer }) { return chosen }
        return hearing.ready.isEmpty ? models.first : nil
    }

    /// A downloaded recognizer held though another is lent (chosen since, or checked by the self-check) lets its
    /// gigabytes go: the text models need them.
    func freeIdleRecognizer() async {
        if let up = hearEngine.loadedId, up != lentModel?.id { await hearEngine.releaseNow() }
    }

    /// Whether anything can be lent: a recognizer, or a text model.
    var lends: Bool { !hearing.ready.isEmpty || !text.ready.isEmpty }

    /// The name the computer lists this device by: the owner's, else the kind of device it is.
    static var name: String {
        let set = UserDefaults.standard.string(forKey: "device.name")?.trimmingCharacters(in: .whitespaces) ?? ""
        return set.isEmpty ? UIDevice.current.name : set
    }

    func start() {
        guard door == nil else { return }
        phase = .starting
        sharedSince = Date()
        address = Network.address(port: Door.port)
        // The name as the Android app sends it: percent-encoded, a header being ASCII only.
        let plain = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
        let sent = Lending.name.addingPercentEncoding(withAllowedCharacters: plain) ?? "Kotomimi"
        // What kind of device it is, for the computer to call it by: a desktop before this listed every node as a phone.
        let form = UIDevice.current.userInterfaceIdiom == .pad ? "tablet" : "phone"
        let headers: @Sendable () -> [(String, String)] = { [("X-Kotomimi-Name", sent), ("X-Kotomimi-Node", "engine"), ("X-Kotomimi-Form", form)] }
        let made = Door(named: headers, upgrade: { [weak self] request in
            guard let self else { return .refuse(.error(503, "This device is no longer lent.")) }
            return await self.upgrade(request)
        }) { [weak self] request in
            guard let self else { return .error(503, "This device is no longer lent.") }
            return await self.answer(request)
        }
        door = made
        made.start(serviceName: Lending.name) { [weak self] why in
            Task { @MainActor in
                guard let self, self.door === made else { return }
                if let why { self.phase = .failed(why) } else if self.phase == .starting { self.phase = .waiting }
            }
        }
        watch = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(700))
                guard let self else { return }
                self.address = Network.address(port: Door.port)
                switch self.phase {
                case .waiting, .working:
                    self.phase = Date().timeIntervalSince(self.lastUse) < Lending.workingFor ? .working : .waiting
                default: break
                }
            }
        }
    }

    func stop() {
        door?.stop()
        door = nil
        watch?.cancel()
        watch = nil
        phase = .off
        // Nothing of a computer's is left: its recordings go, and the voice model with them.
        lentVoices.clear()
        voiceIdle?.cancel()
        voiceEngine.release()
    }

    #if DEBUG
    /// A state to look at, for screenshots in the simulator, where there is no recognizer (launch argument
    /// `-pretend standby|working`), as the Android app's `--es pretend`.
    func pretend(_ what: String) {
        address = "192.168.1.23:8792"
        sharedSince = .distantPast
        seen = "192.168.1.8"
        seenAt = Date().addingTimeInterval(-90)
        text.pretend()
        if what == "translate" || what == "coach" || what == "all" {
            phase = .working
            lastUse = .distantFuture
            focus = what == "coach" ? .coach : .translate
            translated = TextWork(said: "飛べないおじさんはただのおじさんだ。", answer: "不会飞的叔叔只是个普通叔叔而已。", into: "中文", ms: 1400, count: 3, at: Date())
            if what != "translate" { coached = TextWork(said: "昨日、映画を見ます。", answer: "昨日、映画を見ました。\n说的是昨天的事，要用过去式。", ms: 600, count: 2, at: Date()) }
            guard what == "all" else { return }
        }
        guard what == "working" || what == "all" else { phase = .waiting; return }
        phase = .working
        heardAt = Date()
        lastText = "今日はいい天気ですね。後で一緒に公園を散歩しませんか。"
        lastSeconds = 6
        lastTook = 0.31
        lastLanguage = "ja"
        heardCount = 12
        lastUse = .distantFuture
    }
    #endif

    // ── The door's answers ────────────────────────────────────────────────────────────────────────────────────

    private enum KeyAnswer { case ok, refused, throttled }
    private static let keyTriesMost = 10
    private static let keyWindow: TimeInterval = 60
    private static let tooManyKeys = "Too many wrong access keys from this device. Try again in a minute."
    /// Wrong access keys by address: how many, since when.
    private var keyTries: [String: (count: Int, since: Date)] = [:]

    /// Whether a request carries the owner's key, counted as a sharing computer's door counts (`keyCheck` in
    /// electron/lan-server.js): after ten wrong keys from one address within a minute, that address is turned away
    /// until the minute is over — six letters are not guessed a few at a time. A key that is right, or none at all (a
    /// computer only looking for the device), counts for nothing.
    private func keyCheck(_ request: Request, _ key: String) -> KeyAnswer {
        let now = Date()
        keyTries = keyTries.filter { now.timeIntervalSince($0.value.since) < Lending.keyWindow }
        let address = request.peer ?? ""
        let seen = keyTries[address]
        if let seen, seen.count >= Lending.keyTriesMost { return .throttled }
        let given = request.headers["authorization"] ?? ""
        if given == "Bearer \(key)" { return .ok }
        if !given.isEmpty { keyTries[address] = (count: (seen?.count ?? 0) + 1, since: seen?.since ?? now) }
        return .refused
    }

    private func answer(_ request: Request) async -> Response {
        // A request read whole after sharing stopped is not answered: nothing a computer hands over is kept past the stop.
        guard door != nil else { return .error(503, "This device is no longer lent.") }
        let origin = request.headers["origin"]
        let own = origin == nil || origin == "null" || origin!.hasPrefix("file://")
        guard own, Lending.localName(request.headers["host"]) else {
            return .error(403, "This device answers the devices around it only.")
        }
        // The app's own page, where it says where it comes from, is told it may read the answer.
        let allow: [(String, String)] = origin.map {
            [("Access-Control-Allow-Origin", $0), ("Vary", "Origin"), ("Access-Control-Expose-Headers", "X-Kotomimi-Name, X-Kotomimi-Node, X-Kotomimi-Form, Retry-After")]
        } ?? []
        // The owner's access key, where one is set: without it, nothing but the device's name is answered.
        let key = DoorKey.value
        if !key.isEmpty, request.method != "OPTIONS" {
            switch keyCheck(request, key) {
            case .ok: break
            case .throttled: return .error(429, Lending.tooManyKeys, allow)
            case .refused: return .error(401, "This device asks for its access key.", allow)
            }
        }
        switch (request.method, request.path) {
        case ("OPTIONS", _):
            var answer = Response(status: 204, body: Data(), headers: allow + [("Access-Control-Allow-Methods", "GET, POST, OPTIONS"), ("Access-Control-Allow-Headers", "authorization, content-type")])
            answer.type = ""
            return answer
        case ("GET", "/v1/models"), ("GET", "/models"):
            return .json(200, modelsJson(), allow)
        case ("POST", "/v1/audio/transcriptions"), ("POST", "/audio/transcriptions"):
            return await transcribe(request, allow)
        case ("POST", "/v1/chat/completions"), ("POST", "/chat/completions"):
            return await chat(request, allow)
        case ("POST", "/v1/audio/speech"), ("POST", "/audio/speech"):
            return await speech(request, allow)
        case ("POST", "/v1/audio/voices"), ("POST", "/audio/voices"):
            return handOver(request, allow)
        default:
            return .error(404, "Not here.", allow)
        }
    }

    // ── A stretch heard while it is spoken ──────────────────────────────────────────────────────────────────

    /// A computer asks to stream a stretch (`/v1/audio/stream`): the same checks as any request, then the socket is
    /// taken over (`live`).
    private func upgrade(_ request: Request) -> Upgrade {
        let origin = request.headers["origin"]
        let own = origin == nil || origin == "null" || origin!.hasPrefix("file://")
        guard own, Lending.localName(request.headers["host"]) else { return .refuse(.error(403, "This device answers the devices around it only.")) }
        let key = DoorKey.value
        if !key.isEmpty {
            switch keyCheck(request, key) {
            case .ok: break
            case .throttled: return .refuse(.error(429, Lending.tooManyKeys))
            case .refused: return .refuse(.error(401, "This device asks for its access key."))
            }
        }
        guard request.path == "/v1/audio/stream" || request.path == "/audio/stream" else { return .refuse(.error(404, "Not here.")) }
        guard !hearing.ready.isEmpty else { return .refuse(.error(404, "This device lends no speech recognition now: no language is downloaded there.")) }
        seen = request.peer
        seenAt = Date()
        return .take { [weak self] socket in await self?.live(socket) }
    }

    /// One stretch, heard while the computer sends it, by the device's own recognition (`LiveHearing`), as the Mac's
    /// own is heard there (`electron/apple-speech.js`). The computer sends
    ///
    ///   `{"type":"open","language":"ja","also":"en","prefer":"ja","sampleRate":16000}` — `also` and `prefer` where the
    ///   speech may be in either of two languages — then the sound, 16-bit little-endian mono, in binary messages, and
    ///   `{"type":"end"}`;
    ///
    /// and is written `{"type":"ready"}`, then `partial` (all heard so far) and `delta` (text that stays) as it goes,
    /// and at the end `{"type":"final","text":…,"language":"ja"}`, or `{"type":"error","message":…}`.
    private func live(_ socket: Socket) async {
        func say(_ fields: [String: Any]) {
            guard let data = try? JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys]) else { return }
            socket.send(String(decoding: data, as: UTF8.self))
        }
        func refuse(_ message: String) { say(["type": "error", "message": message]) }
        guard case .text(let first)? = await socket.receive(),
              let open = (try? JSONSerialization.jsonObject(with: Data(first.utf8))) as? [String: Any], open["type"] as? String == "open" else {
            return refuse("The stream did not begin with its open message.")
        }
        guard (open["sampleRate"] as? Int ?? 16000) == 16000 else { return refuse("This device takes sound at 16 kHz only.") }
        let ready = Set(hearing.ready.map(\.id))
        let said = (open["language"] as? String ?? "").trimmingCharacters(in: .whitespaces)
        let code: String? = said.isEmpty || said.lowercased() == "auto" ? hearing.preferred : Hearing.code(for: said)
        guard let code, ready.contains(code) else {
            return refuse("This device reads \(ready.sorted().joined(separator: ", ")) only, not \"\(said.prefix(20))\".")
        }
        // A second language where it is downloaded here too; without it, the stretch is heard in the one.
        let also = (open["also"] as? String).flatMap(Hearing.code(for:)).flatMap { ready.contains($0) && $0 != code ? $0 : nil }
        let prefer = (open["prefer"] as? String).flatMap(Hearing.code(for:))
        lastUse = Date()
        heardAt = Date()
        if phase == .waiting { phase = .working }
        // Ready at once: the computer sends the sound as it comes, and it is kept on the connection while the stretch
        // waits for a recognizer to be free (`Recognizers.take`), rather than the computer giving up on waiting.
        say(["type": "ready"])
        let stream: LiveHearing
        do {
            stream = try await LiveHearing.open(code, also: also, prefer: prefer, in: hearing) { say($0) }
        } catch {
            return refuse(String(describing: error))
        }
        var ended = false
        var count = 0
        while let message = await socket.receive() {
            switch message {
            case .binary(let data):
                count += data.count / 2
                do { try stream.hear(data) } catch {
                    await stream.cancel()
                    return refuse(String(describing: error))
                }
            case .text(let text):
                if text.contains(#""end""#) { ended = true }
            }
            if ended { break }
        }
        // The computer went away, or dropped the stretch: nothing is written.
        guard ended else { return await stream.cancel() }
        let began = Date()
        do {
            let (text, heardIn) = try await stream.finish()
            lastUse = Date()
            if !text.isEmpty {
                lastText = text
                lastSeconds = Double(count) / 16000
                lastTook = Date().timeIntervalSince(began)
                lastLanguage = heardIn
                heardCount += 1
            }
            say(["type": "final", "text": text, "language": heardIn])
        } catch {
            refuse("The recognizer stopped: \(error)")
        }
    }

    private func modelsJson() -> String {
        let lent: String
        if let model = lentModel {
            lent = #"{"id":"\#(model.id)","object":"model","owned_by":"kotomimi-phone","holds_mb":\#(model.holdsMb)}"#
        } else {
            lent = hearing.ready.isEmpty ? "" : #"{"id":"\#(Lending.modelId)","object":"model","owned_by":"kotomimi-phone","holds_mb":0}"#
        }
        let total = Int(ProcessInfo.processInfo.physicalMemory / 1_048_576)
        let free = Int(os_proc_available_memory() / 1_048_576)
        // The text models stand beside the recognizer in a list of their own, as the Android app's do: a computer
        // takes every id in `data` for a recognizer. The voice models are among them, by their kind, with the
        // languages they speak.
        let up = engine.up
        let voiceUp = voiceEngine.loadedId
        let textModels = text.ready.filter { $0.kind != .hear }.map {
            let loaded = $0.kind == .voice ? $0.id == voiceUp : up.contains($0.id)
            let languages = $0.kind == .voice ? #","languages":[\#($0.languages.map { #""\#($0)""# }.joined(separator: ","))]"# : ""
            return #"{"id":"\#($0.id)","object":"model","owned_by":"kotomimi-phone","holds_mb":\#($0.holdsMb),"kind":"\#($0.kind.rawValue)","name":\#(jsonQuoted($0.name)),"loaded":\#(loaded)\#(languages)}"#
        }.joined(separator: ",")
        // Every recognizer here, which a computer may ask for by name (`model` in a stretch's form): `data` keeps the
        // one lent unasked, for a computer that reads only that.
        let engineUp = hearEngine.loadedId
        // The device's own recognition is also heard while it is spoken (`streams`, `/v1/audio/stream`), in the
        // languages downloaded here: a computer that knows it streams, and pairs two of them where the speech may be
        // in either.
        let languages = hearing.ready.map { #""\#($0.id)""# }.joined(separator: ",")
        let hears = ((hearing.ready.isEmpty ? [] : [#"{"id":"\#(Lending.modelId)","name":"Apple Speech","holds_mb":0,"loaded":true,"streams":true,"languages":[\#(languages)]}"#])
            + text.ready.filter { $0.kind == .hear }.map {
                #"{"id":"\#($0.id)","name":\#(jsonQuoted($0.name)),"holds_mb":\#($0.holdsMb),"loaded":\#($0.id == engineUp)}"#
            }).joined(separator: ",")
        return #"{"object":"list","data":[\#(lent)],"hear":[\#(hears)],"text":[\#(textModels)],"memory_mb":{"total":\#(total),"available":\#(free)}}"#
    }

    // ── Text models ─────────────────────────────────────────────────────────────────────────────────────────

    /// One answer of a text model, as the Android app gives it (`Share.chat` and `Chat.requestOf`): a request held
    /// to the three plain kinds of message and the sampling the desktop sends, answered whole. (The desktop reads
    /// an answer that is not streamed as it reads one that is: `completeText` in src/providers/openai/textModel.ts.)
    private func chat(_ request: Request, _ allow: [(String, String)]) async -> Response {
        guard request.body.count <= 256 * 1024,
              let json = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: Any] else {
            return .error(400, "The request is not JSON, or is too long.", allow)
        }
        guard let named = json["model"] as? String else { return .error(400, "The request names no model.", allow) }
        guard let model = text.ready.first(where: { $0.id == named && Lending.writes($0) }) else {
            let known = TextModel.all.contains { $0.id == named && Lending.writes($0) }
            return .error(404, known ? "This device does not lend \"\(named)\": it is not downloaded there." : "This device lends no text model called \"\(named.prefix(40))\".", allow)
        }
        guard let said = json["messages"] as? [[String: Any]], (1...64).contains(said.count) else {
            return .error(400, "The request has no messages, or more than 64.", allow)
        }
        var messages: [(role: String, content: String)] = []
        for message in said {
            guard let role = message["role"] as? String, ["system", "user", "assistant"].contains(role), let content = message["content"] as? String else {
                return .error(400, "Every message is said by \"system\", \"user\" or \"assistant\", in plain text.", allow)
            }
            messages.append((role, content))
        }
        guard messages.reduce(0, { $0 + $1.content.count }) <= 8000 else {
            return .error(413, "The messages are too long: at most 8000 letters in all.", allow)
        }
        var asked = TextEngine.Asked(messages: messages)
        // An answer that loses its way is cut where it did (`runaway_at`): the next sentence waits for it.
        asked.sentence = Lending.saidIn(messages)
        let most = (json["max_tokens"] as? Int) ?? (json["max_completion_tokens"] as? Int)
        asked.maxTokens = Int32(min(max(most ?? 1024, 1), 1024))
        if let value = json["temperature"] as? Double, value.isFinite { asked.temperature = Float(min(max(value, 0), 2)) }
        if let value = json["top_p"] as? Double, value.isFinite { asked.topP = Float(min(max(value, 0), 1)) }
        if let value = json["repeat_penalty"] as? Double, value.isFinite { asked.repeatPenalty = Float(min(max(value, 0), 2)) }
        if let value = json["top_k"] as? Int { asked.topK = Int32(min(max(value, 0), 1000)) }
        if let value = json["seed"] as? Int { asked.seed = UInt32(truncatingIfNeeded: value) }
        let stops = (json["stop"] as? [String]) ?? ((json["stop"] as? String).map { [$0] } ?? [])
        asked.stops = Array(stops.filter { !$0.isEmpty && $0.count <= 64 }.prefix(4))
        if let kwargs = json["chat_template_kwargs"] as? [String: Any] {
            if let thinking = kwargs["enable_thinking"] as? Bool { asked.thinking = thinking ? 1 : 0 }
            // PLaMo 3 Translate's languages (`translatorRequest` on the desktop): a language's code and nothing else.
            let code = /^[a-z]{2,3}(-[a-z]{4})?$/
            if let value = kwargs["source_lang"] as? String, value.wholeMatch(of: code) != nil { asked.sourceLang = value }
            if let value = kwargs["target_lang"] as? String, value.wholeMatch(of: code) != nil { asked.targetLang = value }
        }

        guard asking < Lending.mostAsking else {
            return .error(429, "This device is busy: \(Lending.mostAsking) requests for its text models wait already.", allow + [("Retry-After", "2")])
        }
        asking += 1
        defer { asking -= 1 }
        seen = request.peer
        seenAt = Date()
        lastUse = Date()
        if phase == .waiting { phase = .working }
        await freeIdleRecognizer()
        if !engine.up.contains(model.id) { await roomFor(model) }
        do {
            let written = try await engine.answer(model, at: text.path(model), asked)
            lastUse = Date()
            let answer = written.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !answer.isEmpty {
                focus = model.kind == .translate ? .translate : .coach
                var done = work(model.kind)
                done.said = Lending.saidIn(messages)
                done.into = model.kind == .translate ? Lending.intoIn(messages) : nil
                done.answer = answer
                done.ms = written.tookMs
                done.count += 1
                done.at = Date()
                done.failed = nil
                if model.kind == .translate { translated = done } else { coached = done }
            }
            let created = Int(Date().timeIntervalSince1970)
            let body = #"{"id":"chatcmpl-kotomimi-\#(created)","object":"chat.completion","created":\#(created),"model":"\#(model.id)","choices":[{"index":0,"message":{"role":"assistant","content":\#(jsonQuoted(written.text))},"finish_reason":"\#(written.finish)"}],"usage":{"prompt_tokens":\#(written.read),"completion_tokens":\#(written.written),"total_tokens":\#(written.read + written.written)}}"#
            return .json(200, body, allow)
        } catch let refusal as Refusal {
            let short = refusal.description.contains("memory")
            failed(model, Lending.saidIn(messages), short ? "这台设备内存不够运行 \(model.name)" : "没能完成，请重试")
            return .error(short ? 503 : 502, refusal.description, allow + (short ? [("Retry-After", "5")] : []))
        } catch {
            failed(model, Lending.saidIn(messages), "没能完成，请重试")
            return .error(502, "The engine stopped: \(error.localizedDescription)", allow)
        }
    }

    /// A request a text model did not answer: said on its widget, which a tablet shows for it.
    private func failed(_ model: TextModel, _ said: String?, _ why: String) {
        var done = work(model.kind)
        done.said = said ?? done.said
        done.failed = why
        done.at = Date()
        focus = model.kind == .translate ? .translate : .coach
        if model.kind == .translate { translated = done } else { coached = done }
    }

    /// The sentence a request asks about, for the screen: the last line of the last thing the person said (the
    /// desktop's translation prompt puts its instructions before it).
    static func saidIn(_ messages: [(role: String, content: String)]) -> String? {
        messages.last { $0.role == "user" }.flatMap { $0.content.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: "\n").last }?
            .trimmingCharacters(in: .whitespaces).unlessBlank
    }

    /// The language a translation is asked for, as its prompt names it (翻译为中文, into English).
    static func intoIn(_ messages: [(role: String, content: String)]) -> String? {
        let all = messages.map(\.content).joined(separator: "\n")
        if let match = all.firstMatch(of: /翻译[为成](\p{Han}{1,6}?)[，,：:\n]/) { return String(match.1) }
        if let match = all.firstMatch(of: /into ([A-Z][a-z]+)/) { return String(match.1) }
        return nil
    }

    private func transcribe(_ request: Request, _ allow: [(String, String)]) async -> Response {
        var model = lentModel
        guard model != nil || !hearing.ready.isEmpty else {
            return .error(404, "This device lends no speech recognition now: no language is downloaded there.", allow)
        }
        let length = Int(request.headers["content-length"] ?? "")
        guard let length, length >= 0, length <= Door.bodyMost else {
            return .error(413, "The sound is too long, or its length was not said.", allow)
        }
        guard let form = Upload(type: request.headers["content-type"] ?? "", body: request.body) else {
            return .error(400, "The request is not a multipart form.", allow)
        }
        guard let file = form.file else { return .error(400, "The form has no file in it.", allow) }
        guard let wav = Wav(file) else { return .error(400, "The file is not a 16-bit WAV recording.", allow) }
        seen = request.peer
        seenAt = Date()
        // Nothing to hear.
        if wav.seconds < Lending.leastSeconds { return .json(200, #"{"text":""}"#, allow) }
        if wav.seconds > Lending.mostSeconds {
            return .error(413, "The sound is too long: this device reads at most \(Int(Lending.mostSeconds)) seconds at once.", allow)
        }
        let said = form.fields["language"]?.trimmingCharacters(in: .whitespaces) ?? ""
        // The recognizer the computer asks for by name, where it is here; else the one lent.
        let asked = form.fields["model"]?.trimmingCharacters(in: .whitespaces) ?? ""
        if asked == Lending.modelId && !hearing.ready.isEmpty {
            model = nil
        } else if let named = text.ready.first(where: { $0.kind == .hear && $0.id == asked }) {
            model = named
        }
        // The words to expect, as the computer tells its own Qwen3-ASR (the form's `text`).
        if let model { return await engineRead(model, wav, said, form.fields["text"].map { String($0.prefix(4000)) }, allow) }
        let code: String
        if said.isEmpty || said.lowercased() == "auto" {
            code = hearing.preferred
        } else if let known = Hearing.code(for: said) {
            code = known
        } else {
            let names = hearing.ready.map(\.id).joined(separator: ", ")
            return .error(400, "This device reads \(names) only, not \"\(said.prefix(20))\".", allow)
        }
        lastUse = Date()
        heardAt = Date()
        if phase == .waiting { phase = .working }
        let began = Date()
        do {
            let text = try await hearing.read(wav, in: code)
            lastUse = Date()
            if !text.isEmpty {
                lastText = text
                lastSeconds = wav.seconds
                lastTook = Date().timeIntervalSince(began)
                lastLanguage = code
                heardCount += 1
            }
            return .json(200, #"{"text":\#(jsonQuoted(text))}"#, allow)
        } catch let refusal as Refusal {
            return .error(400, refusal.description, allow)
        } catch {
            return .error(502, "The recognizer stopped: \(error.localizedDescription)", allow)
        }
    }

    /// A stretch read by a downloaded model: told the language the computer says, by the app's code; where it says
    /// none, the model tells it where it can, else the language ticked here.
    private func engineRead(_ model: TextModel, _ wav: Wav, _ said: String, _ context: String?, _ allow: [(String, String)]) async -> Response {
        let base = said.lowercased().split(whereSeparator: { $0 == "-" || $0 == "_" }).first.map(String.init) ?? ""
        let language: String?
        if base.isEmpty || base == "auto" {
            language = model.detects ? nil : model.languages.contains(hearing.preferred) ? hearing.preferred : nil
            if language == nil && !model.detects {
                return .error(400, "\(model.name) does not tell languages apart: the computer must say which it is to hear.", allow)
            }
        } else if model.languages.contains(base) {
            language = base
        } else if let named = Hearing.code(for: said) ?? TextModel.languageNames.first(where: { $0.value.lowercased() == said.lowercased() })?.key,
                  model.languages.contains(named) {
            // Named in English, as the desktop names R2T2's (`saidFor` in electron/remote-engine.js).
            language = named
        } else {
            return .error(400, "\(model.name) does not hear \"\(said.prefix(20))\".", allow)
        }
        lastUse = Date()
        heardAt = Date()
        if phase == .waiting { phase = .working }
        let began = Date()
        let samples = wav.samples.map { Float($0) / 32768 }
        if hearEngine.loadedId != model.id { await roomFor(model) }
        do {
            let (text, heard) = try await hearEngine.reading(model, at: self.text.path(model), samples: samples, rate: Int(wav.rate), language: language, context: context)
            lastUse = Date()
            if !text.isEmpty {
                lastText = text
                lastSeconds = wav.seconds
                lastTook = Date().timeIntervalSince(began)
                lastLanguage = language
                heardCount += 1
            }
            // The language it heard, where it was left to tell it: the computer follows the other side by it.
            let saying = heard.map { #","language":\#(jsonQuoted(String($0.prefix(20))))"# } ?? ""
            return .json(200, #"{"text":\#(jsonQuoted(text))\#(saying)}"#, allow)
        } catch let refusal as HearingEngine.Refusal {
            let short = refusal.description.contains("memory")
            return .error(short ? 503 : 502, refusal.description, allow + (short ? [("Retry-After", "5")] : []))
        } catch {
            return .error(502, "The recognizer stopped: \(error.localizedDescription)", allow)
        }
    }

    // ── Voices ──────────────────────────────────────────────────────────────────────────────────────────────

    /// A text model: one that answers `/v1/chat/completions`.
    private static func writes(_ model: TextModel) -> Bool { model.kind == .translate || model.kind == .coach }

    /// A model to be loaded is given the voice model's memory where what is free would not hold it and a reserve:
    /// the voice is the one let go, and loaded again by the next sentence.
    private func roomFor(_ model: TextModel) async {
        guard voiceEngine.loadedId != nil, Int(os_proc_available_memory() / 1_048_576) - model.holdsMb < TextEngine.reserveMb else { return }
        await voiceEngine.releaseNow()
    }

    /// A language's code as the app writes it (`ja`, `zh-CN`), or nil for anything else.
    private static func languageOf(_ value: Any?) -> String? {
        guard let value = value as? String, value.wholeMatch(of: /[a-zA-Z]{2,3}([-_][A-Za-z0-9]{2,8})*/) != nil else { return nil }
        return value
    }

    /// A language code's base, `zh` of `zh-CN`.
    private static func base(_ code: String?) -> String? {
        code?.lowercased().split(whereSeparator: { $0 == "-" || $0 == "_" }).first.map(String.init)
    }

    /// One sentence said by a voice model, as a computer's door says it (`LanVoice` in src/lib/lan/voice.ts): OpenAI's
    /// request (`model`, `input`, `voice`) with the sentence's `language`, and for a cloning model `voice_ref`, a
    /// recording handed over before (`handOver`). The answer is its sound, raw 16-bit mono at the rate its type
    /// names, sent on as it is made. Once sound has gone, a failure can only close the line.
    private func speech(_ request: Request, _ allow: [(String, String)]) async -> Response {
        guard request.body.count <= 64 * 1024, let json = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: Any] else {
            return .error(400, "The request is not JSON, or is too long.", allow, code: "bad_request")
        }
        let input = String(((json["input"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(400))
        guard !input.isEmpty else { return .error(400, "There is nothing to say.", allow, code: "no_text") }
        let named = json["model"] as? String
        guard let model = text.ready.first(where: { $0.kind == .voice && $0.id == named }) else {
            return .error(404, "This device lends no such voice model.", allow, code: "model_not_found")
        }
        var asked = VoiceEngine.Asked(text: input, voice: json["voice"] as? String, language: Lending.base(Lending.languageOf(json["language"])))
        if model.clones {
            guard let id = json["voice_ref"] as? String, !id.isEmpty else {
                return .error(400, "This voice model speaks in a recording's voice: the request names none.", allow, code: "no_voice")
            }
            guard let kept = lentVoices.get(id) else {
                return .error(409, "This device does not hold the recording to speak from. Hand it over and ask again.", allow, code: "voice_ref_unknown")
            }
            // Spoken on from its words in their own language; from its sound alone in any other.
            let spokenOn = !kept.words.isEmpty && asked.language != nil && Lending.base(kept.language) == asked.language
            asked.reference = (kept.file, spokenOn ? kept.words : nil)
        }
        seen = request.peer
        seenAt = Date()
        lastUse = Date()
        if phase == .waiting { phase = .working }
        voiceIdle?.cancel()
        await freeIdleRecognizer()
        // As a computer reckons this device's room (`phoneRoom`): the text models up count as room, and go for a voice
        // that would not fit beside them (as `roomFor` lets the voice go for a text model).
        if voiceEngine.loadedId != model.id, !engine.up.isEmpty, Int(os_proc_available_memory() / 1_048_576) < model.holdsMb { await engine.releaseNow() }
        let began = Date()
        defer {
            voiceIdle = Task { [weak self] in
                try? await Task.sleep(for: Lending.voiceIdleFor)
                if !Task.isCancelled { await self?.voiceEngine.releaseNow() }
            }
        }
        // The first piece answers the request; the rest follow it as they are made.
        let (more, follow) = AsyncStream<Data>.makeStream()
        let first = OSAllocatedUnfairLock<CheckedContinuation<(pcm: Data, rate: Int), Error>?>(initialState: nil)
        let taken: @Sendable () -> CheckedContinuation<(pcm: Data, rate: Int), Error>? = { first.withLock { held -> CheckedContinuation<(pcm: Data, rate: Int), Error>? in defer { held = nil }; return held } }
        do {
            let (pcm, rate) = try await withCheckedThrowingContinuation { (waiting: CheckedContinuation<(pcm: Data, rate: Int), Error>) in
                first.withLock { $0 = waiting }
                Task { [weak self, voiceEngine, path = text.path(model), asked] in
                    do {
                        let (bytes, rate) = try await voiceEngine.speak(model, at: path, asked) { pcm, rate in
                            if let waiting = taken() { waiting.resume(returning: (pcm, rate)) } else { follow.yield(pcm) }
                        }
                        await self?.voicedOne(input, bytes: bytes, rate: rate, began: began)
                    } catch {
                        if let waiting = taken() { waiting.resume(throwing: error) }
                    }
                    follow.finish()
                }
            }
            var answer = Response(status: 200, body: pcm, headers: allow)
            answer.type = "audio/pcm;rate=\(rate)"
            answer.more = more
            return answer
        } catch let refusal as VoiceEngine.Refusal {
            let short = refusal.description.contains("has not the memory")
            voiceFailed(input, short ? "这台设备内存不够运行 \(model.name)" : "没能完成，请重试")
            return short
                ? .error(503, refusal.description, allow + [("Retry-After", "5")], code: "voice_busy")
                : .error(500, "The sentence could not be spoken: \(refusal.description)", allow, code: "server_error")
        } catch {
            voiceFailed(input, "没能完成，请重试")
            return .error(500, "The sentence could not be spoken: \(error.localizedDescription)", allow, code: "server_error")
        }
    }

    private func voicedOne(_ said: String, bytes: Int, rate: Int, began: Date) {
        lastUse = Date()
        focus = .voice
        voiced.said = said
        voiced.answer = String(format: "%.1f 秒语音", Double(bytes / 2) / Double(max(rate, 1)))
        voiced.ms = Date().timeIntervalSince(began) * 1000
        voiced.count += 1
        voiced.at = Date()
        voiced.failed = nil
    }

    private func voiceFailed(_ said: String, _ why: String) {
        voiced.said = said
        voiced.failed = why
        voiced.at = Date()
        focus = .voice
    }

    /// A recording a computer hands over to speak in (`createLentVoices` in electron/lent-voices.js): a 16-bit WAV of
    /// one to about thirty-four seconds, in base64, with its words and their language where it knows them. Answered
    /// with its id, the SHA-256 of its bytes.
    private func handOver(_ request: Request, _ allow: [(String, String)]) -> Response {
        let unreadable = Response.error(400, "The recording is not a 16-bit WAV of a voice.", allow, code: "voice_ref_unreadable")
        guard request.body.count <= LentVoices.bodyMost, let json = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: Any],
              let encoded = json["wav"] as? String, let bytes = Data(base64Encoded: encoded, options: .ignoreUnknownCharacters),
              bytes.count <= LentVoices.wavMost, let wav = Wav(bytes), (1...34.25).contains(wav.seconds) else { return unreadable }
        let words = ((json["text"] as? String) ?? "").split(whereSeparator: \.isWhitespace).joined(separator: " ")
        seen = request.peer
        seenAt = Date()
        do {
            let id = try lentVoices.keep(bytes, words: String(words.prefix(LentVoices.wordsMost)), language: Lending.languageOf(json["language"]) ?? "")
            return .json(200, #"{"id":"\#(id)"}"#, allow)
        } catch {
            return .error(500, "The recording could not be kept: \(error.localizedDescription)", allow, code: "server_error")
        }
    }

    /// An address, `localhost`, a bare name, or a name that exists on a local network only — not a public name pointed here.
    private static func localName(_ host: String?) -> Bool {
        guard let host else { return true }
        var name = host.lowercased()
        if name.hasPrefix("[") { return true }
        if let colon = name.lastIndex(of: ":") { name = String(name[..<colon]) }
        let ipv4 = name.split(separator: ".").count == 4 && name.split(separator: ".").allSatisfy { UInt8($0) != nil }
        return ipv4 || !name.contains(".") || name.hasSuffix(".local") || name.hasSuffix(".lan") || name.hasSuffix(".home")
    }
}

/// The owner's access key, where one is set: a computer must send it to use the device. Empty: anyone on the same
/// Wi-Fi may. Read from any thread (the door's).
nonisolated enum DoorKey {
    static var value: String { UserDefaults.standard.string(forKey: "door.key") ?? "" }
    static func set(_ key: String) { UserDefaults.standard.set(key, forKey: "door.key") }

    /// A new key, as the Android app makes one: six letters and figures nobody misreads (no O or 0, no I or 1).
    static func made() -> String {
        let letters = Array("ABCDEFGHJKLMNPQRSTUVWXYZ23456789")
        return String((0..<6).map { _ in letters.randomElement()! })
    }

    static func clear() { UserDefaults.standard.removeObject(forKey: "door.key") }
}

nonisolated enum Network {
    /// This device's address on the Wi-Fi it is on, with the port: nil where it is on none.
    static func address(port: UInt16) -> String? {
        var list: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&list) == 0, let first = list else { return nil }
        defer { freeifaddrs(list) }
        var found: String?
        for pointer in sequence(first: first, next: { $0.pointee.ifa_next }) {
            let entry = pointer.pointee
            guard let address = entry.ifa_addr, address.pointee.sa_family == UInt8(AF_INET) else { continue }
            let name = String(cString: entry.ifa_name)
            guard name.hasPrefix("en") else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(address, socklen_t(address.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else { continue }
            let text = String(decoding: host.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
            guard !text.hasPrefix("169.254") else { continue }
            // Wi-Fi (en0) first.
            if name == "en0" { return "\(text):\(port)" }
            if found == nil { found = "\(text):\(port)" }
        }
        return found
    }
}

nonisolated extension String {
    /// Nil for an empty string.
    var unlessBlank: String? { isEmpty ? nil : self }
}
