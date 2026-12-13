// src/lib/share/publisher.ts
/**
 * Mirrors the host's conversation view to the LAN caption-share server
 * (spec 2026-10-04 §3.1): patches against what main acknowledged, an
 * explicit clear on every reset, and the share state when it changes.
 */
import type { Entry } from '../projection/types';
import type { Readable } from '../view/conversationView';
import { describeCause, reportError } from '../diagnostics/report';
import { applyDiff, diffEntries, type EntryDiff, type ShareItem } from './diff';
import type { ResetReason, ShareState } from './types';
import { toViewerEntry } from './viewerEntry';

export interface SharePort {
  patch(diff: Pick<EntryDiff, 'upsert' | 'remove'>): Promise<unknown>;
  clear(reason: ResetReason): Promise<unknown>;
  state(state: ShareState): Promise<unknown>;
}

/** The origin the pipeline gives a typed sentence (`appendText` in `pipeline.ts`): answered with a translation, coached or not. */
const TYPED = /^sokuji_typed_/;

export interface PublisherSources {
  /** The conversation as drawn, and its segments: a typed sentence is told by its origin. */
  view: Readable<{ entries: readonly Entry[]; legs?: readonly { segments: readonly { id: string; origin?: string }[] }[] }>;
  /** Fork: the user is coached: what they say is answered with feedback, which is not shared (`toViewerEntry`). */
  coached?(): boolean;
  state: Readable<ShareState>;
  onReset(listener: (reason: ResetReason) => void): () => void;
}

export function startSharePublisher(sources: PublisherSources, port: SharePort): () => void {
  const acked = new Map<string, string>();
  const cache = new WeakMap<Entry, { feedback: boolean; item: ShareItem | null }>();
  let failing = false;
  let stopped = false;
  // Bumped by every reset: a patch acknowledged after one belongs to the page
  // the reset emptied, and its lines must not count as delivered.
  let generation = 0;

  const failed = (error: unknown) => {
    if (!failing) {
      reportError('CaptionShare', `Sending captions to viewers failed: ${describeCause(error)}`, { cause: error, dedupeKey: 'caption-share:publish' });
    }
    failing = true;
  };

  const items = (): ShareItem[] => {
    const out: ShareItem[] = [];
    const view = sources.view.get();
    const coached = sources.coached?.() ?? false;
    const typed = coached ? new Set((view.legs ?? []).flatMap((leg) => leg.segments.filter((s) => TYPED.test(s.origin ?? '')).map((s) => s.id))) : null;
    for (const entry of view.entries) {
      const feedback = typed !== null && entry.kind === 'exchange' && entry.leg === 'speaker' && !entry.source.some((r) => typed.has(r.segmentId));
      let kept = cache.get(entry);
      if (kept === undefined || kept.feedback !== feedback) {
        const viewer = toViewerEntry(entry, feedback);
        kept = { feedback, item: viewer ? { entry: viewer, json: JSON.stringify(viewer) } : null };
        cache.set(entry, kept);
      }
      if (kept.item) out.push(kept.item);
    }
    return out;
  };

  // Diff against one acknowledged patch at a time. A withdrawal while its upsert is in flight
  // only becomes visible in the diff once that upsert lands.
  let sending = false;
  let changed = false;
  const publish = () => {
    if (stopped) return;
    if (sending) { changed = true; return; }
    const diff = diffEntries(acked, items());
    if (diff.upsert.length === 0 && diff.remove.length === 0) return;
    const sentIn = generation;
    sending = true;
    changed = false;
    port.patch({ upsert: diff.upsert, remove: diff.remove }).then(
      () => { failing = false; if (sentIn === generation) applyDiff(acked, diff); },
      failed,
    ).then(() => {
      if (sentIn !== generation) return;
      sending = false;
      if (changed) publish();
    });
  };

  let lastState = '';
  const sendState = () => {
    if (stopped) return;
    const state = sources.state.get();
    const text = JSON.stringify(state);
    if (text === lastState) return;
    lastState = text;
    port.state(state).catch((error) => {
      if (lastState === text) lastState = '';
      failed(error);
    });
  };

  sendState();
  publish();
  const offView = sources.view.subscribe(publish);
  const offState = sources.state.subscribe(sendState);
  const offReset = sources.onReset((reason) => {
    generation += 1;
    sending = false;
    changed = false;
    acked.clear();
    port.clear(reason).catch(failed);
  });

  return () => {
    stopped = true;
    offView();
    offState();
    offReset();
  };
}
