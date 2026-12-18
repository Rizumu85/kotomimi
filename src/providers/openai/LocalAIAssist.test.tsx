import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetKnownDevicesForTests, useKnownDeviceStore as knownStore } from '../../lib/lan/knownDevices';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Readiness } from '../../lib/provider/types';
import { useHeardByStore } from '../../stores/heardByStore';
import { useModelStore } from '../../stores/modelStore';
import { useNativeEngineStore, useNativeTranslatorStore } from '../../stores/nativeEngineStore';
import { LocalAIAssist } from './LocalAIAssist';
import { LOCALAI_DEFAULTS, type LocalAISettings } from './localai';
import { PLACE_FIELDS } from './localaiDevice';
import type { LocalAIModel } from './localaiModels';

// The catalog's keys stand for its strings.
vi.mock('react-i18next', async (importOriginal) => ({ ...(await importOriginal<typeof import('react-i18next')>()), useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
// The search of the network is the finder's own test: here only that it is drawn, and what a pick does.
vi.mock('../../components/LanSharing/ServerFinder', () => ({
  ServerFinder: ({ onPick, onFound, auto, phones, uses }: { onPick(server: unknown): void; onFound?(servers: unknown[]): void; auto?: boolean; phones?: boolean; uses?(server: unknown): readonly string[] }) => {
    const aPhone = { address: '192.168.4.28:8792', kind: 'phone', name: 'Pixel', product: '', models: 1, needsKey: false, self: false, model: 'qwen3-asr-0.6b-q8' };
    // A phone of 0.8.0: its recognizer, two translators and the feedback model; and one that lends a translator alone.
    const lending = { ...aPhone, models: 4, text: [
      { id: 'hy-mt2-1.8b', kind: 'translate', name: 'Hunyuan MT 2 1.8B', loaded: false },
      { id: 'index-translate-2b', kind: 'translate', name: 'Index-Translate 2B', loaded: false },
      { id: 'gemma-4-e2b', kind: 'coach', name: 'Gemma 4 E2B', loaded: false },
    ] };
    const textOnly = { address: '192.168.4.30:8792', kind: 'phone', name: 'F22', product: '', models: 1, needsKey: false, self: false, text: [{ id: 'hy-mt2-1.8b', kind: 'translate', name: 'Hunyuan MT 2 1.8B', loaded: true }] };
    // As the real search does (`findServers`): what it finds is kept (`knownDevices.ts`), and the cards read that.
    const found = (servers: unknown[]) => { knownStore.getState().reconcile(servers as never); onFound?.(servers); };
    // The stages each device runs, as the search would show them: `address=stage,stage` for each device in use.
    const desk = { address: '192.168.1.9:8790', kind: 'kotomimi', name: 'DESK', product: '', models: 2, needsKey: true, self: false };
    const inUse = [desk, aPhone, textOnly].map((server) => [server.address, uses?.(server) ?? []] as const).filter(([, stages]) => stages.length > 0).map(([at, stages]) => `${at}=${stages.join(',')}`).join(' ');
    return (
      <>
        <button type="button" data-auto={String(Boolean(auto))} data-phones={String(Boolean(phones))} data-uses={inUse} onClick={() => onPick(desk)}>finder</button>
        <button type="button" onClick={() => found([aPhone])}>a search that finds a phone</button>
        <button type="button" onClick={() => onPick(aPhone)}>the phone, picked</button>
        <button type="button" onClick={() => found([{ ...aPhone, name: 'iPad', tablet: true, model: 'apple-speech', hears: ['apple-speech', 'r2t2-q8'] }])}>a search that finds an iPad</button>
        <button type="button" onClick={() => found([lending, textOnly])}>a search that finds phones lending text models</button>
        <button type="button" onClick={() => onPick(lending)}>the lending phone, picked</button>
        <button type="button" onClick={() => onPick(textOnly)}>the text phone, picked</button>
      </>
    );
  },
}));
// The keys the built-in providers keep, by their settings prefix.
const saved = vi.hoisted(() => ({ keys: {} as Record<string, string> }));
vi.mock('./apiServiceKey', () => ({ savedKeyOf: async (prefix: string) => saved.keys[prefix] ?? '' }));
// What the network holds, for the one search the cards make themselves (`KotomimiThere`).
const network = vi.hoisted(() => ({ servers: [] as unknown[] }));
// What a device says of itself when the card asks it (`engineNode`): none unless a test says.
const asked = vi.hoisted(() => ({ node: null as null | { model: string; hears: string[] } }));
vi.mock('../../lib/native/remoteEngine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/native/remoteEngine')>()),
  engineNode: async () => asked.node,
}));
vi.mock('../../lib/lan/discover', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/lan/discover')>()),
  canFindServers: () => true,
  findServers: async () => network.servers,
}));

/** What a LocalAI lists: a pipeline, a recognizer, two text models. */
const LISTED: LocalAIModel[] = [
  { id: 'gpt-realtime', kind: 'pipeline' },
  { id: 'whisper-large-turbo', kind: 'asr' },
  { id: 'hy-mt2-1.8b', kind: 'text' },
  { id: 'qwen3-4b', kind: 'text' },
];

interface Drawn { settings?: Partial<LocalAISettings>; values?: Record<string, string>; models?: LocalAIModel[]; readiness?: Readiness; legs?: Array<'speaker' | 'participant'>; pair?: { source: string; target: string } }

function draw({ settings = {}, values = { endpoint: '' }, models = [], readiness = { state: 'unknown' }, legs = ['speaker'], pair = { source: 'zh-CN', target: 'ja' } }: Drawn = {}) {
  const update = vi.fn();
  const fill = vi.fn();
  const set = vi.fn();
  const check = vi.fn();
  const view = render(
    <LocalAIAssist settings={{ ...LOCALAI_DEFAULTS, ...settings }} values={values} set={set} fill={fill} update={update} pair={pair} legs={legs} models={models} readiness={readiness} check={check} />,
  );
  const card = (stage: string) => within(screen.getByRole('region', { name: stage }));
  const places = (stage: string) => [...screen.getByRole('group', { name: stage }).querySelectorAll('button')];
  return { ...view, update, fill, set, check, card, places };
}

const HEAR = 'providers.localai.hearStage';
const TRANSLATE = 'providers.localai.translateStage';
const COACH = 'providers.localai.coachStage';
const THREE = ['providers.localai.placeServer', 'providers.localai.viaModel', 'providers.localai.placeDevice'];
const pressed = (buttons: Element[]) => buttons.find((b) => b.getAttribute('aria-pressed') === 'true')?.textContent;
const options = (select: HTMLElement) => [...(select as HTMLSelectElement).options].map((o) => o.value);

beforeEach(() => {
  resetKnownDevicesForTests();
  // Nothing downloaded; the online translator is always there.
  useModelStore.setState({ initialized: true, webgpuAvailable: true, deviceFeatures: [], modelStatuses: {}, downloads: {} });
  saved.keys = {};
  // What is in a stage is tested open; folding has tests of its own (below).
  localStorage.clear();
  for (const fold of ['hear', 'hear-mine', 'translate', 'voice', 'coach']) localStorage.setItem(`kotomimi.fold.stage.${fold}`, '1');
});

describe('stage cards fold to their head (fork)', () => {
  const head = (name: string) => screen.getByRole('button', { name, expanded: false });
  beforeEach(() => localStorage.clear());

  it('fold a ready setup, say where each stage runs, and open from the head, remembered', () => {
    draw({ readiness: { state: 'ready', models: [] }, settings: { asrVia: 'device', translateAt: 'api', translateModel: 'gpt-4o-mini' } as never });
    expect(screen.getByRole('region', { name: 'providers.localai.translateStage' }).querySelector('.kt-card__summary')?.textContent).toBe('providers.localai.viaModel · gpt-4o-mini');
    fireEvent.click(head('providers.localai.translateStage'));
    expect(screen.getByRole('button', { name: 'providers.localai.translateStage', expanded: true })).toBeTruthy();
    expect(localStorage.getItem('kotomimi.fold.stage.translate')).toBe('1');
  });

  it('open a setup that cannot start yet, until the user folds a stage', () => {
    localStorage.setItem('kotomimi.fold.stage.translate', '0');
    draw({ readiness: { state: 'not-ready', reason: 'no' } });
    expect(screen.getByRole('button', { name: 'providers.localai.hearStage', expanded: true })).toBeTruthy();
    expect(head('providers.localai.translateStage')).toBeTruthy();
  });

  it('keep a stage that is off folded, with nothing to open: a press on its head switches it on and opens it', () => {
    const ready = { state: 'ready', models: [] } as const;
    const off = draw({ readiness: ready });
    const coach = () => screen.getByRole('region', { name: COACH });
    // No chevron and no body; "off" stays said under the name.
    expect(off.card(COACH).queryByRole('button', { name: COACH })).toBeNull();
    expect(coach().querySelector('.kt-card__body')?.hasAttribute('hidden')).toBe(true);
    expect(coach().querySelector('.kt-card__summary:not(.is-gone)')).not.toBeNull();
    fireEvent.click(off.card(COACH).getByText(COACH));
    expect(off.update).toHaveBeenLastCalledWith(expect.objectContaining({ coach: true }));
    expect(localStorage.getItem('kotomimi.fold.stage.coach')).toBe('1');
    off.unmount();
    // Opened once before it went off: still nothing shown while it is off.
    draw({ readiness: ready });
    expect(coach().querySelector('.kt-card__body')?.hasAttribute('hidden')).toBe(true);
    expect(coach().classList.contains('is-open')).toBe(false);
  });

  it('fold a stage as it is switched off', () => {
    localStorage.setItem('kotomimi.fold.stage.coach', '1');
    const { card, update } = draw({ readiness: { state: 'ready', models: [] }, settings: { coach: true } });
    fireEvent.click(card(COACH).getByRole('switch', { name: 'providers.localai.coach' }));
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ coach: false }));
    expect(localStorage.getItem('kotomimi.fold.stage.coach')).toBe('0');
  });

  it('put feedback after the voice', () => {
    const { container } = draw();
    const names = [...container.querySelectorAll('.kt-card--fold')].map((card) => card.getAttribute('aria-label'));
    expect(names.indexOf('providers.localai.coachStage')).toBe(names.indexOf('fork.voice.stage') + 1);
  });
});

describe('the user’s own side heard in a place of its own (fork)', () => {
  const BOTH: Array<'speaker' | 'participant'> = ['speaker', 'participant'];
  const MINE = 'providers.localai.hearStage · fork.languageMenu.iSay';
  const THEIRS = 'providers.localai.hearStage · fork.languageMenu.theySay';
  const HERE = { asrVia: 'device' as const, asrModel: '', asrApiBaseUrl: '', asrApiModel: '', asrApiNeedsKey: true, asrOther: '', asrOtherModel: '' };

  it('is offered on the recognition card of a run that hears both sides, and starts where they are heard now', () => {
    const { update } = draw({ settings: { asrVia: 'server', asrModel: 'whisper-large-turbo' }, legs: BOTH, models: LISTED });
    fireEvent.click(screen.getByRole('button', { name: 'fork.apart.split' }));
    expect(update.mock.calls[update.mock.calls.length - 1][0]).toMatchObject({ asrMine: { ...HERE, asrVia: 'server', asrModel: 'whisper-large-turbo' } });
  });

  it('is not offered where the run hears one side', () => {
    draw({ settings: { asrVia: 'server' }, legs: ['speaker'], models: LISTED });
    expect(screen.queryByRole('button', { name: 'fork.apart.split' })).toBeNull();
  });

  it('has a card of its own, whose place and model are written to it and leave the other side’s as they are', () => {
    const { places, update, card } = draw({ settings: { asrVia: 'server', asrMine: { ...HERE, asrVia: 'server' } }, legs: BOTH, models: LISTED });
    expect(pressed(places(MINE))).toBe('providers.localai.placeServer');
    expect(pressed(places(THEIRS))).toBe('providers.localai.placeServer');
    expect(screen.queryByRole('button', { name: 'fork.apart.split' })).toBeNull();
    fireEvent.click(places(MINE)[1]);
    const placed = update.mock.calls[update.mock.calls.length - 1][0];
    expect(placed.asrMine).toMatchObject({ asrVia: 'api' });
    expect(placed).not.toHaveProperty('asrVia');
    // Its model on the shared device is its own too.
    fireEvent.change(card(MINE).getAllByRole('combobox')[0], { target: { value: 'whisper-large-turbo' } });
    expect(update.mock.calls[update.mock.calls.length - 1][0]).toEqual({ asrMine: { ...HERE, asrVia: 'server', asrModel: 'whisper-large-turbo' } });
  });

  it('asks for the shared device’s address while the user’s own side alone is heard there', () => {
    const HEAR_HERE = { asrVia: 'device' as const, translateAt: 'device' as const };
    const alone = draw({ settings: { ...HEAR_HERE, asrMine: { ...HERE, asrVia: 'server' } }, legs: BOTH, models: LISTED });
    expect(alone.card(MINE).queryByText('providers.localai.connectFirst')).not.toBeNull();
    alone.unmount();
    const none = draw({ settings: { ...HEAR_HERE, asrMine: { ...HERE, asrVia: 'api' } }, legs: BOTH, models: LISTED });
    expect(none.card(MINE).queryByText('providers.localai.connectFirst')).toBeNull();
  });

  it('goes back with the other side’s at a press', () => {
    const { update } = draw({ settings: { asrVia: 'server', asrMine: { ...HERE, asrVia: 'api' } }, legs: BOTH, models: LISTED });
    fireEvent.click(screen.getByRole('button', { name: 'fork.apart.merge' }));
    expect(update.mock.calls[update.mock.calls.length - 1][0]).toMatchObject({ asrMine: null });
  });

  it('asks the user’s own device for its recognizers where no search has found it since', async () => {
    asked.node = { model: 'apple-speech', hears: ['apple-speech', 'r2t2-q8'] };
    try {
      const { card } = draw({ settings: { asrVia: 'device', asrMine: { ...HERE, asrVia: 'server', asrOther: '192.168.4.28:8792' } }, legs: BOTH, models: LISTED });
      await waitFor(() => expect(options(card(MINE).getByRole('combobox', { name: 'providers.localai.model' }))).toEqual(['', 'apple-speech', 'r2t2-q8']));
    } finally {
      asked.node = null;
    }
  });

  it('writes its API where it is heard by one', () => {
    const { card, update } = draw({ settings: { asrVia: 'server', asrMine: { ...HERE, asrVia: 'api' } }, legs: BOTH, models: LISTED });
    const address = card(MINE).getByPlaceholderText('providers.localai.asrApiBaseUrlPlaceholder');
    fireEvent.change(address, { target: { value: 'https://api.example.com/v1' } });
    expect(update.mock.calls[update.mock.calls.length - 1][0].asrMine).toMatchObject({ asrVia: 'api', asrApiBaseUrl: 'https://api.example.com/v1' });
  });
});

describe('the stage cards: where each stage runs', () => {
  it('gives every stage the same three places, each chosen by itself', () => {
    const { places, update } = draw({ settings: { asrVia: 'device', translateAt: 'server', coach: true, coachAt: 'api' } });
    for (const stage of [HEAR, TRANSLATE, COACH]) expect(places(stage).map((b) => b.textContent)).toEqual(THREE);
    // What hears decides nothing about what translates.
    expect(pressed(places(HEAR))).toBe('providers.localai.placeDevice');
    expect(pressed(places(TRANSLATE))).toBe('providers.localai.placeServer');
    expect(pressed(places(COACH))).toBe('providers.localai.viaModel');
    fireEvent.click(places(TRANSLATE)[2]);
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ translateAt: 'device' }));
    fireEvent.click(places(HEAR)[1]);
    expect(update).toHaveBeenLastCalledWith({ asrVia: 'api' });
    fireEvent.click(places(COACH)[2]);
    expect(update).toHaveBeenLastCalledWith({ coachAt: 'device' });
  });

  it('writes the places read out of an earlier build\'s settings with the first edit, and only with the first', () => {
    const { places, update } = draw({ settings: { translateAt: 'server', translateServerModel: 'translategemma-4b', coachAt: 'server', coachServerModel: 'translategemma-4b' } });
    fireEvent.click(places(HEAR)[2]);
    const first = update.mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(first).sort()).toEqual([...PLACE_FIELDS, 'asrVia'].sort());
    expect(first).toMatchObject({ asrVia: 'device', translateAt: 'server', translateServerModel: 'translategemma-4b', coachAt: 'server', coachServerModel: 'translategemma-4b' });
    fireEvent.click(places(HEAR)[1]);
    expect(update).toHaveBeenLastCalledWith({ asrVia: 'api' });
  });

  it('asks where the feedback runs only once it is switched on', () => {
    const off = draw();
    expect(screen.queryByRole('group', { name: COACH })).toBeNull();
    fireEvent.click(off.card(COACH).getByRole('switch', { name: 'providers.localai.coach' }));
    expect(off.update).toHaveBeenLastCalledWith(expect.objectContaining({ coach: true }));
    off.unmount();
    draw({ settings: { coach: true } });
    expect(screen.getByRole('group', { name: COACH })).toBeTruthy();
  });

  it('toggles feedback without changing the speaker\'s bilingual choice', () => {
    for (const coach of [false, true]) {
      const view = draw({ settings: { asrVia: 'api', speakBoth: true, coach } });
      // The stage's icon is its switch.
      fireEvent.click(view.card(COACH).getByRole('switch', { name: 'providers.localai.coach' }));
      expect(view.card(COACH).getByRole('switch', { name: 'providers.localai.coach' }).getAttribute('aria-checked')).toBe(String(coach));
      expect(view.update).toHaveBeenLastCalledWith(expect.objectContaining({ coach: !coach }));
      const patch = view.update.mock.calls[view.update.mock.calls.length - 1][0];
      expect(patch).not.toHaveProperty('speakBoth');
      view.unmount();
    }
  });
});

describe('the stage cards: on the other device', () => {
  it('says beside the model what the device hears with now, where it is not simply the one chosen', () => {
    useHeardByStore.setState({ byLeg: { speaker: 'qwen3-asr-1.7b-q8' } });
    const left = draw({ values: { endpoint: '192.168.1.10:8080' }, models: LISTED });
    expect(left.card(HEAR).getByText('providers.localai.inUse')).toBeTruthy();
    left.unmount();
    useHeardByStore.setState({ byLeg: { speaker: 'whisper-large-turbo' } });
    const chosen = draw({ settings: { asrModel: 'whisper-large-turbo' }, values: { endpoint: '192.168.1.10:8080' }, models: LISTED });
    expect(chosen.card(HEAR).queryByText('providers.localai.inUse')).toBeNull();
    chosen.unmount();
    useHeardByStore.setState({ byLeg: {} });
  });

  it('chooses each stage\'s model from what the device lists for it, in the card itself', () => {
    const { card, update } = draw({ settings: { coach: true }, values: { endpoint: '192.168.1.10:8080' }, models: LISTED });
    const hear = card(HEAR).getByRole('combobox', { name: 'providers.localai.model' });
    expect(options(hear)).toEqual(['', 'whisper-large-turbo']);
    const translate = card(TRANSLATE).getByRole('combobox', { name: 'providers.localai.model' });
    expect(options(translate)).toEqual(['', 'hy-mt2-1.8b', 'qwen3-4b']);
    // Left blank while the device also hears: its own pipeline translates, in the same session.
    expect((translate as HTMLSelectElement).options[0].textContent).toBe('providers.localai.translateInSession');
    fireEvent.change(translate, { target: { value: 'qwen3-4b' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ translateServerModel: 'qwen3-4b' }));
    expect(options(card(COACH).getByRole('combobox', { name: 'providers.localai.model' }))).toEqual(['', 'hy-mt2-1.8b', 'qwen3-4b']);
  });

  it('offers the translation there to a leg this computer hears, too: several models are a choice, not the first listed', () => {
    const { card } = draw({ settings: { asrVia: 'device' }, values: { endpoint: '192.168.1.10:8080' }, models: LISTED });
    const translate = card(TRANSLATE).getByRole('combobox', { name: 'providers.localai.model' }) as HTMLSelectElement;
    // Two of them translate and the device says nothing of the pair: the card asks which.
    expect(translate.options[0].textContent).toBe('providers.localai.hereModelPick');
    expect(options(translate)).toEqual(['', 'hy-mt2-1.8b', 'qwen3-4b']);
  });

  it('names the one model a device lists as what a blank choice runs', () => {
    const { card } = draw({
      settings: { asrVia: 'device' },
      values: { endpoint: '192.168.1.10:8080' },
      models: [{ id: 'gpt-realtime', kind: 'pipeline' }, { id: 'whisper-large-turbo', kind: 'asr' }, { id: 'hy-mt2-1.8b', kind: 'text' }],
    });
    const translate = card(TRANSLATE).getByRole('combobox', { name: 'providers.localai.model' }) as HTMLSelectElement;
    expect(translate.options[0].textContent).toBe('providers.localai.auto');
  });

  it('keeps a saved model the device no longer lists visible, and shows no recognizer a LocalAI would refuse', () => {
    const { card } = draw({ settings: { asrModel: 'whisper-large-turbo', translateServerModel: 'gone-model' }, values: { endpoint: '192.168.1.10:8080' }, models: LISTED });
    expect(options(card(TRANSLATE).getByRole('combobox', { name: 'providers.localai.model' }))).toEqual(['', 'gone-model', 'hy-mt2-1.8b', 'qwen3-4b']);
    // The translation is by a model named here: the leg only transcribes, with the device's own recognizer.
    const hear = card(HEAR).getByRole('combobox', { name: 'providers.localai.model' }) as HTMLSelectElement;
    expect(hear.disabled).toBe(true);
    expect(hear.value).toBe('');
    expect(card(HEAR).getByText('providers.localai.asrFixedNote')).toBeTruthy();
  });

  // A pick is "use this one instead" (the user, 2026-11-29).
  it('replaces the one other device in use wherever it is used, a stage’s own included', () => {
    const { update, fill } = draw({ settings: { asrVia: 'server', asrOther: '192.168.4.40:8792' } });
    fireEvent.click(screen.getByText('finder'));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ asrOther: '', asrOtherModel: '' }));
    expect(fill).toHaveBeenCalledWith('endpoint', '192.168.1.9:8790');
  });

  it('with several in use, changes only the stages that follow the card', () => {
    const several = { asrVia: 'server', asrOther: '192.168.4.40:8792', translateAt: 'server' } as const;
    const computer = draw({ settings: several, values: { endpoint: '192.168.1.10:8790' } });
    fireEvent.click(screen.getByText('finder'));
    expect(computer.fill).toHaveBeenCalledWith('endpoint', '192.168.1.9:8790');
    expect(computer.update).not.toHaveBeenCalledWith(expect.objectContaining({ asrOther: '' }));
    computer.unmount();
    const phone = draw({ settings: several, values: { endpoint: '192.168.1.10:8790' } });
    fireEvent.click(screen.getByText('the phone, picked'));
    // The hearing named a device of its own: it keeps it.
    expect(phone.update).not.toHaveBeenCalledWith(expect.objectContaining({ asrOther: '192.168.4.28:8792' }));
  });

  it('asks for the other device’s key only where it asks for one', () => {
    const KEY = { name: 'providers.localai.serverKey' };
    const plain = draw({ values: { endpoint: '192.168.1.10:8790' } });
    expect(screen.queryByRole('textbox', KEY) ?? screen.queryByLabelText('providers.localai.serverKey')).toBeNull();
    plain.unmount();
    const found = draw({ settings: { serverNeedsKey: true }, values: { endpoint: '192.168.1.10:8790' } });
    expect(screen.getByLabelText('providers.localai.serverKey')).toBeTruthy();
    found.unmount();
    draw({ values: { endpoint: '192.168.1.10:8790' }, readiness: { state: 'not-ready', reason: 'refused', code: 'server_key_needed' } });
    expect(screen.getByLabelText('providers.localai.serverKey')).toBeTruthy();
  });

  it('offers the way out of a recognizer that cannot be chosen: the Kotomimi on the same device, one press away', async () => {
    const kotomimi = (address: string) => ({ address, kind: 'kotomimi', name: 'MAC', product: '', models: 3, needsKey: true, self: false });
    // Another device's Kotomimi is not it; the same device's is.
    network.servers = [kotomimi('192.168.1.77:8790'), { address: '192.168.1.10:8080', kind: 'server', name: '', product: 'LocalAI', models: 4, needsKey: false, self: false }, kotomimi('192.168.1.10:8790')];
    const { card, fill, update } = draw({ settings: { translateServerModel: 'hy-mt2-1.8b' }, values: { endpoint: 'http://192.168.1.10:8080/' }, models: LISTED });
    fireEvent.click(card(HEAR).getByRole('button', { name: 'providers.localai.kotomimiThere' }));
    await waitFor(() => expect(fill).toHaveBeenCalledWith('endpoint', '192.168.1.10:8790'));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ serverNeedsKey: true }));
  });

  it('says what to do on that device when no Kotomimi is sharing there, and offers nothing where the recognizer can be chosen', async () => {
    network.servers = [{ address: '192.168.1.10:8080', kind: 'server', name: '', product: 'LocalAI', models: 4, needsKey: false, self: false }];
    const { card, fill, unmount } = draw({ settings: { translateServerModel: 'hy-mt2-1.8b' }, values: { endpoint: '192.168.1.10:8080' }, models: LISTED });
    fireEvent.click(card(HEAR).getByRole('button', { name: 'providers.localai.kotomimiThere' }));
    expect(await card(HEAR).findByText('providers.localai.kotomimiThereNone')).toBeTruthy();
    expect(fill).not.toHaveBeenCalled();
    unmount();
    // Translated in the session itself: the recognizer is chosen freely, and nothing is offered.
    const free = draw({ values: { endpoint: '192.168.1.10:8080' }, models: LISTED });
    expect(free.card(HEAR).queryByRole('button', { name: 'providers.localai.kotomimiThere' })).toBeNull();
    free.unmount();
    // A model server on this very computer: there is no other device to look on.
    const here = draw({ settings: { translateServerModel: 'hy-mt2-1.8b' }, values: { endpoint: '127.0.0.1:8080' }, models: LISTED });
    expect(here.card(HEAR).getByText('providers.localai.asrFixedNote')).toBeTruthy();
    expect(here.card(HEAR).queryByRole('button', { name: 'providers.localai.kotomimiThere' })).toBeNull();
  });

  it('offers the same way where the address no longer answers, and not where its key is refused', async () => {
    network.servers = [{ address: '192.168.1.10:8790', kind: 'kotomimi', name: 'MAC', product: '', models: 3, needsKey: false, self: false }];
    // The models are the last the device listed: it is the check that says it no longer answers.
    const silent = draw({ values: { endpoint: '192.168.1.10:8080' }, models: LISTED, readiness: { state: 'not-ready', reason: 'The other device could not be reached (192.168.1.10:8080): Failed to fetch' } });
    expect(screen.getByText('providers.localai.serverSilent')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'providers.localai.kotomimiThere' }));
    await waitFor(() => expect(silent.fill).toHaveBeenCalledWith('endpoint', '192.168.1.10:8790'));
    silent.unmount();
    draw({ values: { endpoint: '192.168.1.10:8080' }, readiness: { state: 'not-ready', reason: 'refused', code: 'auth' } });
    expect(screen.queryByText('providers.localai.serverSilent')).toBeNull();
  });

  it('says so when the device has no text model for the feedback', () => {
    const { card } = draw({ settings: { coach: true }, values: { endpoint: '192.168.1.10:8080' }, models: [{ id: 'kotomimi', kind: 'pipeline', host: 'kotomimi' }, { id: 'bing-translator', kind: 'translate', host: 'kotomimi' }] });
    expect(card(COACH).getByText('providers.localai.coachNoModel')).toBeTruthy();
    expect(card(COACH).queryByRole('combobox')).toBeNull();
  });

  it('is found by searching, above the cards: a pick fills its address and asks for its key', () => {
    const { fill, update, set } = draw();
    const finder = screen.getByText('finder');
    // A stage wants the device and no address is set: the search runs by itself.
    expect(finder.dataset.auto).toBe('true');
    expect(finder.dataset.phones).toBe('true');
    expect(screen.getAllByText('providers.localai.connectFirst').length).toBeGreaterThan(0);
    fireEvent.click(finder);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ serverNeedsKey: true }));
    expect(fill).toHaveBeenCalledWith('endpoint', '192.168.1.9:8790');
    // Typed by hand, the address is a credential like any other.
    fireEvent.change(screen.getByRole('textbox', { name: 'providers.localai.endpoint' }), { target: { value: '192.168.1.20:8080' } });
    expect(set).toHaveBeenLastCalledWith('endpoint', '192.168.1.20:8080');
  });

  it('stays out of the way while no stage is placed on it: a search to press, and no address to fill', () => {
    draw({ settings: { asrVia: 'device', translateAt: 'device' } });
    expect(screen.getByText('finder').dataset.auto).toBe('false');
    expect(screen.queryByRole('textbox', { name: 'providers.localai.endpoint' })).toBeNull();
    expect(screen.queryByText('providers.localai.connectFirst')).toBeNull();
  });
});

describe('the stage cards: at an API', () => {
  it('asks for the address, the key and the model in the stage that uses them', () => {
    const { card, update, set } = draw({ settings: { asrVia: 'api', translateAt: 'api', translateNeedsKey: false } });
    const hear = card(HEAR);
    fireEvent.change(hear.getByRole('textbox', { name: 'providers.localai.asrApiBaseUrl' }), { target: { value: 'https://api.example.com/v1' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ asrApiBaseUrl: 'https://api.example.com/v1' }));
    fireEvent.change(hear.getByRole('combobox', { name: 'providers.localai.model' }), { target: { value: 'whisper-1' } });
    expect(update).toHaveBeenLastCalledWith({ asrApiModel: 'whisper-1' });
    // The key is a credential, written as typing writes one: no check at every letter.
    fireEvent.change(hear.getByLabelText('providers.localai.apiKey', { selector: 'input' }), { target: { value: 'sk-1' } });
    expect(set).toHaveBeenLastCalledWith('asrKey', 'sk-1');
    // A custom address is not asked whether it wants a key: one typed is sent, and none is left empty.
    expect(update).toHaveBeenLastCalledWith({ asrApiNeedsKey: true });
    const translate = card(TRANSLATE);
    expect(translate.getAllByRole('textbox').concat(translate.getByLabelText('providers.localai.apiKey', { selector: 'input' })).map((f) => f.getAttribute('aria-label')))
      .toEqual(['providers.localai.asrApiBaseUrl', 'providers.localai.apiKey']);
    expect(translate.getByLabelText('providers.localai.apiKey', { selector: 'input' }).getAttribute('placeholder')).toBe('providers.localai.apiKeyOptional');
    fireEvent.change(translate.getByLabelText('providers.localai.apiKey', { selector: 'input' }), { target: { value: 'k' } });
    expect(update).toHaveBeenLastCalledWith({ translateNeedsKey: true });
  });
});

describe('the stage cards: an API chosen by its service', () => {
  const SERVICE = 'providers.localai.apiService';
  const names = (select: HTMLElement) => [...(select as HTMLSelectElement).options].map((o) => o.textContent);

  it('offers each stage the services that serve it, and a custom address last', () => {
    const { card } = draw({ settings: { asrVia: 'api', translateAt: 'api' } });
    expect(names(card(HEAR).getByRole('combobox', { name: SERVICE }))).toEqual(['OpenAI', 'DeepSeek', 'Groq', 'providers.localai.apiServiceSiliconFlow', 'providers.localai.apiServiceCustom']);
    expect(names(card(TRANSLATE).getByRole('combobox', { name: SERVICE }))).toEqual(['OpenAI', 'Google Gemini', 'providers.localai.apiServiceArk', 'DeepSeek', 'Groq', 'providers.localai.apiServiceSiliconFlow', 'OpenRouter', 'providers.localai.apiServiceOllama', 'providers.localai.apiServiceCustom']);
    // Nothing chosen yet is a custom address: the fields as they were.
    expect((card(TRANSLATE).getByRole('combobox', { name: SERVICE }) as HTMLSelectElement).value).toBe('custom');
    expect(card(TRANSLATE).getByRole('textbox', { name: 'providers.localai.asrApiBaseUrl' })).toBeTruthy();
  });

  it('fills the address and whether a key is wanted on a pick, and no longer asks for either', () => {
    const { card, update, set } = draw({ settings: { translateAt: 'api', translateNeedsKey: false } });
    fireEvent.change(card(TRANSLATE).getByRole('combobox', { name: SERVICE }), { target: { value: 'deepseek' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ translateBaseUrl: 'https://api.deepseek.com/v1', translateNeedsKey: true, translateModel: '' }));
    // The key that was in the field was another address's: it is sent to no other.
    expect(set).toHaveBeenLastCalledWith('translateKey', '');
    // Ollama on this computer wants none.
    fireEvent.change(card(TRANSLATE).getByRole('combobox', { name: SERVICE }), { target: { value: 'ollama' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ translateBaseUrl: 'http://localhost:11434/v1', translateNeedsKey: false }));
  });

  it('shows the service of an address already set, with its address and the key question out of the way', () => {
    const { card } = draw({ settings: { translateAt: 'api', translateBaseUrl: 'https://api.openai.com/v1/', translateModel: 'gpt-5.4-mini', translateNeedsKey: true }, values: { endpoint: '', translateKey: 'sk-1' } });
    const translate = card(TRANSLATE);
    expect((translate.getByRole('combobox', { name: SERVICE }) as HTMLSelectElement).value).toBe('openai');
    expect(translate.queryByRole('textbox', { name: 'providers.localai.asrApiBaseUrl' })).toBeNull();
    expect(translate.queryByRole('switch', { name: 'providers.localai.asrApiNeedsKey' })).toBeNull();
    expect(translate.queryByText('providers.localai.asrApiNeedsKey')).toBeNull();
    expect(translate.getByLabelText('providers.localai.apiKey', { selector: 'input' })).toBeTruthy();
  });

  it('asks for no model where the service has one recognizer of its own, and for one where it serves text', () => {
    const { card } = draw({ settings: { asrVia: 'api', asrApiBaseUrl: 'https://api.deepseek.com/v1', translateAt: 'api', translateBaseUrl: 'https://api.deepseek.com/v1' } });
    expect((card(HEAR).getByRole('combobox', { name: SERVICE }) as HTMLSelectElement).value).toBe('deepseek');
    expect(card(HEAR).queryByRole('combobox', { name: 'providers.localai.model' })).toBeNull();
    expect(card(HEAR).getByLabelText('providers.localai.apiKey', { selector: 'input' })).toBeTruthy();
    expect(card(TRANSLATE).getByRole('combobox', { name: 'providers.localai.model' })).toBeTruthy();
  });

  it('goes back to an address typed by hand on "custom": the address and the model are emptied', () => {
    const { card, update } = draw({ settings: { translateAt: 'api', translateBaseUrl: 'https://api.openai.com/v1', translateModel: 'gpt-5.4-mini' } });
    fireEvent.change(card(TRANSLATE).getByRole('combobox', { name: SERVICE }), { target: { value: 'custom' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ translateBaseUrl: '', translateModel: '' }));
  });

  it('names the model by itself from what the service lists: the one that suits the stage', () => {
    const models: LocalAIModel[] = [
      { id: 'gpt-5.5', kind: 'text', from: 'translate' },
      { id: 'gpt-5.4-mini', kind: 'text', from: 'translate' },
      { id: 'gpt-4.1-mini', kind: 'text', from: 'translate' },
      { id: 'whisper-1', kind: 'asr', from: 'asr' },
      { id: 'gpt-4o-mini-transcribe', kind: 'asr', from: 'asr' },
    ];
    const { update } = draw({ settings: { asrVia: 'api', asrApiBaseUrl: 'https://api.openai.com/v1', translateAt: 'api', translateBaseUrl: 'https://api.openai.com/v1' }, models });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ translateModel: 'gpt-5.4-mini' }));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ asrApiModel: 'gpt-4o-mini-transcribe' }));
  });

  it('leaves a model that is named alone, and one of a custom address to the user', () => {
    const models: LocalAIModel[] = [{ id: 'gpt-5.4-mini', kind: 'text', from: 'translate' }];
    expect(draw({ settings: { translateAt: 'api', translateBaseUrl: 'https://api.openai.com/v1', translateModel: 'gpt-5.5' }, models }).update).not.toHaveBeenCalled();
    expect(draw({ settings: { translateAt: 'api', translateBaseUrl: 'https://api.example.com/v1' }, models }).update).not.toHaveBeenCalled();
  });

  it('does not fill the model in under the user\'s hands: only once the field is left', () => {
    const models: LocalAIModel[] = [{ id: 'gpt-5.4-mini', kind: 'text', from: 'translate' }];
    const settings = { ...LOCALAI_DEFAULTS, translateAt: 'api' as const, translateBaseUrl: 'https://api.openai.com/v1', translateModel: 'gpt-5.5' };
    const update = vi.fn();
    const props = { values: { endpoint: '' }, set: vi.fn(), fill: vi.fn(), update, pair: { source: 'zh-CN', target: 'ja' }, legs: ['speaker' as const], models, readiness: { state: 'unknown' } as Readiness, check: vi.fn() };
    const view = render(<LocalAIAssist settings={settings} {...props} />);
    const field = within(screen.getByRole('region', { name: TRANSLATE })).getByRole('combobox', { name: 'providers.localai.model' });
    fireEvent.focus(field);
    // Emptied while typing: nothing is written for the user.
    view.rerender(<LocalAIAssist settings={{ ...settings, translateModel: '' }} {...props} />);
    expect(update).not.toHaveBeenCalled();
    fireEvent.blur(field);
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ translateModel: 'gpt-5.4-mini' }));
  });

  it('takes the key from another stage that already uses the same service, and says where it came from', () => {
    const settings = { ...LOCALAI_DEFAULTS, translateAt: 'api' as const, translateBaseUrl: 'https://api.groq.com/openai/v1', translateNeedsKey: true, asrVia: 'api' as const };
    const set = vi.fn();
    const props = { set, fill: vi.fn(), update: vi.fn(), pair: { source: 'zh-CN', target: 'ja' }, legs: ['speaker' as const], models: [], readiness: { state: 'unknown' } as Readiness, check: vi.fn() };
    const view = render(<LocalAIAssist settings={settings} values={{ endpoint: '', translateKey: 'gsk-1', asrKey: '' }} {...props} />);
    const hear = () => within(screen.getByRole('region', { name: HEAR }));
    expect(hear().queryByText('providers.localai.apiKeyReused')).toBeNull();
    fireEvent.change(hear().getByRole('combobox', { name: SERVICE }), { target: { value: 'groq' } });
    expect(set).toHaveBeenLastCalledWith('asrKey', 'gsk-1');
    view.rerender(<LocalAIAssist settings={{ ...settings, asrApiBaseUrl: 'https://api.groq.com/openai/v1', asrApiNeedsKey: true }} values={{ endpoint: '', translateKey: 'gsk-1', asrKey: 'gsk-1' }} {...props} />);
    expect(hear().getByText('providers.localai.apiKeyReused')).toBeTruthy();
  });

  it('takes the key the built-in provider of that service keeps, and says where it came from', async () => {
    saved.keys = { gemini: 'AIza-1' };
    const settings = { ...LOCALAI_DEFAULTS, translateAt: 'api' as const };
    const set = vi.fn();
    const props = { set, fill: vi.fn(), update: vi.fn(), pair: { source: 'zh-CN', target: 'ja' }, legs: ['speaker' as const], models: [], readiness: { state: 'unknown' } as Readiness, check: vi.fn() };
    const view = render(<LocalAIAssist settings={settings} values={{ endpoint: '', translateKey: '' }} {...props} />);
    fireEvent.change(within(screen.getByRole('region', { name: TRANSLATE })).getByRole('combobox', { name: SERVICE }), { target: { value: 'gemini' } });
    await waitFor(() => expect(set).toHaveBeenLastCalledWith('translateKey', 'AIza-1'));
    view.rerender(<LocalAIAssist settings={{ ...settings, translateBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', translateNeedsKey: true }} values={{ endpoint: '', translateKey: 'AIza-1' }} {...props} />);
    expect(screen.getByText('providers.localai.apiKeyReused')).toBeTruthy();
    // A service with no built-in provider, or none saved: the field is left empty to be typed in.
    set.mockClear();
    fireEvent.change(within(screen.getByRole('region', { name: TRANSLATE })).getByRole('combobox', { name: SERVICE }), { target: { value: 'openai' } });
    await act(async () => { await Promise.resolve(); });
    expect(set).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenLastCalledWith('translateKey', '');
  });
});

describe('the stage cards: on this computer', () => {

  it('says that an address on this computer is this computer\'s own model server', () => {
    draw({ values: { endpoint: '127.0.0.1:8080' } });
    expect(screen.getByText('providers.localai.localServerNote')).toBeTruthy();
  });

  it('says nothing of the kind for an address elsewhere, and no longer explains that the stages can be mixed', () => {
    draw({ values: { endpoint: '192.168.1.10:8080' } });
    expect(screen.queryByText('providers.localai.localServerNote')).toBeNull();
    expect(screen.queryByText('providers.localai.mixHint')).toBeNull();
  });
});

describe('the stage cards: whether it can all start', () => {
  it('says so in words, and asks again on a press only while it is not ready', () => {
    const ready = draw({ readiness: { state: 'ready', models: [] } });
    expect(screen.getByText('providers.localai.ready')).toBeTruthy();
    // Ready, it is asked again by itself after every edit: there is nothing to press.
    expect(screen.queryByRole('button', { name: 'providers.localai.recheck' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'providers.localai.checkNow' })).toBeNull();
    ready.unmount();
    const checking = draw({ readiness: { state: 'checking' } });
    expect(screen.getByText('providers.localai.checking')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'providers.localai.recheck' })).toBeNull();
    checking.unmount();
    const notReady = draw({ readiness: { state: 'not-ready', reason: 'no' } });
    // Why not, on the same line as the check.
    expect(screen.getByText('no').closest('.kt-ready')).toBe(screen.getByRole('button', { name: 'providers.localai.checkNow' }).closest('.kt-ready'));
    fireEvent.click(screen.getByRole('button', { name: 'providers.localai.checkNow' }));
    expect(notReady.check).toHaveBeenCalledTimes(1);
  });
});


describe('the other device’s recognizers in the menu', () => {
  /** A Mac sharing: the system’s recognition for three languages, and a downloaded recognizer that hears many. */
  const MAC_MODELS = [
    { id: 'kotomimi', kind: 'pipeline', host: 'kotomimi' },
    { id: 'apple-speech:ja', kind: 'asr', host: 'kotomimi', languages: ['ja'] },
    { id: 'apple-speech:zh', kind: 'asr', host: 'kotomimi', languages: ['zh'] },
    { id: 'apple-speech:ko', kind: 'asr', host: 'kotomimi', languages: ['ko'] },
    { id: 'qwen3-asr-1.7b-q8', kind: 'asr', host: 'kotomimi', languages: ['ja', 'zh', 'en'] },
    { id: 'kotoba-whisper', kind: 'asr', host: 'kotomimi', languages: ['ja'] },
  ] as never;
  const menu = (card: ReturnType<typeof draw>['card']) => card(HEAR).getByRole('combobox', { name: 'providers.localai.model' }) as HTMLSelectElement;

  it('shows a recognizer that is one to a language once, and nothing that hears no language of this run', () => {
    // Chinese is heard (the pair of these tests): Korean’s recognition and the Japanese-only model are not offered.
    const { card } = draw({ settings: { asrVia: 'server' }, values: { endpoint: '192.168.1.10:8790' }, models: MAC_MODELS });
    expect(options(menu(card))).toEqual(['', 'apple-speech', 'qwen3-asr-1.7b-q8']);
    expect([...menu(card).options].map((o) => o.textContent)).toEqual(['providers.localai.deviceDefault', 'Apple Speech', expect.any(String)]);
  });

  it('shows a choice saved as one member of the family as the family, and stores the family', () => {
    const { card, update } = draw({ settings: { asrVia: 'server', asrModel: 'apple-speech:ja' }, values: { endpoint: '192.168.1.10:8790' }, models: MAC_MODELS });
    expect(menu(card).value).toBe('apple-speech');
    fireEvent.change(menu(card), { target: { value: 'qwen3-asr-1.7b-q8' } });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ asrModel: 'qwen3-asr-1.7b-q8' }));
  });

  it('says of a saved model the device no longer has that it is gone', () => {
    const { card } = draw({ settings: { asrVia: 'server', asrModel: 'apple-speech-transcriber' }, values: { endpoint: '192.168.1.10:8790' }, models: MAC_MODELS });
    expect(menu(card).value).toBe('apple-speech-transcriber');
    expect(menu(card).selectedOptions[0].textContent).toBe('providers.localai.modelGone');
  });

  it('says under the menu where the family chosen has no member for a language of this run (fork)', () => {
    // This run hears Chinese; the Mac's Apple Speech here has Japanese and Korean only.
    const withoutChinese = (MAC_MODELS as unknown as Array<{ id: string }>).filter((m) => m.id !== 'apple-speech:zh') as never;
    const { card, unmount } = draw({ settings: { asrVia: 'server', asrModel: 'apple-speech' }, values: { endpoint: '192.168.1.10:8790' }, models: withoutChinese });
    expect(card(HEAR).getByText('providers.localai.familyUnheard')).toBeTruthy();
    // The device has it, for other languages: not said to be gone.
    expect(menu(card).selectedOptions[0].textContent).toBe('Apple Speech');
    unmount();
    const whole = draw({ settings: { asrVia: 'server', asrModel: 'apple-speech' }, values: { endpoint: '192.168.1.11:8790' }, models: MAC_MODELS });
    expect(whole.card(HEAR).queryAllByText('providers.localai.familyUnheard')).toHaveLength(0);
  });
});

describe('one menu for a stage of this computer, whoever runs it', () => {
  const engineOf = (models: Record<string, 'downloaded' | 'absent' | 'downloading'>, run: { state: string; model: string | null } = { state: 'stopped', model: null }) => ({
    supported: true, engine: 'ready', engineBytes: 1,
    models: Object.fromEntries(Object.entries(models).map(([id, state]) => [id, { state, received: state === 'downloaded' ? 1 : 0, total: 1 }])),
    run: { ...run, port: 0, tail: '' }, up: [],
  }) as never;
  const groups = (select: HTMLSelectElement) => [...select.querySelectorAll('optgroup')].map((g) => [g.label, [...g.querySelectorAll('option')].map((o) => o.textContent)]);
  let before: { asr: unknown; translation: unknown; asked: boolean };
  beforeEach(() => {
    before = { asr: useNativeEngineStore.getState().status, translation: useNativeTranslatorStore.getState().status, asked: useNativeTranslatorStore.getState().asked };
    useNativeEngineStore.setState({ status: engineOf({ 'qwen3-asr-1.7b-q8': 'downloaded' }) });
    useNativeTranslatorStore.setState({ asked: true, status: engineOf({ 'index-translate-2b': 'downloaded', 'hy-mt2-1.8b': 'downloaded' }) });
  });
  afterEach(() => {
    useNativeEngineStore.setState({ status: before.asr as never });
    useNativeTranslatorStore.setState({ status: before.translation as never, asked: before.asked });
  });

  it('lists only native models in the single translation row', () => {
    const native = draw({ settings: { translateAt: 'device', translateHere: 'native', translateNativeModel: 'index-translate-2b' } });
    const menu = native.card(TRANSLATE).getByRole('combobox') as HTMLSelectElement;
    // The engine runs one model for both directions, with only native choices.
    expect(groups(menu)[0]).toEqual(['providers.localai.groupNative', ['Index-Translate 2B', 'Hunyuan MT 2 1.8B']]);
    expect(groups(menu)).toHaveLength(1);
    expect(menu.selectedOptions[0].textContent).toBe('Index-Translate 2B');
    // One row, not one a direction, and its label names both.
    expect(native.card(TRANSLATE).getAllByRole('combobox')).toHaveLength(1);
  });

  it('does not select a model downloaded from the sharing library', () => {
    useNativeTranslatorStore.setState({ status: engineOf({ 'index-translate-2b': 'downloaded', 'hy-mt2-1.8b': 'absent' }) });
    const { card, update } = draw({ settings: { translateAt: 'device', translateNativeModel: 'index-translate-2b' } });
    fireEvent.click(card(TRANSLATE).getByRole('button', { name: 'providers.localai.browse' }));
    act(() => useNativeTranslatorStore.setState({ status: engineOf({ 'index-translate-2b': 'downloaded', 'hy-mt2-1.8b': 'downloading' }) }));
    act(() => useNativeTranslatorStore.setState({ status: engineOf({ 'index-translate-2b': 'downloaded', 'hy-mt2-1.8b': 'downloaded' }) }));
    expect(update.mock.calls.some(([patch]) => 'translateNativeModel' in patch)).toBe(false);
    expect((card(TRANSLATE).getByRole('combobox') as HTMLSelectElement).selectedOptions[0].textContent).toBe('Index-Translate 2B');
  });

  it('selects a stage download after its library has been closed', () => {
    const previous = useNativeTranslatorStore.getState().download;
    useNativeTranslatorStore.setState({ status: engineOf({ 'index-translate-2b': 'downloaded', 'hy-mt3-1.8b': 'absent' }), download: vi.fn(async () => {}) });
    const { card, update, unmount } = draw({ settings: { translateAt: 'device', translateNativeModel: 'index-translate-2b' } });
    try {
      fireEvent.click(card(TRANSLATE).getByRole('button', { name: 'providers.localai.browse' }));
      fireEvent.click(within(screen.getByTestId('model-card-native:hy-mt3-1.8b')).getByRole('button', { name: 'models.download' }));
      act(() => useNativeTranslatorStore.setState({ status: engineOf({ 'index-translate-2b': 'downloaded', 'hy-mt3-1.8b': 'downloading' }) }));
      fireEvent.click(card(TRANSLATE).getByRole('button', { name: 'providers.localai.browse' }));
      act(() => useNativeTranslatorStore.setState({ status: engineOf({ 'index-translate-2b': 'downloaded', 'hy-mt3-1.8b': 'downloaded' }) }));
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ translateNativeModel: 'hy-mt3-1.8b' }));
    } finally {
      unmount();
      useNativeTranslatorStore.setState({ download: previous });
    }
  });

  it('says on the row when its model cannot run beside the other row’s', () => {
    useNativeEngineStore.setState({ status: engineOf({ 'qwen3-asr-1.7b-q8': 'downloaded', 'sensevoice-small-q8': 'downloaded' }) });
    const { card, unmount } = draw({ legs: ['speaker', 'participant'], pair: { source: 'zh-CN', target: 'ru' }, settings: { asrVia: 'device', asrHere: 'native', asrNativeModel: 'sensevoice-small-q8', asrNativeByLanguage: { zh: 'sensevoice-small-q8', ru: 'qwen3-asr-1.7b-q8' } } });
    try {
      expect(card(HEAR).getAllByText(/providers\.localai\.nativeTwoModels/)).toHaveLength(1);
    } finally {
      unmount();
    }
    const same = draw({ legs: ['speaker', 'participant'], pair: { source: 'zh-CN', target: 'ru' }, settings: { asrVia: 'device', asrHere: 'native', asrNativeModel: 'qwen3-asr-1.7b-q8', asrNativeByLanguage: { zh: 'qwen3-asr-1.7b-q8', ru: 'qwen3-asr-1.7b-q8' } } });
    try {
      expect(same.card(HEAR).queryByText(/providers\.localai\.nativeTwoModels/)).toBeNull();
    } finally {
      same.unmount();
    }
    useNativeEngineStore.setState({ status: engineOf({ 'x-asr-zh-en': 'downloaded', 'qwen3-asr-1.7b-q8': 'downloaded' }) });
    const separate = draw({ legs: ['speaker', 'participant'], pair: { source: 'zh-CN', target: 'ru' }, settings: { asrVia: 'device', asrNativeModel: 'qwen3-asr-1.7b-q8', asrNativeByLanguage: { zh: 'x-asr-zh-en', ru: 'qwen3-asr-1.7b-q8' } } });
    try {
      expect(separate.card(HEAR).queryByText(/providers\.localai\.nativeTwoModels/)).toBeNull();
    } finally {
      separate.unmount();
    }
  });

  it('says it on the one row both sides share, where the other side’s model is kept under any language (fork)', () => {
    useNativeEngineStore.setState({ status: engineOf({ 'qwen3-asr-0.6b-q8': 'downloaded', 'sensevoice-small-q8': 'downloaded' }) });
    const { card, update, unmount } = draw({ legs: ['speaker', 'participant'], pair: { source: 'zh-CN', target: 'zh-CN' }, settings: { asrVia: 'device', asrHere: 'native', asrDetectOther: true, asrNativeModel: 'sensevoice-small-q8', asrNativeByLanguage: { zh: 'sensevoice-small-q8', auto: 'qwen3-asr-0.6b-q8' } } });
    try {
      expect(card(HEAR).getAllByRole('combobox')).toHaveLength(1);
      expect(card(HEAR).getAllByText(/providers\.localai\.nativeTwoModels/)).toHaveLength(1);
      fireEvent.click(card(HEAR).getByRole('button', { name: /fork\.rows\.fix/ }));
      const patch = update.mock.calls[update.mock.calls.length - 1][0] as { asrNativeByLanguage: Record<string, string> };
      expect(patch.asrNativeByLanguage.zh).toBe(patch.asrNativeByLanguage.auto);
    } finally {
      unmount();
    }
  });

  it('draws each side its own row, both heard here with the user’s own in a card of its own', () => {
    useNativeEngineStore.setState({ status: engineOf({ 'qwen3-asr-1.7b-q8': 'downloaded' }) });
    const mine = { asrVia: 'device' as const, asrModel: '', asrApiBaseUrl: '', asrApiModel: '', asrApiNeedsKey: false, asrOther: '', asrOtherModel: '' };
    const settings = { asrVia: 'device' as const, asrHere: 'native' as const, asrNativeModel: 'qwen3-asr-1.7b-q8', asrNativeByLanguage: { zh: 'qwen3-asr-1.7b-q8', ja: 'qwen3-asr-1.7b-q8' }, translateAt: 'device' as const, asrMine: mine };
    const { card } = draw({ legs: ['speaker', 'participant'], pair: { source: 'zh-CN', target: 'ja' }, settings });
    // One engine reads both rows; each card draws its own side's, rather than both in one and none in the other.
    for (const side of ['providers.localai.hearStage · fork.languageMenu.iSay', 'providers.localai.hearStage · fork.languageMenu.theySay']) {
      const menus = card(side).getAllByRole('combobox') as HTMLSelectElement[];
      expect(menus).toHaveLength(1);
      expect(menus[0].value).toBe(' native:qwen3-asr-1.7b-q8');
    }
  });

  it('draws the rows on one model as one, offers a model that hears only some of them for those, and parts them once chosen', () => {
    useNativeEngineStore.setState({ status: engineOf({ 'qwen3-asr-1.7b-q8': 'downloaded', 'x-asr-zh-en': 'downloaded' }) });
    const settings = { asrVia: 'device' as const, asrHere: 'native' as const, asrNativeModel: 'qwen3-asr-1.7b-q8', asrNativeByLanguage: { zh: 'qwen3-asr-1.7b-q8', ja: 'qwen3-asr-1.7b-q8' }, translateAt: 'device' as const };
    const { card, update } = draw({ legs: ['speaker', 'participant'], pair: { source: 'zh-CN', target: 'ja' }, settings });
    const menus = card(HEAR).getAllByRole('combobox') as HTMLSelectElement[];
    expect(menus.map((m) => m.getAttribute('aria-label'))).toEqual(['fork.rows.hearsAll']);
    const only = [...menus[0].options].find((o) => o.value === '\u0000native:x-asr-zh-en')!;
    expect(only.disabled).toBe(false);
    expect(only.textContent).toContain('fork.rows.only');
    fireEvent.change(menus[0], { target: { value: only.value } });
    // The user's Chinese goes to X-ASR; the other side's Japanese stays on Qwen3-ASR.
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ asrNativeByLanguage: expect.objectContaining({ zh: 'x-asr-zh-en', ja: 'qwen3-asr-1.7b-q8' }) }));
    cleanup();
    const parted = draw({ legs: ['speaker', 'participant'], pair: { source: 'zh-CN', target: 'ja' }, settings: { ...settings, asrNativeByLanguage: { zh: 'x-asr-zh-en', ja: 'qwen3-asr-1.7b-q8' } } });
    expect(parted.card(HEAR).getAllByRole('combobox')).toHaveLength(2);
  });

  it('does not select a completed download that would conflict with another row', () => {
    const previous = useNativeEngineStore.getState().download;
    useNativeEngineStore.setState({ status: engineOf({ 'qwen3-asr-1.7b-q8': 'downloaded', 'sensevoice-small-q8': 'absent' }), download: vi.fn(async () => {}) });
    // Russian is on the same engine: a download cannot bypass the choice guard.
    const { card, update, unmount } = draw({ legs: ['speaker', 'participant'], pair: { source: 'zh-CN', target: 'ru' }, settings: { asrVia: 'device', asrNativeModel: 'qwen3-asr-1.7b-q8', asrNativeByLanguage: {} } });
    try {
      fireEvent.click(card(HEAR).getAllByRole('button', { name: 'providers.localai.browse' })[0]);
      fireEvent.click(within(screen.getByTestId('model-card-native:sensevoice-small-q8')).getByRole('button', { name: 'models.download' }));
      act(() => useNativeEngineStore.setState({ status: engineOf({ 'qwen3-asr-1.7b-q8': 'downloaded', 'sensevoice-small-q8': 'downloading' }) }));
      const browse = card(HEAR).getAllByRole('button', { name: 'providers.localai.browse' });
      fireEvent.click(browse[browse.length - 1]);
      act(() => useNativeEngineStore.setState({ status: engineOf({ 'qwen3-asr-1.7b-q8': 'downloaded', 'sensevoice-small-q8': 'downloaded' }) }));
      const picked = update.mock.calls.find(([patch]) => patch.asrNativeByLanguage?.zh === 'sensevoice-small-q8')?.[0];
      expect(picked).toBeUndefined();
    } finally {
      unmount();
      useNativeEngineStore.setState({ download: previous });
    }
  });

  it('switches between native models without a legacy runner option', () => {
    const { card, update } = draw({ settings: { translateAt: 'device', translateHere: 'native', translateNativeModel: 'index-translate-2b' } });
    const menu = card(TRANSLATE).getByRole('combobox') as HTMLSelectElement;
    expect([...menu.options].some((o) => o.textContent === 'providers.localai.groupApp')).toBe(false);
    const other = [...menu.options].find((o) => o.textContent === 'Hunyuan MT 2 1.8B')!;
    fireEvent.change(menu, { target: { value: other.value } });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ translateHere: 'native', translateNativeModel: 'hy-mt2-1.8b' }));
  });

  it('offers only the engine’s models that take every direction, and says when the chosen one does not', () => {
    // Hunyuan MT has no Greek: it cannot serve this pair, and the engine runs one model for both directions.
    const { card } = draw({ pair: { source: 'zh-CN', target: 'el' }, settings: { translateAt: 'device', translateHere: 'native', translateNativeModel: 'hy-mt2-1.8b' } });
    const menu = card(TRANSLATE).getByRole('combobox') as HTMLSelectElement;
    // The saved choice stays visible — it is not silently another — with only Index-Translate to move it to.
    expect(groups(menu)[0]).toEqual(['providers.localai.groupNative', ['Hunyuan MT 2 1.8B', 'Index-Translate 2B']]);
    expect(card(TRANSLATE).getByText('providers.localai.translatorUnfit')).toBeTruthy();
  });

  it('keeps the library shut for a model that is chosen and here, and opens it for one that is not', () => {
    const here = draw({ settings: { translateAt: 'device', translateHere: 'native', translateNativeModel: 'index-translate-2b' } });
    expect(here.card(TRANSLATE).getByRole('button', { name: 'providers.localai.browse' }).getAttribute('aria-expanded')).toBe('false');
    expect(here.container.querySelector('.kt-here__library')).toBeNull();
    // By its button, as the app’s own library opens.
    fireEvent.click(here.card(TRANSLATE).getByRole('button', { name: 'providers.localai.browse' }));
    expect(here.container.querySelector('.kt-here__library')).not.toBeNull();
    here.unmount();
    useNativeTranslatorStore.setState({ asked: true, status: engineOf({ 'index-translate-2b': 'absent', 'hy-mt2-1.8b': 'downloaded' }) });
    const gone = draw({ settings: { translateAt: 'device', translateHere: 'native', translateNativeModel: 'index-translate-2b' } });
    expect(gone.card(TRANSLATE).getByRole('button', { name: 'providers.localai.browse' }).getAttribute('aria-expanded')).toBe('true');
    // Still what the menu shows: the choice is not silently another.
    expect((gone.card(TRANSLATE).getByRole('combobox') as HTMLSelectElement).selectedOptions[0].textContent).toBe('Index-Translate 2B');
  });

  it('hears by the engine in the same row, with the same button', () => {
    const { card } = draw({ settings: { asrVia: 'device', asrHere: 'native', asrNativeModel: 'qwen3-asr-1.7b-q8', translateAt: 'device' } });
    const menu = card(HEAR).getByRole('combobox') as HTMLSelectElement;
    expect(menu.selectedOptions[0].textContent).toBe('Qwen3-ASR 1.7B GGUF');
    expect(groups(menu)[0]).toEqual(['providers.localai.groupNative', ['Qwen3-ASR 1.7B GGUF']]);
    expect(card(HEAR).getByRole('button', { name: 'providers.localai.browse' }).getAttribute('aria-expanded')).toBe('false');
  });

  /** The engine's cards in the library that is open, in the order drawn, and which of them carry the mark. */
  const cards = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>('.kt-here__native [data-testid^="model-card-native:"]')]
    .map((one) => `${one.dataset.testid!.slice('model-card-native:'.length)}${one.querySelector('.model-card__recommended-badge') ? ' ★' : ''}`);
  const EVERY = { 'cohere-transcribe-2-q8': 'absent', 'cohere-transcribe-2-nano-q8': 'absent', 'qwen3-asr-1.7b-q8': 'absent', 'r2t2-q8': 'absent', 'sensevoice-small-q8': 'absent', 'qwen3-asr-0.6b-q8': 'absent', 'nemotron-asr-0.6b-q8': 'absent' } as const;
  const hearing = (pair: { source: string; target: string }, chosen = 'qwen3-asr-1.7b-q8') => render(
    <LocalAIAssist settings={{ ...LOCALAI_DEFAULTS, asrVia: 'device', asrHere: 'native', asrNativeModel: chosen, translateAt: 'device' }} values={{ endpoint: '' }} set={vi.fn()} fill={vi.fn()} update={vi.fn()} pair={pair} legs={['speaker']} models={[]} readiness={{ state: 'unknown' }} check={vi.fn()} />,
  );

  /** The library once this computer's memory has been asked for (none here: unknown). */
  const settled = async (...args: Parameters<typeof hearing>) => { const view = hearing(...args); await act(async () => {}); return view; };

  it('recommends by the computer: Cohere Transcribe 2 on a 16 GB card, its Nano on a small one, each first and saying why', async () => {
    useNativeEngineStore.setState({ status: engineOf(EVERY) });
    const host = window as unknown as { electron?: unknown };
    const before = host.electron;
    try {
      for (const [memory, first, why] of [[16303, 'cohere-transcribe-2-q8', 'big'], [6144, 'cohere-transcribe-2-nano-q8', 'small']] as const) {
        host.electron = { invoke: async (channel: string) => (channel === 'model-memory:get' ? memory : undefined) };
        const view = hearing({ source: 'ja', target: 'fr' });
        await waitFor(() => expect(cards(view.container)[0]).toBe(`${first} ★`));
        expect(cards(view.container).filter((one) => one.endsWith('★'))).toHaveLength(1);
        expect(view.container.innerHTML).not.toContain(`recommendWhy.${why === 'big' ? 'small' : 'big'}`);
        view.unmount();
      }
    } finally {
      host.electron = before;
    }
  });

  it('offers SenseVoice-Small among the engine’s models for the five languages it hears, the one recommended first (memory unknown: Cohere’s Nano where it hears the language, else the small Qwen3)', async () => {
    // Windows: every model of the engine the app downloads, R2T2 among them. None is here yet, so the library is open.
    useNativeEngineStore.setState({ status: engineOf(EVERY) });
    for (const source of ['ja', 'en', 'ko']) {
      // The other side French, which Nano hears too: one engine serves both (with Russian it would be the small Qwen3).
      const view = await settled({ source, target: 'fr' });
      expect(cards(view.container), source).toEqual(['cohere-transcribe-2-nano-q8 ★', 'cohere-transcribe-2-q8', 'qwen3-asr-1.7b-q8', 'r2t2-q8', 'sensevoice-small-q8', 'qwen3-asr-0.6b-q8', 'nemotron-asr-0.6b-q8']);
      view.unmount();
    }
    // Chinese: Qwen3-ASR hears it, and the side beside it shares that engine.
    const chinese = await settled({ source: 'zh-CN', target: 'fr' });
    expect(cards(chinese.container)[0]).toBe('qwen3-asr-1.7b-q8 ★');
    chinese.unmount();
    // Cantonese: Cohere, R2T2 and Nemotron do not hear it.
    const cantonese = await settled({ source: 'yue', target: 'en' });
    expect(cards(cantonese.container)).toEqual(['qwen3-asr-0.6b-q8 ★', 'qwen3-asr-1.7b-q8', 'sensevoice-small-q8']);
    cantonese.unmount();
    // A language it does not hear has no card of it.
    const russian = await settled({ source: 'ru', target: 'fr' });
    expect(cards(russian.container)).toEqual(['qwen3-asr-0.6b-q8 ★', 'qwen3-asr-1.7b-q8', 'r2t2-q8', 'nemotron-asr-0.6b-q8']);
    russian.unmount();
    // One only the last model hears: that one alone, and so the one marked.
    const ukrainian = await settled({ source: 'uk', target: 'zh-CN' }, 'nemotron-asr-0.6b-q8');
    expect(cards(ukrainian.container)).toEqual(['nemotron-asr-0.6b-q8 ★']);
  });

  it('offers it on a Mac too, after the system’s own recognition and Qwen3-ASR 1.7B: the system’s is the one marked for each of its five languages', async () => {
    // A Mac: the system's recognition, a model to a language, and the engine's models but R2T2, which names Windows alone.
    const MAC = { 'apple-speech:ja': 'absent', 'apple-speech:zh': 'absent', 'apple-speech:en': 'absent', 'apple-speech:ko': 'absent', 'apple-speech:yue': 'absent', 'cohere-transcribe-2-q8': 'absent', 'cohere-transcribe-2-nano-q8': 'absent', 'qwen3-asr-1.7b-q8': 'absent', 'sensevoice-small-q8': 'absent', 'qwen3-asr-0.6b-q8': 'absent', 'nemotron-asr-0.6b-q8': 'absent' } as const;
    useNativeEngineStore.setState({ status: engineOf(MAC) });
    for (const [source, own] of [['ja', 'ja'], ['zh-CN', 'zh'], ['en', 'en'], ['ko', 'ko']] as const) {
      const view = await settled({ source, target: 'ru' });
      expect(cards(view.container), source).toEqual([`apple-speech:${own} ★`, 'cohere-transcribe-2-q8', 'cohere-transcribe-2-nano-q8', 'qwen3-asr-1.7b-q8', 'sensevoice-small-q8', 'qwen3-asr-0.6b-q8', 'nemotron-asr-0.6b-q8']);
      view.unmount();
    }
    // Cantonese: Nemotron does not hear it.
    const cantonese = await settled({ source: 'yue', target: 'en' });
    expect(cards(cantonese.container)).toEqual(['apple-speech:yue ★', 'qwen3-asr-1.7b-q8', 'sensevoice-small-q8', 'qwen3-asr-0.6b-q8']);
    cantonese.unmount();
    // A language neither the system nor it hears: Qwen3-ASR's, as before.
    const russian = await settled({ source: 'ru', target: 'fr' });
    expect(cards(russian.container)).toEqual(['qwen3-asr-0.6b-q8 ★', 'qwen3-asr-1.7b-q8', 'nemotron-asr-0.6b-q8']);
    russian.unmount();
    // A Mac whose system has no such recognition (before macOS 26): the engine's models alone, in their order.
    useNativeEngineStore.setState({ status: engineOf({ 'cohere-transcribe-2-q8': 'absent', 'cohere-transcribe-2-nano-q8': 'absent', 'qwen3-asr-1.7b-q8': 'absent', 'sensevoice-small-q8': 'absent', 'qwen3-asr-0.6b-q8': 'absent', 'nemotron-asr-0.6b-q8': 'absent' }) });
    const older = await settled({ source: 'ja', target: 'fr' });
    expect(cards(older.container)).toEqual(['cohere-transcribe-2-nano-q8 ★', 'cohere-transcribe-2-q8', 'qwen3-asr-1.7b-q8', 'sensevoice-small-q8', 'qwen3-asr-0.6b-q8', 'nemotron-asr-0.6b-q8']);
  });

  it('has no card of a model the engine of this system does not list', async () => {
    useNativeEngineStore.setState({ status: engineOf({ 'cohere-transcribe-2-nano-q8': 'absent', 'qwen3-asr-1.7b-q8': 'absent' }) });
    const japanese = await settled({ source: 'ja', target: 'fr' });
    expect(cards(japanese.container)).toEqual(['cohere-transcribe-2-nano-q8 ★', 'qwen3-asr-1.7b-q8']);
  });

  it('lists it in a row’s menu once it is downloaded, for a language it hears and for no other', () => {
    useNativeEngineStore.setState({ status: engineOf({ ...EVERY, 'qwen3-asr-1.7b-q8': 'downloaded', 'sensevoice-small-q8': 'downloaded' }) });
    const japanese = hearing({ source: 'ja', target: 'ru' }, 'sensevoice-small-q8');
    const menu = within(screen.getByRole('region', { name: HEAR })).getByRole('combobox') as HTMLSelectElement;
    expect(menu.selectedOptions[0].textContent).toBe('SenseVoice-Small GGUF');
    expect(groups(menu)[0]).toEqual(['providers.localai.groupNative', ['Qwen3-ASR 1.7B GGUF', 'SenseVoice-Small GGUF']]);
    japanese.unmount();
    // Russian is not one of its five: the row has no model chosen, says so, and offers the one that hears it.
    hearing({ source: 'ru', target: 'ja' }, 'sensevoice-small-q8');
    const other = within(screen.getByRole('region', { name: HEAR })).getByRole('combobox') as HTMLSelectElement;
    expect(other.selectedOptions[0].textContent).toBe('Qwen3-ASR 1.7B GGUF');
    expect(groups(other)[0]).toEqual(['providers.localai.groupNative', ['Qwen3-ASR 1.7B GGUF']]);
    // Taken down before the engine's state is put back: the row would then have no model, in words this test's stand-in for the catalog does not have.
    cleanup();
  });
});

describe('the other side\u2019s language left to be detected', () => {
  const engineOf = (models: Record<string, 'downloaded' | 'absent' | 'downloading'>) => ({
    supported: true, engine: 'ready', engineBytes: 1,
    models: Object.fromEntries(Object.entries(models).map(([id, state]) => [id, { state, received: state === 'downloaded' ? 1 : 0, total: 1 }])),
    run: { state: 'stopped', model: null, port: 0, tail: '' }, up: [],
  }) as never;
  const BOTH: Array<'speaker' | 'participant'> = ['speaker', 'participant'];
  let before: unknown;
  beforeEach(() => { before = useNativeEngineStore.getState().status; });
  afterEach(() => { useNativeEngineStore.setState({ status: before as never }); });

  it('gives the other side\u2019s row a model that can tell languages apart, by itself, and still lists the ones that cannot: chosen, it is a best effort', () => {
    useNativeEngineStore.setState({ status: engineOf({ 'r2t2-q8': 'downloaded', 'qwen3-asr-1.7b-q8': 'downloaded' }) });
    // Japanese is heard by R2T2, which tells no language; the other side is whatever it turns out to be.
    const { card, update } = draw({ settings: { asrVia: 'device', asrHere: 'native', asrNativeModel: 'r2t2-q8', asrDetectOther: true, translateAt: 'device' }, legs: BOTH });
    const menus = card(HEAR).getAllByRole('combobox') as HTMLSelectElement[];
    const other = menus.find((m) => ['providers.localai.hearsOther', 'fork.rows.hearsAll'].includes(m.getAttribute('aria-label') ?? ''))!;
    expect(other.selectedOptions[0].textContent).toBe('Confucius4 R2T2 GGUF');
    // Every model downloaded that hears the pair's language is there to choose.
    expect([...other.querySelectorAll('optgroup')[0].querySelectorAll('option')].map((o) => o.textContent).sort()).toEqual(['Confucius4 R2T2 GGUF', 'Qwen3-ASR 1.7B GGUF']);
    // The app's own models tell no language: that row lists none of them.
    expect([...other.querySelectorAll('optgroup')].map((g) => g.label)).toEqual(['providers.localai.groupNative']);
    // And while the other side's language is detected, the same model hears the user's own (the engine runs one at
    // a time): its row shows that model.
    // One model for both, so one row: the user's own is this menu.
    expect(menus).toEqual([other]);
    // No switch in the card: the choice is made among the languages. The row's title says what it hears; nothing under it.
    expect(card(HEAR).queryByText('providers.localai.detectOther')).toBeNull();
    expect(card(HEAR).queryByText('providers.localai.detectOtherNote')).toBeNull();
    // R2T2 chosen for the other side: it is heard in the pair's language, by R2T2, and the detection stays, best effort.
    fireEvent.change(other, { target: { value: '\u0000native:r2t2-q8' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ asrHere: 'native', asrNativeModel: 'r2t2-q8', asrNativeByLanguage: expect.objectContaining({ auto: 'r2t2-q8' }) }));
    expect(update.mock.calls[update.mock.calls.length - 1][0]).not.toMatchObject({ asrDetectOther: false });
  });

  it.each([false, true])('offers paired Apple recognition without ending bilingual speech (feedback: %s)', async (coach) => {
    useNativeEngineStore.setState({ status: engineOf({ 'apple-speech:zh': 'downloaded', 'apple-speech:ja': 'downloaded', 'qwen3-asr-1.7b-q8': 'downloaded' }) });
    const { card, update } = draw({ settings: { asrVia: 'device', asrHere: 'native', asrNativeModel: 'qwen3-asr-1.7b-q8', speakBoth: true, coach, translateAt: 'device' }, legs: BOTH });
    const mine = (card(HEAR).getAllByRole('combobox') as HTMLSelectElement[]).find((m) => ['providers.localai.hearsEither', 'fork.rows.hearsAll'].includes(m.getAttribute('aria-label') ?? ''))!;
    expect(mine.selectedOptions[0].textContent).toBe('Qwen3-ASR 1.7B GGUF');
    // Both rows on one model are one menu: Apple Speech is offered for the user's languages (and the other side's).
    expect([...mine.querySelectorAll('optgroup')[0].querySelectorAll('option')].map((o) => o.value)).toEqual(expect.arrayContaining([' native:apple-speech:zh', ' native:qwen3-asr-1.7b-q8']));
    await act(async () => { fireEvent.change(mine, { target: { value: '\u0000native:apple-speech:zh' } }); });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ asrHere: 'native', asrNativeModel: 'apple-speech:zh', asrNativeByLanguage: expect.objectContaining({ zh: 'apple-speech:zh' }) }));
    expect(update.mock.calls[update.mock.calls.length - 1][0]).not.toHaveProperty('speakBoth');
  });

  it('shows the Mac\'s recognition hearing the user in either language once it is theirs, and not where it lacks the other one', () => {
    const settings = { asrVia: 'device' as const, asrHere: 'native' as const, asrNativeModel: 'apple-speech:zh', asrNativeByLanguage: { zh: 'apple-speech:zh' }, speakBoth: true, translateAt: 'device' as const };
    useNativeEngineStore.setState({ status: engineOf({ 'apple-speech:zh': 'downloaded', 'apple-speech:ja': 'downloaded', 'qwen3-asr-1.7b-q8': 'downloaded' }) });
    const shown = draw({ settings, legs: BOTH }).card(HEAR);
    expect((shown.getAllByRole('combobox')[0] as HTMLSelectElement).selectedOptions[0].textContent).toBe('Apple Speech');
    expect(shown.queryByText('providers.localai.nativeUnheard')).toBeNull();
    cleanup();
    useNativeEngineStore.setState({ status: engineOf({ 'apple-speech:zh': 'downloaded', 'apple-speech:ja': 'absent', 'qwen3-asr-1.7b-q8': 'downloaded' }) });
    expect((draw({ settings, legs: BOTH }).card(HEAR).getAllByRole('combobox')[0] as HTMLSelectElement).selectedOptions[0].textContent).toBe('Qwen3-ASR 1.7B GGUF');
  });

  it.each([false, true])('keeps bilingual speech as a best effort when a recognizer cannot detect either language (feedback: %s)', async (coach) => {
    useNativeEngineStore.setState({ status: engineOf({ 'r2t2-q8': 'downloaded', 'qwen3-asr-1.7b-q8': 'downloaded' }) });
    const { card, update } = draw({ settings: { asrVia: 'device', asrHere: 'native', asrNativeModel: 'qwen3-asr-1.7b-q8', speakBoth: true, coach, translateAt: 'device' }, legs: BOTH });
    const menus = card(HEAR).getAllByRole('combobox') as HTMLSelectElement[];
    // On one model, the two rows are one.
    expect(menus.map((m) => m.getAttribute('aria-label'))).toEqual(['fork.rows.hearsAll']);
    await act(async () => { fireEvent.change(menus[0], { target: { value: '\u0000native:r2t2-q8' } }); });
    // Feedback remains enabled: the writing and the detector route what was said, best effort.
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ asrHere: 'native', asrNativeModel: 'r2t2-q8' }));
    expect(update.mock.calls[update.mock.calls.length - 1][0]).not.toHaveProperty('speakBoth');
    expect(update.mock.calls[update.mock.calls.length - 1][0]).not.toHaveProperty('asrDetectOther');
    expect(update.mock.calls[update.mock.calls.length - 1][0]).not.toHaveProperty('coach');
  });

  it('keeps the languages the user speaks when what hears changes, though what heard could not tell them apart (fork)', () => {
    // Emptied here until 2026-11-14: another device that was not answering lost the user their "我也会说", unseen.
    const { places, update } = draw({ settings: { asrVia: 'server', speakAlso: ['ja'], coach: true, translateAt: 'device' }, models: [] });
    fireEvent.click(places(HEAR)[2]);
    const patch = update.mock.calls[update.mock.calls.length - 1][0];
    expect(patch).toMatchObject({ asrVia: 'device' });
    expect(patch).not.toHaveProperty('speakAlso');
    expect(patch).not.toHaveProperty('speakBoth');
  });

  it('keeps a detection kept from before when what hears changes: every model here is a best effort', () => {
    useNativeEngineStore.setState({ status: engineOf({ 'r2t2-q8': 'downloaded', 'qwen3-asr-1.7b-q8': 'downloaded' }) });
    const { card, update } = draw({ settings: { asrVia: 'device', asrHere: 'native', asrDetectOther: true, speakBoth: true, translateAt: 'device' }, legs: BOTH });
    const menus = card(HEAR).getAllByRole('combobox') as HTMLSelectElement[];
    fireEvent.change(menus[menus.length - 1], { target: { value: '\u0000native:qwen3-asr-1.7b-q8' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ asrHere: 'native' }));
    expect(update.mock.calls[update.mock.calls.length - 1][0]).not.toHaveProperty('asrDetectOther');
    expect(update.mock.calls[update.mock.calls.length - 1][0]).not.toHaveProperty('speakBoth');
  });

  it('keeps the detection when a model that cannot name the language makes the engine hear: the writing and detector try', () => {
    useNativeEngineStore.setState({ status: engineOf({ 'r2t2-q8': 'downloaded', 'qwen3-asr-1.7b-q8': 'downloaded' }) });
    const { card, update } = draw({ settings: { asrVia: 'device', asrHere: 'native', asrDetectOther: true, translateAt: 'device' }, legs: BOTH });
    const menus = card(HEAR).getAllByRole('combobox') as HTMLSelectElement[];
    // The app's models hear: the other side is heard in Japanese, its row the second.
    fireEvent.change(menus[menus.length - 1], { target: { value: '\u0000native:r2t2-q8' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ asrHere: 'native' }));
    expect(update.mock.calls[update.mock.calls.length - 1][0]).not.toHaveProperty('asrDetectOther');
  });

  it('keeps the model that cannot tell languages apart for the other side, as a best effort', () => {
    useNativeEngineStore.setState({ status: engineOf({ 'r2t2-q8': 'downloaded' }) });
    const { card } = draw({ settings: { asrVia: 'device', asrHere: 'native', asrNativeModel: 'r2t2-q8', asrDetectOther: true, translateAt: 'device' }, legs: BOTH });
    const other = (card(HEAR).getAllByRole('combobox') as HTMLSelectElement[]).find((m) => ['providers.localai.hearsOther', 'fork.rows.hearsAll'].includes(m.getAttribute('aria-label') ?? ''))!;
    expect(other.selectedOptions[0].textContent).toBe('Confucius4 R2T2 GGUF');
    expect(card(HEAR).queryByText('providers.localai.detectOtherNeeds')).toBeNull();
  });

  it('says nothing of it while only the microphone is heard', () => {
    useNativeEngineStore.setState({ status: engineOf({ 'qwen3-asr-1.7b-q8': 'downloaded' }) });
    const { card } = draw({ settings: { asrVia: 'device', asrHere: 'native', asrNativeModel: 'qwen3-asr-1.7b-q8', asrDetectOther: true, translateAt: 'device' }, legs: ['speaker'] });
    expect(card(HEAR).queryByText('providers.localai.detectOtherNote')).toBeNull();
    expect(card(HEAR).queryByRole('combobox', { name: 'providers.localai.hearsOther' })).toBeNull();
  });
});

describe('a phone that lends its recognition: the "another device" of the hearing stage alone', () => {
  const PHONE = { asrVia: 'server' as const, asrOther: '192.168.4.28:8792', asrOtherModel: 'qwen3-asr-0.6b-q8' };

  it('is chosen by a pick in the search: the stage is on another device, that one, and nothing is typed', () => {
    const { update, fill } = draw({ settings: { asrVia: 'device' } });
    fireEvent.click(screen.getByText('the phone, picked'));
    expect(update).toHaveBeenCalledWith(expect.objectContaining(PHONE));
    // It is not the device the other stages share.
    expect(fill).not.toHaveBeenCalled();
  });

  it('shows as "another device" with the model it lends, and asks for no address of the shared one', () => {
    const { card, places } = draw({ settings: { ...PHONE, translateAt: 'device' } });
    expect(pressed(places(HEAR))).toBe('providers.localai.placeServer');
    const device = card(HEAR).getByRole('combobox', { name: 'providers.localai.stageDevice' }) as HTMLSelectElement;
    expect(device.value).toBe('192.168.4.28:8792');
    expect((card(HEAR).getByRole('combobox', { name: 'providers.localai.model' }) as HTMLSelectElement).selectedOptions[0].textContent).toContain('Qwen3-ASR 0.6B');
    expect(card(HEAR).queryByText('providers.localai.connectFirst')).toBeNull();
    // The search marks it as the one recognition is asked of.
    expect(screen.getByText('finder').getAttribute('data-uses')).toBe('192.168.4.28:8792=asr');
  });

  it('is offered beside the shared device once a search has found it, and either can be chosen there', () => {
    const { card, update } = draw({ settings: { asrVia: 'server' }, values: { endpoint: '192.168.1.9:8790' } });
    // One device to hear on: nothing to choose among.
    expect(card(HEAR).queryByRole('combobox', { name: 'providers.localai.stageDevice' })).toBeNull();
    fireEvent.click(screen.getByText('a search that finds a phone'));
    const device = card(HEAR).getByRole('combobox', { name: 'providers.localai.stageDevice' }) as HTMLSelectElement;
    expect(options(device)).toEqual(['', '192.168.4.28:8792']);
    expect(device.options[0].textContent).toBe('192.168.1.9:8790');
    fireEvent.change(device, { target: { value: '192.168.4.28:8792' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ asrOther: '192.168.4.28:8792', asrOtherModel: 'qwen3-asr-0.6b-q8' }));
  });

  it('chooses among the recognizers a device can be asked for by name (the iPad app), blank for the one it lends', () => {
    const { card, update } = draw({ settings: { ...PHONE, asrOtherModel: 'apple-speech' }, values: { endpoint: '192.168.1.9:8790' } });
    // Not yet found: what it lends, named, and nothing to choose.
    expect((card(HEAR).getByRole('combobox', { name: 'providers.localai.model' }) as HTMLSelectElement).disabled).toBe(true);
    fireEvent.click(screen.getByText('a search that finds an iPad'));
    const model = card(HEAR).getByRole('combobox', { name: 'providers.localai.model' }) as HTMLSelectElement;
    expect(model.disabled).toBe(false);
    expect(options(model)).toEqual(['', 'apple-speech', 'r2t2-q8']);
    fireEvent.change(model, { target: { value: 'r2t2-q8' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ asrOtherModel: 'r2t2-q8' }));
  });

  it('keeps a device found once, named as it names itself, after it stops answering and the card is drawn again', () => {
    const first = draw({ settings: { asrVia: 'server' }, values: { endpoint: '192.168.1.9:8790' } });
    fireEvent.click(screen.getByText('a search that finds an iPad'));
    first.unmount();
    // Asleep now: a search finds nothing of it.
    knownStore.getState().reconcile([]);
    const { card } = draw({ settings: { asrVia: 'server' }, values: { endpoint: '192.168.1.9:8790' } });
    const device = card(HEAR).getByRole('combobox', { name: 'providers.localai.stageDevice' }) as HTMLSelectElement;
    expect(options(device)).toEqual(['', '192.168.4.28:8792']);
    expect(device.options[1].textContent).toBe('providers.localai.deviceAway');
  });

  it('asks the device for its recognizers where no search has found it since (a run began and ended, the app reopened)', async () => {
    asked.node = { model: 'apple-speech', hears: ['apple-speech', 'r2t2-q8'] };
    try {
      const { card } = draw({ settings: { ...PHONE, asrOtherModel: 'r2t2-q8' }, values: { endpoint: '192.168.1.9:8790' } });
      await waitFor(() => expect((card(HEAR).getByRole('combobox', { name: 'providers.localai.model' }) as HTMLSelectElement).disabled).toBe(false));
      const model = card(HEAR).getByRole('combobox', { name: 'providers.localai.model' }) as HTMLSelectElement;
      expect(options(model)).toEqual(['', 'apple-speech', 'r2t2-q8']);
      expect(model.value).toBe('r2t2-q8');
    } finally {
      asked.node = null;
    }
  });

  it('gives the stage back to the shared device when that is chosen', () => {
    const { card, update } = draw({ settings: PHONE, values: { endpoint: '192.168.1.9:8790' } });
    fireEvent.change(card(HEAR).getByRole('combobox', { name: 'providers.localai.stageDevice' }), { target: { value: '' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ asrOther: '', asrOtherModel: '' }));
  });
});

describe('a phone that lends its text models: the "another device" of the translation and the feedback', () => {
  const SILENT: Readiness = { state: 'not-ready', reason: 'The other device could not be reached (192.168.1.10:8790): Failed to fetch' };
  const device = (stage: string, card: (stage: string) => ReturnType<typeof within>) => card(stage).queryByRole('combobox', { name: 'providers.localai.stageDevice' }) as HTMLSelectElement | null;
  const model = (stage: string, card: (stage: string) => ReturnType<typeof within>) => card(stage).getByRole('combobox', { name: 'providers.localai.model' }) as HTMLSelectElement;

  it('is offered in the translation card once a search has found one, beside the shared device', () => {
    const { card, update } = draw({ settings: { translateAt: 'server' }, values: { endpoint: '192.168.1.9:8790' } });
    expect(device(TRANSLATE, card)).toBeNull();
    fireEvent.click(screen.getByText('a search that finds phones lending text models'));
    const select = device(TRANSLATE, card)!;
    expect(options(select)).toEqual(['', '192.168.4.28:8792', '192.168.4.30:8792']);
    expect(select.options[0].textContent).toBe('192.168.1.9:8790');
    // The phone that lends two: the better of this computer's own order for the pair.
    fireEvent.change(select, { target: { value: '192.168.4.28:8792' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ translateOther: '192.168.4.28:8792', translateOtherModel: 'index-translate-2b' }));
    // A phone that lends text models alone is no device to hear with.
    const hearing = device(HEAR, card);
    expect(hearing ? options(hearing) : []).not.toContain('192.168.4.30:8792');
  });

  it('shows the model asked of the phone: a choice among the ones it lends', () => {
    const { card, update } = draw({ settings: { translateAt: 'server', translateOther: '192.168.4.28:8792', translateOtherModel: 'index-translate-2b' }, values: { endpoint: '192.168.1.9:8790' } });
    // Not found yet: the saved phone and model as they were.
    expect(device(TRANSLATE, card)!.value).toBe('192.168.4.28:8792');
    expect(model(TRANSLATE, card).selectedOptions[0].textContent).toBe('Index-Translate 2B');
    expect(card(TRANSLATE).queryByText('providers.localai.connectFirst')).toBeNull();
    fireEvent.click(screen.getByText('a search that finds phones lending text models'));
    expect(options(model(TRANSLATE, card))).toEqual(['hy-mt2-1.8b', 'index-translate-2b']);
    expect(model(TRANSLATE, card).disabled).toBe(false);
    fireEvent.change(model(TRANSLATE, card), { target: { value: 'hy-mt2-1.8b' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ translateOtherModel: 'hy-mt2-1.8b' }));
    // Back on the shared device.
    fireEvent.change(device(TRANSLATE, card)!, { target: { value: '' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ translateOther: '', translateOtherModel: '' }));
  });

  it('fixes the model where the phone lends one, and says so where it no longer lends the one chosen', () => {
    const gone = draw({ settings: { translateAt: 'server', translateOther: '192.168.4.30:8792', translateOtherModel: 'index-translate-2b' } });
    fireEvent.click(screen.getByText('a search that finds phones lending text models'));
    expect(model(TRANSLATE, gone.card).selectedOptions[0].textContent).toBe('providers.localai.modelGone');
    cleanup();
    const one = draw({ settings: { translateAt: 'server', translateOther: '192.168.4.30:8792', translateOtherModel: 'hy-mt2-1.8b' } });
    fireEvent.click(screen.getByText('a search that finds phones lending text models'));
    expect(model(TRANSLATE, one.card).disabled).toBe(true);
    expect(model(TRANSLATE, one.card).selectedOptions[0].textContent).toBe('Hunyuan MT 2 1.8B');
  });

  it("says where the phone's translator does not translate the pair", () => {
    render(<LocalAIAssist settings={{ ...LOCALAI_DEFAULTS, translateAt: 'server', translateOther: '192.168.4.30:8792', translateOtherModel: 'hy-mt2-1.8b' }} values={{ endpoint: '' }} set={vi.fn()} fill={vi.fn()} update={vi.fn()} pair={{ source: 'zh-CN', target: 'sw' }} legs={['speaker']} models={[]} readiness={{ state: 'unknown' }} check={vi.fn()} />);
    expect(within(screen.getByRole('region', { name: TRANSLATE })).getByText('providers.localai.translatorUnfit')).toBeTruthy();
  });

  it('is offered in the feedback card the same way', () => {
    const { card, update } = draw({ settings: { coach: true, coachAt: 'server' }, values: { endpoint: '192.168.1.9:8790' } });
    fireEvent.click(screen.getByText('a search that finds phones lending text models'));
    const select = device(COACH, card)!;
    // Only the phone that lends a feedback model.
    expect(options(select)).toEqual(['', '192.168.4.28:8792']);
    fireEvent.change(select, { target: { value: '192.168.4.28:8792' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ coachOther: '192.168.4.28:8792', coachOtherModel: 'gemma-4-e2b' }));
    cleanup();
    const there = draw({ settings: { coach: true, coachAt: 'server', coachOther: '192.168.4.28:8792', coachOtherModel: 'gemma-4-e2b' } });
    expect(model(COACH, there.card).selectedOptions[0].textContent).toBe('Gemma 4 E2B');
    expect(there.card(COACH).queryByText('providers.localai.connectFirst')).toBeNull();
  });

  it('picked in the search, is given every stage on "another device" it can run, and none placed elsewhere', () => {
    const onServer = draw({ settings: { asrVia: 'device', translateAt: 'server', coachAt: 'server' } });
    fireEvent.click(screen.getByText('the lending phone, picked'));
    expect(onServer.update).toHaveBeenLastCalledWith(expect.objectContaining({
      asrVia: 'server', asrOther: '192.168.4.28:8792', asrOtherModel: 'qwen3-asr-0.6b-q8',
      translateOther: '192.168.4.28:8792', translateOtherModel: 'index-translate-2b',
      coachOther: '192.168.4.28:8792', coachOtherModel: 'gemma-4-e2b',
    }));
    expect(onServer.fill).not.toHaveBeenCalled();
    cleanup();
    const elsewhere = draw({ settings: { asrVia: 'device', translateAt: 'device', coachAt: 'api' } });
    fireEvent.click(screen.getByText('the lending phone, picked'));
    const patch = elsewhere.update.mock.lastCall?.[0] as Partial<LocalAISettings>;
    expect(patch).toMatchObject({ asrVia: 'server', asrOther: '192.168.4.28:8792', translateAt: 'device' });
    expect(patch).not.toHaveProperty('translateOther');
    expect(patch).not.toHaveProperty('coachOther');
  });

  it('picked in the search while it can run no stage placed there, is given the translation: it lends that alone', () => {
    const { update } = draw({ settings: { asrVia: 'device', translateAt: 'device' } });
    fireEvent.click(screen.getByText('the text phone, picked'));
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ translateAt: 'server', translateOther: '192.168.4.30:8792', translateOtherModel: 'hy-mt2-1.8b' }));
    expect(update.mock.lastCall?.[0]).not.toHaveProperty('asrOther');
  });

  it('is marked in the search as in use by the stages that ask it', () => {
    draw({ settings: { asrVia: 'device', translateAt: 'server', translateOther: '192.168.4.30:8792', translateOtherModel: 'hy-mt2-1.8b', coach: true, coachAt: 'server', coachOther: '192.168.4.28:8792', coachOtherModel: 'gemma-4-e2b' } });
    expect(screen.getByText('finder').getAttribute('data-uses')).toBe('192.168.4.28:8792=coach 192.168.4.30:8792=translate');
  });

  it('is marked in the search with the stages the shared device runs', () => {
    draw({ settings: { asrVia: 'server', asrOther: '192.168.4.28:8792', translateAt: 'server', coach: true, coachAt: 'server' }, values: { endpoint: '192.168.1.9:8790' } });
    expect(screen.getByText('finder').getAttribute('data-uses')).toBe('192.168.1.9:8790=translate,coach 192.168.4.28:8792=asr');
  });

  it("leaves the shared device's silence unsaid where no stage is on it", () => {
    const everyStageOnPhones: Partial<LocalAISettings> = { asrVia: 'server', asrOther: '192.168.4.28:8792', asrOtherModel: 'qwen3-asr-0.6b-q8', translateAt: 'server', translateOther: '192.168.4.28:8792', translateOtherModel: 'index-translate-2b', coach: true, coachAt: 'server', coachOther: '192.168.4.28:8792', coachOtherModel: 'gemma-4-e2b' };
    draw({ settings: everyStageOnPhones, values: { endpoint: '192.168.1.10:8790' }, readiness: SILENT });
    expect(screen.queryByText('providers.localai.serverSilent')).toBeNull();
    expect(screen.queryByRole('button', { name: 'providers.localai.kotomimiThere' })).toBeNull();
    cleanup();
    // On an API and this computer, as on phones.
    draw({ settings: { ...everyStageOnPhones, translateAt: 'device', coachAt: 'api' }, values: { endpoint: '192.168.1.10:8790' }, readiness: SILENT });
    expect(screen.queryByText('providers.localai.serverSilent')).toBeNull();
    cleanup();
    // One stage left on it, and its silence is said.
    draw({ settings: { ...everyStageOnPhones, translateOther: '' }, values: { endpoint: '192.168.1.10:8790' }, readiness: SILENT });
    expect(screen.getByText('providers.localai.serverSilent')).toBeTruthy();
  });
});

describe('the voice card: a voice for every language it reads aloud (fork)', () => {
  const EDGE: Partial<LocalAISettings> = { speak: { ...LOCALAI_DEFAULTS.speak, on: true, at: 'api' } };
  const voices = (card: ReturnType<typeof within>) => card.queryAllByRole('combobox', { name: 'fork.voice.voiceOf' });

  it('has one for their main language, and one more for the second lit beside it', () => {
    const one = draw({ settings: EDGE });
    expect(voices(one.card('fork.voice.stage'))).toHaveLength(1);
    one.unmount();
    const two = draw({ settings: { ...EDGE, theyAlso: ['en'], theyLit: 'en', asrDetectOther: true } });
    expect(voices(two.card('fork.voice.stage'))).toHaveLength(2);
  });

  it('lets a language\'s voice be chosen while a session runs, and a typed one not', () => {
    const props = { values: { endpoint: '' }, set: vi.fn(), fill: vi.fn(), pair: { source: 'zh-CN', target: 'ja' }, legs: ['speaker' as const], models: [], readiness: { state: 'unknown' as const }, check: vi.fn() };
    const update = vi.fn();
    const here = { ...LOCALAI_DEFAULTS, speak: { ...LOCALAI_DEFAULTS.speak, on: true, at: 'device' as const } };
    const view = render(<LocalAIAssist settings={here} {...props} update={update} disabled />);
    const voice = within(screen.getByRole('region', { name: 'fork.voice.stage' })).getByRole('combobox', { name: 'fork.voice.voiceOf' }) as HTMLSelectElement;
    expect(voice.disabled).toBe(false);
    fireEvent.change(voice, { target: { value: 'ryan' } });
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ speak: expect.objectContaining({ voices: { 'qwen3-tts-1.7b-customvoice-q8': { ja: 'ryan' } } }) }));
    view.unmount();
    // An API's one voice is typed: every letter would be another voice, so it waits for the session's end.
    const api = { ...LOCALAI_DEFAULTS, speak: { ...LOCALAI_DEFAULTS.speak, on: true, at: 'api' as const, apiBaseUrl: 'https://api.example.com/v1', apiModel: 'tts-1' } };
    render(<LocalAIAssist settings={api} {...props} update={update} disabled />);
    expect((within(screen.getByRole('region', { name: 'fork.voice.stage' })).getByRole('textbox', { name: 'fork.voice.voice' }) as HTMLInputElement).disabled).toBe(true);
  });

  describe('on the other device', () => {
    const QWEN = 'qwen3-tts-1.7b-customvoice-q8';
    const THERE: Partial<LocalAISettings> = { asrVia: 'device', translateAt: 'device', speak: { ...LOCALAI_DEFAULTS.speak, on: true, at: 'server' } };
    const KOTOMIMI: LocalAIModel[] = [{ id: 'kotomimi', kind: 'pipeline', host: 'kotomimi' }, { id: 'r2t2-q8', kind: 'asr', host: 'kotomimi' }];
    const LENDS: LocalAIModel[] = [...KOTOMIMI, { id: QWEN, kind: 'voice', host: 'kotomimi', languages: ['zh', 'en', 'ja'] }];

    it('is one of the three places, as for every stage', () => {
      const x = draw({ settings: THERE });
      expect(x.places('fork.voice.stage').map((b) => b.textContent)).toEqual(THREE);
      expect(pressed(x.places('fork.voice.stage'))).toBe('providers.localai.placeServer');
      // With no device chosen yet, it says to choose one.
      expect(x.card('fork.voice.stage').getByText('providers.localai.connectFirst')).toBeTruthy();
    });

    it('offers the voice models the device lends, the first where none is chosen, each language in that model\'s voices', () => {
      const x = draw({ settings: THERE, values: { endpoint: '192.168.1.20:8790' }, models: LENDS });
      const card = x.card('fork.voice.stage');
      const model = card.getByRole('combobox', { name: 'providers.localai.model' });
      expect(options(model)).toEqual(['', QWEN]);
      fireEvent.change(model, { target: { value: QWEN } });
      expect(x.update).toHaveBeenLastCalledWith(expect.objectContaining({ speak: expect.objectContaining({ at: 'server', serverModel: QWEN }) }));
      // Japanese, in the voices this build knows for the model: the same ones as on this computer.
      expect(options(voices(card)[0])).toContain('ono_anna');
      expect((voices(card)[0] as HTMLSelectElement).value).toBe('ono_anna');
    });

    it('asks for a model to be chosen where the device does not say which of its models speak', () => {
      const x = draw({ settings: THERE, values: { endpoint: '192.168.1.20:8080' }, models: [{ id: 'gpt-realtime' }, { id: 'tts-1' }] });
      const model = x.card('fork.voice.stage').getByRole('combobox', { name: 'providers.localai.model' }) as HTMLSelectElement;
      expect(options(model)).toEqual(['', 'gpt-realtime', 'tts-1']);
      expect(model.options[0].textContent).toBe('providers.localai.hereModelPick');
    });

    it('says so where the device lends none, in place of a model to choose', () => {
      const x = draw({ settings: THERE, values: { endpoint: '192.168.1.20:8790' }, models: KOTOMIMI });
      const card = x.card('fork.voice.stage');
      expect(card.getByText('fork.voice.serverNone')).toBeTruthy();
      expect(card.queryByRole('combobox', { name: 'providers.localai.model' })).toBeNull();
    });
  });
});
