// client-status-updates.test.tsx: partner status updates passed on to a client.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as apiMod from '@/lib/api';
import { ClientStatusUpdates } from '@/modules/customers/ClientStatusUpdates';

const CLIENT = 'cl_test';
const READ = ['settings.read', 'provider_auth.read', 'observability.read'];
const WRITE = [...READ, 'settings.write'];
const DEFAULT = {
  version: 1,
  enabled: false,
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  payload: { mode: 'passthrough_raw' },
  filter: { mode: 'all', statuses: [] },
};
let stored: Record<string, unknown>;
let own: boolean;
let apply: ReturnType<typeof mockApi>;

function mockApi() {
  vi.spyOn(apiMod, 'resolveSettings').mockImplementation(
    async () =>
      ({
        value: structuredClone(stored),
        resolved_from: own ? 'client' : 'global',
        ladder_path: [],
        settings_resolution_id: 'r1',
        override_of: null,
      }) as never,
  );
  vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource: string) => {
    const rows =
      resource === 'integration_credential_directory'
        ? [
            {
              id: 'cred_bearer',
              auth_type: 'bearer_token',
              status: 'active',
              provider_label: 'Test partner',
            },
            { id: 'cred_old', auth_type: 'bearer_token', status: 'revoked', provider_label: 'Old partner' },
            { id: 'cred_hmac', auth_type: 'hmac', status: 'active', provider_label: 'Other partner' },
          ]
        : resource === 'settings_category_registry'
          ? [{ category: 'client_webhook_policy', approval_required: false }]
          : [];
    return { rows, total: rows.length } as never;
  });
  return vi.spyOn(apiMod, 'applySettingsValue').mockImplementation(async (_c, _s, value) => {
    stored = value as Record<string, unknown>;
    own = true;
    return { ok: true } as never;
  });
}

beforeEach(() => {
  own = false;
  stored = structuredClone(DEFAULT);
  apply = mockApi();
});
afterEach(() => vi.restoreAllMocks());

const panel = (onDone = vi.fn(), onOpenHistory = vi.fn()) => (
  <ClientStatusUpdates clientId={CLIENT} onDone={onDone} onOpenHistory={onOpenHistory} />
);

describe('client status updates', () => {
  it('turns updates on for chosen statuses with a sign-in and keeps the other fields', async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    renderWithProviders(panel(onDone), { capabilities: WRITE });
    await screen.findByTestId('client-updates-form');
    await user.click(screen.getByLabelText('Send updates to this client'));
    await user.type(screen.getByLabelText('Client address (https)'), 'https://client.example.com/updates');
    await user.selectOptions(screen.getByLabelText('Which statuses'), 'allowlist');
    await user.click(screen.getByLabelText('Delivered'));
    await user.selectOptions(screen.getByLabelText('Sign-in to the client system'), 'bearer_token_header');
    await screen.findByRole('option', { name: 'Test partner' });
    expect(screen.queryByRole('option', { name: 'Old partner' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Other partner' })).toBeNull();
    await user.selectOptions(screen.getByLabelText('Credential'), 'cred_bearer');
    await user.type(screen.getByLabelText('Reason for the change'), 'Test reason');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(apply).toHaveBeenCalledWith(
      'client_webhook_policy',
      { client: { id: CLIENT } },
      {
        ...DEFAULT,
        enabled: true,
        url: 'https://client.example.com/updates',
        filter: { mode: 'allowlist', statuses: ['delivered'] },
        auth: { mode: 'bearer_token_header', auth_config_id: 'cred_bearer', header: 'authorization' },
      },
      { justification: 'Test reason' },
    );
  });

  it('stops an address that is not https', async () => {
    const user = userEvent.setup();
    renderWithProviders(panel(), { capabilities: WRITE });
    await screen.findByTestId('client-updates-form');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    await user.type(screen.getByLabelText('Client address (https)'), 'http://client.example.com');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/starts with https/);
    expect(apply).not.toHaveBeenCalled();
  });

  it('saves nothing while the setting holds a hidden value', async () => {
    stored = { ...DEFAULT, headers: { authorization: 'REDACTED' } };
    const user = userEvent.setup();
    renderWithProviders(panel(), { capabilities: WRITE });
    await user.type(await screen.findByLabelText('Client address (https)'), 'https://client.example.com');
    await user.type(screen.getByLabelText('Reason for the change'), 'Test reason');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/protected value/);
    expect(apply).not.toHaveBeenCalled();
  });

  it('locks saving without the write permission and opens the history', async () => {
    const user = userEvent.setup();
    const onOpenHistory = vi.fn();
    renderWithProviders(panel(vi.fn(), onOpenHistory), { capabilities: READ });
    await screen.findByTestId('client-updates-form');
    expect(screen.getByRole('button', { name: /Save/ })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'See what was sent or skipped' }));
    expect(onOpenHistory).toHaveBeenCalled();
  });

  it('is fully Arabic', async () => {
    stored = { ...DEFAULT, filter: { mode: 'blocklist', statuses: ['delivered'] } };
    const { container } = renderWithProviders(panel(), { capabilities: WRITE, locale: 'ar' });
    await screen.findByTestId('client-updates-form');
    expect(findUntranslated(container, ['https', 'API'])).toEqual([]);
  });

  it('goes back to the default only for a client with its own setting', async () => {
    localStorage.clear();
    const { unmount } = renderWithProviders(panel(), { capabilities: [...WRITE, 'settings.request'] });
    await screen.findByTestId('client-updates-form');
    expect(screen.queryByRole('button', { name: 'Use the default' })).not.toBeInTheDocument();
    unmount();
    own = true;
    renderWithProviders(panel(), { capabilities: [...WRITE, 'settings.request'] });
    expect(await screen.findByRole('button', { name: 'Use the default' })).toBeEnabled();
  });
});
