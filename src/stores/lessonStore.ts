/**
 * Fork: which lessons the user has learned (`src/lib/lessons/lessons.ts`), kept on this computer. A convenience of the
 * view, as the folded sections are: kept in localStorage, and nothing breaks where it cannot be.
 */
import { create } from 'zustand';
import { LESSON_IDS, type LessonId } from '../lib/lessons/lessons';

const KEY = 'kotomimi.lessons';

function read(): LessonId[] | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return null;
    const learned = (JSON.parse(raw) as { learned?: unknown }).learned;
    return Array.isArray(learned) ? learned.filter((id): id is LessonId => (LESSON_IDS as readonly string[]).includes(id)) : [];
  } catch {
    return [];
  }
}

function write(learned: readonly LessonId[]): void {
  try { localStorage.setItem(KEY, JSON.stringify({ learned })); } catch { /* kept for this run only */ }
}

interface LessonStore {
  /** Null until read: whether anything was ever kept tells a first use from one before lessons existed. */
  learned: readonly LessonId[] | null;
  /** When the last one was learned: the next waits a while. */
  learnedAt: number;
  /** One asked for from Help: shown now, whatever its moment. */
  asked: LessonId | null;
  /** The subtitle strip is open: its lessons are drawn there (`LessonHint`'s surface). */
  subtitleOpen: boolean;
  setSubtitleOpen(open: boolean): void;
  /** Read what is kept; with nothing kept, `seed` is what counts as learned (a user from before lessons). */
  load(seed: readonly LessonId[]): void;
  learn(id: LessonId): void;
  ask(id: LessonId): void;
  /** Help's "Restart guide": every lesson again. */
  reset(): void;
}

export const useLessonStore = create<LessonStore>()((set, get) => ({
  learned: null,
  learnedAt: 0,
  asked: null,
  subtitleOpen: false,
  setSubtitleOpen: (open) => set({ subtitleOpen: open }),
  load: (seed) => {
    if (get().learned !== null) return;
    const kept = read();
    if (kept === null) write(seed);
    set({ learned: kept ?? [...seed] });
  },
  learn: (id) => {
    const learned = get().learned ?? [];
    const next = learned.includes(id) ? learned : [...learned, id];
    write(next);
    set({ learned: next, learnedAt: Date.now(), asked: get().asked === id ? null : get().asked });
  },
  ask: (id) => set({ asked: id }),
  reset: () => {
    write([]);
    set({ learned: [], learnedAt: 0, asked: null });
  },
}));
