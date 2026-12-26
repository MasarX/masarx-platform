import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as api from '@/lib/api';
import { GettingStarted } from './getting-started';

const user = (scope: 'tenant' | 'platform', capabilities = ['all']) => ({
  capabilities,
  user: { access_scope_type: scope, access_scope_id: null },
});
const counts = (values: Record<string, number | null>) =>
  vi
    .spyOn(api, 'dashboardWorkCounts')
    .mockImplementation((resources) =>
      Promise.resolve(resources.map((resource) => ({ resource, total: values[resource] ?? null }))),
    );
const EMPTY = { users: 1, branches: 0, clients: 0, senders: 0, shipments: 0 };

describe('GettingStarted', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('lists the first steps and ticks those the organization has done', async () => {
    counts({ ...EMPTY, branches: 2 });
    renderWithProviders(<GettingStarted />, { identity: user('tenant') });
    const card = await screen.findByTestId('getting-started');
    expect(card).toHaveTextContent('1 of 5 done');
    expect(
      within(card)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual(['/platform/users', '/customers/clients', '/customers/senders', '/operate/shipments']);
  });

  it('offers only what the role may do and count', async () => {
    const read = counts({ clients: 0, senders: null });
    renderWithProviders(<GettingStarted />, { identity: user('tenant', ['clients.write', 'senders.write']) });
    expect(within(await screen.findByTestId('getting-started')).getAllByRole('link')).toHaveLength(1);
    expect(read).toHaveBeenCalledWith(['clients', 'senders']);
  });

  it('goes away when everything is done, and does not count again', async () => {
    const read = counts({ users: 2, branches: 1, clients: 1, senders: 1, shipments: 9 });
    const first = renderWithProviders(<GettingStarted />, { identity: user('tenant') });
    await waitFor(() => expect(Object.keys(localStorage).join()).toContain('getting-started'));
    expect(screen.queryByTestId('getting-started')).toBeNull();
    first.unmount();
    renderWithProviders(<GettingStarted />, { identity: user('tenant') });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('can be hidden', async () => {
    counts(EMPTY);
    renderWithProviders(<GettingStarted />, { identity: user('tenant') });
    await userEvent.click(await screen.findByRole('button', { name: 'Hide' }));
    expect(screen.queryByTestId('getting-started')).toBeNull();
  });

  it('is not shown to platform staff', () => {
    const read = counts(EMPTY);
    renderWithProviders(<GettingStarted />, { identity: user('platform') });
    expect(read).not.toHaveBeenCalled();
  });

  it('is in Arabic', async () => {
    counts(EMPTY);
    renderWithProviders(<GettingStarted />, { locale: 'ar', identity: user('tenant') });
    expect(findUntranslated(await screen.findByTestId('getting-started'), [])).toEqual([]);
  });
});
