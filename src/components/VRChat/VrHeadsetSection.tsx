/**
 * Fork: the SteamVR overlay in the settings (`src/app/vrOverlay.ts`), a card of its own below VRChat's: the headset
 * shows captions in any SteamVR game, not only in VRChat. Two pictures, each pressed on or off as the chatbox's looks
 * are chosen: the captions low in the view, and the wrist panel's window, which a wrist tool such as XSOverlay
 * carries. Where SteamVR is with the captions sits beside the title while they are on. Shown where the overlay runs:
 * the desktop app on Windows. It takes the VRChat card's looks (`VRChat.scss`).
 *
 * Fork: with the captions on, where they sit, how large they are and how large their writing: the same three the wrist
 * panel offers, to set before putting the headset on.
 */
import { useEffect, useState, type CSSProperties } from 'react';
import { Glasses } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { vrchatOffered } from '../../app/vrchatHandle';
import { useVrStore, VR_SIZE } from '../../stores/vrStore';
import Tooltip from '../Tooltip/Tooltip';
import './VRChat.scss';

const STEPS = [['small', 'fork.vr.small'], ['mid', 'fork.vr.medium'], ['large', 'fork.vr.large']] as const;

/** Fork: one of a few, as a small group of buttons: the one on is raised, not filled. */
function Choice<V extends string>({ label, options, value, choose }: { label: string; options: ReadonlyArray<readonly [V, string]>; value: V; choose(value: V): void }) {
  const { t } = useTranslation();
  return (
    <div className="kt-vr-choice" role="group" aria-label={t(label)}>
      {options.map(([option, words]) => (
        <button key={option} type="button" className={value === option ? 'is-on' : ''} aria-pressed={value === option}
          onClick={() => choose(option)}>{t(words)}</button>
      ))}
    </div>
  );
}

/**
 * Fork: the strip's size, any between the least and the most, on a slider that writes when it is let go (every step in
 * between would be a write to disk, and a picture to the headset); the three to start from are marks under it.
 */
function StripSize({ size, setSize }: { size: number; setSize(size: number): void }) {
  const { t } = useTranslation();
  const [local, setLocal] = useState(size);
  useEffect(() => { setLocal(size); }, [size]);
  const commit = () => { if (local !== size) setSize(local); };
  const at = (value: number) => `${((value - VR_SIZE.least) / (VR_SIZE.most - VR_SIZE.least)) * 100}%`;
  return (
    <div className="kt-vr-size">
      <div className="kt-vr-size__track">
        <input type="range" min={VR_SIZE.least} max={VR_SIZE.most} step={1} value={local} aria-label={t('fork.vr.size')}
          style={{ '--fill': at(local) } as CSSProperties} onChange={(e) => setLocal(Number(e.target.value))} onPointerUp={commit} onKeyUp={commit} />
        <div className="kt-vr-size__marks" role="group" aria-label={t('fork.vr.size')}>
          {VR_SIZE.presets.map((value, i) => (
            <button key={value} type="button" className={local === value ? 'is-on' : ''} aria-pressed={local === value} style={{ left: at(value) }}
              onClick={() => setSize(value)}>{t(STEPS[i][1])}</button>
          ))}
        </div>
      </div>
      <span className="kt-vr-size__value">{local}%</span>
    </div>
  );
}

export function VrHeadsetSection() {
  const { t } = useTranslation();
  const vr = useVrStore();
  if (!vrchatOffered()) return null;
  const status = vr.link === 'connected' ? 'fork.vr.linkConnected' : vr.link === 'missing' ? 'fork.vr.linkMissing' : 'fork.vr.linkWaiting';
  const parts = [
    { key: 'strip', on: vr.on, turn: () => vr.setOn(!vr.on), words: 'fork.vr.strip' },
    { key: 'wrist', on: vr.panel, turn: () => vr.setPanel(!vr.panel), words: 'fork.vr.wrist' },
  ];

  return (
    <div className="config-section kt-vrchat" id="vr-headset-section">
      <h3>
        <Glasses size={18} />
        <span>{t('fork.vr.title')}</span>
        <Tooltip content={t('fork.vr.help')} position="top" icon="help" maxWidth={340} />
        {vr.on && <span className={`kt-vrchat__pill${vr.link === 'connected' ? ' is-on' : ''}`} role="status">{t(status)}</span>}
      </h3>
      <div className="kt-chatbox-looks kt-vr-parts">
        {parts.map((part) => (
          <button key={part.key} type="button" className={`kt-chatbox-look${part.on ? ' is-on' : ''}`} aria-pressed={part.on} onClick={part.turn}>
            <span className={`kt-chatbox-look__pic kt-vr-part is-${part.key}`} aria-hidden="true">
              {part.key === 'strip' ? (
                <span className="kt-vr-part__strip">
                  <span className="kt-chatbox-look__bar" />
                  <span className="kt-chatbox-look__bar is-translation" />
                </span>
              ) : (
                <span className="kt-vr-part__wrist">
                  <span className="kt-vr-part__key is-on" />
                  <span className="kt-vr-part__key" />
                  <span className="kt-vr-part__key" />
                  <span className="kt-vr-part__key" />
                </span>
              )}
            </span>
            <span className="kt-chatbox-look__name">{t(part.words)}</span>
          </button>
        ))}
      </div>
      {/* A row each, its name at the left: as the subtitle display's sliders. */}
      {vr.on && (
        <div className="kt-vr-rows">
          <span className="kt-vr-rows__name">{t('fork.vr.height')}</span>
          <Choice label="fork.vr.height" options={[['high', 'fork.vr.heightHigh'], ['mid', 'fork.vr.heightMid'], ['low', 'fork.vr.heightLow']]} value={vr.height} choose={vr.setHeight} />
          <span className="kt-vr-rows__name">{t('fork.vr.size')}</span>
          <StripSize size={vr.size} setSize={vr.setSize} />
          <span className="kt-vr-rows__name">{t('fork.vr.text')}</span>
          <Choice label="fork.vr.text" options={STEPS} value={vr.text} choose={vr.setText} />
        </div>
      )}
    </div>
  );
}
