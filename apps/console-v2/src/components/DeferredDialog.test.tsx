import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DeferredDialog } from './DeferredDialog';
import { pushToast } from './toastStore';

vi.mock('./toastStore', () => ({ pushToast: vi.fn() }));

describe('DeferredDialog', () => {
  it('shows the dialog once its code has loaded', async () => {
    const load = () => Promise.resolve({ title: 'New task' });
    const onClose = vi.fn();
    render(
      <DeferredDialog load={load} onClose={onClose}>
        {(module) => <div role="dialog">{module.title}</div>}
      </DeferredDialog>,
    );
    expect((await screen.findByRole('dialog')).textContent).toBe('New task');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes and says so when the code cannot load', async () => {
    const load = () => Promise.reject(new Error('offline'));
    const onClose = vi.fn();
    render(
      <DeferredDialog load={load} onClose={onClose}>
        {() => <div role="dialog" />}
      </DeferredDialog>,
    );
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(pushToast).toHaveBeenCalledWith(expect.any(String), 'danger');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
