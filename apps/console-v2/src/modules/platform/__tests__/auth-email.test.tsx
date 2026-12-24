// auth-email.test.tsx — verifies the state, the two address groups with copy
// buttons, the raw file panel, and the empty and error states.

import { afterEach, describe, it, expect, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import * as api from '@/lib/api';
import { renderWithProviders } from '@/test/render';
import { AuthEmailModule } from '@/modules/platform/auth-email';

function mockPolicy(result: () => Promise<unknown>) {
  const original = api.ui_list_resource_v1;
  vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(((resource: string, opts?: unknown) =>
    resource === 'auth_email_url_policy' ? result() : original(resource, opts as never)) as never);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AuthEmailModule', () => {
  it('shows the state, environment and check time in plain words', async () => {
    renderWithProviders(<AuthEmailModule />);
    expect(await screen.findByText('Checked')).toBeInTheDocument();
    expect(screen.getByText(/read-only/i)).toBeInTheDocument();
    expect(screen.getByText('Staging')).toBeInTheDocument();
    expect(screen.queryByText(/2026-04-23T/)).not.toBeInTheDocument();
  });

  it('groups the addresses and names each copy button', async () => {
    renderWithProviders(<AuthEmailModule />);
    expect(await screen.findByRole('heading', { name: /After signing in/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Allowed links in emails/ })).toBeInTheDocument();
    const copyButtons = screen.getAllByTestId('auth-email-copy-url');
    expect(copyButtons).toHaveLength(4);
    expect(copyButtons[0]).toHaveAccessibleName(/^Copy https:/);
  });

  it('copies every address once', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    try {
      renderWithProviders(<AuthEmailModule />);
      fireEvent.click(await screen.findByRole('button', { name: 'Copy all' }));
      expect(writeText.mock.calls[0]?.[0].split('\n')).toHaveLength(4);
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('keeps the raw file, its path and its copy actions in a panel', async () => {
    renderWithProviders(<AuthEmailModule />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show the raw file' }));
    const panel = await screen.findByRole('dialog', { name: 'Raw file' });
    expect(within(panel).getByRole('button', { name: /Copy raw JSON/i })).toBeInTheDocument();
    expect(within(panel).getByTestId('auth-email-copy-source')).toBeInTheDocument();
    expect(within(panel).getByText('config/ops/auth-email-url-policy.stg.json')).toBeInTheDocument();
  });

  it('says when no list is set instead of loading forever', async () => {
    mockPolicy(() => Promise.resolve({ rows: [], total: 0, page: 0, page_size: 1 }));
    renderWithProviders(<AuthEmailModule />);
    expect(await screen.findByText('No address list is set for this environment.')).toBeInTheDocument();
  });

  it('offers a retry when the read fails', async () => {
    mockPolicy(() => Promise.reject(new Error('boom')));
    renderWithProviders(<AuthEmailModule />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument());
  });
});
