import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../app/vrchatHandle', () => ({ vrchatOffered: () => true }));
vi.mock('../../services/persistSetting', () => ({ persistSetting: async () => {} }));
vi.mock('react-i18next', async (importOriginal) => ({ ...(await importOriginal<typeof import('react-i18next')>()), useTranslation: () => ({ t: (key: string) => key }) }));

import { useVrStore, VR_SIZE } from '../../stores/vrStore';
import { VrHeadsetSection } from './VrHeadsetSection';

beforeEach(() => {
  useVrStore.setState({ on: false, panel: false, link: 'off', height: 'mid', size: VR_SIZE.start, text: 'mid' });
});

// The store writes a setting through a module it loads when first needed: waited for, so that the load does not
// land after the test's world is gone (a slow runner failed a release on it).
afterEach(async () => { await vi.dynamicImportSettled(); });

describe('VrHeadsetSection — the SteamVR overlay, a card of its own (fork)', () => {
  it('is two parts pressed on or off, the captions and the wrist panel, and no state while off', () => {
    render(<VrHeadsetSection />);
    expect(screen.getByText('fork.vr.title')).toBeTruthy();
    const strip = screen.getByRole('button', { name: 'fork.vr.strip' });
    const wrist = screen.getByRole('button', { name: 'fork.vr.wrist' });
    expect(strip.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(wrist);
    expect(useVrStore.getState().panel).toBe(true);
    expect(useVrStore.getState().on).toBe(false);
    expect(wrist.getAttribute('aria-pressed')).toBe('true');
  });

  it('turned on, says where SteamVR is beside the title', () => {
    const { rerender } = render(<VrHeadsetSection />);
    fireEvent.click(screen.getByRole('button', { name: 'fork.vr.strip' }));
    expect(useVrStore.getState().on).toBe(true);
    rerender(<VrHeadsetSection />);
    expect(screen.getByRole('status').textContent).toBe('fork.vr.linkWaiting');
    useVrStore.setState({ link: 'connected' });
    rerender(<VrHeadsetSection />);
    expect(screen.getByRole('status').textContent).toBe('fork.vr.linkConnected');
  });
});

describe('VrHeadsetSection — where the captions sit and how large (fork)', () => {
  it('shows nothing of it while the captions are off', () => {
    render(<VrHeadsetSection />);
    expect(screen.queryByText('fork.vr.size')).toBeNull();
  });

  it('offers their height, any size on a slider with three marked to start from, and three sizes of writing', () => {
    useVrStore.setState({ on: true });
    render(<VrHeadsetSection />);
    const group = (label: string) => screen.getByRole('group', { name: label });
    expect([...document.querySelectorAll('.kt-vr-rows__name')].map((n) => n.textContent)).toEqual(['fork.vr.height', 'fork.vr.size', 'fork.vr.text']);
    expect([...group('fork.vr.size').querySelectorAll('button')].map((b) => [b.textContent, b.getAttribute('aria-pressed')]))
      .toEqual([['fork.vr.small', 'false'], ['fork.vr.medium', 'true'], ['fork.vr.large', 'false']]);
    fireEvent.click(group('fork.vr.size').querySelectorAll('button')[2]);
    expect(useVrStore.getState().size).toBe(VR_SIZE.presets[2]);
    // The slider writes when it is let go.
    const slider = screen.getByRole('slider', { name: 'fork.vr.size' }) as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '142' } });
    expect(useVrStore.getState().size).toBe(VR_SIZE.presets[2]);
    expect(screen.getByText('142%')).toBeTruthy();
    fireEvent.pointerUp(slider);
    expect(useVrStore.getState().size).toBe(142);
    fireEvent.click(group('fork.vr.text').querySelectorAll('button')[2]);
    fireEvent.click(group('fork.vr.height').querySelectorAll('button')[0]);
    expect(useVrStore.getState()).toMatchObject({ text: 'large', height: 'high' });
  });
});
