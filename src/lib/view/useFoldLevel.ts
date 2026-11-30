import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

/**
 * Fork: how far a row folds to fit, measured rather than guessed from a breakpoint. Level 0 shows everything; each
 * level up is one more thing taken away (a label, say), and it goes up only while the row's content is wider than the
 * row. It comes back down once the row is as wide as the content was at the level below, so it does not flicker at
 * the edge. A fixed container width had folded the footer's labels with half the row still empty.
 *
 * `levels`: how many steps there are. `content`: whatever changes the content's width (the language, a label that
 * changes): the measuring starts again from nothing folded.
 */
export function useFoldLevel(ref: RefObject<HTMLElement | null>, levels: number, content: unknown = null): number {
  const [level, setLevel] = useState(0);
  // The width the content needed at each level, as measured when it no longer fit there.
  const needed = useRef<number[]>([]);

  useLayoutEffect(() => {
    needed.current = [];
    setLevel(0);
  }, [content]);

  useLayoutEffect(() => {
    const row = ref.current;
    if (!row) return;
    const check = () => {
      const width = row.clientWidth;
      if (width === 0) return; // not laid out (a hidden panel): nothing to say
      if (level < levels && row.scrollWidth > width + 1) {
        needed.current[level] = row.scrollWidth;
        setLevel(level + 1);
      } else if (level > 0 && width >= needed.current[level - 1]) {
        setLevel(level - 1);
      }
    };
    check();
    if (typeof ResizeObserver === 'undefined') return;
    // The row and what is in it: a label that grows overflows the row without the row changing size.
    const observer = new ResizeObserver(check);
    observer.observe(row);
    for (const child of Array.from(row.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [ref, level, levels]);

  return level;
}
