import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const sent = vi.hoisted(() => [] as unknown[]);
vi.mock('./bridge', () => ({ send: (command: unknown) => { sent.push(command); }, fill: (text: string) => text }));

import Wrist from './Wrist';
import { useAnnotationStore } from '../stores/annotationStore';
import type { VrState } from './types';

const words = new Proxy({}, { get: (_target, key) => String(key) }) as VrState['words'];
const state = (theirs: Partial<VrState['theirs']>): VrState => ({
  words,
  phase: 'idle',
  switching: null,
  failed: null,
  heard: null,
  muted: false,
  lines: [],
  theirs: { value: 'en', options: [{ value: 'en', label: '英语' }, { value: 'ko', label: '韩语' }, { value: 'ja', label: '日语' }], quick: ['en', 'ko', 'ja'], row: true, ...theirs },
  mine: { value: 'zh-CN', options: [] },
  hear: { value: '', options: [] },
  translate: { value: '', options: [] },
  strip: true,
  chatbox: false,
  height: 'mid',
  size: 115,
  text: 'mid',
} as unknown as VrState);

describe('the wrist panel: their languages in the first row of six buttons (fork)', () => {
  it('shows both lit with the four actions, and puts one out when pressed', () => {
    sent.length = 0;
    render(<Wrist state={state({ lit: 'ko' })} perf={null} />);
    const buttons = document.querySelectorAll('.actions button');
    expect(buttons).toHaveLength(6);
    // Two rows: their language wide, then two squares named by their icons' labels.
    expect([...buttons].map((b) => b.textContent || b.getAttribute('aria-label'))).toEqual(['英语', 'resume', 'hide', '韩语', 'chatbox', 'tune']);
    fireEvent.click(buttons[3]);
    expect(sent).toEqual([{ type: 'theirs', value: 'ko' }]);
  });

  it('offers "+" beside the only one lit, which opens every language in the captions’ place, theirs first', () => {
    sent.length = 0;
    render(<Wrist state={state({})} perf={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'more' }));
    const listed = [...document.querySelectorAll('.more button')].map((b) => b.textContent);
    expect(listed).toEqual(['英语', '韩语', '日语']);
    fireEvent.click(screen.getByRole('button', { name: '韩语' }));
    expect(sent).toEqual([{ type: 'theirs', value: 'ko' }]);
    expect(document.querySelector('.more')).toBeNull();
  });
});

describe('the wrist panel’s second page: their languages there too (fork)', () => {
  it('lists their row with "…" for every other language, and presses them as the first page does', () => {
    sent.length = 0;
    render(<Wrist state={state({ lit: 'ko', quick: ['en', 'ko'] })} perf={null} />);
    fireEvent.click(screen.getByRole('button', { name: /tune/ }));
    const group = () => [...document.querySelectorAll('.group')].find((g) => g.querySelector('.group__head')?.textContent === 'theirs')!;
    expect([...group().querySelectorAll('button')].map((b) => b.textContent)).toEqual(['英语', '韩语', '…']);
    fireEvent.click(screen.getByRole('button', { name: 'more' }));
    expect([...group().querySelectorAll('button')].map((b) => b.textContent)).toEqual(['英语', '韩语', '日语']);
    fireEvent.click(screen.getByRole('button', { name: '日语' }));
    expect(sent).toEqual([{ type: 'theirs', value: 'ja' }]);
  });
});

describe('the wrist panel’s second page: how large the captions are (fork)', () => {
  it('offers three sizes to start from and a step either way, and three sizes of writing, and sends the one pressed', () => {
    sent.length = 0;
    render(<Wrist state={state({})} perf={null} />);
    fireEvent.click(screen.getByRole('button', { name: /tune/ }));
    const group = (head: string) => [...document.querySelectorAll('.group')].find((g) => g.querySelector('.group__head')?.textContent?.startsWith(head))!;
    expect(group('size').querySelector('.group__value')?.textContent).toBe('115%');
    expect([...group('size').querySelectorAll('button')].map((b) => [b.textContent || b.getAttribute('aria-label'), b.classList.contains('is-on')]))
      .toEqual([['size −', false], ['small', false], ['medium', true], ['large', false], ['size +', false]]);
    expect([...group('text').querySelectorAll('button')].map((b) => [b.textContent, b.classList.contains('is-on')])).toEqual([['small', false], ['medium', true], ['large', false]]);
    fireEvent.click(group('size').querySelectorAll('button')[3]);
    fireEvent.click(screen.getByRole('button', { name: 'size +' }));
    fireEvent.click(group('text').querySelectorAll('button')[0]);
    // The one already on is not sent again.
    fireEvent.click(group('text').querySelectorAll('button')[1]);
    expect(sent).toEqual([{ type: 'size', value: 130 }, { type: 'size', value: 120 }, { type: 'text', value: 'small' }]);
  });
});

describe('the wrist panel’s lines: the reading aids switched on in the app (fork)', () => {
  const said = { id: 'a', leg: 'participant', source: '今天天气很好。', translation: 'Nice weather today.', sourceLanguage: 'zh', translationLanguage: 'en', final: true };
  it('reads a line by its own language, and leaves it plain with the aids off', () => {
    useAnnotationStore.setState({ furigana: false, pinyin: true, jyutping: false, romanization: false });
    const { unmount } = render(<Wrist state={{ ...state({}), lines: [said] } as VrState} perf={null} />);
    const line = document.querySelector('.recent .line')!;
    expect(line.querySelector('small rt')?.textContent).toBe('jīn');
    expect(line.textContent).toContain('Nice weather today.');
    unmount();
    useAnnotationStore.setState({ pinyin: false });
    render(<Wrist state={{ ...state({}), lines: [said] } as VrState} perf={null} />);
    expect(document.querySelector('.recent rt')).toBeNull();
  });
});
