import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { RunState } from '../lib/session/types';
import { currentRunPhase, registerRunPhase, useCurrentRunPhase } from './runPhase';

describe('currentRunPhase', () => {
  it('is idle until a reader registers, then reads it', () => {
    expect(currentRunPhase()).toBe('idle');
    registerRunPhase(() => 'running');
    expect(currentRunPhase()).toBe('running');
  });

  it('is followed in React, from before the session registers to each change after', () => {
    registerRunPhase(() => 'idle');
    const { result } = renderHook(() => useCurrentRunPhase());
    expect(result.current).toBe('idle');
    let phase: RunState['phase'] = 'starting';
    let onChange = () => {};
    act(() => registerRunPhase(() => phase, (fn) => { onChange = fn; }));
    expect(result.current).toBe('starting');
    act(() => { phase = 'running'; onChange(); });
    expect(result.current).toBe('running');
  });
});
