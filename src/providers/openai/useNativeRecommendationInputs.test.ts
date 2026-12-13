import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useLanStore } from '../../stores/lanStore';
import { readOtherGpuMemory, settingsOtherGpuMemory } from './nativeMemory';
import { useNativeRecommendationInputs } from './useNativeRecommendationInputs';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useLanStore.setState({ enabled: false });
});

describe('native recommendation inputs', () => {
  it('starts waiting, reads memory over IPC, and follows the lending switch without reading memory again', async () => {
    let answer!: (value: unknown) => void;
    const invoke = vi.fn((channel: string) => channel === 'model-memory:get' ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve({ on: false }));
    vi.stubGlobal('electron', { invoke });
    const { result } = renderHook(useNativeRecommendationInputs);
    expect(result.current).toEqual({ memoryMB: undefined, lending: false, onProcessor: false });
    await act(async () => { answer(24576); });
    expect(result.current).toEqual({ memoryMB: 24576, lending: false, onProcessor: false });
    act(() => { useLanStore.setState({ enabled: true }); });
    expect(result.current).toEqual({ memoryMB: 24576, lending: true, onProcessor: false });
    expect(invoke.mock.calls.filter(([channel]) => channel === 'model-memory:get')).toHaveLength(1);
  });

  it('says when the models run on the processor', async () => {
    vi.stubGlobal('electron', { invoke: vi.fn(async (channel: string) => channel === 'processor-only:get' ? { on: true } : 8192) });
    const { result } = renderHook(useNativeRecommendationInputs);
    await waitFor(() => { expect(result.current).toEqual({ memoryMB: 8192, lending: false, onProcessor: true }); });
  });

  it.each([null, undefined, -1, Infinity, NaN, '8192', { memoryMB: 8192 }])('leaves an unknown or malformed answer unknown (%j)', async (value) => {
    const invoke = vi.fn().mockResolvedValue(value);
    vi.stubGlobal('electron', { invoke });
    const { result } = renderHook(useNativeRecommendationInputs);
    expect(result.current.memoryMB).toBeUndefined();
    await act(async () => {});
    expect(result.current.memoryMB).toBeNull();
  });

  it('accepts a known zero', async () => {
    vi.stubGlobal('electron', { invoke: vi.fn().mockResolvedValue(0) });
    const { result } = renderHook(useNativeRecommendationInputs);
    await waitFor(() => { expect(result.current.memoryMB).toBe(0); });
  });

  it('still reports lending if the preload cannot answer', async () => {
    vi.stubGlobal('electron', { invoke: vi.fn().mockRejectedValue(new Error('unknown channel')) });
    useLanStore.setState({ enabled: true });
    const { result } = renderHook(useNativeRecommendationInputs);
    await act(async () => {});
    expect(result.current).toEqual({ memoryMB: null, lending: true, onProcessor: false });
  });

  it('shares a Windows settings read for 30 seconds and reads fresh for a run', async () => {
    vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('Win32');
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const invoke = vi.fn().mockResolvedValueOnce({ othersMB: 0 }).mockResolvedValueOnce({ othersMB: 3500 }).mockRejectedValueOnce(new Error('unavailable'));
    vi.stubGlobal('electron', { invoke });
    const first = settingsOtherGpuMemory();
    expect(settingsOtherGpuMemory()).toBe(first);
    expect(await first).toBe(0);
    now.mockReturnValue(30_999);
    expect(await settingsOtherGpuMemory()).toBe(0);
    expect(await readOtherGpuMemory()).toBe(3500);
    expect(invoke).toHaveBeenCalledTimes(2);
    now.mockReturnValue(31_000);
    expect(await settingsOtherGpuMemory()).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke).toHaveBeenCalledWith('gpu-memory:get');
  });

  it('skips other platforms and leaves a malformed Windows reading unknown', async () => {
    const platform = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('MacIntel');
    const invoke = vi.fn().mockResolvedValue({ othersMB: '0' });
    vi.stubGlobal('electron', { invoke });
    expect(await readOtherGpuMemory()).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    platform.mockReturnValue('Win32');
    expect(await readOtherGpuMemory()).toBeNull();
  });

  it('works in a browser without Electron', async () => {
    vi.stubGlobal('electron', undefined);
    const { result } = renderHook(useNativeRecommendationInputs);
    await act(async () => {});
    expect(result.current).toEqual({ memoryMB: null, lending: false, onProcessor: false });
  });
});
