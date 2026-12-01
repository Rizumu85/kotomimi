// src/vr/Strip.tsx
/**
 * Fork: the caption strip under the line of sight, which is the computer's subtitle drawn in the headset
 * (`SubtitleBody`, compact): each side's newest sentence with its translation and, where grammar feedback is on, the
 * feedback, held as long as the subtitle holds them; or, while a change restarts the run, what it changes to; or that
 * recognition stopped. Nothing while nothing has been said, so an empty panel is not in the way.
 *
 * The page is a window of its own: the few app stores the subtitle reads — whether answers are feedback — and the
 * app's language are set here from what came with the state (`VrCaptions`); the reading aids, for both pages, in
 * `main.tsx`.
 */
import { useEffect } from 'react';
import i18n from '../locales';
import { SubtitleBody } from '../components/Subtitle/SubtitleBands';
import { useCoachingStore } from '../stores/coachingStore';
import { useSubtitleLookStore } from '../stores/subtitleLookStore';
import { LOOKS } from '../lib/subtitle/look';
import type { SegmentId } from '../lib/conversation/types';
import { fill } from './bridge';
import type { VrState, VrStep } from './types';

/**
 * The size the strip's text is drawn at: the page is 800 px wide, drawn twice that, and read 1.4 m away. Fork: of
 * three, the user's to choose (`VrState.text`); small is what it was until 2026-12-01. Larger, a line holds fewer words.
 */
export const STRIP_TEXT: Readonly<Record<VrStep, number>> = { small: 30, mid: 36, large: 42 };
/**
 * As a film's subtitles: centred, on a faint panel, the letters set off it by a soft shadow — the subtitle's `soft`
 * look, centred. A game's world is behind it, bright or dark, and a full panel hides what it covers (the user,
 * 2026-11-08).
 */
const LOOK = { ...LOOKS.soft, align: 'center' as const };
useSubtitleLookStore.setState({ look: 'soft', shadow: LOOK.shadow, align: LOOK.align });
const NOTHING_LIT: ReadonlyMap<SegmentId, number> = new Map();

export default function Strip({ state }: { state: VrState }) {
  const { words, captions } = state;
  useEffect(() => { if (captions.language && i18n.language !== captions.language) void i18n.changeLanguage(captions.language); }, [captions.language]);
  useEffect(() => { useCoachingStore.setState({ coached: captions.coached }); }, [captions.coached]);

  if (!state.strip) return null;
  if (state.switching) {
    return <div className="strip strip--quiet"><div className="strip__answer">{fill(words.switching, { name: state.switching.label })}</div></div>;
  }
  if (state.failed && state.phase === 'idle') {
    return <div className="strip strip--quiet strip--error"><div className="strip__answer">{words.stopped}</div></div>;
  }
  if (!captions.entries.some((entry) => entry.kind === 'exchange')) return null;
  return (
    <div className="strip strip--lanes" style={{ background: `color-mix(in srgb, ${LOOK.bgColor} ${LOOK.bgOpacity}%, transparent)` }}>
      <SubtitleBody
        entries={captions.entries}
        lit={NOTHING_LIT}
        compact
        fontSize={STRIP_TEXT[state.text]}
        filters={captions.filters}
        legs={captions.legs}
        newItemHighlightEnabled={false}
        bgOpacity={LOOK.bgOpacity}
        sourceTextColor={LOOK.sourceTextColor}
        translationTextColor={LOOK.translationTextColor}
        {...(captions.pair ? { pair: captions.pair } : {})}
      />
    </div>
  );
}
