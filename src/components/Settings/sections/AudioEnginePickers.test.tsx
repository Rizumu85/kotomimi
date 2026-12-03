import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AmdVulkanSwitch, ProcessorOnlySwitch } from './AudioEnginePickers';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const withElectron = (invoke: (channel: string, data?: unknown) => Promise<unknown>) => {
  (window as unknown as { electron?: unknown }).electron = { invoke: vi.fn(invoke) };
  return (window as unknown as { electron: { invoke: ReturnType<typeof vi.fn> } }).electron.invoke;
};

afterEach(() => { delete (window as unknown as { electron?: unknown }).electron; });

describe('the AMD compatibility switch (fork)', () => {
  it('is not shown where the card is not AMD', async () => {
    const invoke = withElectron(async () => ({ amd: false, on: false }));
    const { container } = render(<AmdVulkanSwitch disabled={false} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('amd-vulkan:get'));
    expect(container.querySelector('[role="switch"]')).toBeNull();
  });

  it('turns on and off with the main process, which answers the state', async () => {
    let on = false;
    const invoke = withElectron(async (channel, data) => {
      if (channel === 'amd-vulkan:set') on = (data as { on: boolean }).on;
      return { amd: true, on };
    });
    render(<AmdVulkanSwitch disabled={false} />);
    const toggle = await screen.findByRole('switch', { name: 'fork.amdVulkan.label' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await act(async () => { fireEvent.click(toggle); });
    expect(invoke).toHaveBeenCalledWith('amd-vulkan:set', { on: true });
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  });

  it('cannot be changed while a session runs', async () => {
    withElectron(async () => ({ amd: true, on: false }));
    render(<AmdVulkanSwitch disabled />);
    expect((await screen.findByRole('switch')).hasAttribute('disabled')).toBe(true);
  });
});

describe('the CPU-only switch (fork)', () => {
  it('is not shown where the main process has none (off Windows)', async () => {
    const invoke = withElectron(async () => null);
    const { container } = render(<ProcessorOnlySwitch disabled={false} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('processor-only:get'));
    expect(container.querySelector('[role="switch"]')).toBeNull();
  });

  it('turns on with the main process, which answers the state', async () => {
    let on = false;
    const invoke = withElectron(async (channel, data) => {
      if (channel === 'processor-only:set') on = (data as { on: boolean }).on;
      return { on };
    });
    render(<ProcessorOnlySwitch disabled={false} />);
    const toggle = await screen.findByRole('switch', { name: 'fork.processorOnly.label' });
    await act(async () => { fireEvent.click(toggle); });
    expect(invoke).toHaveBeenCalledWith('processor-only:set', { on: true });
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  });
});
