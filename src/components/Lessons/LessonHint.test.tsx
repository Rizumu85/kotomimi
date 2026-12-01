import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { LessonHint } from './LessonHint';
import { useLessonStore } from '../../stores/lessonStore';
import { useSetupStore } from '../../stores/setupStore';

vi.mock('react-i18next', async (importOriginal) => ({ ...(await importOriginal<typeof import('react-i18next')>()), useTranslation: () => ({ t: (key: string) => key }) }));
const run = vi.hoisted(() => ({ phase: 'idle' }));
vi.mock('../../app/useRun', () => ({ useRunPhase: () => run.phase }));

const draw = () => render(
  <>
    <button type="button" data-tour="main-action">start</button>
    <LessonHint />
  </>,
);

beforeEach(() => {
  localStorage.clear();
  run.phase = 'idle';
  useLessonStore.setState({ learned: null, learnedAt: 0, asked: null });
  useSetupStore.setState({ loaded: true, setup: { scenario: 'two-way-text' } as never, tour: null });
});
afterEach(cleanup);

describe('the lesson of the moment', () => {
  it('points at the start on a first use, and is learned by pressing it', async () => {
    draw();
    expect(await screen.findByText('fork.lessons.start.text')).toBeTruthy();
    expect(screen.getByText('start').classList.contains('lesson-target')).toBe(true);
    fireEvent.click(screen.getByText('start'));
    expect(useLessonStore.getState().learned).toContain('start');
    expect(screen.queryByText('fork.lessons.start.text')).toBeNull();
    expect(JSON.parse(localStorage.getItem('kotomimi.lessons')!).learned).toEqual(['start']);
  });

  it('goes on "Got it" too', async () => {
    draw();
    fireEvent.click(await screen.findByText('fork.lessons.gotIt'));
    expect(useLessonStore.getState().learned).toContain('start');
  });

  it('shows nothing during a run', () => {
    run.phase = 'running';
    draw();
    expect(screen.queryByText('fork.lessons.start.text')).toBeNull();
  });

  it('does not teach a user from before the lessons to press start', () => {
    useSetupStore.setState({ tour: { chapter: 'basics' } as never });
    draw();
    expect(useLessonStore.getState().learned).toEqual(['start', 'modes']);
    expect(screen.queryByText('fork.lessons.start.text')).toBeNull();
  });

  it('places a bubble by its control again after one was told in the middle of the window', async () => {
    // jsdom lays nothing out: a window of 1024 by 768, and the start button near its left edge.
    Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: 1024 });
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 768 });
    useLessonStore.setState({ learned: ['start'], asked: 'fix-word' });
    draw();
    vi.spyOn(screen.getByText('start'), 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 600, 80, 30));
    const left = (text: string) => parseFloat((screen.getByText(text).parentElement as HTMLElement).style.left);
    await screen.findByText('fork.lessons.fix-word.text');
    await waitFor(() => expect(left('fork.lessons.fix-word.text')).toBeGreaterThan(300));
    act(() => { useLessonStore.setState({ asked: 'start' }); });
    await screen.findByText('fork.lessons.start.text');
    await waitFor(() => expect(left('fork.lessons.start.text')).toBeLessThan(200));
  });

  it('shows one asked for from Help in the middle of the window when its control is not there', async () => {
    useLessonStore.setState({ learned: ['start'], asked: 'fix-word' });
    draw();
    await act(async () => { await Promise.resolve(); });
    expect(await screen.findByText('fork.lessons.fix-word.text')).toBeTruthy();
  });
});
