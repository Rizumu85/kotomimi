import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import ModePicker from './ModePicker';

describe('ModePicker', () => {
  it('renders three segments labeled by i18n keys (fallback to defaults)', () => {
    render(<ModePicker mode="speaker" locked={false} missingDeviceForMode={null} onSegmentClick={() => {}} />);
    expect(screen.getByRole('button', { name: /Me|我/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Other|对方/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Both|双向/ })).toBeInTheDocument();
  });

  it('marks the active segment with aria-pressed', () => {
    render(<ModePicker mode="participant" locked={false} missingDeviceForMode={null} onSegmentClick={() => {}} />);
    const active = screen.getByRole('button', { name: /Other|对方/ });
    expect(active).toHaveAttribute('aria-pressed', 'true');
  });

  it('calls onSegmentClick with the segment key when an inactive segment is clicked', () => {
    const onSegmentClick = vi.fn();
    render(<ModePicker mode="speaker" locked={false} missingDeviceForMode={null} onSegmentClick={onSegmentClick} />);
    fireEvent.click(screen.getByRole('button', { name: /Both|双向/ }));
    expect(onSegmentClick).toHaveBeenCalledWith('both', expect.any(HTMLElement));
  });

  it('calls onSegmentClick with the active segment key when the active segment is re-clicked', () => {
    const onSegmentClick = vi.fn();
    render(<ModePicker mode="both" locked={false} missingDeviceForMode={null} onSegmentClick={onSegmentClick} />);
    fireEvent.click(screen.getByRole('button', { name: /Both|双向/ }));
    expect(onSegmentClick).toHaveBeenCalledWith('both', expect.any(HTMLElement));
  });

  it('does not fire onSegmentClick when locked', () => {
    const onSegmentClick = vi.fn();
    render(<ModePicker mode="speaker" locked={true} missingDeviceForMode={null} onSegmentClick={onSegmentClick} />);
    fireEvent.click(screen.getByRole('button', { name: /Both|双向/ }));
    expect(onSegmentClick).not.toHaveBeenCalled();
  });

  it('draws the microphone, the other people, and the two together: three shapes, one each', () => {
    render(<ModePicker mode="both" locked={false} missingDeviceForMode={null} onSegmentClick={() => {}} />);
    const icons = (name: RegExp) => Array.from(screen.getByRole('button', { name }).querySelectorAll('svg')).map((svg) => svg.getAttribute('class'));
    expect(icons(/Me|我/)).toEqual([expect.stringContaining('lucide-mic')]);
    expect(icons(/Other|对方/)).toEqual([expect.stringContaining('lucide-users')]);
    expect(screen.getByRole('button', { name: /Both|双向/ }).querySelector('svg')?.getAttribute('data-icon')).toBe('mic-and-person');
  });

  it('adds a warn class on the segment indicated by missingDeviceForMode', () => {
    render(<ModePicker mode="both" locked={false} missingDeviceForMode="speaker" onSegmentClick={() => {}} />);
    const speakerSeg = screen.getByRole('button', { name: /Me|我/ });
    expect(speakerSeg.className).toMatch(/warn/);
  });
});
