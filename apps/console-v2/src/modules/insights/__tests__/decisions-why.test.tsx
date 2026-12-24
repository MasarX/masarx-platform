// Decision log: named categories, the level filled from the directory, and why it was chosen.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import * as api from '@/lib/api';
import * as hooks from '../_hooks';
import { renderWithProviders } from '@/test/render';
import { DecisionsModule } from '../decisions';

describe('DecisionsModule why', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it('names every category in the filter, in Arabic too', async () => {
    renderWithProviders(<DecisionsModule />, { locale: 'ar', capabilities: ['all'] });
    const filter = await screen.findByRole('combobox', { name: 'الفئة' });
    const options = within(filter).getAllByRole('option');
    expect(options).toHaveLength(18);
    for (const option of options) expect(option.textContent).not.toMatch(/[A-Za-z]{2,}/);
  });

  it('shows the levels and the data behind a decision', async () => {
    renderWithProviders(<DecisionsModule />, { capabilities: ['all'] });
    fireEvent.click(await screen.findByText('run_2843'));
    const body = await screen.findByTestId('decisions-drawer-body');
    expect(body).toHaveTextContent('Selected capacity: 22');
    await waitFor(() => expect(body).toHaveTextContent('Settings behind it'));
    await waitFor(() => expect(body).toHaveTextContent('Default capacity: 22'));
    expect(screen.getByRole('button', { name: 'Open the setting' })).toBeInTheDocument();
  });

  it('filters by a level that only the directory returns', async () => {
    vi.spyOn(hooks, 'useUpdateSearch').mockReturnValue(vi.fn());
    const list = api.ui_list_resource_v1;
    vi.spyOn(api, 'listDecisionLog').mockResolvedValue([
      {
        id: 'dec_a',
        timestamp: new Date().toISOString(),
        decision_category: 'geocoding',
        resource_id: 'rec_a',
      },
      {
        id: 'dec_b',
        timestamp: new Date().toISOString(),
        decision_category: 'geocoding',
        resource_id: 'rec_b',
      },
    ]);
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation((resource, opts) =>
      resource === 'decision_log_directory'
        ? (Promise.resolve({ rows: [{ id: 'dec_a', resolved_from: 'client' }], total: 1 }) as never)
        : list(resource, opts),
    );
    renderWithProviders(<DecisionsModule />, { capabilities: ['all'] });
    await screen.findByText('rec_a');
    fireEvent.click(await screen.findByRole('button', { name: 'Client' }));
    await waitFor(() => expect(screen.queryByText('rec_b')).toBeNull());
    expect(await screen.findByText('rec_a')).toBeInTheDocument();
  });
});
