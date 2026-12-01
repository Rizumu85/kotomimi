import { describe, expect, it } from 'vitest';
import { nextLesson, type LessonId, type LessonState } from './lessons';

const state = (over: Partial<LessonState> = {}): LessonState => ({
  running: false, settingsOpen: false, ranOnce: false, subtitleOpen: false, vrchatFound: false, languages: ['zh-CN', 'en'], learned: new Set<LessonId>(), ...over,
});

describe('the lesson of the moment', () => {
  it('starts with the start, and nothing else until a run has been', () => {
    expect(nextLesson(state())?.id).toBe('start');
    expect(nextLesson(state({ learned: new Set(['start']) }))).toBeNull();
  });

  it('teaches the modes, then fixing a word, then the reading aids, once a run has ended', () => {
    const after = (learned: LessonId[]) => nextLesson(state({ ranOnce: true, learned: new Set(learned) }))?.id;
    expect(after(['start'])).toBe('modes');
    expect(after(['start', 'modes'])).toBe('fix-word');
    expect(after(['start', 'modes', 'fix-word'])).toBe('reading-aids');
    expect(after(['start', 'modes', 'fix-word', 'reading-aids'])).toBeUndefined();
  });

  it('offers the reading aids only where a language of the run has them', () => {
    const learned = new Set<LessonId>(['start', 'modes', 'fix-word']);
    expect(nextLesson(state({ ranOnce: true, learned, languages: ['en', 'es'] }))).toBeNull();
    expect(nextLesson(state({ ranOnce: true, learned, languages: ['en', 'ja'] }))?.id).toBe('reading-aids');
  });

  it('teaches the strip’s look the first time it is open, before the start it carries too', () => {
    expect(nextLesson(state({ subtitleOpen: true }))?.id).toBe('subtitle-style');
    expect(nextLesson(state({ subtitleOpen: true, learned: new Set(['subtitle-style']) }))).toBeNull();
    expect(nextLesson(state({ subtitleOpen: true, running: true }))).toBeNull();
  });

  it('shows none during a run or with the settings open', () => {
    expect(nextLesson(state({ running: true }))).toBeNull();
    expect(nextLesson(state({ settingsOpen: true }))).toBeNull();
  });

  it('teaches VRChat where VRChat runs, whatever else is learned', () => {
    const all = new Set<LessonId>(['start', 'modes', 'fix-word', 'reading-aids']);
    expect(nextLesson(state({ learned: all }))).toBeNull();
    expect(nextLesson(state({ learned: all, vrchatFound: true }))?.id).toBe('vrchat');
  });
});
