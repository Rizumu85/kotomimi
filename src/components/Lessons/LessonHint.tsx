/**
 * Fork: the lesson of the moment (`src/lib/lessons/lessons.ts`), drawn as one small bubble beside its control, with a
 * soft ring on the control itself. Nothing is covered and nothing waits on it: the app goes on as before, and the
 * bubble goes when the control is used or "Got it" is pressed. One at a time, and a while after the last.
 *
 * Drawn once in the main window and once in the subtitle strip (`surface`), which on the desktop is a window of its
 * own: each draws the lessons of its own controls, in its own document.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FloatingPortal, autoUpdate, flip, offset, shift, useFloating, arrow, FloatingArrow } from '@floating-ui/react';
import { useTranslation } from 'react-i18next';
import { lessonOf, nextLesson, type Lesson, type LessonId, type LessonSurface } from '../../lib/lessons/lessons';
import { useLessonStore } from '../../stores/lessonStore';
import { useRunPhase } from '../../app/useRun';
import { useLayoutStore } from '../../stores/layoutStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useSetupStore } from '../../stores/setupStore';
import { useProviderStore } from '../../stores/providerStore';
import { useVRChatStore } from '../../stores/vrchatStore';
import { vrchatOffered } from '../../app/vrchatHandle';
import './Lessons.scss';

/** After one is learned, the next waits this long: one thing at a time, and time to use it. */
export const LESSON_GAP_MS = 40_000;

/** What a lesson points at: the last match (the newest line said), or nothing yet. */
const anchorOf = (lesson: Lesson, doc: Document): HTMLElement | null => {
  const all = doc.querySelectorAll<HTMLElement>(lesson.anchor);
  return all.length > 0 ? all[all.length - 1] : null;
};

export function LessonHint({ surface = 'main' }: { surface?: LessonSurface }) {
  const { t } = useTranslation();
  // The document this one is drawn in: the strip's window is another.
  const probe = useRef<HTMLSpanElement>(null);
  const [doc, setDoc] = useState<Document>(document);
  useLayoutEffect(() => { if (probe.current) setDoc(probe.current.ownerDocument); }, []);
  const setSubtitleOpen = useLessonStore((s) => s.setSubtitleOpen);
  useEffect(() => {
    if (surface !== 'subtitle') return;
    setSubtitleOpen(true);
    return () => setSubtitleOpen(false);
  }, [surface, setSubtitleOpen]);
  const subtitleOpen = useLessonStore((s) => s.subtitleOpen);
  const phase = useRunPhase();
  const settingsOpen = useLayoutStore((s) => s.showSettings);
  const wizardOpen = useLayoutStore((s) => s.setupWizardOpen);
  const setupLoaded = useSetupStore((s) => s.loaded);
  const setUp = useSetupStore((s) => s.setup !== null);
  const toured = useSetupStore((s) => s.tour !== null);
  const vrchatFound = useVRChatStore((s) => s.link.found) && vrchatOffered();
  const pair = useProviderStore((s) => (s.selected ? s.entries[s.selected]?.pair : undefined));
  const { learned, learnedAt, asked, load, learn } = useLessonStore();
  const [ranOnce, setRanOnce] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const arrowRef = useRef<SVGSVGElement>(null);

  // A user from before the lessons has started a run many times: the first two are not taught again.
  useEffect(() => { if (setupLoaded) load(toured ? ['start', 'modes'] : []); }, [setupLoaded, toured, load]);

  const running = phase !== 'idle';
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) setRanOnce(true);
    wasRunning.current = running;
  }, [running]);

  const ready = learned !== null && setUp && !wizardOpen;
  const due: Lesson | null = !ready ? null
    : asked ? lessonOf(asked)
    : now - learnedAt < LESSON_GAP_MS ? null
    : nextLesson({ running, settingsOpen, ranOnce, subtitleOpen, vrchatFound, languages: pair ? [pair.source, pair.target] : [], learned: new Set(learned) });
  // Drawn where its control is; one of the strip's asked for while the strip is closed is told in the main window.
  const lesson = due && (due.surface === surface || (surface === 'main' && asked === due.id && !subtitleOpen)) ? due : null;
  const id: LessonId | null = lesson?.id ?? null;

  // Waiting on the gap, or on the control to be drawn: looked at again each second while there is one to show.
  useEffect(() => {
    if (!ready) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ready]);
  // Before paint, so that a bubble whose control is there never shows a frame in the middle of the window first.
  useLayoutEffect(() => {
    setTarget(lesson ? anchorOf(lesson, doc) : null);
  }, [id, now, doc]); // eslint-disable-line react-hooks/exhaustive-deps

  // The control's soft ring, while its lesson shows.
  useLayoutEffect(() => {
    if (!target) return;
    target.classList.add('lesson-target');
    return () => target.classList.remove('lesson-target');
  }, [target]);

  // Doing it is learning it: a press on the control (or what its lesson names) anywhere in the app.
  useEffect(() => {
    if (!lesson) return;
    const pressed = (event: MouseEvent) => {
      const at = event.target instanceof Element ? event.target : null;
      if (!at?.closest(lesson.doneOn ?? lesson.anchor)) return;
      learn(lesson.id);
      if (lesson.opens) {
        const opens = lesson.opens;
        // After the press has done its own work (the settings button opens the panel).
        setTimeout(() => {
          useLayoutStore.getState().setShowSettings(true);
          useSettingsStore.getState().navigateToSettings(opens);
        }, 0);
      }
    };
    doc.addEventListener('click', pressed, true);
    return () => doc.removeEventListener('click', pressed, true);
  }, [lesson, learn, doc]);

  // One asked for from Help whose control is not on screen (no line said yet): told in the middle of the window.
  const middle = asked !== null && lesson !== null && target === null;
  const placed = target !== null || middle;
  const { refs, floatingStyles, context } = useFloating({
    open: Boolean(lesson && placed),
    placement: lesson?.placement ?? 'top',
    strategy: 'fixed',
    // Placed by top and left: the bubble's own entrance moves it a little, and a placement by transform would fight it.
    transform: false,
    elements: { reference: target ?? undefined },
    middleware: [offset(12), flip({ fallbackAxisSideDirection: 'start' }), shift({ padding: 8 }), arrow({ element: arrowRef })],
    whileElementsMounted: autoUpdate,
  });

  // Placed by the control whenever there is one: a middle of the window set once held on for every bubble after it.
  useLayoutEffect(() => {
    const view = doc.defaultView ?? window;
    refs.setPositionReference(target ?? (middle ? { getBoundingClientRect: () => new DOMRect(view.innerWidth / 2, view.innerHeight * 0.4, 0, 0) } : null));
  }, [middle, target, refs, doc]);

  if (!lesson || !placed) return <span ref={probe} hidden />;
  return (
    <FloatingPortal root={doc.body}>
      <div ref={refs.setFloating} className="lesson-hint" style={floatingStyles} role="note" aria-live="polite" data-lesson={lesson.id}>
        {target && <FloatingArrow ref={arrowRef} context={context} className="lesson-hint__arrow" width={12} height={6} strokeWidth={1} stroke="currentColor" />}
        <p className="lesson-hint__text">{t(`fork.lessons.${lesson.id}.text`)}</p>
        <button type="button" className="lesson-hint__ok" onClick={() => learn(lesson.id)}>{t('fork.lessons.gotIt', 'Got it')}</button>
      </div>
      <span ref={probe} hidden />
    </FloatingPortal>
  );
}
