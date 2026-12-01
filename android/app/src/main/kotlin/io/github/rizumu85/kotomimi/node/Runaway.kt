package io.github.rizumu85.kotomimi.node

/**
 * Where an answer lost its way: the desktop app's `runawayAt` (src/providers/openai/runaway.ts), letter for letter.
 * A small model now and then writes the same few letters over and over until its tokens run out, and the phone does
 * one thing at a time: every later sentence waits for it. An answer is cut where its end is one short thing said
 * again and again (eight times or more, forty letters or more) and it has already grown far past what its sentence
 * could need (three letters for each of the sentence's, and twenty).
 */
object Runaway {
    private const val UNIT_MOST = 20
    private const val RUN_REPEATS = 8
    private const val RUN_LETTERS = 40

    /**
     * Where to cut `answer`, the answer to `sentence` so far, as a count of its UTF-16 units; -1 where it has not
     * lost its way. What is kept of the repeating is about as long as the sentence, and three times the thing at least.
     */
    fun at(answer: String, sentence: String): Int {
        val letters = answer.codePoints().toArray()
        val said = sentence.codePointCount(0, sentence.length)
        if (letters.size <= said * 3 + 20) return -1
        val end = letters.size
        for (unit in 1..UNIT_MOST) {
            // How far back from the end every letter is the one `unit` before it.
            var from = end - unit
            while (from > 0 && letters[from - 1] == letters[from - 1 + unit]) from -= 1
            val run = end - from
            if (run < RUN_LETTERS || run < unit * RUN_REPEATS) continue
            val kept = maxOf(unit * 3, maxOf(0, said - from) / unit * unit)
            return answer.offsetByCodePoints(0, from + kept)
        }
        return -1
    }
}
