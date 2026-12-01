package io.github.rizumu85.kotomimi.node

import android.content.Context
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest

/**
 * The recordings computers hand this phone to speak from, as a sharing computer keeps them (electron/lent-voices.js):
 * a computer that borrows the phone's cloning voice model has the voice, the phone has the model. A recording is kept
 * under a name that is its own content (its SHA-256, worked out here, never taken from the computer), in the app's
 * cache folder, the few most lately used of them, and none once sharing stops or starts again. They are recordings of
 * the borrower's own voice: never shown, never sent anywhere.
 */
class LentVoices(private val folder: File) {
    /** What the engine is given to speak from one: where it is, the words said in it and their language (each '' where not known). */
    class Recording(val path: String, val text: String, val language: String)

    private class Said(val text: String, val language: String)

    /** By name, the one used longest ago first. */
    private val kept = LinkedHashMap<String, Said>(16, 0.75f, true)

    /**
     * Keeps a recording handed over, and gives its name; null where it is not a 16-bit PCM WAV of a voice. Handed
     * over again, it is the same one, and among the last to go.
     */
    @Synchronized
    fun keep(wav: ByteArray, text: String?, language: String?): String? {
        val seconds = secondsOf(wav) ?: return null
        if (seconds < LEAST_SECONDS || seconds > MOST_SECONDS) return null
        // Before anything is written: what a computer sends as words may be anything at all.
        val said = Said(text.orEmpty().replace(SPACES, " ").trim().take(MOST_WORDS), language?.takeIf { Voice.LANGUAGE.matches(it) }.orEmpty())
        val id = MessageDigest.getInstance("SHA-256").digest(wav).joinToString("") { "%02x".format(it) }
        // The system may empty the cache folder: one kept whose file is gone is written again.
        val file = File(folder, "$id.wav")
        if (id !in kept || !file.exists()) {
            folder.mkdirs()
            file.writeBytes(wav)
        }
        kept[id] = said
        while (kept.size > MOST_KEPT) {
            val oldest = kept.keys.first()
            kept.remove(oldest)
            File(folder, "$oldest.wav").delete()
        }
        return id
    }

    /** The recording of that name, marked used; null where it is not here (any more). */
    @Synchronized
    fun get(id: String): Recording? {
        val said = kept[id] ?: return null
        val file = File(folder, "$id.wav")
        if (!file.exists()) {
            kept.remove(id)
            return null
        }
        return Recording(file.path, said.text, said.language)
    }

    /** Sharing stopped or starts: nothing of another device's is left. */
    @Synchronized
    fun clear() {
        kept.clear()
        folder.deleteRecursively()
    }

    companion object {
        /** In the app's cache folder, which the system may also empty. */
        fun of(context: Context) = LentVoices(File(context.cacheDir, "lent-voices"))

        /**
         * What a recording may be, as the desktop's own library holds them (electron/voice-library.js): a take of up
         * to 30 s, a short sound after it, at up to 48 kHz in stereo. Its base64 in a JSON body is bounded by the door.
         */
        const val MOST_WAV_BYTES = 9_204_608
        const val BODY_MOST = (MOST_WAV_BYTES + 2) / 3 * 4 + 64 * 1024
        private const val LEAST_SECONDS = 1.0
        private const val MOST_SECONDS = 34.25
        private const val MOST_WORDS = 801
        /** Kept at once: a run's few voices and languages, of a computer or two. */
        private const val MOST_KEPT = 12
        private val SPACES = Regex("""\s+""")

        /**
         * How long a recording is, in seconds, where it is a 16-bit PCM WAV of one or two channels at 8 to 48 kHz whose
         * sound is all there (the engine would read past the end of one cut short); null for anything else.
         */
        fun secondsOf(bytes: ByteArray): Double? {
            if (bytes.size < 44 || bytes.size > MOST_WAV_BYTES || String(bytes, 0, 4, Charsets.US_ASCII) != "RIFF" || String(bytes, 8, 4, Charsets.US_ASCII) != "WAVE") return null
            val numbers = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
            var at = 12
            var format: IntArray? = null
            while (at + 8 <= bytes.size) {
                val chunk = String(bytes, at, 4, Charsets.US_ASCII)
                val size = numbers.getInt(at + 4).toLong() and 0xFFFFFFFFL
                if (chunk == "fmt " && size >= 16 && at + 24 <= bytes.size) {
                    format = intArrayOf(numbers.getShort(at + 8).toInt(), numbers.getShort(at + 10).toInt(), numbers.getInt(at + 12), numbers.getShort(at + 22).toInt())
                } else if (chunk == "data") {
                    val (code, channels, rate, bits) = format ?: return null
                    if (code != 1 || bits != 16 || channels !in 1..2 || rate !in 8000..48000) return null
                    if (size > bytes.size - (at + 8) || size % (channels * 2) != 0L) return null
                    return size / (rate.toDouble() * channels * 2)
                }
                val next = at + 8 + size + (size and 1)
                if (next > bytes.size) break
                at = next.toInt()
            }
            return null
        }
    }
}

/**
 * One sentence read out by audio.cpp's server: what it is asked, mirroring the desktop's own requests
 * (`speechRequest` and `speakLive` in electron/native-engine.js), and how its answer is read.
 */
object Voice {
    /** A language as a computer names it: its code, with a region or script after it or none (`ja`, `zh-CN`). */
    val LANGUAGE = Regex("""^[a-z]{2,3}([-_][A-Za-z0-9]{2,8})*$""", RegexOption.IGNORE_CASE)

    /** A language's base code (`zh` of `zh-CN`): what the engine is told, and what recordings are matched by. Null for '' . */
    fun baseOf(language: String): String? = language.lowercase().split('-', '_').first().takeIf { it.isNotEmpty() }

    /**
     * The engine's request for a sentence: the voice — a packaged one by its name, a described one by its words —
     * the language's code, and what the family is always told. A model that `streams` is asked for its sound raw as
     * it is made (`stream_format: audio`), any other for the sentence whole, as a WAV.
     *
     * A cloning model speaks from `reference`. In the recording's own language it is handed the recording's words
     * too and speaks on from it, the nearest likeness; in any other language, or where the words are not known, only
     * the sound of the voice is taken (`x_vector_only_mode`): spoken on from, a Chinese recording carried its accent
     * into Japanese and English (the desktop, 2026-11-24).
     *
     * Every Qwen3-TTS sentence is held to a length a sentence can be (`tokensFor`): with a laugh in the recording,
     * two of nine cloned sentences ran to 8192 codes, eleven minutes, and the 0.6B CustomVoice once made 34 s of one
     * English sentence.
     */
    fun requestOf(model: Model, text: String, voice: String, language: String?, reference: LentVoices.Recording?): ByteArray {
        val speech = model.speech!!
        val request = JSONObject().put("model", model.id).put("input", text)
        val options = JSONObject()
        for ((name, value) in speech.always) options.put(name, value)
        if (language != null) options.put("language", language)
        if (reference != null) {
            request.put("voice_ref", reference.path)
            if (reference.text.isNotEmpty() && language != null && baseOf(reference.language) == language) request.put("reference_text", reference.text)
            else options.put("x_vector_only_mode", true)
        } else {
            val told = speech.voices[voice] ?: speech.voices.values.first()
            if (speech.voiceAs == "voice_id") request.put("voice", told)
            options.put(speech.voiceAs, told)
        }
        if (model.family == "qwen3_tts") options.put("max_tokens", tokensFor(text))
        if (speech.streams) request.put("stream", true).put("stream_format", "audio").put("response_format", "pcm")
        else request.put("response_format", "wav")
        if (options.length() > 0) request.put("options", options)
        return request.toString().toByteArray()
    }

    /**
     * The most codes a cloned sentence may run to: four seconds and half a second for each character written with
     * Chinese characters or kana (or Hangul), a third of that for each other letter or figure, at 12.5 codes a second.
     */
    fun tokensFor(text: String): Int {
        var cjk = 0
        var other = 0
        text.codePoints().forEach { point ->
            when {
                Character.UnicodeScript.of(point) in CJK || point == 'ー'.code || point == 'ｰ'.code -> cjk += 1
                Character.isLetter(point) || Character.getType(point) == Character.DECIMAL_DIGIT_NUMBER.toInt() -> other += 1
            }
        }
        return Math.ceil((4 + 0.5 * (cjk + other / 3.0)) * 12.5).toInt()
    }

    private val CJK = setOf(Character.UnicodeScript.HAN, Character.UnicodeScript.HANGUL, Character.UnicodeScript.HIRAGANA, Character.UnicodeScript.KATAKANA)

    /**
     * The engine's answer: its status, and its body — the sentence as a WAV, or why there is none. Sound that came as
     * it was made went to `onSound` instead, and the body is then empty.
     */
    class Answer(val status: Int, val body: ByteArray)

    /** Nobody waits for the sentence any more, or the engine has said nothing for too long: the line is closed. */
    private class Dropped : IOException()

    /**
     * Asks the engine at `port` for a sentence. Null where the engine does not answer, or not within `quietMs`, or
     * `gone` says nobody waits for the sentence any more, or `onSound` failed: the line is then closed.
     *
     * Sound the engine sends as it is made (raw, in pieces of a chunked answer, typed `application/octet-stream` by
     * audio.cpp's server) is handed to `onSound` piece by piece, each an even number of bytes, with its rate (the one its
     * type names, else `rate`).
     */
    fun ask(port: Int, body: ByteArray, quietMs: Long, gone: () -> Boolean, rate: Int = 24000, onSound: ((ByteArray, Int, Int) -> Unit)? = null): Answer? = runCatching {
        Socket().use { socket ->
            socket.connect(InetSocketAddress(LOOPBACK, port), 2000)
            socket.soTimeout = LOOK_EVERY_MS
            val out = socket.getOutputStream()
            out.write("POST /v1/audio/speech HTTP/1.1\r\nHost: $LOOPBACK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
            out.write(body)
            out.flush()
            val from = Patient(socket.getInputStream(), quietMs, gone)
            val status = from.line().split(' ').getOrNull(1)?.toIntOrNull() ?: return@runCatching null
            var length = -1
            var chunked = false
            var type = ""
            while (true) {
                val line = from.line()
                if (line.isEmpty()) break
                val value = line.substringAfter(':').trim()
                when (line.substringBefore(':').trim().lowercase()) {
                    "content-length" -> length = value.toIntOrNull() ?: -1
                    "transfer-encoding" -> chunked = value.contains("chunked", ignoreCase = true)
                    "content-type" -> type = value
                }
            }
            val sound = onSound?.takeIf { status == 200 }
            val soundRate = RATE.find(type)?.groupValues?.get(1)?.toIntOrNull()?.takeIf { it in 8000..96000 } ?: rate
            val whole = ByteArrayOutputStream()
            var odd: Byte? = null
            fun take(bytes: ByteArray, size: Int) {
                if (sound == null) return whole.write(bytes, 0, size)
                val joined = odd?.let { byteArrayOf(it) + bytes.copyOf(size) } ?: bytes.copyOf(size)
                val even = joined.size - joined.size % 2
                odd = if (even < joined.size) joined[even] else null
                if (even > 0) sound(joined, even, soundRate)
            }
            val buffer = ByteArray(1 shl 14)
            if (chunked) {
                while (true) {
                    var left = from.line().substringBefore(';').trim().toIntOrNull(16) ?: throw IOException("The answer's piece has no length.")
                    if (left == 0) break
                    while (left > 0) {
                        val read = from.read(buffer, minOf(buffer.size, left))
                        if (read < 0) throw IOException("The answer broke off.")
                        take(buffer, read)
                        left -= read
                    }
                    from.line()
                }
            } else {
                var got = 0
                while (length < 0 || got < length) {
                    val read = from.read(buffer, if (length < 0) buffer.size else minOf(buffer.size, length - got))
                    if (read < 0) break
                    take(buffer, read)
                    got += read
                }
            }
            Answer(status, whole.toByteArray())
        }
    }.getOrNull()

    /** Reads from the engine, waiting through its silences while somebody waits for the answer and it has not been quiet too long. */
    private class Patient(stream: InputStream, private val quietMs: Long, private val gone: () -> Boolean) {
        private val input = BufferedInputStream(stream)
        private var heard = System.currentTimeMillis()

        private fun <T> waited(read: () -> T): T {
            while (true) {
                try {
                    return read().also { heard = System.currentTimeMillis() }
                } catch (waiting: SocketTimeoutException) {
                    if (gone() || System.currentTimeMillis() - heard > quietMs) throw Dropped()
                }
            }
        }

        fun read(into: ByteArray, most: Int): Int = waited { input.read(into, 0, most) }

        /** One line of the head, without its line break. */
        fun line(): String {
            val bytes = ByteArrayOutputStream()
            while (true) {
                val byte = waited { input.read() }
                if (byte < 0) throw IOException("The answer broke off.")
                if (byte == '\n'.code) return bytes.toString(Charsets.ISO_8859_1.name()).trimEnd('\r')
                if (bytes.size() > LINE_MOST) throw IOException("The answer's line is too long.")
                bytes.write(byte)
            }
        }
    }

    /** A sentence's sound, raw, and the rate of it. */
    class Sound(val pcm: ByteArray, val rate: Int)

    /** The sound in a WAV the engine answered; null where it is not a 16-bit mono one. */
    fun soundOf(wav: ByteArray): Sound? {
        if (wav.size < 44 || String(wav, 0, 4, Charsets.US_ASCII) != "RIFF" || String(wav, 8, 4, Charsets.US_ASCII) != "WAVE") return null
        val numbers = ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN)
        var at = 12
        var rate = 0
        var mono = false
        while (at + 8 <= wav.size) {
            val chunk = String(wav, at, 4, Charsets.US_ASCII)
            val size = numbers.getInt(at + 4)
            if (chunk == "fmt " && at + 24 <= wav.size) {
                mono = numbers.getShort(at + 10).toInt() == 1 && numbers.getShort(at + 22).toInt() == 16
                rate = numbers.getInt(at + 12)
            }
            if (chunk == "data") {
                if (!mono || rate !in 8000..96000) return null
                val end = if (size in 0..wav.size - at - 8) at + 8 + size else wav.size
                return Sound(wav.copyOfRange(at + 8, end - (end - at - 8) % 2), rate)
            }
            if (size < 0) return null
            at += 8 + size + (size and 1)
        }
        return null
    }

    private val RATE = Regex("""rate=(\d+)""")
    private const val LOOPBACK = "127.0.0.1"
    private const val LOOK_EVERY_MS = 500
    private const val LINE_MOST = 8 * 1024
}
