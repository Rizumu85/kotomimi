#include "TextShim.h"

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

#include "llama.h"
#include "common/chat.h"
#include "common/common.h"
#include "common/sampling.h"

struct kt_model {
    llama_model *model = nullptr;
    llama_context *context = nullptr;
    common_chat_templates_ptr templates;
    int size = 0;
};

static void say(char *error, int length, const std::string &why) {
    if (!error || length <= 0) return;
    std::strncpy(error, why.c_str(), (size_t)length - 1);
    error[length - 1] = 0;
}

static double since(std::chrono::steady_clock::time_point from) {
    return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - from).count();
}

// The letters of UTF-8 `text`, each with the byte it starts at, and one more start after the last: a letter whose
// bytes have not all come yet (a token may end inside one) is left out.
static void letters_of(const std::string &text, std::vector<uint32_t> &letters, std::vector<size_t> &starts) {
    size_t at = 0;
    while (at < text.size()) {
        const unsigned char lead = (unsigned char)text[at];
        const size_t length = lead < 0x80 ? 1 : (lead >> 5) == 0x6 ? 2 : (lead >> 4) == 0xE ? 3 : (lead >> 3) == 0x1E ? 4 : 1;
        if (at + length > text.size()) break;
        uint32_t letter = length == 1 ? lead : lead & (0xFF >> (length + 1));
        for (size_t i = 1; i < length; i++) letter = (letter << 6) | ((unsigned char)text[at + i] & 0x3F);
        letters.push_back(letter);
        starts.push_back(at);
        at += length;
    }
    starts.push_back(at);
}

// Where an answer lost its way, as a byte of it; -1 where it has not: the desktop app's `runawayAt`
// (src/providers/openai/runaway.ts), letter for letter. A small model now and then writes the same few letters over and
// over until its tokens run out, and this device does one thing at a time: every later sentence waits for it. Cut
// where the end is one short thing said again and again (eight times or more, forty letters or more) and the answer
// has grown far past what its sentence could need (three letters for each of the sentence's, and twenty). What is
// kept of the repeating is about as long as the sentence, and three times the thing at least.
static long runaway_at(const std::string &answer, size_t said) {
    std::vector<uint32_t> letters;
    std::vector<size_t> starts;
    letters_of(answer, letters, starts);
    const size_t end = letters.size();
    if (end <= said * 3 + 20) return -1;
    for (size_t unit = 1; unit <= 20; unit++) {
        // How far back from the end every letter is the one `unit` before it.
        size_t from = end - unit;
        while (from > 0 && letters[from - 1] == letters[from - 1 + unit]) from--;
        const size_t run = end - from;
        if (run < 40 || run < unit * 8) continue;
        const size_t kept = std::max(unit * 3, (said > from ? said - from : 0) / unit * unit);
        return (long)starts[std::min(from + kept, end)];
    }
    return -1;
}

static size_t letter_count(const char *text) {
    size_t count = 0;
    for (const char *at = text; *at; at++) if (((unsigned char)*at & 0xC0) != 0x80) count++;
    return count;
}

extern "C" void kt_backend_init(void) {
    llama_backend_init();
    // Only what goes wrong is told, on the console.
    llama_log_set([](ggml_log_level level, const char *text, void *) {
        if (level >= GGML_LOG_LEVEL_WARN) fputs(text, stderr);
    }, nullptr);
}

extern "C" kt_model *kt_model_load(const char *path, int context, char *error, int error_length) {
    auto made = new kt_model();
    llama_model_params mp = llama_model_default_params();
    mp.n_gpu_layers = 999;
    made->model = llama_model_load_from_file(path, mp);
    if (!made->model) { delete made; say(error, error_length, "the model could not be loaded"); return nullptr; }
    llama_context_params cp = llama_context_default_params();
    cp.n_ctx = (uint32_t)context;
    cp.n_batch = 512;
    cp.n_ubatch = 512;
    cp.n_threads = 4;
    cp.n_threads_batch = 4;
    made->context = llama_init_from_model(made->model, cp);
    if (!made->context) { llama_model_free(made->model); delete made; say(error, error_length, "no room for the model's context"); return nullptr; }
    made->size = context;
    try {
        made->templates = common_chat_templates_init(made->model, "");
    } catch (const std::exception &e) {
        kt_model_free(made);
        say(error, error_length, std::string("the model's chat template could not be read: ") + e.what());
        return nullptr;
    }
    return made;
}

extern "C" void kt_model_free(kt_model *model) {
    if (!model) return;
    model->templates.reset();
    if (model->context) llama_free(model->context);
    if (model->model) llama_model_free(model->model);
    delete model;
}

extern "C" void kt_free(char *text) { free(text); }

extern "C" char *kt_answer(kt_model *m, const kt_message *messages, int count, kt_settings settings, kt_outcome *outcome,
                           volatile int *cancel, char *error, int error_length) {
    kt_outcome done = {};
    try {
        common_chat_templates_inputs inputs;
        for (int i = 0; i < count; i++) {
            common_chat_msg message;
            message.role = messages[i].role;
            message.content = messages[i].content;
            inputs.messages.push_back(message);
        }
        inputs.add_generation_prompt = true;
        inputs.use_jinja = true;
        inputs.reasoning_format = COMMON_REASONING_FORMAT_DEEPSEEK;
        if (settings.enable_thinking >= 0) {
            inputs.enable_thinking = settings.enable_thinking != 0;
            inputs.chat_template_kwargs["enable_thinking"] = settings.enable_thinking ? "true" : "false";
        }
        // Told as llama.cpp's server tells them: each value as JSON. The door lets through only a language's code
        // (letters and a hyphen), which needs no escaping.
        if (settings.source_lang) inputs.chat_template_kwargs["source_lang"] = std::string("\"") + settings.source_lang + "\"";
        if (settings.target_lang) inputs.chat_template_kwargs["target_lang"] = std::string("\"") + settings.target_lang + "\"";
        common_chat_params chat = common_chat_templates_apply(m->templates.get(), inputs);

        const llama_vocab *vocab = llama_model_get_vocab(m->model);
        // The template's own text with its special tokens read as such, what a person sent as plain text: a sentence
        // that spells out a control token is not one (llama.cpp b12182 keeps the two apart).
        std::vector<llama_token> prompt;
        bool first = true;
        for (const auto &part : chat.prompt.parts) {
            std::vector<llama_token> piece = common_tokenize(vocab, part.text, first, !part.is_input);
            prompt.insert(prompt.end(), piece.begin(), piece.end());
            first = false;
        }
        int room = m->size - (int)prompt.size();
        if (prompt.empty() || room < 16) { say(error, error_length, "the request is longer than the model's room"); return nullptr; }
        int most = settings.max_tokens > 0 ? std::min(settings.max_tokens, room) : room;

        llama_memory_clear(llama_get_memory(m->context), true);
        auto began = std::chrono::steady_clock::now();
        for (size_t at = 0; at < prompt.size(); at += 512) {
            int n = (int)std::min<size_t>(512, prompt.size() - at);
            if (llama_decode(m->context, llama_batch_get_one(prompt.data() + at, n)) != 0) {
                say(error, error_length, "the model could not read the request");
                return nullptr;
            }
        }
        done.read_tokens = (int)prompt.size();
        done.read_ms = since(began);

        common_params_sampling sampling;
        sampling.temp = settings.temperature;
        sampling.top_p = settings.top_p;
        sampling.top_k = settings.top_k;
        sampling.penalty_repeat = settings.repeat_penalty;
        sampling.seed = settings.seed;
        common_sampler *sampler = common_sampler_init(m->model, sampling);

        std::vector<std::string> stops;
        for (int i = 0; i < settings.stop_count; i++) stops.push_back(settings.stops[i]);
        for (const auto &stop : chat.additional_stops) stops.push_back(stop);

        std::string written;
        const long said = settings.sentence ? (long)letter_count(settings.sentence) : -1;
        auto writing = std::chrono::steady_clock::now();
        done.finish = 1;
        for (int n = 0; n < most; n++) {
            if (cancel && *cancel) { done.finish = 2; break; }
            llama_token token = common_sampler_sample(sampler, m->context, -1);
            common_sampler_accept(sampler, token, true);
            if (llama_vocab_is_eog(vocab, token)) { done.finish = 0; break; }
            written += common_token_to_piece(m->context, token, false);
            done.written_tokens++;
            bool stopped = false;
            for (const auto &stop : stops) {
                size_t at = written.find(stop);
                if (!stop.empty() && at != std::string::npos) { written.resize(at); stopped = true; break; }
            }
            if (stopped) { done.finish = 0; break; }
            if (said >= 0) {
                const long cut = runaway_at(written, (size_t)said);
                if (cut >= 0) { written.resize((size_t)cut); done.finish = 0; break; }
            }
            if (llama_decode(m->context, llama_batch_get_one(&token, 1)) != 0) { done.finish = 0; break; }
        }
        done.written_ms = since(writing);
        common_sampler_free(sampler);

        // What the model wrote, read as the server reads it: its thinking, where it thought, taken out.
        std::string text = written;
        try {
            common_chat_parser_params parsing(chat);
            // The template's own parser, as the server takes it: without it everything is content, the generation
            // prompt and the thinking with it.
            parsing.parser = chat.parser;
            text = common_chat_parse(common_chat_input(written), false, parsing).content;
        } catch (...) {
            size_t end = written.rfind("</think>");
            if (end != std::string::npos) text = written.substr(end + 8);
        }
        if (outcome) *outcome = done;
        char *out = (char *)malloc(text.size() + 1);
        std::memcpy(out, text.c_str(), text.size() + 1);
        return out;
    } catch (const std::exception &e) {
        say(error, error_length, std::string("the model could not answer: ") + e.what());
        return nullptr;
    }
}
