// Settings resolution log: the value that won, the level it replaced, and the setting filter.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import * as api from '@/lib/api';
import * as hooks from '../_hooks';
import { renderWithProviders } from '@/test/render';
import { ResolutionsModule } from '../resolutions';

const READERS = ['observability.read', 'settings.read'];

async function rowOf(id: string): Promise<HTMLElement> {
  return (await screen.findByText(id)).closest('tr') as HTMLElement;
}

describe('ResolutionsModule value', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  it('shows the winning value and the level it replaced', async () => {
    renderWithProviders(<ResolutionsModule />, { capabilities: READERS });
    const row = await rowOf('srlv_8331');
    await waitFor(() => expect(row).toHaveTextContent('Default capacity: 22'));
    expect(within(row).getByText('Route assignment')).toBeInTheDocument();
    expect(within(row).getByText('tenant')).toBeInTheDocument();
    expect(within(row).getByText('global')).toBeInTheDocument();
  });

  it('shows the value in Arabic without English words outside the stored values', async () => {
    renderWithProviders(<ResolutionsModule />, { locale: 'ar', capabilities: READERS });
    const row = await rowOf('srlv_8331');
    expect(within(row).getByText('إسناد المسار')).toBeInTheDocument();
    await waitFor(() => expect(row).toHaveTextContent('السعة الافتراضية: 22'));
  });

  it('shows only the version to someone who may not read settings', async () => {
    const list = vi.spyOn(api, 'ui_list_resource_v1');
    renderWithProviders(<ResolutionsModule />, { capabilities: ['observability.read'] });
    expect(await rowOf('srlv_8331')).toHaveTextContent('Version 2');
    expect(list.mock.calls.some(([resource]) => resource === 'settings_versions')).toBe(false);
  });

  it('keeps an exact match only and explains missing levels', async () => {
    vi.spyOn(api, 'listResolutionLog').mockResolvedValue([
      {
        id: 'srlv_live',
        category: 'route_assignment_policy',
        winning_scope_type: 'tenant',
        winning_scope_id: 'org_rashed',
        winning_version: 99,
        resolved_at: new Date().toISOString(),
      },
    ]);
    renderWithProviders(<ResolutionsModule />, { capabilities: READERS });
    const row = await rowOf('srlv_live');
    expect(row).toHaveTextContent('Version 99');
    fireEvent.click(screen.getByText('srlv_live'));
    expect(await screen.findByTestId('resolutions-drawer-body')).toHaveTextContent(
      'The levels were not recorded for this entry.',
    );
  });

  it('opens on one setting from its link and can show all again', async () => {
    const update = vi.fn();
    vi.spyOn(hooks, 'useInsightsSearch').mockReturnValue({ category: 'ndr_policy' });
    vi.spyOn(hooks, 'useUpdateSearch').mockReturnValue(update);
    renderWithProviders(<ResolutionsModule />, { capabilities: READERS });
    await rowOf('srlv_8324');
    expect(screen.queryByText('srlv_8331')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all settings' }));
    expect(update).toHaveBeenCalledWith({ category: undefined });
  });
});
