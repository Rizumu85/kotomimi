/**
 * Fork: the app taught a little at a time, in place of one long tour (the user, 2026-11-30: "like a well-made game's
 * tutorial: slowly, a part at a time"). A lesson is one sentence beside one control, shown when that control is of use,
 * and learned by using it (or by "Got it"). One at a time, never during a run, and with room between two.
 *
 * Pure: what the app is doing comes in as `LessonState`; `LessonHint.tsx` reads it from the stores and draws the hint.
 */

export type LessonId = 'start' | 'subtitle-style' | 'modes' | 'fix-word' | 'reading-aids' | 'vrchat';

/** Where a lesson's control is drawn: the main window, or the subtitle strip (its own window on the desktop). */
export type LessonSurface = 'main' | 'subtitle';

export interface LessonState {
  /** Whether a run is on (its phase is not idle). */
  running: boolean;
  settingsOpen: boolean;
  /** A run has ended since the app was opened: what was said is on screen to look back at. */
  ranOnce: boolean;
  /** The subtitle strip is open. */
  subtitleOpen: boolean;
  /** VRChat's log was found: it runs on this computer. */
  vrchatFound: boolean;
  /** The run's two languages. */
  languages: readonly string[];
  learned: ReadonlySet<LessonId>;
}

export interface Lesson {
  id: LessonId;
  surface: LessonSurface;
  /** What it points at: a CSS selector; the last match where there are several (the newest line said). */
  anchor: string;
  /** Doing it: a press inside this (the anchor when absent) learns it. */
  doneOn?: string;
  /** A press on the anchor opens this part of the settings (`navigateToSettings`). */
  opens?: string;
  placement: 'top' | 'bottom' | 'left' | 'right';
  when(state: LessonState): boolean;
}

/** Languages whose text the reading aids help with: kana and romaji, pinyin, jyutping, romanized hangul. */
const READ_ALOUD_AIDED = /^(ja|zh|yue|ko)\b/i;

const idle = (s: LessonState) => !s.running && !s.settingsOpen;
const after = (id: LessonId) => (s: LessonState) => s.learned.has(id);

/** In the order they are taught. */
export const LESSONS: readonly Lesson[] = [
  // The strip's look, the first time it is open while no run is on: before the start, which the strip carries too.
  { id: 'subtitle-style', surface: 'subtitle', anchor: '[data-tour="subtitle-settings"]', placement: 'bottom', when: (s) => s.subtitleOpen && !s.running },
  { id: 'start', surface: 'main', anchor: '[data-tour="main-action"]', placement: 'top', when: (s) => idle(s) && !s.subtitleOpen },
  { id: 'modes', surface: 'main', anchor: '[data-tour="mode-picker"]', placement: 'top', when: (s) => idle(s) && after('start')(s) && s.ranOnce },
  {
    id: 'fix-word', surface: 'main', anchor: '.row-text.src', doneOn: '.word-fix-button', placement: 'bottom',
    when: (s) => idle(s) && after('start')(s) && s.ranOnce,
  },
  {
    id: 'reading-aids', surface: 'main', anchor: '[data-tour="display-settings"]', placement: 'bottom',
    when: (s) => idle(s) && after('start')(s) && s.ranOnce && s.languages.some((code) => READ_ALOUD_AIDED.test(code)),
  },
  { id: 'vrchat', surface: 'main', anchor: '[data-tour="settings-button"]', opens: 'vrchat', placement: 'bottom', when: (s) => idle(s) && s.vrchatFound },
];

export const LESSON_IDS: readonly LessonId[] = LESSONS.map((lesson) => lesson.id);

/** The lesson to show now: the first not learned whose moment it is. */
export function nextLesson(state: LessonState): Lesson | null {
  return LESSONS.find((lesson) => !state.learned.has(lesson.id) && lesson.when(state)) ?? null;
}

export const lessonOf = (id: LessonId): Lesson => LESSONS.find((lesson) => lesson.id === id)!;
