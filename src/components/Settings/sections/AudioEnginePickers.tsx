/**
 * Fork: an experimental choice beside the diagnostic log, for comparing on a computer where something runs slowly:
 * which audio.cpp build runs recognition and the voice (left to the app, CUDA or Vulkan). Offered on Windows with an
 * NVIDIA card that can run the CUDA build: elsewhere there is only one build. Not while a session runs: a change
 * starts the engines again.
 */
import { useEffect, useState } from 'react';
import { Cpu } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import Tooltip from '../../Tooltip/Tooltip';

type Build = 'auto' | 'cuda' | 'vulkan';
interface AudioEngineState { cudaCapable: boolean; build: Build; using: 'cuda' | 'vulkan' }

const electron = () => (window as unknown as { electron?: { invoke(channel: string, data?: unknown): Promise<unknown> } }).electron;

interface SwitchState { on: boolean }

/** A switch the main process keeps (`<channel>:get`, `<channel>:set`), which answers its state; null where it has none. */
function useMainSwitch<T extends SwitchState>(channel: string) {
  const [state, setState] = useState<T | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let gone = false;
    void electron()?.invoke(`${channel}:get`).then((got) => { if (!gone) setState((got as T | null) ?? null); }).catch(() => undefined);
    return () => { gone = true; };
  }, [channel]);
  const flip = () => {
    if (!state) return;
    setBusy(true);
    void electron()?.invoke(`${channel}:set`, { on: !state.on })
      .then((got) => { if (got) setState(got as T); })
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };
  return { state, busy, flip };
}

function EngineSwitch({ on, disabled, onFlip, label, tooltip }: { on: boolean; disabled: boolean; onFlip: () => void; label: string; tooltip: string }) {
  return (
    <Tooltip content={tooltip} position="top">
      <button type="button" role="switch" aria-checked={on} className={`help-link help-link--toggle${on ? ' is-on' : ''}`} onClick={onFlip} disabled={disabled}>
        <span className="help-link__switch" aria-hidden="true" />
        <span>{label}</span>
      </button>
    </Tooltip>
  );
}

/**
 * Fork: an experimental switch on a computer with an AMD graphics card (Windows): the engines leave out the Vulkan path
 * AMD's driver has crashed in on its newest cards (`GGML_VK_DISABLE_COOPMAT`, electron/main.js). Shown on such a
 * computer only. Not while a session runs: a change starts the engines again.
 */
export function AmdVulkanSwitch({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation();
  const { state, busy, flip } = useMainSwitch<SwitchState & { amd: boolean }>('amd-vulkan');
  if (!state?.amd) return null;
  return (
    <EngineSwitch
      on={state.on} disabled={disabled || busy} onFlip={flip}
      label={t('fork.amdVulkan.label', 'AMD compatibility mode')}
      tooltip={t('fork.amdVulkan.tooltip', 'Experimental, for AMD graphics cards. If the app or a game crashes while it runs, turn this on: the engines avoid a part of the driver that can crash on newer AMD cards. A change restarts the engines.')}
    />
  );
}

/**
 * Fork: an experimental switch (Windows): recognition, translation and feedback on the processor alone, the card left
 * to a game, for a card whose driver resets when both use it (electron/main.js). The voice keeps the card. Not while a
 * session runs: a change starts the engines again.
 */
export function ProcessorOnlySwitch({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation();
  const { state, busy, flip } = useMainSwitch<SwitchState>('processor-only');
  if (!state) return null;
  return (
    <EngineSwitch
      on={state.on} disabled={disabled || busy} onFlip={flip}
      label={t('fork.processorOnly.label', 'Run models on the CPU')}
      tooltip={t('fork.processorOnly.tooltip', 'Experimental: recognition, translation and feedback run on the CPU, leaving the graphics card to games. Try it if the graphics driver crashes while a game runs. Slower; the on-device voice still uses the graphics card. A change restarts the engines.')}
    />
  );
}

export function AudioEnginePickers({ disabled }: { disabled: boolean }) {
  const { t } = useTranslation();
  const [state, setState] = useState<AudioEngineState | null>(null);
  /** A change being made: the engines start again, and nothing else is asked meanwhile. */
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let gone = false;
    void electron()?.invoke('audio-engine:get').then((got) => { if (!gone) setState((got as AudioEngineState | null) ?? null); }).catch(() => undefined);
    return () => { gone = true; };
  }, []);
  if (!state?.cudaCapable) return null;
  const change = (build: Build) => {
    setBusy(true);
    void electron()?.invoke('audio-engine:set', { build })
      .then((got) => { if (got) setState(got as AudioEngineState); })
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };
  const builds: Record<Build, string> = {
    auto: t('fork.engine.auto', 'Engine chosen automatically'),
    cuda: t('fork.engine.cuda', 'CUDA engine'),
    vulkan: t('fork.engine.vulkan', 'Vulkan engine'),
  };
  return (
    <Tooltip content={t('fork.engine.tooltip', 'Experimental: which engine runs recognition and the voice. Automatic uses CUDA on this graphics card. A change restarts the engines, and the first switch downloads the other one.')} position="top">
      <label className="help-link help-link--picker">
        <Cpu size={13} />
        <select className="help-link__select" aria-label={t('fork.engine.label', 'Engine')} value={state.build} disabled={disabled || busy} onChange={(e) => change(e.target.value as Build)}>
          {(Object.keys(builds) as Build[]).map((one) => <option key={one} value={one}>{builds[one]}</option>)}
        </select>
      </label>
    </Tooltip>
  );
}
