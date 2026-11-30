/**
 * Fork: a settings block folded to its head, so that more of the panel is seen at once. The whole head opens it;
 * the chevron at its end is the control a keyboard and a screen reader use, named by the block's title (open or
 * folded is said by `aria-expanded`). Whether it is open is kept as the user last left it on this computer — a
 * convenience, not a setting; until then `opened` decides. A link to the block (`targets`, the settings navigation's
 * names for it: the tour, a model's name elsewhere) opens it.
 *
 * It opens and folds in motion: the body grows from its head and fades in, and shrinks and fades out before it is
 * hidden; a press while it moves turns it from where it is (the user, 2026-11-28: the jump between the two was stiff).
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { ChevronDown } from 'lucide-react';
import { useSettingsNavigationTarget } from '../../../stores/settingsStore';
import './fold.scss';

const KEY = 'kotomimi.fold.';
const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';

export interface Fold {
  open: boolean;
  toggle(): void;
  /** On the head: a click anywhere on it, except on its help mark or another button, opens or folds the block. */
  head: { onClick(event: MouseEvent<HTMLElement>): void };
  /** On what folds away. */
  body: { id: string; hidden: boolean; ref(node: HTMLElement | null): void };
}

const stillness = (): boolean => {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return true; }
};

export function useFold(key: string, opened = false, targets: readonly string[] = []): Fold {
  const read = (): boolean | null => {
    try {
      const saved = localStorage.getItem(KEY + key);
      return saved === null ? null : saved === '1';
    } catch { return null; }
  };
  const [chosen, setChosen] = useState<boolean | null>(read);
  // Folded, but still shrinking: hidden once the motion ends.
  const [closing, setClosing] = useState(false);
  const id = useId();
  const open = chosen ?? opened;
  const target = useSettingsNavigationTarget();
  const linked = target !== null && targets.includes(target);
  useEffect(() => { if (linked) setChosen(true); }, [linked]);
  const toggle = () => {
    if (open) setClosing(true);
    setChosen(!open);
    try { localStorage.setItem(KEY + key, open ? '0' : '1'); } catch { /* not kept: for this visit only */ }
  };

  const node = useRef<HTMLElement | null>(null);
  const ref = useCallback((el: HTMLElement | null) => { node.current = el; }, []);
  const was = useRef(open);
  useLayoutEffect(() => {
    if (was.current === open) return;
    was.current = open;
    const el = node.current;
    if (!el || typeof el.animate !== 'function' || stillness()) {
      setClosing(false);
      return;
    }
    // The box as drawn: its height with its padding (the room under the head is the body's padding-top), and both go
    // to nothing together. Height alone, the padding stayed: 10 px more than the body at the start of a fold, 10 px
    // left at its end that dropped away when the body was hidden — the knock.
    const box = () => {
      const style = getComputedStyle(el);
      return { height: `${el.getBoundingClientRect().height}px`, paddingTop: style.paddingTop, paddingBottom: style.paddingBottom, opacity: Number(style.opacity) };
    };
    const none = { height: '0px', paddingTop: '0px', paddingBottom: '0px', opacity: 0 };
    // From where it is: nothing, where it was hidden; mid-way, where a press turned it while it moved.
    const moving = el.getAnimations().length > 0;
    const from = open && !moving ? none : box();
    for (const running of el.getAnimations()) running.cancel();
    const to = open ? { ...box(), opacity: 1 } : none;
    // Clipped on both axes: Chromium keeps a body's `overflow-clip-margin` (what reaches past it, the stage card's
    // library) only then; on one axis the library's last 12 px were cut off in the motion's first frame.
    const motion = el.animate(
      [
        { ...from, boxSizing: 'border-box', overflow: 'clip' },
        { ...to, boxSizing: 'border-box', overflow: 'clip' },
      ],
      // Folding settles as opening does: an easing that speeds up to the end stopped dead there, a knock.
      { duration: open ? 280 : 240, easing: EASE_OUT, fill: open ? 'none' : 'forwards' },
    );
    // Hidden in the frame the motion ends in: left to the next render, it showed whole for one frame first.
    if (!open) {
      motion.onfinish = () => {
        el.hidden = true;
        motion.cancel();
        setClosing(false);
      };
    }
  }, [open]);

  return {
    open,
    toggle,
    head: {
      onClick: (event) => {
        if ((event.target as HTMLElement).closest('button, a, input, select, label, [role="switch"], .tooltip-trigger')) return;
        toggle();
      },
    },
    body: { id, hidden: !open && !closing, ref },
  };
}

/** The chevron at a folding head's end: right while folded, down while open. */
export function FoldChevron({ fold, label }: { fold: Fold; label: string }) {
  return (
    <button type="button" className="kt-fold__chevron" aria-expanded={fold.open} aria-controls={fold.body.id} aria-label={label} onClick={fold.toggle}>
      <ChevronDown size={15} />
    </button>
  );
}
