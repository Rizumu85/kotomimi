import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { initialDraft, draftFromRecord, canAdvance, setupReducer, setHiddenSetupSteps, shownSteps, KOTOMIMI_HIDDEN_STEPS, KOTOMIMI_SCENARIO } from './setupDraft';
import type { SetupDraft } from './setupDraft';
import { Provider } from '../../types/Provider';

const env = { isSignedIn: false };
const run = (d: SetupDraft, ...actions: Parameters<typeof setupReducer>[1][]) =>
  actions.reduce((acc, a) => setupReducer(acc, a), d);

// Fork: the rules below are of all six steps; the fork's shorter walk has its own block at the end.
beforeEach(() => setHiddenSetupSteps([]));
afterEach(() => setHiddenSetupSteps(KOTOMIMI_HIDDEN_STEPS));

describe('setupReducer — stepping', () => {
  it('starts on step 0 and can always leave it', () => {
    const d = initialDraft();
    expect(d.step).toBe(0);
    expect(canAdvance(d, env)).toBe(true);
    expect(run(d, { type: 'next' }).step).toBe(1);
  });

  it('refuses to advance past a step whose requirement is unmet', () => {
    const d = run(initialDraft(), { type: 'next' });          // step 1: scenario
    expect(canAdvance(d, env)).toBe(false);
    const withScenario = run(d, { type: 'setScenario', scenario: 'be-heard', keepProvider: true });
    expect(canAdvance(withScenario, env)).toBe(true);
  });

  it('never goes below 0 and never above the last step', () => {
    expect(run(initialDraft(), { type: 'back' }).step).toBe(0);
    const full = run(initialDraft(),
      { type: 'next' }, { type: 'setScenario', scenario: 'be-heard', keepProvider: true }, { type: 'next' },
      { type: 'setPath', path: 'offline', provider: Provider.LOCAL_INFERENCE }, { type: 'next' },
      { type: 'next' },                                       // step 3 offline: nothing required
      { type: 'setLanguages', source: 'ja', target: 'en' }, { type: 'next' },
    );
    expect(full.step).toBe(5);
    expect(run(full, { type: 'next' }).step).toBe(5);
  });

  it('back never clears anything', () => {
    const d = run(initialDraft(),
      { type: 'next' }, { type: 'setScenario', scenario: 'two-way-text', keepProvider: true }, { type: 'next' },
      { type: 'setPath', path: 'own-key', provider: null }, { type: 'setProvider', provider: Provider.OPENAI },
      { type: 'setCredential', key: 'apiKey', value: 'sk-1' },
    );
    const back = run(d, { type: 'back' }, { type: 'back' });
    expect(back).toMatchObject({ step: 0, scenario: 'two-way-text', providerPath: 'own-key', provider: Provider.OPENAI, credentials: { apiKey: 'sk-1' } });
  });
});

describe('setupReducer — clearing rules (spec §1.4)', () => {
  const base = run(initialDraft(),
    { type: 'next' }, { type: 'setScenario', scenario: 'be-heard', keepProvider: true }, { type: 'next' },
    { type: 'setPath', path: 'own-key', provider: null }, { type: 'setProvider', provider: Provider.OPENAI },
    { type: 'setCredential', key: 'apiKey', value: 'sk-1' }, { type: 'credentialsValidated' },
    { type: 'setLanguages', source: 'en', target: 'ja' },
  );

  it('changing the scenario keeps a still-compatible provider and everything after it', () => {
    const d = run(base, { type: 'setScenario', scenario: 'two-way-voice', keepProvider: true });
    expect(d).toMatchObject({ providerPath: 'own-key', provider: Provider.OPENAI, credentialsValidated: true, sourceLanguage: 'en' });
  });

  it('changing the scenario to one the provider cannot serve clears the path onward', () => {
    const d = run(base, { type: 'setScenario', scenario: 'subtitle-myself', keepProvider: false });
    expect(d).toMatchObject({ scenario: 'subtitle-myself', providerPath: null, provider: null, credentials: {}, credentialsValidated: false, credentialsPending: false, sourceLanguage: null, targetLanguage: null });
  });

  it('changing the path or provider clears credentials and the language pair', () => {
    const viaPath = run(base, { type: 'setPath', path: 'offline', provider: Provider.LOCAL_INFERENCE });
    expect(viaPath).toMatchObject({ provider: Provider.LOCAL_INFERENCE, credentials: {}, credentialsValidated: false, credentialsPending: false, sourceLanguage: null });
    const viaProvider = run(base, { type: 'setProvider', provider: Provider.GEMINI });
    expect(viaProvider).toMatchObject({ provider: Provider.GEMINI, credentials: {}, credentialsValidated: false, sourceLanguage: null });
  });

  it('prefills only the slots the user has not touched, leaving the flags alone', () => {
    const validated = run(base, { type: 'credentialsValidated' }, { type: 'setCredential', key: 'apiKey', value: 'typed' });
    const filled = run(validated, { type: 'prefillCredentials', credentials: { apiKey: 'saved', apiKeyEu: 'saved-eu' } });
    expect(filled.credentials).toEqual({ apiKey: 'typed', apiKeyEu: 'saved-eu' });
    // setCredential above already cleared it; prefilling must not flip it back.
    expect(filled.credentialsValidated).toBe(false);

    // A re-run arrives validated (the record says so) with an empty draft.
    const seeded = run({ ...base, credentials: {} }, { type: 'prefillCredentials', credentials: { apiKey: 'saved' } });
    expect(seeded).toMatchObject({ credentials: { apiKey: 'saved' }, credentialsValidated: true });
  });

  it('skipping over a saved key keeps it valid and reports nothing pending', () => {
    const validated = run(base, { type: 'credentialsValidated' });
    const kept = run(validated, { type: 'skipCredentials', keepExisting: true });
    expect(kept).toMatchObject({ credentialsValidated: true, credentialsPending: false, credentials: {} });

    const dropped = run(validated, { type: 'skipCredentials', keepExisting: false });
    expect(dropped).toMatchObject({ credentialsValidated: false, credentialsPending: true, credentials: {} });
  });

  it('picking a credential choice keeps it, keeps what was typed, and invalidates a validation (Stage 2 Volcengine AST2, I2)', () => {
    const validated = run(base, { type: 'credentialsValidated' }, { type: 'setCredential', key: 'appId', value: 'a1' });
    const picked = run(validated, { type: 'setCredentialChoice', setting: 'authMode', value: 'apiKey' });
    expect(picked).toMatchObject({ credentialChoice: { setting: 'authMode', value: 'apiKey' }, credentials: { appId: 'a1' }, credentialsValidated: false, credentialsPending: false });
    // Another path or provider forgets it with the credentials.
    expect(run(picked, { type: 'setProvider', provider: Provider.GEMINI }).credentialChoice).toBeNull();
    expect(run(picked, { type: 'setPath', path: 'offline', provider: Provider.LOCAL_INFERENCE }).credentialChoice).toBeNull();
    expect(initialDraft().credentialChoice).toBeNull();
  });

  it('editing a credential invalidates a previous validation and un-skips', () => {
    const skipped = run(base, { type: 'skipCredentials' });
    expect(skipped).toMatchObject({ credentialsPending: true, credentials: {} });
    const edited = run(base, { type: 'setCredential', key: 'apiKey', value: 'sk-2' });
    expect(edited).toMatchObject({ credentialsValidated: false, credentialsPending: false, credentials: { apiKey: 'sk-2' } });
  });
});

describe('canAdvance — step 3 per path', () => {
  const at3 = (path: 'managed' | 'own-key' | 'offline', provider: Provider) => run(initialDraft(),
    { type: 'next' }, { type: 'setScenario', scenario: 'understand-others', keepProvider: true }, { type: 'next' },
    { type: 'setPath', path, provider }, { type: 'next' });

  it('managed needs sign-in, or skip', () => {
    const d = at3('managed', Provider.KIZUNA_AI_SONIOX);
    expect(d.step).toBe(3);
    expect(canAdvance(d, { isSignedIn: false })).toBe(false);
    expect(canAdvance(d, { isSignedIn: true })).toBe(true);
    expect(canAdvance(run(d, { type: 'skipCredentials' }), { isSignedIn: false })).toBe(true);
  });

  it('own-key needs a validated key, or skip', () => {
    const d = at3('own-key', Provider.OPENAI);
    expect(canAdvance(d, env)).toBe(false);
    expect(canAdvance(run(d, { type: 'credentialsValidated' }), env)).toBe(true);
    expect(canAdvance(run(d, { type: 'skipCredentials' }), env)).toBe(true);
  });

  it('offline needs nothing', () => {
    expect(canAdvance(at3('offline', Provider.LOCAL_INFERENCE), env)).toBe(true);
  });

  it('own-key cannot leave step 2 without a provider', () => {
    const d = run(initialDraft(), { type: 'next' }, { type: 'setScenario', scenario: 'be-heard', keepProvider: true }, { type: 'next' },
      { type: 'setPath', path: 'own-key', provider: null });
    expect(canAdvance(d, env)).toBe(false);
  });
});

describe('draftFromRecord (Help re-run)', () => {
  it('prefills scenario, path and provider, and treats an already-valid key as validated', () => {
    const d = draftFromRecord({ scenario: 'be-heard', providerPath: 'own-key', provider: 'openai' }, { credentialsAlreadyValid: true });
    expect(d).toMatchObject({ step: 0, scenario: 'be-heard', providerPath: 'own-key', provider: 'openai', credentialsValidated: true });
  });

  it('leaves a migrated record (nulls) as a blank draft', () => {
    const d = draftFromRecord({ scenario: null, providerPath: null, provider: 'openai' }, { credentialsAlreadyValid: false });
    expect(d).toEqual(initialDraft());
  });
});

describe('the steps the fork hides: which service, and which device', () => {
  beforeEach(() => setHiddenSetupSteps(KOTOMIMI_HIDDEN_STEPS));

  it('walks three steps, forward and back, never landing on a hidden one', () => {
    expect(shownSteps()).toEqual([0, 4, 5]);
    const d = setupReducer(initialDraft(), { type: 'next' });
    expect(d.step).toBe(4);
    expect(setupReducer(d, { type: 'back' }).step).toBe(0);
    expect(setupReducer(d, { type: 'next' }).step).toBe(5);
  });

  it('gives every setup the one use, a re-run over another saved use too (fork)', () => {
    expect(KOTOMIMI_SCENARIO).toBe('two-way-text');
    expect(setupReducer(initialDraft(), { type: 'next' }).scenario).toBe(KOTOMIMI_SCENARIO);
    const rerun = draftFromRecord({ scenario: 'understand-others', providerPath: 'own-key', provider: 'localai' }, { credentialsAlreadyValid: false });
    expect(setupReducer(rerun, { type: 'next' }).scenario).toBe(KOTOMIMI_SCENARIO);
  });

  it('answers them in passing: Kotomimi, with every stage on this computer, nothing left to enter', () => {
    const at1 = { ...initialDraft(), step: 1 as const, scenario: 'subtitle-myself' as const };
    const d = setupReducer(at1, { type: 'next' });
    expect(d).toMatchObject({ providerPath: 'own-key', provider: 'localai', credentialChoice: { setting: 'asrVia', value: 'device' }, credentialsValidated: true, credentialsPending: false });
    expect(canAdvance({ ...d, step: 3 }, { isSignedIn: false })).toBe(true);
  });

  it('keeps the saved provider, and with it its places, when another use is chosen on a re-run (fork)', () => {
    const kotomimi = { ...draftFromRecord({ scenario: 'subtitle-myself', providerPath: 'own-key', provider: 'localai' }, { credentialsAlreadyValid: false }), step: 1 as const };
    // A use the provider is not fit for would clear it where the provider is chosen in the wizard; here it is not.
    const changed = setupReducer(kotomimi, { type: 'setScenario', scenario: 'two-way-text', keepProvider: false });
    expect(changed).toMatchObject({ scenario: 'two-way-text', provider: 'localai' });
    expect(setupReducer(changed, { type: 'next' })).toMatchObject({ step: 4, provider: 'localai', credentialChoice: null });
  });

  it('keeps the provider a draft already names, and writes no choice over its saved places', () => {
    const rerun = { ...draftFromRecord({ scenario: 'subtitle-myself', providerPath: 'own-key', provider: Provider.SONIOX }, { credentialsAlreadyValid: true }), step: 1 as const };
    const d = setupReducer(rerun, { type: 'next' });
    expect(d).toMatchObject({ step: 4, provider: Provider.SONIOX, credentialChoice: null });
    const kotomimi = { ...draftFromRecord({ scenario: 'subtitle-myself', providerPath: 'own-key', provider: 'localai' }, { credentialsAlreadyValid: false }), step: 1 as const };
    expect(setupReducer(kotomimi, { type: 'next' })).toMatchObject({ step: 4, provider: 'localai', credentialChoice: null });
  });
});
