/** The desktop sharing host, backed exclusively by native engines. */
import { realClock } from '../contract/clock';
import { createLanHost, type LanBridge, type LanHost } from './host';
import { FIREWALL_UNKNOWN, firewallAnswer, type LanFirewall } from './protocol';
import { appLanModels } from './appModels';
import { nativeCoachAnswer, nativeKnown, nativeTranslator, nativeRecognizer } from './nativeShare';
import { holdNative, voiceTaken, voiceUp } from '../../providers/openai/localaiNative';
import { useNativeVoiceStore } from '../../stores/nativeEngineStore';
import { NATIVE_COACH_EXTRA } from '../../providers/openai/nativeCoaches';

interface ElectronApi {
  invoke(channel: string, data?: unknown): Promise<unknown>;
  receive(channel: string, listener: (payload: never) => void): void;
  removeListener(channel: string, listener: (payload: never) => void): void;
}

/** `window.electron`, as the bridge the host is written against; null outside Electron. */
function electronBridge(): LanBridge | null {
  const api = (window as unknown as { electron?: ElectronApi }).electron;
  if (!api) return null;
  return {
    invoke: (channel, data) => api.invoke(channel, data),
    on: (channel, listener) => {
      api.receive(channel, listener);
      return () => api.removeListener(channel, listener);
    },
  };
}

/**
 * Asks the main process of the system's firewall: `status` reads, `allow` adds
 * the rule — after the system has asked the user. Never rejects: no answer is `unknown`.
 */
export async function askLanFirewall(action: 'status' | 'allow'): Promise<LanFirewall> {
  const bridge = electronBridge();
  if (!bridge) return FIREWALL_UNKNOWN;
  try {
    return firewallAnswer(await bridge.invoke(`lan:firewall-${action}`));
  } catch {
    return FIREWALL_UNKNOWN;
  }
}

/** The app's sharing host; null where there is no main process to listen (the extension, the web). */
export function createAppLanHost(onClients: (count: number) => void, onAsked?: (asked: { language: string; model: string }) => void): LanHost | null {
  const bridge = electronBridge();
  if (!bridge) return null;
  return createLanHost({
    bridge,
    models: appLanModels,
    engines: {
      recognizer: (model) => {
        const recognizer = nativeRecognizer(model);
        if (!recognizer) throw new Error('The shared recognizer is not a native model.');
        return recognizer;
      },
      translator: () => nativeTranslator(),
      // The feedback model is the native engine's alone: the app's own chat models are not lent.
      // Asked as this computer asks it for itself, unless the device says otherwise.
      coach: { answer: (model, messages, extra) => nativeCoachAnswer(model, messages, { ...NATIVE_COACH_EXTRA, ...extra }), hold: () => holdNative('coach') },
      // The voice engine, one model at a time: a device is not given another than the one someone is using.
      voice: { busy: (model) => { const taken = voiceTaken(); return taken !== null && taken !== model; }, up: async (model) => {
        const { run } = useNativeVoiceStore.getState().status;
        if (run.model === model && run.state === 'failed') throw new Error('The voice engine is not up with this model.');
        await voiceUp(model);
      }, hold: () => holdNative('voice') },
    },
    clock: realClock,
    onClients,
    ...(onAsked ? { onAsked } : {}),
    ready: () => nativeKnown(),
  });
}

