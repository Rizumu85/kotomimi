package io.github.rizumu85.kotomimi.node

import android.content.Context
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

/**
 * Which engine reads a model. audio.cpp is the engine the desktop app runs; llama.cpp reads the same models from
 * files of its own, about twice as fast on a phone's processor (measured 2026-10-12, README). The phone is lent with
 * either: the self-check says which is the faster here. (Qwen3-ASR, that is. SenseVoice-Small is audio.cpp's alone.)
 */
enum class Reader(val words: String) { AUDIO_CPP("audio.cpp"), LLAMA_CPP("llama.cpp") }

/**
 * What a model is lent for, and the heading its rows stand under. Hearing is what the phone was made to lend. The
 * next two are text models, the desktop app's own (`TRANSLATORS` and `COACHES` in electron/native-engine.js), which
 * llama.cpp's server runs: one puts a sentence into another language, the other says what was wrong with one. The
 * last reads a sentence out (`VOICE_MODELS`), with audio.cpp's server as the recognizers do.
 */
enum class Task(val words: String) { HEAR("识别"), TRANSLATE("翻译"), COACH("语法反馈"), SPEAK("朗读") }

/**
 * A file that is fetched (`Downloads`): the name it is kept under here, the size and SHA-256 that tell it is the
 * right one, and the places it is asked for. A model's file is one, and a new version of the app itself another
 * (`Release`).
 */
interface Fetched {
    val name: String
    val bytes: Long
    val sha256: String

    /** Where it is fetched from, the likelier first. Which is used is settled by trying them (`Downloads.fastestFirst`); this order only breaks a tie. */
    fun addresses(): List<Source>
}

private val CHINA_ZONES = setOf("Asia/Shanghai", "Asia/Chongqing", "Asia/Harbin", "Asia/Urumqi", "PRC")

/** A guess that only orders the addresses a file is asked for: by the phone's clock, or the region it is set to. */
fun inMainlandChina() = TimeZone.getDefault().id in CHINA_ZONES || Locale.getDefault().country == "CN"

/**
 * One file of a model: the repository it is published in and its place there, the name it is kept under here, and
 * the size and SHA-256 that tell it is the right one. `onModelScope` is whether ModelScope keeps that repository
 * too: one it does not keep is not asked there, where the answer could only be that it is not found. And
 * `modelScope` is the repository's name there, where its makers publish under another name than on Hugging Face
 * (Tencent is `tencent` there and `Tencent-Hunyuan` here).
 */
class ModelFile(
    val repository: String, val revision: String, val path: String,
    override val name: String, override val bytes: Long, override val sha256: String, val onModelScope: Boolean = true,
    val modelScope: String = repository,
) : Fetched {
    /**
     * Hugging Face is where the files are published; ModelScope keeps the same repository (the same bytes: the
     * sizes and checksums were compared, 2026-10-10) and is reached from mainland China without a proxy, where
     * Hugging Face is not.
     */
    override fun addresses(): List<Source> {
        val published = Source("Hugging Face", "https://huggingface.co/$repository/resolve/$revision/$path")
        val mirrored = Source("魔搭", "https://modelscope.cn/models/$modelScope/resolve/master/$path").takeIf { onModelScope }
        // A public mirror of Hugging Face, a volunteer's: the same path, answered from Beijing where Hugging Face is
        // not (2026-10-12). A second way in should ModelScope be down — and the only one from there for a file
        // ModelScope does not keep; what it brings is checked like the rest.
        val relayed = Source("HF 镜像", "https://hf-mirror.com/$repository/resolve/$revision/$path")
        return if (inMainlandChina()) listOfNotNull(mirrored, relayed, published) else listOfNotNull(published, mirrored, relayed)
    }
}

/**
 * A model an engine reads, in one file or several. audio.cpp's are the same files as the desktop app's
 * (`electron/native-engine.js`), under the same name there (`id`). Two models of one `name` are the same model for
 * the two engines: the self-check sets them side by side.
 *
 * `lentAs` is the name a computer is told when the phone is lent with it: audio.cpp's name for the model, whichever
 * engine reads. The desktop app looks that name up to know how the model is told a language and how long a stretch
 * it may be sent; a name it does not know (SenseVoice's) it tells the language by its bare code, which is what the
 * door takes.
 *
 * `accuracy` is its place among the models by how right it reads, 1 the best — the same for either engine, which
 * write the same text. It is what the phone goes by when it picks the model to lend (`Choices.preferred`), and it
 * was not measured on a phone: the same engine writes the same text of the same sound anywhere. On a desktop, of
 * the 59 stretches the app itself cut from seven clips of real Japanese conversation (2026-10-13), Qwen3-ASR 1.7B
 * wrote 16.9 % of the kana wrong, SenseVoice-Small 20.3 % and Qwen3-ASR 0.6B 20.7 %; Cohere Transcribe 2 Nano 15.6 %
 * (2026-12-13). Seven clips do not tell SenseVoice and the small Qwen3 apart; they stand in the order they came out.
 *
 * What a model needs that the others do not, each left as it is for those:
 * - `note`: what its row says of it in place of the engine it is for, where the engine tells nobody anything.
 * - `hears`: the languages it reads, by the codes it is told them with and their names — where they are few
 *   enough that a computer may ask for one it cannot read, and has to be told so (`Share.readByAudioCpp`).
 * - `options`: what audio.cpp is told with every reading of it (`--request-option`, and the server's
 *   `default_request_options`).
 * - `unspaced`: whether it puts spaces into writing that has none, to be taken out again (`Share.unspaced`).
 *
 * `task` is what it is lent for; a text model (`TEXT_MODELS`) is one whose task is not hearing. A voice model
 * (`VOICE_MODELS`) has `speech`, how it is asked.
 *
 * `holdsMb` is the memory its engine keeps that the system cannot take back while it runs (megabytes of the
 * engine's own, `RssAnon`): what the phone must have to spare before the engine is started beside another
 * (`Share.ensure`). The file an engine maps is not in it — the system takes those pages back when it is short, and
 * gives them again. Measured on the F22 Pro where a figure is said to be; an estimate otherwise.
 */
class Model(
    val id: String, val name: String, val reader: Reader, val family: String, val files: List<ModelFile>, val accuracy: Int,
    /** Its place for Chinese, where that differs: there Qwen3-ASR reads better than Cohere's Nano (measured 2026-12-14). */
    val chineseAccuracy: Int = accuracy,
    val lentAs: String = id,
    val note: String? = null, val hears: Map<String, String>? = null, val options: Map<String, String> = emptyMap(),
    val unspaced: Boolean = false,
    val task: Task = Task.HEAR, val holdsMb: Int = 0, val speech: Speech? = null,
) {
    val bytes: Long = files.sumOf { it.bytes }

    /** What tells it from the other models of its family: the last word of its name, "0.6B". */
    val size: String get() = name.substringAfterLast(' ')

    /** Whether another row carries its name: the same model for the other engine, which the two are then told apart by. */
    val twin: Boolean get() = MODELS.any { it !== this && it.name == name }

    /** As the desktop app writes sizes: in units of 1024. */
    val sizeInWords: String get() = "%.1f GB".format(bytes / (1024.0 * 1024.0 * 1024.0))

    /** Its place among the models for speech in `language` (a base code; null where none was asked yet): 1 is the best. */
    fun accuracyIn(language: String?): Int = if (language == "zh") chineseAccuracy else accuracy

    /** The model itself. */
    val file: ModelFile get() = files.first()

    /** What llama.cpp keeps in a file of its own beside the model: the part that hears (its `--mmproj`). */
    val projector: ModelFile? get() = files.getOrNull(1)
}

/**
 * How a voice model speaks, as the desktop app asks its own (`VOICES` and `speechRequest` in
 * electron/native-engine.js): the languages it speaks (told by its code, as the option `language`), whether its
 * sound comes as it is made (`streams`; else a sentence whole), and its voice.
 *
 * - `voices`: the voices a computer may name, and what the engine is told for each under `voiceAs` (an option);
 *   the first where none of them is named. A packaged voice is told by its own name, also as the request's `voice`.
 * - `clones`: it has no voice of its own, and speaks in the one of a recording the computer hands over
 *   (`LentVoices`).
 * - `always`: what its family is told with every sentence; `session`: what its engine is started with.
 */
class Speech(
    val languages: List<String>, val streams: Boolean = false, val clones: Boolean = false,
    val voices: Map<String, String> = emptyMap(), val voiceAs: String = "voice_id",
    val always: Map<String, Any> = emptyMap(), val session: Map<String, String> = emptyMap(),
)

/** A place a file is fetched from, and what it is called on the screen. */
class Source(val name: String, val address: String)

private const val AUDIO_CPP_REPOSITORY = "audio-cpp/audio.cpp-gguf"
private const val AUDIO_CPP_REVISION = "e36610ac69b5262e914a52635324050bee8f1ad2"
private const val LLAMA_CPP_SMALL = "ggml-org/Qwen3-ASR-0.6B-GGUF"
private const val LLAMA_CPP_SMALL_REVISION = "928ab958557df9aa2ef1c93e0e83c7ad0933fae2"
private const val LLAMA_CPP_LARGE = "ggml-org/Qwen3-ASR-1.7B-GGUF"
private const val LLAMA_CPP_LARGE_REVISION = "36a678687ba7d07a74ca70ccb0e36902e005fb80"
private const val SENSEVOICE = "FunAudioLLM/SenseVoiceSmall-GGUF-audiocpp"
private const val SENSEVOICE_REVISION = "5c3fcfe748a8714216bc135476d5863084fddb72"

/**
 * The smaller model first, and the same model for the two engines next to each other. The order is also what the
 * phone is lent with before any self-check (`Choices.preferred`): the smaller reads the faster, and whether a
 * larger one keeps up on this phone is not known until it is measured.
 *
 * SenseVoice-Small is audio.cpp's alone (llama.cpp has no such model), a quarter of the small Qwen3-ASR in size
 * and three times as fast on the phone both were tried on (3.4 against 1.1 times real time, F22 Pro, 2026-10-13),
 * in 0.3 GB of memory against 1.7. It reads five languages and no other.
 * - Its file is published on Hugging Face only: ModelScope has no repository of that name (asked 2026-10-12; it
 *   has the makers' `FunAudioLLM/SenseVoiceSmall-GGUF`, which is another file — the same weights without
 *   audio.cpp's description of the model in them, 2,880 bytes shorter). So from mainland China it comes by the
 *   mirror of Hugging Face alone.
 * - Left to itself audio.cpp cuts a recording at its pauses before it reads this model, with a second model the
 *   app does not carry, and fails for the lack of it (`Silero VAD model path does not exist`):
 *   `audio_chunk_mode=none` has it read the stretch whole, which is what a computer sends anyway.
 * - It writes Japanese and Chinese with spaces in them now and then (in 27 of the 59 stretches of the measurement
 *   above; a second or two cut out of a sentence comes back a word at a time): `unspaced`.
 *
 * llama.cpp's files are kept under names of our own: as published, `Qwen3-ASR-0.6B-Q8_0.gguf` is audio.cpp's
 * `qwen3-asr-0.6b-q8_0.gguf` in other letters, and the app's folder on shared storage does not tell capitals from
 * small letters (seen on the test phone, 2026-10-12) — one would be taken for the other.
 *
 * `holdsMb` of the three that are on the F22 Pro is what each server held of its own after a reading there
 * (2026-10-13: 251, 1869 and 1295 MB). The two 1.7B were never run on it: theirs are reckoned from the 0.6B's, by
 * the size of the files, and are no better than that.
 */
val MODELS = listOf(
    Model(
        id = "sensevoice-small-q8",
        name = "SenseVoice-Small",
        reader = Reader.AUDIO_CPP,
        family = "sense_asr",
        accuracy = 3,
        chineseAccuracy = 4,
        holdsMb = 250,
        note = "快 · 只听中粤英日韩",
        hears = mapOf("zh" to "Chinese", "yue" to "Cantonese", "en" to "English", "ja" to "Japanese", "ko" to "Korean"),
        options = mapOf("audio_chunk_mode" to "none"),
        unspaced = true,
        files = listOf(
            ModelFile(
                SENSEVOICE, SENSEVOICE_REVISION,
                path = "sensevoice-small-q8-audiocpp-v1.gguf",
                name = "sensevoice-small-q8.gguf",
                bytes = 254_211_200,
                sha256 = "4dedf169f625437fb336f2959674f399819729a765e184128c0e25a6e16ff0ec",
                onModelScope = false,
            ),
        ),
    ),
    // Cohere Transcribe 2's Nano, the desktop's `cohere-transcribe-2-nano-q8` (audio.cpp 0.9.8 on): the most right of
    // them (15.6 % against the large Qwen3's 16.9 %), in half a gigabyte. On the test phone at four threads it read two
    // stretches in 0.66 and 0.78 of their length, loading included, where SenseVoice took 0.44 (2026-12-13): it keeps
    // up, and the self-check says so phone by phone. Fourteen languages and no other; it
    // takes no words to expect, and told none it writes the language but does not say which. Its `holdsMb` is reckoned
    // from SenseVoice's and the small Qwen3's, by the size of the file. Its 2B sibling is not offered: on that desktop
    // processor it took half a stretch's length, which a phone's would not keep up with.
    Model(
        id = "cohere-transcribe-2-nano-q8",
        name = "Cohere Transcribe 2 Nano",
        reader = Reader.AUDIO_CPP,
        family = "cohere_asr2",
        accuracy = 1,
        chineseAccuracy = 3,
        holdsMb = 700,
        note = "中文以外最准 · 14 种语言",
        hears = mapOf(
            "ar" to "Arabic", "de" to "German", "el" to "Greek", "en" to "English", "es" to "Spanish", "fr" to "French", "it" to "Italian",
            "ja" to "Japanese", "ko" to "Korean", "nl" to "Dutch", "pl" to "Polish", "pt" to "Portuguese", "vi" to "Vietnamese", "zh" to "Chinese",
        ),
        files = listOf(
            ModelFile(
                AUDIO_CPP_REPOSITORY, "d10b30545a7488e023baf7e34833c26a431734d7",
                path = "Cohere-Transcribe-2-GGUF/cohere-transcribe-2.0-nano-q8_0.gguf",
                name = "cohere-transcribe-2.0-nano-q8_0.gguf",
                bytes = 544_394_400,
                sha256 = "c2df7d2113cb12d230e04153ffc3610284f69d5eeb7b7f9735492ce5ef039fbe",
            ),
        ),
    ),
    Model(
        id = "qwen3-asr-0.6b-q8",
        name = "Qwen3-ASR 0.6B",
        reader = Reader.AUDIO_CPP,
        family = "qwen3_asr",
        accuracy = 4,
        chineseAccuracy = 2,
        holdsMb = 1870,
        files = listOf(
            ModelFile(
                AUDIO_CPP_REPOSITORY, AUDIO_CPP_REVISION,
                path = "Qwen3-ASR-0.6B-GGUF/qwen3-asr-0.6b-q8_0.gguf",
                name = "qwen3-asr-0.6b-q8_0.gguf",
                bytes = 1_151_272_416,
                sha256 = "6c44ec2fb4cee513892d7863c1fcc3ea6b699ffa4d899b0ef4ab19956d9544f7",
                // ModelScope keeps only a later version of this file (larger by 7,552 bytes, another checksum: seen
                // 2026-10-25), and has no history to ask for this one: from there it never checks out.
                onModelScope = false,
            ),
        ),
    ),
    Model(
        id = "llama-qwen3-asr-0.6b-q8",
        lentAs = "qwen3-asr-0.6b-q8",
        name = "Qwen3-ASR 0.6B",
        reader = Reader.LLAMA_CPP,
        family = "qwen3_asr",
        accuracy = 4,
        chineseAccuracy = 2,
        holdsMb = 1300,
        files = listOf(
            ModelFile(
                LLAMA_CPP_SMALL, LLAMA_CPP_SMALL_REVISION,
                path = "Qwen3-ASR-0.6B-Q8_0.gguf",
                name = "llama-qwen3-asr-0.6b-q8_0.gguf",
                bytes = 804_749_248,
                sha256 = "bca259818b50ca7c4c05e9bdb35a5dc04fa039653a6d6f3f0f331f96f6aa1971",
            ),
            ModelFile(
                LLAMA_CPP_SMALL, LLAMA_CPP_SMALL_REVISION,
                path = "mmproj-Qwen3-ASR-0.6B-Q8_0.gguf",
                name = "llama-qwen3-asr-0.6b-q8_0-mmproj.gguf",
                bytes = 214_392_480,
                sha256 = "41a342b5e4c514e968cb756de6cd1b7be39eff43c44c57a2ef5fc6522e36603d",
            ),
        ),
    ),
    Model(
        id = "qwen3-asr-1.7b-q8",
        name = "Qwen3-ASR 1.7B",
        reader = Reader.AUDIO_CPP,
        family = "qwen3_asr",
        accuracy = 2,
        chineseAccuracy = 1,
        note = "中文最准",
        holdsMb = 4000,
        files = listOf(
            ModelFile(
                AUDIO_CPP_REPOSITORY, AUDIO_CPP_REVISION,
                path = "Qwen3-ASR-1.7B-GGUF/qwen3-asr-1.7b-q8_0.gguf",
                name = "qwen3-asr-1.7b-q8_0.gguf",
                bytes = 2_473_010_048,
                sha256 = "da4fc2ac7f24dee784d1684eb1f35836cdbf559519452ae11777670734c0a4f8",
                // ModelScope keeps only a later version of this file (larger by 7,552 bytes, another checksum: seen
                // 2026-10-25), and has no history to ask for this one: from there it never checks out.
                onModelScope = false,
            ),
        ),
    ),
    Model(
        id = "llama-qwen3-asr-1.7b-q8",
        lentAs = "qwen3-asr-1.7b-q8",
        name = "Qwen3-ASR 1.7B",
        reader = Reader.LLAMA_CPP,
        family = "qwen3_asr",
        accuracy = 2,
        chineseAccuracy = 1,
        note = "中文最准",
        holdsMb = 3200,
        files = listOf(
            ModelFile(
                LLAMA_CPP_LARGE, LLAMA_CPP_LARGE_REVISION,
                path = "Qwen3-ASR-1.7B-Q8_0.gguf",
                name = "llama-qwen3-asr-1.7b-q8_0.gguf",
                bytes = 2_165_034_944,
                sha256 = "58e22d0532d4eacaf034cfac17a6fed159f37c41390c710186783be439d1fc57",
            ),
            ModelFile(
                LLAMA_CPP_LARGE, LLAMA_CPP_LARGE_REVISION,
                path = "mmproj-Qwen3-ASR-1.7B-Q8_0.gguf",
                name = "llama-qwen3-asr-1.7b-q8_0-mmproj.gguf",
                bytes = 355_709_344,
                sha256 = "46c1d533af3f354ceb37ce855dbceff7da7fa7cf1e6a523df3b13440bd164c0d",
            ),
        ),
    ),
)

private const val HUNYUAN3 = "tencent/Hy-MT3-1.8B-GGUF"
private const val HUNYUAN3_REVISION = "02969629feae5b30a9c084179517a5de188f8862"
private const val HUNYUAN = "tencent/Hy-MT2-1.8B-GGUF"
private const val HUNYUAN_REVISION = "a0c709d9fac510f2c807aa3af52872340dc37a4a"
private const val STREAM_REVISE = "febilly/Hy-MT2-1.8B-StreamRevise-v4-GGUF"
private const val STREAM_REVISE_REVISION = "e831109ad7153a2476d298f2cb14ab930b5e9b4f"
private const val INDEX_TRANSLATE = "IndexTeam/Index-Translate-2B-GGUF"
private const val INDEX_TRANSLATE_REVISION = "449c9e6457b3632d328c6cbb78ae8e8e0c8059a5"
private const val PLAMO = "pfnet/plamo-3-translate-2b-GGUF"
private const val PLAMO_REVISION = "4e4500666915b3a2cc0d667b64d9745c0821b63c"
private const val PLAMO_SMALL = "pfnet/plamo-3-translate-0.8b-GGUF"
private const val PLAMO_SMALL_REVISION = "e11a613b483edceab3450941f18cc79307fc93e9"
private const val GEMMA = "unsloth/gemma-4-E2B-it-GGUF"
private const val GEMMA_REVISION = "0314792d7f1f7e229411f620751375812bb9faf2"

/**
 * The text models: the desktop app's own translation and feedback models — the same files, by the same checksums
 * (`TRANSLATORS` and `COACHES` in electron/native-engine.js), under the desktop's own names for them (`id`), which
 * is what a computer asks for them by and what it picks its words to each by (`translatorRequest`,
 * `NATIVE_COACH_EXTRA`). llama.cpp's server runs them, on the processor.
 *
 * Every one that is downloaded is lent while the phone is shared; none is chosen, and none is loaded before it is
 * asked for (`Share.ensure`). The smaller translator first, as the recognizers stand. `accuracy` is their order on
 * the desktop's own measurement (thirty sentences of Japanese talk into Chinese, 2026-10-05: serious errors in
 * about 3 for Index-Translate and 8 for Hunyuan MT 2), not anything a phone measured.
 *
 * All three are on Hugging Face, on its mirror and on ModelScope: each address was asked for the first bytes of
 * its file and answered with the file's right length (2026-10-13, from outside mainland China).
 *
 * `holdsMb`: the two translators were measured on the F22 Pro with the armv8.2 server, which rewrites a model's
 * Q4_K weights into a copy of its own at loading — that copy is the memory, and the speed (NOTES.md, 2026-10-12:
 * 1190 and 1541 MB, against 309 and 338 MB for a server that does not rewrite them and reads half as fast; lent
 * from the app on 2026-10-13, Hunyuan MT 2 held 1212 MB). Gemma's was never measured on any phone: it is its file
 * and what Index-Translate holds beyond its own.
 */
val TEXT_MODELS = listOf(
    // PLaMo 3 Translate (Preferred Networks), free for non-commercial use only: the 2B reads the most natural of the
    // desktop's translators, the 0.8B is the lightest. llama.cpp b12182 or later reads its tokenizer.
    Model(
        id = "plamo-3-translate-0.8b",
        name = "PLaMo 3 Translate 0.8B",
        reader = Reader.LLAMA_CPP,
        family = "plamo",
        task = Task.TRANSLATE,
        accuracy = 3,
        note = "最轻 · 非商业使用",
        holdsMb = 720,
        files = listOf(
            ModelFile(
                PLAMO_SMALL, PLAMO_SMALL_REVISION,
                path = "plamo-3-translate-0.8b-Q4_K_M.gguf",
                name = "plamo-3-translate-0.8b-Q4_K_M.gguf",
                bytes = 573_125_696,
                sha256 = "ff10c4aed0c478af8be61fe4d22fb463c0f639acfc168012062efba35ccbdd48",
            ),
        ),
    ),
    // Hunyuan MT 3: the desktop's measurement (2026-12-02) put it level with Index-Translate on serious errors and
    // before MT 2, in 102 languages. Its memory is MT 2's scaled by the file, not measured on a phone.
    Model(
        id = "hy-mt3-1.8b",
        name = "Hunyuan MT 3 1.8B",
        reader = Reader.LLAMA_CPP,
        family = "hunyuan",
        task = Task.TRANSLATE,
        accuracy = 2,
        holdsMb = 1440,
        files = listOf(
            ModelFile(
                HUNYUAN3, HUNYUAN3_REVISION,
                path = "Hy-MT3-1.8B-Q4_K_M.gguf",
                name = "Hy-MT3-1.8B-Q4_K_M.gguf",
                bytes = 1_348_432_160,
                sha256 = "bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942",
                modelScope = "Tencent-Hunyuan/Hy-MT3-1.8B-GGUF",
            ),
        ),
    ),
    Model(
        id = "hy-mt2-1.8b",
        name = "Hunyuan MT 2 1.8B",
        reader = Reader.LLAMA_CPP,
        family = "hunyuan",
        task = Task.TRANSLATE,
        accuracy = 2,
        holdsMb = 1210,
        files = listOf(
            ModelFile(
                HUNYUAN, HUNYUAN_REVISION,
                path = "Hy-MT2-1.8B-Q4_K_M.gguf",
                name = "Hy-MT2-1.8B-Q4_K_M.gguf",
                bytes = 1_133_080_448,
                sha256 = "dc5f44fcf1fa496ee7ad725982c0c8c553a4de00259b53af84c4b89fb0c06699",
                modelScope = "Tencent-Hunyuan/Hy-MT2-1.8B-GGUF",
            ),
        ),
    ),
    // Hunyuan MT 2 tuned to translate a sentence while it is still being said (febilly, Apache 2.0): the desktop
    // asks it for live drafts (`reviseRequest`). Its file is a little smaller than Hunyuan MT 2's, so it is held as
    // much. Hugging Face only: ModelScope has no copy.
    Model(
        id = "hy-mt2-streamrevise-v4",
        name = "Hunyuan MT 2 StreamRevise",
        reader = Reader.LLAMA_CPP,
        family = "hunyuan",
        task = Task.TRANSLATE,
        accuracy = 2,
        note = "边说边译 · 只译中英日",
        holdsMb = 1400,
        files = listOf(
            ModelFile(
                STREAM_REVISE, STREAM_REVISE_REVISION,
                path = "Hy-MT2-1.8B-StreamRevise-v4-Q4_K_M.gguf",
                name = "Hy-MT2-1.8B-StreamRevise-v4-Q4_K_M.gguf",
                bytes = 1_069_288_640,
                sha256 = "3bc3d83a15e9770338eee58183571f10b6af0adcef1bb65544feae4056266620",
                onModelScope = false,
            ),
        ),
    ),
    Model(
        id = "index-translate-2b",
        name = "Index-Translate 2B",
        reader = Reader.LLAMA_CPP,
        family = "index",
        task = Task.TRANSLATE,
        accuracy = 1,
        note = "更准",
        holdsMb = 1541,
        files = listOf(
            ModelFile(
                INDEX_TRANSLATE, INDEX_TRANSLATE_REVISION,
                path = "Index-Translate-2B.Q4_K_M.gguf",
                name = "Index-Translate-2B.Q4_K_M.gguf",
                bytes = 1_312_164_352,
                sha256 = "044b313d29342bd3b2c77cbb64023ca0d209bd9b3247763f9d162767ef2d746a",
            ),
        ),
    ),
    Model(
        id = "plamo-3-translate-2b",
        name = "PLaMo 3 Translate 2B",
        reader = Reader.LLAMA_CPP,
        family = "plamo",
        task = Task.TRANSLATE,
        accuracy = 2,
        note = "更自然 · 非商业使用",
        holdsMb = 2120,
        files = listOf(
            ModelFile(
                PLAMO, PLAMO_REVISION,
                path = "plamo-3-translate-2b-Q4_K_M.gguf",
                name = "plamo-3-translate-2b-Q4_K_M.gguf",
                bytes = 1_807_201_888,
                sha256 = "ac60fbb2e392349a6d3b53c7903655005377cf543703ad3869b31ab5d96a7ffb",
            ),
        ),
    ),
    Model(
        id = "gemma-4-e2b",
        name = "Gemma 4 E2B",
        reader = Reader.LLAMA_CPP,
        family = "gemma",
        task = Task.COACH,
        accuracy = 1,
        holdsMb = 3250,
        files = listOf(
            ModelFile(
                GEMMA, GEMMA_REVISION,
                path = "gemma-4-E2B-it-Q4_K_M.gguf",
                name = "gemma-4-E2B-it-Q4_K_M.gguf",
                bytes = 3_106_738_272,
                sha256 = "740185b21d22ceb83a11c3aa62ad5842ef32c70f6096d756bbee85a1e4ec34b8",
            ),
        ),
    ),
)

private const val VOICE_REVISION = "7a103b33f04120535bdfe97b5f65b79d3c90d708"
private const val CLONING_REVISION = "047ec541cc3f7e50c583acd56e0177ae286c4078"
private val QWEN_TTS_LANGUAGES = listOf("zh", "en", "ja", "ko", "de", "fr", "ru", "pt", "es", "it")

/** Qwen3-TTS Base, of either size: it speaks in the voice of a recording, and keeps eight recordings read at once. */
private val CLONING = Speech(QWEN_TTS_LANGUAGES, streams = true, clones = true, session = mapOf("qwen3_tts.voice_prompt_cache_slots" to "8"))

/**
 * The voice models: the desktop app's own (`VOICES` in electron/native-engine.js), the same files by the same
 * checksums, under the desktop's names for them, which is what a computer asks for them by and what it knows each
 * one's voices by. audio.cpp's server runs them, on the processor.
 *
 * `holdsMb` was not measured on a phone: the 0.6B held about 2.6 GB on an M2 Mac, and the desktop's graphics card
 * held about 3.1 GB for the 1.7B and 1.7 GB for Irodori; a little is added to the last two for the processor's side.
 */
val VOICE_MODELS = listOf(
    Model(
        id = "qwen3-tts-1.7b-customvoice-q8",
        name = "Qwen3-TTS 1.7B CustomVoice",
        reader = Reader.AUDIO_CPP,
        family = "qwen3_tts",
        task = Task.SPEAK,
        accuracy = 1,
        note = "自带音色",
        holdsMb = 3400,
        speech = Speech(
            QWEN_TTS_LANGUAGES, streams = true,
            voices = listOf("vivian", "serena", "uncle_fu", "ryan", "aiden", "ono_anna", "sohee").associateWith { it },
        ),
        files = listOf(
            ModelFile(
                AUDIO_CPP_REPOSITORY, VOICE_REVISION,
                path = "Qwen3-TTS-12Hz-1.7B-CustomVoice-GGUF/qwen3-tts-12hz-1.7b-customvoice-q8_0.gguf",
                name = "qwen3-tts-12hz-1.7b-customvoice-q8_0.gguf",
                bytes = 2_817_055_200,
                sha256 = "c8ac3f94b6e73f137c0e7ecc9270bc8faec7a476ff799b87e48844d1d0987ac3",
            ),
        ),
    ),
    // The same voices in the smaller model, from audio.cpp v0.9.7 on, fetched where audio.cpp's own list fetches it.
    Model(
        id = "qwen3-tts-0.6b-customvoice-q8",
        name = "Qwen3-TTS 0.6B CustomVoice",
        reader = Reader.AUDIO_CPP,
        family = "qwen3_tts",
        task = Task.SPEAK,
        accuracy = 1,
        note = "自带音色",
        holdsMb = 2300,
        speech = Speech(
            QWEN_TTS_LANGUAGES, streams = true,
            voices = listOf("vivian", "serena", "uncle_fu", "ryan", "aiden", "ono_anna", "sohee").associateWith { it },
        ),
        files = listOf(
            ModelFile(
                "estebanstifli/audio.cpp-gguf", "ebba44113306dc996012876fda7ea0f0bd21b8f0",
                path = "Qwen3-TTS-12Hz-0.6B-CustomVoice-GGUF/qwen3-tts-12hz-0.6b-customvoice-q8_0.gguf",
                name = "qwen3-tts-12hz-0.6b-customvoice-q8_0.gguf",
                bytes = 1_710_439_392,
                sha256 = "7ab6102b0192cc140473334ff69eaabb862b78e3472ee824419092f21859416d",
            ),
        ),
    ),
    // It has no packaged voices: asked with none, every sentence came in another voice. A voice is a description it
    // is told with each sentence, which keeps it the same one. A sentence comes whole, as on the desktop.
    Model(
        id = "irodori-tts-v4.1-small-mf-q8",
        name = "Irodori-TTS v4.1 Small",
        reader = Reader.AUDIO_CPP,
        family = "irodori_tts",
        task = Task.SPEAK,
        accuracy = 1,
        note = "只说日语",
        holdsMb = 2100,
        speech = Speech(
            listOf("ja"),
            voices = mapOf("woman" to "落ち着いた若い女性。やさしく自然に話している。", "man" to "落ち着いた大人の男性。穏やかに自然に話している。"),
            voiceAs = "instruct", always = mapOf("no_ref" to true),
        ),
        files = listOf(
            ModelFile(
                AUDIO_CPP_REPOSITORY, VOICE_REVISION,
                path = "Irodori-TTS-v4-Small-GGUF/irodori-tts-v4.1-small-mf-q8_0.gguf",
                name = "irodori-tts-v4.1-small-mf-q8_0.gguf",
                bytes = 1_368_276_320,
                sha256 = "a450c277a29b771bde3ceb21fd753bfb9a61c93aef952e0a3b20ad8d3facbbcd",
            ),
        ),
    ),
    Model(
        id = "qwen3-tts-1.7b-base-q8",
        name = "Qwen3-TTS 1.7B Base",
        reader = Reader.AUDIO_CPP,
        family = "qwen3_tts",
        task = Task.SPEAK,
        accuracy = 1,
        note = "用你的声音",
        holdsMb = 3400,
        speech = CLONING,
        files = listOf(
            ModelFile(
                AUDIO_CPP_REPOSITORY, CLONING_REVISION,
                path = "Qwen3-TTS-12Hz-1.7B-Base-GGUF/qwen3-tts-12hz-1.7b-base-q8_0_v2.gguf",
                name = "qwen3-tts-12hz-1.7b-base-q8_0_v2.gguf",
                bytes = 2_695_186_240,
                sha256 = "92641a8022d521efd79a5db45e952589b3f2b781680f9abfcf26f075d37b86c6",
            ),
        ),
    ),
    Model(
        id = "qwen3-tts-0.6b-base-q8",
        name = "Qwen3-TTS 0.6B Base",
        reader = Reader.AUDIO_CPP,
        family = "qwen3_tts",
        task = Task.SPEAK,
        accuracy = 1,
        note = "用你的声音 · 更轻",
        holdsMb = 2600,
        speech = CLONING,
        files = listOf(
            ModelFile(
                AUDIO_CPP_REPOSITORY, CLONING_REVISION,
                path = "Qwen3-TTS-12Hz-0.6B-Base-GGUF/qwen3-tts-12hz-0.6b-base-q8_0.gguf",
                name = "qwen3-tts-12hz-0.6b-base-q8_0.gguf",
                bytes = 1_991_217_728,
                sha256 = "c7d0e6c9485a25ae1f6a4c0796f0023230a0051c44cbd2bd05d73770f2cce637",
            ),
        ),
    ),
)

/** Every row of the screen, in the order of the screen. */
val ALL_MODELS = MODELS + TEXT_MODELS + VOICE_MODELS

/**
 * Where the models are kept — the app's own folder on shared storage, which goes when the app is removed — and how
 * they get there (`Downloads`).
 */
class ModelStore(context: Context) {
    private val downloads = Downloads(File(context.getExternalFilesDir(null), "models"))
    val folder: File get() = downloads.folder

    fun fileOf(file: ModelFile) = downloads.fileOf(file)

    /** Whole and of the right size. (Its checksum was looked at when it was fetched.) */
    fun has(file: ModelFile) = downloads.has(file)

    /** Every file of it is here. */
    fun has(model: Model) = model.files.all { has(it) }

    /** Bytes here so far, of a download begun: the files that are whole, and what there is of the one in hand. */
    fun begun(model: Model): Long = model.files.sumOf { downloads.begun(it) }

    /**
     * Takes a model off the phone, when the person asks: its files, and what there is of a download of them. A file
     * that another model here also reads stays.
     */
    fun remove(model: Model, all: List<Model>) {
        val kept = all.filter { it !== model && has(it) }.flatMap { other -> other.files.map { fileOf(it).name } }.toSet()
        for (file in model.files) if (fileOf(file).name !in kept) downloads.remove(file)
    }

    /**
     * How a download stands: the bytes had of the whole model, how many come in a second, where from (blank while
     * that is being found out), and which of the model's files it is at.
     */
    class Progress(val had: Long, val perSecond: Long, val from: String, val file: Int, val files: Int)

    /**
     * Fetches a model: each of its files in turn, the ones already here passed over, each checked to be the file it
     * should be before the next is begun. `onProgress` is told how it stands twice a second, and `onChecking` when a
     * file's download is over; `stopped` is asked between pieces of work, and what is had is kept when it says yes.
     */
    fun fetch(model: Model, onProgress: (Progress) -> Unit, onChecking: () -> Unit, stopped: () -> Boolean) {
        for ((index, file) in model.files.withIndex()) {
            if (stopped()) return
            if (has(file)) continue
            // Every file before this one is whole by now.
            val before = model.files.take(index).sumOf { it.bytes }
            downloads.fetch(file, { had, perSecond, from -> onProgress(Progress(before + had, perSecond, from, index + 1, model.files.size)) }, onChecking, stopped)
            // Stopped in the middle of it.
            if (!has(file)) return
        }
    }
}

/**
 * Files fetched into one folder: the models into theirs, a new version of the app into its own.
 *
 * A download is taken in several pieces at once, from whichever of the file's addresses is the faster for this
 * phone at this moment. One connection to either was slow enough for the first person who tried it to give up
 * ("太慢了", 2026-10-11): a file server gives each connection a share, and four take four shares. What each piece has
 * is written down beside the file, so a download that was stopped goes on where every piece left off.
 */
class Downloads(val folder: File) {
    init {
        folder.mkdirs()
    }

    fun fileOf(file: Fetched) = File(folder, file.name)
    private fun partOf(file: Fetched) = File(folder, "${file.name}.part")
    private fun notesOf(file: Fetched) = File(folder, "${file.name}.part.pieces")

    /** Whole and of the right size. (Its checksum was looked at when it was fetched.) */
    fun has(file: Fetched) = fileOf(file).length() == file.bytes

    /** The file gone, and what there was of a download of it. */
    fun remove(file: Fetched) {
        for (it in listOf(fileOf(file), partOf(file), notesOf(file))) it.delete()
    }

    /** Bytes of it here so far: all of it, or what there is of a download begun. */
    fun begun(file: Fetched): Long = if (has(file)) file.bytes else piecesOf(file).sumOf { it.at - it.start }

    /** A stretch of the file, `start` to `end`, of which everything before `at` is here. */
    private class Piece(val start: Long, @Volatile var at: Long, val end: Long)

    /**
     * One file: fetched in pieces, then checked. `onProgress` is told the bytes had of this file, the speed and the
     * source (blank while that is being found out) twice a second, and `onChecking` when the download is over;
     * `stopped` is asked between pieces of work, and what is had is kept when it says yes.
     */
    fun fetch(file: Fetched, onProgress: (Long, Long, String) -> Unit, onChecking: () -> Unit, stopped: () -> Boolean) {
        val part = partOf(file)
        val pieces = piecesOf(file)
        val had = AtomicLong(pieces.sumOf { it.at - it.start })
        // The file at its full length from the start: each piece writes at its own place in it.
        RandomAccessFile(part, "rw").use { it.setLength(file.bytes) }
        save(file, pieces)

        val open = pieces.filter { it.at < it.end }
        if (open.isNotEmpty()) {
            onProgress(had.get(), 0, "")
            val sources = fastestFirst(file.addresses(), file.bytes, stopped)
            if (stopped()) return
            val failure = AtomicReference<IOException?>(null)
            val from = AtomicReference(sources.first().name)
            val workers = open.map { piece ->
                thread(name = "piece-${piece.start}") {
                    var last: IOException? = null
                    // The addresses in turn, the faster first: one that brought something is asked for the rest, one
                    // that brought nothing is left for the next. A piece that breaks off — as a long one does, on a
                    // poor line — goes on by itself; it is the download's failure only once every address has been
                    // asked twice in a row for nothing. (The desktop does the same: electron/fetch-file.js.)
                    var at = 0
                    var barren = 0
                    while (barren < sources.size * ROUNDS_IN_VAIN) {
                        if (stopped() || failure.get() != null) return@thread
                        val source = sources[at % sources.size]
                        val before = piece.at
                        try {
                            pull(source, part, piece, file.bytes, had, stopped)
                            if (piece.at >= piece.end || stopped()) return@thread
                        } catch (error: Exception) {
                            last = IOException("${source.name}：${error.message ?: error.javaClass.simpleName}")
                        }
                        if (piece.at > before) { barren = 0; from.set(source.name) } else { barren += 1; at += 1 }
                    }
                    failure.compareAndSet(null, last ?: IOException("下载中断了"))
                }
            }
            // Told from here: how fast, over the last few seconds; and written down, for a download that is stopped.
            val seen = ArrayDeque<Pair<Long, Long>>()
            var saved = 0L
            while (workers.any { it.isAlive }) {
                Thread.sleep(REPORT_EVERY_MS)
                val now = System.currentTimeMillis()
                seen += now to had.get()
                while (seen.size > 1 && now - seen.first().first > SPEED_OVER_MS) seen.removeFirst()
                val (since, then) = seen.first()
                onProgress(had.get(), if (now > since) (had.get() - then) * 1000 / (now - since) else 0, from.get())
                if (now - saved > SAVE_EVERY_MS) { saved = now; save(file, pieces) }
            }
            save(file, pieces)
            if (stopped()) return
            failure.get()?.let { throw it }
        }
        if (pieces.any { it.at < it.end }) throw IOException("没有下完，再点一次接着下")

        onChecking()
        if (sha256Of(part, stopped) != file.sha256) {
            if (stopped()) return
            // Not the file: nothing of it is worth keeping.
            part.delete()
            notesOf(file).delete()
            throw IOException("下载到的文件不对，已删掉，请再下一次")
        }
        if (!part.renameTo(fileOf(file))) throw IOException("存不下来")
        notesOf(file).delete()
    }

    /**
     * The addresses, the one that brings the most in a few seconds first. All are asked for the same first megabyte
     * at once; one that does not answer is last. (From mainland China Hugging Face does not answer at all; behind a
     * proxy it may, slowly, and ModelScope slower still: no rule about where the phone is knows which, and a megabyte
     * from each does.)
     *
     * This only orders them. None answering in these few seconds is not yet a failure — from an exit in Beijing,
     * 2026-10-12, ModelScope took up to three seconds to begin, and a poorer line takes longer: the pieces then ask
     * in the order given, with the patience of a download, and say what stopped them.
     */
    private fun fastestFirst(sources: List<Source>, expected: Long, stopped: () -> Boolean): List<Source> {
        if (sources.size < 2) return sources
        val speeds = LongArray(sources.size)
        sources.mapIndexed { index, source ->
            thread(name = "try-${source.name}") { speeds[index] = runCatching { speedOf(source, expected, stopped) }.getOrDefault(0L) }
        }.forEach { it.join() }
        return sources.indices.sortedByDescending { speeds[it] }.map { sources[it] }
    }

    /** Bytes a second, over the first megabyte of the file or a few seconds, whichever ends first. */
    private fun speedOf(source: Source, expected: Long, stopped: () -> Boolean): Long {
        val connection = URL(source.address).openConnection() as HttpURLConnection
        connection.connectTimeout = TRY_FOR_MS.toInt()
        connection.readTimeout = TRY_FOR_MS.toInt()
        connection.setRequestProperty("Range", "bytes=0-${TRY_BYTES - 1}")
        val started = System.currentTimeMillis()
        try {
            if (connection.responseCode != HttpURLConnection.HTTP_PARTIAL) return 0
            // Another length is another file: what it brought would not check out, however quickly it came.
            if (!sameLength(connection, expected)) return 0
            var read = 0L
            connection.inputStream.use { input ->
                val buffer = ByteArray(1 shl 15)
                while (read < TRY_BYTES && System.currentTimeMillis() - started < TRY_FOR_MS && !stopped()) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    read += count
                }
            }
            val took = (System.currentTimeMillis() - started).coerceAtLeast(1)
            // It answered: ahead of one that did not, however little came in the time.
            return (read * 1000 / took).coerceAtLeast(1)
        } finally {
            connection.disconnect()
        }
    }

    /** Whether an answer to a range says the whole file is `expected` bytes long; one that does not say is taken at its word. */
    private fun sameLength(connection: HttpURLConnection, expected: Long): Boolean {
        val total = connection.getHeaderField("Content-Range")?.substringAfterLast('/')?.trim()?.toLongOrNull() ?: return true
        return total == expected
    }

    /** What one address brings of one piece, written at the piece's place in the file. */
    private fun pull(source: Source, part: File, piece: Piece, expected: Long, had: AtomicLong, stopped: () -> Boolean) {
        val connection = URL(source.address).openConnection() as HttpURLConnection
        connection.connectTimeout = 10_000
        connection.readTimeout = 20_000
        connection.setRequestProperty("Range", "bytes=${piece.at}-${piece.end - 1}")
        try {
            // Anything but the stretch asked for would be written in the wrong place.
            if (connection.responseCode != HttpURLConnection.HTTP_PARTIAL) throw IOException("回答 ${connection.responseCode}")
            // Another version of the file, at the same address: its bytes in this one's places would never check out,
            // and every try again would end the same way (ModelScope, 2026-10-25). The next address is asked instead.
            if (!sameLength(connection, expected)) throw IOException("这里的文件是另一个版本")
            RandomAccessFile(part, "rw").use { out ->
                out.seek(piece.at)
                connection.inputStream.use { input ->
                    val buffer = ByteArray(1 shl 16)
                    while (piece.at < piece.end && !stopped()) {
                        val read = input.read(buffer, 0, minOf(buffer.size.toLong(), piece.end - piece.at).toInt())
                        if (read < 0) break
                        out.write(buffer, 0, read)
                        piece.at += read
                        had.addAndGet(read.toLong())
                    }
                }
            }
            if (piece.at < piece.end && !stopped()) throw IOException("中途断了")
        } finally {
            connection.disconnect()
        }
    }

    /**
     * The pieces of a file's download: as they were written down; or, for a download begun before there were
     * pieces — one run of bytes from the start — that run and the rest in pieces; or, for none begun, the whole file
     * in pieces.
     */
    private fun piecesOf(file: Fetched): List<Piece> {
        val part = partOf(file)
        val notes = notesOf(file)
        if (!part.exists()) return planned(0, file.bytes)
        if (notes.exists()) {
            val read = runCatching {
                notes.readLines().filter { it.isNotBlank() }.map { line -> line.split(' ').map(String::toLong).let { Piece(it[0], it[1], it[2]) } }
            }.getOrNull()
            // Held to its shape: stretches end to end over the whole file, each with its mark inside it.
            val whole = read != null && read.isNotEmpty() && read.first().start == 0L && read.last().end == file.bytes &&
                read.zipWithNext().all { (a, b) -> a.end == b.start } && read.all { it.at in it.start..it.end }
            if (whole) return read!!
            return planned(0, file.bytes)
        }
        val run = part.length().coerceAtMost(file.bytes)
        return listOf(Piece(0, run, run)).filter { it.end > 0 } + planned(run, file.bytes)
    }

    private fun planned(from: Long, to: Long): List<Piece> {
        if (from >= to) return emptyList()
        val size = maxOf((to - from + PIECES - 1) / PIECES, PIECE_LEAST)
        return generateSequence(from) { it + size }.takeWhile { it < to }.map { Piece(it, it, minOf(it + size, to)) }.toList()
    }

    private fun save(file: Fetched, pieces: List<Piece>) {
        runCatching { notesOf(file).writeText(pieces.joinToString("\n") { "${it.start} ${it.at} ${it.end}" }) }
    }

    private fun sha256Of(file: File, stopped: () -> Boolean): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(1 shl 20)
            while (!stopped()) {
                val read = input.read(buffer)
                if (read < 0) break
                digest.update(buffer, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private companion object {
        /** Connections at once, and the least one of them is worth opening for. */
        const val PIECES = 4
        const val PIECE_LEAST = 32L * 1024 * 1024
        /** Every address is asked this many times in a row, with nothing to show for it, before a piece gives up. */
        const val ROUNDS_IN_VAIN = 2
        const val TRY_BYTES = 1024L * 1024
        const val TRY_FOR_MS = 5_000L
        const val REPORT_EVERY_MS = 500L
        const val SPEED_OVER_MS = 4_000L
        const val SAVE_EVERY_MS = 2_000L
    }
}
