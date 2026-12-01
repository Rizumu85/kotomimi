/**
 * Fork: the SteamVR overlay's settings and state (`src/app/vrOverlay.ts`):
 * whether the headset shows the strip, whether the wrist panel's window is
 * open, and what the main process says of the headset. A store of its own, as the fork's other settings are, with the
 * settings service imported when first used.
 */
import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';

/** What the main process says (`electron/vr-overlay.js`): off, the helper waiting for SteamVR, shown, or no helper in this build. */
export type VrLink = 'off' | 'waiting' | 'connected' | 'missing';
/** How high the strip sits under the horizon, looking about level (`STRIP_BELOW` in `vrOverlay.ts`). */
export type VrHeight = 'high' | 'mid' | 'low';
const HEIGHTS: readonly VrHeight[] = ['high', 'mid', 'low'];
/** Fork: a size of three (`STRIP_TEXT` in `src/vr/Strip.tsx`). */
export type VrStep = 'small' | 'mid' | 'large';
export const VR_STEPS: readonly VrStep[] = ['small', 'mid', 'large'];
/**
 * Fork: the strip's size, in hundredths of a metre wide 1.4 m away (`vrOverlay.ts`): any between `least` and `most`,
 * and three to start from, each a size the strip reads well at — 0.8 m read small (the user, 2026-12-01).
 */
export const VR_SIZE = { least: 70, most: 160, presets: [100, 115, 130], start: 115 } as const;
const sizeOf = (value: number) => Math.min(VR_SIZE.most, Math.max(VR_SIZE.least, Math.round(value)));

interface VrStoreState {
  /** The strip in the headset. */
  on: boolean;
  /** The wrist panel's window on the desktop, for a wrist tool such as XSOverlay. */
  panel: boolean;
  link: VrLink;
  setOn(on: boolean): void;
  setPanel(panel: boolean): void;
  /** The panel's window closed by itself (Alt+F4, the app quitting): shown closed, the setting kept for the next start. */
  panelClosed(): void;
  /** How high the strip sits: a friend found it high (2026-11-09); the user's to choose. */
  height: VrHeight;
  setHeight(height: VrHeight): void;
  /**
   * How large the strip is in the view, and how large its writing is on it: the strip read small in the headset (the
   * user, 2026-12-01). Larger, it takes more of the view; larger writing, a line holds fewer words.
   */
  size: number;
  setSize(size: number): void;
  text: VrStep;
  setText(text: VrStep): void;
  setLink(link: VrLink): void;
  /** Called once at app boot (`src/routes/Home.tsx`). */
  hydrate(): Promise<void>;
}

const KEY = { on: 'settings.vr.on', panel: 'settings.vr.panel', height: 'settings.vr.height', size: 'settings.vr.size', text: 'settings.vr.text' } as const;
const step = (value: unknown): VrStep => (VR_STEPS.includes(value as VrStep) ? (value as VrStep) : 'mid');

const persist = (key: string, value: unknown) => {
  void import('../services/persistSetting').then(({ persistSetting }) => persistSetting(key, value));
};

export const useVrStore = create<VrStoreState>()(
  subscribeWithSelector((set) => ({
    on: false,
    panel: false,
    height: 'mid',
    size: VR_SIZE.start,
    text: 'mid',
    link: 'off',
    setOn: (on) => { set({ on }); persist(KEY.on, on); },
    setPanel: (panel) => { set({ panel }); persist(KEY.panel, panel); },
    panelClosed: () => set({ panel: false }),
    setHeight: (height) => { set({ height }); persist(KEY.height, height); },
    setSize: (value) => { const size = sizeOf(value); set({ size }); persist(KEY.size, size); },
    setText: (text) => { set({ text }); persist(KEY.text, text); },
    setLink: (link) => set({ link }),
    hydrate: async () => {
      const { ServiceFactory } = await import('../services/ServiceFactory');
      const service = ServiceFactory.getSettingsService();
      const [on, panel, height, size, text] = await Promise.all([service.getSetting(KEY.on, false), service.getSetting(KEY.panel, false), service.getSetting<unknown>(KEY.height, 'mid'),
        service.getSetting<unknown>(KEY.size, VR_SIZE.start), service.getSetting<unknown>(KEY.text, 'mid')]);
      set({ on: on === true, panel: panel === true, height: HEIGHTS.includes(height as VrHeight) ? (height as VrHeight) : 'mid', size: typeof size === 'number' && Number.isFinite(size) ? sizeOf(size) : VR_SIZE.start, text: step(text) });
    },
  })),
);
