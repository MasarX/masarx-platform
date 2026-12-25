// Times typed on these pages used to be read in the browser's zone. They mean the organization's zone.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import { TenantTimeZoneSync, useI18n } from '@/lib/i18n';
import { BankReconModule } from '../finance/bank-recon';
import { CredentialsModule } from '../integrations/credentials';
import { BranchesModule } from '../network/branches';

// +14:00 all year, so it differs from any CI or developer zone.
const ZONE = 'Pacific/Kiritimati';
const resolveSettings = api.resolveSettings;
const list = api.ui_list_resource_v1;

function InZone({ children }: { children: ReactNode }) {
  const { timeZone } = useI18n();
  return (
    <>
      <TenantTimeZoneSync />
      {timeZone === ZONE ? children : null}
    </>
  );
}
const show = (ui: ReactNode) =>
  renderWithProviders(<InZone>{ui}</InZone>, {
    locale: 'en',
    identity: {
      authStatus: 'authenticated',
      capabilities: ['all'],
      scope: { tenant: { id: 'org_rashed', rank: 2 } },
    },
  });

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-15T12:00:00Z') });
  vi.spyOn(api, 'resolveSettings').mockImplementation(async (category, scope) =>
    category === 'tenant_default_timezone'
      ? ({ value: { iana: ZONE } } as never)
      : resolveSettings(category, scope),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('saves a branch coverage window in the zone of the organization', async () => {
  const user = userEvent.setup();
  const save = vi.spyOn(api, 'branch_coverage_window_upsert_v1').mockResolvedValue({ ok: true } as never);
  show(<BranchesModule />);
  await user.click(await screen.findByTestId('branch-card-hub_ruh_n'));
  await user.click(await screen.findByRole('tab', { name: /Coverage/i }));
  await user.click(await screen.findByRole('button', { name: 'Edit window' }));
  const dialog = within(await screen.findByRole('dialog', { name: /Coverage window/i }));
  fireEvent.change(dialog.getByLabelText('Starts'), { target: { value: '2026-07-16T08:00' } });
  fireEvent.change(dialog.getByLabelText('Ends'), { target: { value: '2026-07-16T18:00' } });
  await user.click(dialog.getByRole('button', { name: 'Save window' }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        effective_from: '2026-07-15T18:00:00.000Z',
        effective_to: '2026-07-16T04:00:00.000Z',
      }),
    ),
  );
});

it('starts a bank statement line at the time of now in the organization, and saves that instant', async () => {
  const user = userEvent.setup();
  const save = vi
    .spyOn(api, 'ui_record_bank_statement_event_v1')
    .mockResolvedValue({ ok: true, finance_event_id: 'fe_1' } as never);
  show(<BankReconModule />);
  await user.click(await screen.findByRole('button', { name: 'Ingest statement' }));
  const form = within(await screen.findByTestId('bank-statement-ingest-form'));
  expect(document.getElementById('bank-statement-occurred-at')).toHaveValue('2026-07-16T02:00');
  await user.type(form.getByLabelText('Amount'), '10');
  await user.type(form.getByLabelText('Statement reference'), 'line-1');
  await user.click(form.getByRole('button', { name: 'Record statement' }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ occurred_at: '2026-07-15T12:00:00.000Z' })),
  );
});

it('keeps the end of a credential when it is saved without a change', async () => {
  const user = userEvent.setup();
  vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
    const result = await list(resource, opts);
    if (resource !== 'integration_credential_directory') return result;
    return {
      ...result,
      rows: result.rows
        .slice(0, 1)
        .map((row) => ({ ...(row as object), status: 'active', expires_at: '2026-12-01T08:30:00.000Z' })),
      total: 1,
    } as never;
  });
  const save = vi
    .spyOn(api, 'integration_plugin_rotate_credentials_v1')
    .mockResolvedValue({ ok: true } as never);
  show(<CredentialsModule />);
  await user.click(await screen.findByRole('button', { name: /Row actions/i }));
  await user.click(await screen.findByRole('option', { name: /^Rotate/ }));
  const form = within(await screen.findByTestId('provider-auth-config-rotate-form'));
  expect(form.getByLabelText(/Expires at/i)).toHaveValue('2026-12-01T22:30');
  fireEvent.change(form.getByLabelText(/Replacement credential details/i), {
    target: { value: '{"api_key":"synthetic"}' },
  });
  fireEvent.submit(screen.getByTestId('provider-auth-config-rotate-form'));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ expires_at: '2026-12-01T08:30:00.000Z' })),
  );
});
