/**
 * Fork: how large a reading is drawn above its word, in ems of the word. A kana reading as large as it fits over its
 * own characters, up to `READING_MOST`: at half their size, readings were hard to make out in the headset (the user,
 * 2026-12-01), and one wider than its word spreads the word apart. Pinyin and Jyutping keep one size, `READING_LEAST`:
 * a syllable over each character, grown where short and not where long, made a line uneven (the same day). Pure.
 */
export const READING_LEAST = 0.5;
export const READING_MOST = 0.7;
/** What the reading's own padding takes, either side (`AnnotatedText.scss`), in ems of the reading. */
const PADDING = 0.4;
const KANA = /^[\u3040-\u30ffー]+$/u;
const FULL_WIDTH = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef々〆ヵヶ]/u;
/** A text's width in ems: a kana or a Han character is one, anything else a little over half. */
const width = (text: string): number => [...text].reduce((n, ch) => n + (FULL_WIDTH.test(ch) ? 1 : 0.56), 0);

export function readingSize(word: string, reading: string): number {
  if (!KANA.test(reading)) return READING_LEAST;
  const fits = width(word) / (width(reading) + PADDING);
  return Math.round(Math.min(READING_MOST, Math.max(READING_LEAST, fits)) * 100) / 100;
}
