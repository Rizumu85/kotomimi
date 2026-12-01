import { describe, expect, it } from 'vitest';
import { READING_LEAST, READING_MOST, readingSize } from './readingSize';

describe('how large a reading is drawn above its word (fork)', () => {
  it('draws a kana reading as large as it fits over its own characters, within the least and the most', () => {
    // One kana over one character: room to spare, so the most.
    expect(readingSize('行', 'い')).toBe(READING_MOST);
    // Three over two: a little larger than before.
    expect(readingSize('映画', 'えいが')).toBe(0.59);
    // As wide as its word already, or wider: as before, and the word spreads as it did.
    expect(readingSize('友達', 'ともだち')).toBe(READING_LEAST);
    expect(readingSize('新', 'あたら')).toBe(READING_LEAST);
  });

  it('keeps pinyin and Jyutping one size, short or long', () => {
    expect(readingSize('我', 'wǒ')).toBe(READING_LEAST);
    expect(readingSize('想', 'xiǎng')).toBe(READING_LEAST);
    expect(readingSize('食', 'sik6')).toBe(READING_LEAST);
  });
});
