import { isWindows } from '../../utils/environment';

const mb = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

export async function readModelMemory(): Promise<number | null> {
  try { return mb(await window.electron?.invoke('model-memory:get')); }
  catch { return null; }
}

export async function readOtherGpuMemory(): Promise<number | null> {
  if (!isWindows()) return null;
  try { return mb((await window.electron?.invoke('gpu-memory:get'))?.othersMB); }
  catch { return null; }
}

// All settings cards share the same PowerShell call, including while it is in flight.
let cached: { at: number; answer: Promise<number | null> } | undefined;
export function settingsOtherGpuMemory(): Promise<number | null> {
  const now = Date.now();
  if (!cached || now - cached.at >= 30_000) cached = { at: now, answer: readOtherGpuMemory() };
  return cached.answer;
}
