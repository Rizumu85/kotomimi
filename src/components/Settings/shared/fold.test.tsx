import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useSettingsStore } from '../../../stores/settingsStore';
import { FoldChevron, useFold } from './fold';

function Block({ opened = false, targets = [] as string[] }) {
  const fold = useFold('test', opened, targets);
  return (
    <section>
      <h3 {...fold.head}>
        <span>Title</span>
        <button type="button">help</button>
        <FoldChevron fold={fold} label="Title" />
      </h3>
      <div {...fold.body}><p>inside</p></div>
    </section>
  );
}

describe('a folding block', () => {
  beforeEach(() => {
    localStorage.clear();
    useSettingsStore.setState({ settingsNavigationTarget: null });
  });

  it('opens from anywhere on its head but its other buttons, and keeps how the user left it', () => {
    const first = render(<Block />);
    expect(screen.getByText('inside')).not.toBeVisible();
    fireEvent.click(screen.getByText('help'));
    expect(screen.getByRole('button', { name: 'Title' })).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByText('Title', { selector: 'span' }));
    expect(screen.getByText('inside')).toBeVisible();
    first.unmount();

    render(<Block />);
    expect(screen.getByRole('button', { name: 'Title' })).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Title' }));
    expect(screen.getByText('inside')).not.toBeVisible();
  });

  it('starts open where it is told to, until the user folds it', () => {
    render(<Block opened />);
    expect(screen.getByText('inside')).toBeVisible();
  });

  it('opens when a link names it', () => {
    localStorage.setItem('kotomimi.fold.test', '0');
    render(<Block targets={['glossary']} />);
    expect(screen.getByText('inside')).not.toBeVisible();
    act(() => useSettingsStore.setState({ settingsNavigationTarget: 'glossary' }));
    expect(screen.getByText('inside')).toBeVisible();
  });
});
