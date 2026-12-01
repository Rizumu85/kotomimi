// src/vr/Wrist.tsx
/**
 * Fork: the wrist panel, a window on the desktop that a wrist tool such as
 * XSOverlay carries on a wrist (`electron/vr-overlay.js`); its presses arrive
 * as the tool's clicks. Its first page is what a conversation in VRChat needs
 * at hand: whether each side is heard, the last few lines, and six buttons —
 * the other side's languages lit (pressed to put one out, or to choose), and
 * stopping, hiding the strip, VRChat's chatbox, or turning to the second page — the user's own language and this computer's models, each
 * with how it ran in this session, under the headset's frame rate and the
 * card's memory, for trying a model out while playing.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Captions, CaptionsOff, ChevronLeft, MessageSquare, MessageSquareOff, MicOff, Minus, Pause, Play, Plus, SlidersHorizontal } from 'lucide-react';
import Tooltip from '../components/Tooltip/Tooltip';
import { AnnotatedLines, useAnnotation } from '../components/Annotated/AnnotatedText';
import { fill, send } from './bridge';
import type { VrModel, VrPerf, VrState, VrWords } from './types';
import { VR_SIZE } from '../stores/vrStore';

const ICON = 18;
/** Fork: what − and + change the strip's size by, in hundredths of a metre. */
const SIZE_STEP = 5;
// Lucide's captions box is shorter than its other icons' and its lines small: drawn larger, at the same stroke, to weigh as they do.
const CAPTIONS = 22;
const ICON_STROKE = (2 * ICON) / 24;

function Dots({ state }: { state: VrState }) {
  const { words, heard } = state;
  return (
    <div className="status">
      <span className={`heard${state.muted ? ' is-muted' : ''}`}>
        <span className={`dot dot--me${heard?.speaker ? ' is-on' : ''}`} />
        <span>{words.me}</span>
      </span>
      <span className="heard">
        <span className={`dot dot--them${heard?.participant ? ' is-on' : ''}`} />
        <span>{words.them}</span>
      </span>
      {state.failed && state.phase === 'idle' ? (
        <span className="status__right is-error">{words.stoppedShort}</span>
      ) : state.muted && state.phase !== 'idle' ? (
        <span className="status__right"><MicOff size={ICON} />{words.muted}</span>
      ) : null}
    </div>
  );
}

/** Fork: a line with the reading aids switched on in the app, as the conversation draws them (`useAnnotation`). */
function Said({ text, language, growing }: { text: string; language: string; growing: boolean }) {
  const annotated = useAnnotation(text, language, undefined, growing);
  return annotated ? <AnnotatedLines lines={annotated} inline /> : <>{text}</>;
}

function Recent({ state }: { state: VrState }) {
  return (
    <div className="recent">
      {state.lines.slice(-6).map((line) => (line.leg === 'speaker' ? (
        <div key={line.id} className="line line--mine"><span className="line__who">{state.words.me} · </span><Said text={line.source} language={line.sourceLanguage} growing={!line.final} /></div>
      ) : (
        <div key={line.id} className="line">
          {line.translation ? <small><Said text={line.source} language={line.sourceLanguage} growing={!line.final} /></small> : null}
          {line.translation
            ? <Said text={line.translation} language={line.translationLanguage} growing={!line.final} />
            : <Said text={line.source} language={line.sourceLanguage} growing={!line.final} />}
        </div>
      )))}
    </div>
  );
}

function Main({ state, onTune }: { state: VrState; onTune: () => void }) {
  const { words, theirs } = state;
  const [more, setMore] = useState(false);
  const label = (value: string) => theirs.options.find((o) => o.value === value)?.label ?? value;
  const pick = (value: string) => {
    setMore(false);
    // Their row: every press is the row's to settle (`theirLanguages.ts`). Else one other than theirs now becomes it.
    if (theirs.row || value !== theirs.value) send({ type: 'theirs', value });
  };
  const on = (value: string) => value === theirs.value || value === theirs.lit;
  const running = state.phase !== 'idle';
  // Two rows of buttons, a wide one of their languages lit and two small squares each (a friend's ask, 2026-11-09: the
  // icons say what they do, and the captions take the room). With two lit, a press puts one out; the only one lit, or
  // "+", opens every language in the captions' place, theirs first.
  const lit = [theirs.value, ...(theirs.lit ? [theirs.lit] : [])];
  const two = lit.length > 1;
  const listed = [...theirs.quick.filter((value) => theirs.options.some((o) => o.value === value)), ...theirs.options.map((o) => o.value).filter((value) => !theirs.quick.includes(value))];
  const langButton = (value: string) => (
    <button key={value} type="button" className="act act--lang is-lit" aria-pressed onClick={() => (two && theirs.row ? pick(value) : setMore(!more))}>{label(value)}</button>
  );
  // Their names in the app's own tooltip, as everywhere in it, not the browser's.
  const square = (name: string, icon: ReactNode, onClick: () => void, on?: boolean) => (
    <Tooltip content={name} position="top" icon="none">
      <button type="button" className={`act act--icon${on ? ' is-on' : ''}`} aria-label={name} {...(on !== undefined ? { 'aria-pressed': on } : {})} onClick={onClick}>{icon}</button>
    </Tooltip>
  );
  return (
    <>
      <Dots state={state} />
      {more ? (
        <div className="more" role="group" aria-label={words.theirs}>
          {listed.map((value) => (
            <button key={value} type="button" className={`chip${on(value) ? ' is-on' : ''}`} onClick={() => pick(value)}>{label(value)}</button>
          ))}
        </div>
      ) : <Recent state={state} />}
      <div className="actions">
        {langButton(lit[0])}
        {square(running ? words.pause : words.resume, running ? <Pause size={ICON} /> : <Play size={ICON} />, () => send({ type: 'run', on: !running }))}
        {square(state.strip ? words.hide : words.show, state.strip ? <Captions size={CAPTIONS} absoluteStrokeWidth strokeWidth={ICON_STROKE} /> : <CaptionsOff size={CAPTIONS} absoluteStrokeWidth strokeWidth={ICON_STROKE} />, () => send({ type: 'strip', on: !state.strip }), state.strip)}
        {two ? langButton(lit[1]) : (
          <Tooltip content={words.more} position="top" icon="none">
            <button type="button" className={`act act--lang${more ? ' is-open' : ''}`} aria-label={words.more} onClick={() => setMore(!more)}><Plus size={ICON} /></button>
          </Tooltip>
        )}
        {square(words.chatbox, state.chatbox ? <MessageSquare size={ICON} /> : <MessageSquareOff size={ICON} />, () => send({ type: 'chatbox', on: !state.chatbox }), state.chatbox)}
        {square(words.tune, <SlidersHorizontal size={ICON} />, onTune)}
      </div>
    </>
  );
}

function Rows({ list, value, kind, state }: { list: VrModel[]; value: string; kind: 'hear' | 'translate'; state: VrState }) {
  const { words } = state;
  const loading = state.switching?.kind === kind ? state.switching.label : null;
  return (
    <div className="rows">
      {list.map((m) => {
        const isLoading = m.label === loading;
        const speed = isLoading ? words.loading
          // Not used this session: no number, and nothing in its place.
          : m.ms === undefined ? ''
          : fill(kind === 'hear' ? words.behind : words.perSentence, { s: (m.ms / 1000).toFixed(1) });
        const slow = !isLoading && m.ms !== undefined && m.ms > (kind === 'hear' ? 2500 : 1500);
        return (
          <button key={m.id} type="button" className={`row${isLoading ? ' is-loading' : m.id === value ? ' is-on' : ''}`}
            onClick={() => { if (m.id !== value && !state.switching) send({ type: kind, id: m.id }); }}>
            <span>{m.label}</span>
            <span className={`row__speed${slow ? ' is-slow' : ''}`}>{speed}</span>
          </button>
        );
      })}
    </div>
  );
}

/** The headset's frame rate and the card's memory; a warning when frames are missed. */
function Perf({ perf, words }: { perf: VrPerf | null; words: VrWords }) {
  if (!perf) return null;
  const shown = perf.presents !== undefined ? Math.max(0, perf.presents - (perf.reprojected ?? 0)) : null;
  const dropping = shown !== null && perf.hz > 0 && shown < perf.hz * 0.9;
  const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
  return (
    <div className={`perf${dropping ? ' is-warn' : ''}`}>
      {shown !== null ? <span>{fill(words.fps, { fps: Math.round(shown) })}{dropping ? ` · ${words.dropping}` : ''}</span> : null}
      {shown !== null && perf.vramTotal > 0 ? <span className="perf__sep">·</span> : null}
      {perf.vramTotal > 0 ? <span>{fill(words.vram, { used: gb(perf.vramUsed), total: Math.round(perf.vramTotal / 1024 ** 3) })}</span> : null}
    </div>
  );
}

function Tune({ state, perf, onBack }: { state: VrState; perf: VrPerf | null; onBack: () => void }) {
  const { words, mine, theirs } = state;
  // Their languages, as the settings' row: theirs first, pressed to light or put out; "…" every other language.
  const [all, setAll] = useState(false);
  const label = (value: string) => theirs.options.find((o) => o.value === value)?.label ?? value;
  const lit = (value: string) => value === theirs.value || value === theirs.lit;
  const shown = all ? [...theirs.quick, ...theirs.options.map((o) => o.value).filter((value) => !theirs.quick.includes(value))] : theirs.quick;
  return (
    <>
      <div className="tune__top">
        <button type="button" className="tune__back" onClick={onBack}><ChevronLeft size={ICON} />{words.back}</button>
        <span className="tune__title">{words.tune}</span>
      </div>
      <div className="group">
        <div className="group__head">{words.mine}</div>
        <div className="chips chips--mine">
          {mine.options.map((o) => (
            <button key={o.value} type="button" className={`chip${o.value === mine.value ? ' is-on' : ''}`}
              onClick={() => { if (o.value !== mine.value) send({ type: 'mine', value: o.value }); }}>{o.label}</button>
          ))}
        </div>
      </div>
      <div className="group">
        <div className="group__head">{words.theirs}</div>
        <div className="chips chips--mine">
          {shown.map((value) => (
            <button key={value} type="button" className={`chip${lit(value) ? ' is-on' : ''}`}
              onClick={() => { if (theirs.row || value !== theirs.value) send({ type: 'theirs', value }); }}>{label(value)}</button>
          ))}
          {!all && <button type="button" className="chip" aria-label={words.more} onClick={() => setAll(true)}>…</button>}
        </div>
      </div>
      <div className="group">
        <div className="group__head">{words.height}</div>
        <div className="chips chips--height">
          {(['high', 'mid', 'low'] as const).map((value) => (
            <button key={value} type="button" className={`chip${state.height === value ? ' is-on' : ''}`}
              onClick={() => { if (value !== state.height) send({ type: 'height', value }); }}>
              {value === 'high' ? words.heightHigh : value === 'mid' ? words.heightMid : words.heightLow}
            </button>
          ))}
        </div>
      </div>
      {/* Fork: how large the strip is — three to start from, and a step either way between and beyond them (`VR_SIZE`). */}
      <div className="group">
        <div className="group__head">{words.size}<span className="group__value">{state.size}%</span></div>
        <div className="chips chips--size">
          <button type="button" className="chip" aria-label={`${words.size} −`} disabled={state.size <= VR_SIZE.least}
            onClick={() => send({ type: 'size', value: state.size - SIZE_STEP })}><Minus size={ICON} /></button>
          {VR_SIZE.presets.map((value, i) => (
            <button key={value} type="button" className={`chip${state.size === value ? ' is-on' : ''}`}
              onClick={() => { if (value !== state.size) send({ type: 'size', value }); }}>
              {[words.small, words.medium, words.large][i]}
            </button>
          ))}
          <button type="button" className="chip" aria-label={`${words.size} +`} disabled={state.size >= VR_SIZE.most}
            onClick={() => send({ type: 'size', value: state.size + SIZE_STEP })}><Plus size={ICON} /></button>
        </div>
      </div>
      {/* And its writing on it (`STRIP_TEXT`). */}
      <div className="group">
        <div className="group__head">{words.text}</div>
        <div className="chips chips--height">
          {(['small', 'mid', 'large'] as const).map((value) => (
            <button key={value} type="button" className={`chip${state.text === value ? ' is-on' : ''}`}
              onClick={() => { if (value !== state.text) send({ type: 'text', value }); }}>
              {value === 'small' ? words.small : value === 'mid' ? words.medium : words.large}
            </button>
          ))}
        </div>
      </div>
      {state.hear.options.length > 0 ? (
        <div className="group"><div className="group__head">{words.hear}</div><Rows list={state.hear.options} value={state.hear.value} kind="hear" state={state} /></div>
      ) : null}
      {state.translate.options.length > 0 ? (
        <div className="group"><div className="group__head">{words.translate}</div><Rows list={state.translate.options} value={state.translate.value} kind="translate" state={state} /></div>
      ) : null}
      <Perf perf={perf} words={words} />
    </>
  );
}

export default function Wrist({ state, perf }: { state: VrState; perf: VrPerf | null }) {
  const [tune, setTune] = useState(false);
  // The window's title: what a wrist tool lists it by.
  useEffect(() => { document.title = state.words.panel; }, [state.words.panel]);
  return (
    <div className="wrist">
      {tune ? <Tune state={state} perf={perf} onBack={() => setTune(false)} /> : <Main state={state} onTune={() => setTune(true)} />}
    </div>
  );
}
