/**
 * Fork: conversation text with its reading aids — `<ruby>` over kanji, and a
 * romanization line under each line. `useAnnotation` answers null when there
 * is nothing to add (both switches off, a language with no aid, the Japanese
 * dictionary not loaded yet), and the caller then draws the text exactly as
 * it always did.
 */
import { Fragment, useEffect, useMemo, useSyncExternalStore } from 'react';
import { annotateText, holdLastReading, needsJapanese } from '../../lib/annotate/annotate';
import { japaneseTokenizer, loadJapanese, subscribeJapanese } from '../../lib/annotate/japaneseStore';
import { annotatedLanguage, isChinese } from '../../lib/annotate/script';
import { READING_LEAST, readingSize } from '../../lib/annotate/readingSize';
import type { AnnotatedLine } from '../../lib/annotate/types';
import { useAnnotationStore } from '../../stores/annotationStore';
import './AnnotatedText.scss';

/**
 * `text` as annotated lines, or null when it would be drawn no differently.
 * `language` is the row's (the leg's pair, or what the provider detected): it
 * decides only how a line of Han characters alone is read. Fork: `growing`, the
 * sentence is still being heard: its last word's reading waits for its end.
 */
export function useAnnotation(text: string, language: string | null | undefined, only?: 'readings' | 'roman', growing = false): readonly AnnotatedLine[] | null {
  // Fork: `only` asks for the readings above the words alone, or the romanization alone (a marked correction writes
  // its pieces with readings, and one romanization under the whole: `Correction.tsx`).
  const furigana = useAnnotationStore((s) => s.furigana) && only !== 'roman';
  const roman = useAnnotationStore((s) => s.romanization) && only !== 'readings';
  const romanOff = useAnnotationStore((s) => s.romanizationOff);
  const pinyinOn = useAnnotationStore((s) => s.pinyin);
  const pinyin = pinyinOn && only !== 'roman';
  const jyutping = useAnnotationStore((s) => s.jyutping) && only !== 'roman';
  const hint = annotatedLanguage(language);
  const chinese = isChinese(language);
  const wantsJapanese = needsJapanese(text, { furigana, roman, romanOff, language: hint, chinese });
  // The snapshot is the tokenizer alone: a load that fails changes nothing a row draws, so it re-renders none.
  const japanese = useSyncExternalStore(subscribeJapanese, japaneseTokenizer, japaneseTokenizer);
  useEffect(() => {
    if (wantsJapanese) loadJapanese();
  }, [wantsJapanese]);
  return useMemo(() => {
    if (!furigana && !roman && !pinyin && !jyutping) return null;
    const annotated = annotateText(text, { furigana, roman, romanOff, pinyin, jyutping, language: hint, chinese, japanese });
    const lines = growing ? holdLastReading(annotated) : annotated;
    return lines.some((line) => line.roman !== undefined || line.parts.some((part) => part.ruby !== undefined)) ? lines : null;
  }, [text, furigana, roman, romanOff, pinyin, jyutping, hint, chinese, japanese, growing]);
}

export interface AnnotatedLinesProps {
  lines: readonly AnnotatedLine[];
  /** Inside flowing text (the subtitle's bands): the block sits in the line instead of breaking it. */
  inline?: boolean;
  className?: string;
}

/** A reading above its word, as large as it fits there where it is kana (`readingSize`). */
function Reading({ word, reading }: { word: string; reading: string }) {
  const size = readingSize(word, reading);
  return <rt style={size === READING_LEAST ? undefined : { fontSize: `${size}em` }}>{reading}</rt>;
}

export function AnnotatedLines({ lines, inline = false, className }: AnnotatedLinesProps) {
  return (
    <span className={`annot${inline ? ' annot--inline' : ''}${className ? ` ${className}` : ''}`}>
      {lines.map((line, i) => (
        // Inline, a line with a romanization is a block of its own, the romanization under it; one without flows on
        // with the text around it, as an unread line would. Kept a block, the grammar feedback's corrected sentence
        // read with furigana took its explanation with it: the explanation began under it, mid-strip, and the row,
        // rolled to its last line, showed only that (2026-10-22).
        <span className={`annot-line${line.roman ? ' annot-line--roman' : ''}`} key={i}>
          {inline && i > 0 && ' '}
          <span className="annot-text">
            {line.parts.map((part, j) => (part.ruby === undefined
              ? <Fragment key={j}>{part.text}</Fragment>
              : <ruby key={j}>{part.text}<Reading word={part.text} reading={part.ruby} /></ruby>))}
          </span>
          {line.roman !== undefined && line.roman !== '' && <span className="annot-roman">{line.roman}</span>}
        </span>
      ))}
    </span>
  );
}
