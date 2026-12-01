/**
 * The page's run phase for code that must not import the session's module
 * graph — `settingsStore.enterSubtitleMode`: the root imports the stores, so
 * a static import back would close a cycle (roadmap 1e-3a). `getAppSession()`
 * registers the reader when it builds the page's session; until then the
 * phase is idle, since no run can exist yet (plan 1e-3b-1 ruling 5).
 *
 * Fork: React reads it too (`useCurrentRunPhase`), for a provider's settings view: `useRun` imports the session,
 * which imports the provider registry, and a provider's own view importing that closed the same cycle (the registry
 * met a provider still loading).
 */
import { useSyncExternalStore } from 'react';
import type { RunState } from '../lib/session/types';

let read: () => RunState['phase'] = () => 'idle';
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };

/** `watch`, where given, is called once with what to call whenever the phase may have changed. */
export function registerRunPhase(reader: () => RunState['phase'], watch?: (onChange: () => void) => void): void {
  read = reader;
  watch?.(changed);
  changed();
}

export function currentRunPhase(): RunState['phase'] {
  return read();
}

export function useCurrentRunPhase(): RunState['phase'] {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => read());
}
