import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { TokenChanges } from '../access-token-changes';
import { AccessModule } from '../access';

const change = {
  id: 'evt-1',
  event_type: 'webhook_source.token_rotated',
  resource_id: 'src-1',
  correlation_id: 'cor-1',
  status: 'failed',
  error_reason: 'worker_timeout',
  created_at: '2026-01-05T08:00:00Z',
  processed_at: null,
};

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  window.history.pushState(null, '', '/platform/access');
});

describe('TokenChanges', () => {
  it('reads only token changes, names the source and hides the server reason', async () => {
    const read = vi
      .spyOn(api, 'ui_list_resource_complete')
      .mockResolvedValue({ rows: [change], total: 1 } as never);
    vi.spyOn(api, 'ui_list_resource_v1').mockResolvedValue({
      rows: [{ id: 'src-1', name: 'Example store' }],
      total: 1,
    } as never);
    renderWithProviders(<TokenChanges />, { capabilities: ['all'] });
    await userEvent.click(await screen.findByText('Example store'));
    const panel = await screen.findByRole('dialog');
    expect(within(panel).getByText(/The token itself was changed/)).toBeInTheDocument();
    expect(screen.queryByText(/worker_timeout|token_rotated/)).not.toBeInTheDocument();
    expect(read).toHaveBeenCalledWith('token_rotation_requests', {
      filter: { event_type: 'webhook_source.token_rotated' },
    });
  });

  it('asks for nothing without permission', () => {
    const read = vi.spyOn(api, 'ui_list_resource_complete');
    renderWithProviders(<TokenChanges />, { capabilities: ['access_policy.read'] });
    expect(screen.getByText('You need permission to see token changes.')).toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
  });

  it('offers another try when the list cannot load', async () => {
    vi.spyOn(api, 'ui_list_resource_complete').mockRejectedValue(new Error('offline'));
    renderWithProviders(<TokenChanges />, { capabilities: ['all'] });
    expect(await screen.findByText('Token changes could not load')).toBeInTheDocument();
  });

  it('opens from the old address, in Arabic', async () => {
    window.history.pushState(null, '', '/platform/access?tab=token-changes');
    renderWithProviders(<AccessModule />, { locale: 'ar', capabilities: ['all'] });
    const section = await screen.findByTestId('access-token-changes', {}, { timeout: 4000 });
    expect(
      findUntranslated(section, ['Exampleparcel', 'KSA', 'production', 'Example store', 'Example Colleague']),
    ).toEqual([]);
  });
});
