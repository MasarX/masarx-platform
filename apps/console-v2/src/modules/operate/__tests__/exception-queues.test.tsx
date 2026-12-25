// exception-queues.test.tsx: the queue tabs on Exceptions, taking a task, and the wrong-basket panel.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as queues from '@/lib/data-source/exception-queues';
import en from '@/lib/seed-raw/i18n/areas/en/exceptions';
import ar from '@/lib/seed-raw/i18n/areas/ar/exceptions';
import { ExceptionsModule } from '@/modules/operate/exceptions';

const text = en.exceptionQueues;
const open = (query = '') => window.history.pushState(null, '', `/operate/exceptions${query}`);
const tabNames = () => screen.getAllByRole('tab').map((tab) => tab.querySelector('span')?.textContent);

async function openFirstRow() {
  await waitFor(() => expect(document.querySelector('.dt__table tbody tr')).not.toBeNull());
  fireEvent.click(document.querySelector('.dt__table tbody tr')!);
  return screen.findByRole('dialog');
}

describe('Exception queues', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    open();
  });

  it('shows every queue with its count and opens the one picked', async () => {
    const user = userEvent.setup();
    renderWithProviders(<ExceptionsModule />, { capabilities: ['all'] });
    expect(await screen.findByRole('tablist', { name: text.label })).toBeInTheDocument();
    expect(tabNames()).toEqual(Object.values(text.tabs));
    const wrongBasket = screen.getByRole('tab', { name: new RegExp(`^${text.tabs.misSort}`) });
    await waitFor(() => expect(wrongBasket).toHaveTextContent(/3$/));
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: new RegExp(`^${text.tabs.all}`) })).toHaveTextContent(/[1-9]$/),
    );

    await user.click(wrongBasket);
    expect(window.location.search).toBe('?queue=mis_sort_exceptions');
    await waitFor(() => expect(document.querySelectorAll('.dt__table tbody tr')).toHaveLength(3));
  });

  it('shows only the queues the person may read', async () => {
    open('?queue=mis_sort_exceptions');
    renderWithProviders(<ExceptionsModule />, { capabilities: ['shipments.read'] });
    expect(await screen.findByText(text.denied)).toBeInTheDocument();
    expect(tabNames()).toEqual([text.tabs.all, text.tabs.misSort]);
    expect(document.querySelector('.dt__table')).toBeNull();
  });

  it('takes a task without an owner', async () => {
    const task = {
      id: 'tsk_no_owner',
      task_type: 'dispatch_exception_review',
      subject: 'Gate was locked',
      status: 'open',
      assigned_to: null,
      shipment_id: null,
    };
    vi.spyOn(queues, 'listExceptionQueueTasks').mockResolvedValue([task]);
    const claim = vi
      .spyOn(queues, 'claimExceptionTasks')
      .mockResolvedValue({ claimed: 1, alreadyMine: 0, conflicts: 0 });
    open('?queue=unassigned_exceptions');
    renderWithProviders(<ExceptionsModule />, { capabilities: ['all'] });
    const drawer = await openFirstRow();
    fireEvent.click(within(drawer).getByRole('button', { name: text.claim.action }));
    await waitFor(() => expect(claim).toHaveBeenCalledWith(['tsk_no_owner']));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('moves a shipment, and keeps the panel open with the reason when the server refuses', async () => {
    const resolve = vi
      .spyOn(queues, 'resolveMisSort')
      .mockRejectedValueOnce(new Error('no basket target available'))
      .mockResolvedValueOnce();
    open('?queue=mis_sort_exceptions');
    renderWithProviders(<ExceptionsModule />, { capabilities: ['all'] });
    const drawer = await openFirstRow();
    fireEvent.click(within(drawer).getByRole('button', { name: text.sort.move }));
    expect(await within(drawer).findByText(text.refusal.no_basket)).toBeInTheDocument();

    fireEvent.click(within(drawer).getByRole('button', { name: text.sort.move }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(resolve).toHaveBeenLastCalledWith(expect.stringMatching(/^mse_/), 'mis_sort_exceptions');
  });

  it('locks the actions without the capabilities the server checks', async () => {
    open('?queue=wrong_zone_exceptions');
    renderWithProviders(<ExceptionsModule />, { capabilities: ['baskets.read'] });
    const drawer = await openFirstRow();
    expect(within(drawer).getByRole('button', { name: new RegExp(text.sort.move) })).toBeDisabled();
    expect(within(drawer).getByRole('button', { name: new RegExp(text.sort.again) })).toBeDisabled();
    expect(within(drawer).queryByText(text.override.title)).toBeNull();
  });

  it('asks for a zone change only with a reason', async () => {
    const request = vi.spyOn(queues, 'requestExceptionZoneOverride').mockResolvedValue();
    open('?queue=wrong_zone_exceptions');
    renderWithProviders(<ExceptionsModule />, { capabilities: ['baskets.read', 'baskets.write'] });
    const drawer = await openFirstRow();
    fireEvent.click(within(drawer).getByText(text.override.title));
    const send = within(drawer).getByRole('button', { name: text.override.send });
    expect(send).toBeDisabled();
    fireEvent.change(within(drawer).getByLabelText(text.override.reason), {
      target: { value: ' Customer moved ' },
    });
    fireEvent.click(send);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'Customer moved', zoneId: undefined }),
      ),
    );
  });

  it('reads in Arabic', async () => {
    open('?queue=mis_sort_exceptions');
    renderWithProviders(<ExceptionsModule />, { capabilities: ['all'], locale: 'ar' });
    const drawer = await openFirstRow();
    expect(within(drawer).getByRole('button', { name: ar.exceptionQueues.sort.move })).toBeInTheDocument();
    const own = [
      ...document.querySelectorAll('.queue-tab, .dt__table thead'),
      ...drawer.querySelectorAll(
        'caption, thead, tbody th, .chip, .sort-panel__hint, .sort-panel__actions .btn',
      ),
    ];
    expect(own.flatMap((element) => findUntranslated(element))).toEqual([]);
  });
});
