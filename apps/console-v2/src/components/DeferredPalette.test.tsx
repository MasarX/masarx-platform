import { screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { renderWithProviders } from '../test/render';
import { DeferredPalette } from './DeferredPalette';
import * as toasts from './toastStore';

vi.unmock('./DeferredPalette');

const palette = vi.hoisted(() => ({ fail: true }));

vi.mock('./Palette', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./Palette')>();
  return {
    get Palette() {
      if (palette.fail) throw new Error('chunk failed to load');
      return actual.Palette;
    },
  };
});

// One test: a loaded palette stays loaded for the rest of the file.
it('closes with a message when the palette cannot load, then loads on the next open and takes focus', async () => {
  const pushToast = vi.spyOn(toasts, 'pushToast');
  const onClose = vi.fn();
  const node = (open: boolean) => (
    <DeferredPalette open={open} items={[{ label: 'Open shipments', key: 'shipments' }]} onClose={onClose} />
  );
  const { rerender } = renderWithProviders(node(false));
  expect(onClose).not.toHaveBeenCalled();

  rerender(node(true));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(pushToast).toHaveBeenCalledWith(
    'This section could not load. Try again or reload the page.',
    'danger',
  );
  expect(screen.queryByRole('dialog')).toBeNull();

  palette.fail = false;
  rerender(node(false));
  rerender(node(true));
  expect(await screen.findByText('Open shipments')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('combobox')).toHaveFocus());
});
