// tenants.test.tsx: platform staff list, act on and open tenants; everyone else is refused.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { CAP } from '@/lib/capabilities';
import * as tenants from '@/lib/data-source/tenants';
import * as source from '@/lib/data-source';
import { TenantsModule } from '@/modules/platform/tenants';

const go = vi.fn();
vi.mock('@/lib/useConsoleNavigator', () => ({ useConsoleNavigator: () => go }));

const refreshSession = vi.fn(async () => {});
const staff = {
  capabilities: [CAP.ORGANIZATIONS_READ, CAP.ORGANIZATIONS_WRITE],
  user: { access_scope_type: 'platform' as const, access_scope_id: null },
  refreshSession,
};

async function openTenant(name: string) {
  const user = userEvent.setup();
  await user.click(await screen.findByText(name));
  return { user, panel: await screen.findByTestId('tenant-panel') };
}

describe('TenantsModule', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    go.mockClear();
    refreshSession.mockClear();
    localStorage.clear();
    tenants.resetTenantSeed();
  });

  it('refuses a tenant user, even one who can read organizations', async () => {
    const read = vi.spyOn(tenants, 'ui_platform_tenants_v1');
    renderWithProviders(<TenantsModule />, {
      identity: { ...staff, user: { access_scope_type: 'tenant', access_scope_id: null } },
    });
    expect(await screen.findByText('Only platform staff can manage tenants.')).toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
  });

  it('filters the list by group', async () => {
    renderWithProviders(<TenantsModule />, { identity: staff });
    expect(await screen.findByText('Rashed Logistics')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Suspended or closing/ }));
    expect(screen.queryByText('Rashed Logistics')).toBeNull();
    expect(screen.getByText('Najd Couriers')).toBeInTheDocument();
  });

  it('shows only the actions the server allows', async () => {
    renderWithProviders(<TenantsModule />, { identity: staff });
    const { panel } = await openTenant('Najd Couriers');
    expect(within(panel).getByRole('button', { name: 'Reactivate' })).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Suspend' })).toBeNull();
    expect(within(panel).queryByRole('button', { name: 'Erase personal data' })).toBeNull();
  });

  it('needs a reason, sends it, and shows the new status', async () => {
    const change = vi.spyOn(tenants, 'tenant_lifecycle_change_v1');
    renderWithProviders(<TenantsModule />, { identity: staff });
    const { user, panel } = await openTenant('Najd Couriers');
    await user.click(within(panel).getByRole('button', { name: 'Reactivate' }));
    const form = await screen.findByTestId('tenant-form-reactivate');
    const submit = within(form).getByRole('button', { name: 'Reactivate' });
    expect(submit).toBeDisabled();
    await user.type(within(form).getByLabelText('Reason'), 'Contract signed');
    await user.click(submit);
    await waitFor(() => expect(screen.queryByTestId('tenant-form-reactivate')).toBeNull());
    expect(change.mock.calls[0]?.[0]).toEqual({
      organization_id: 'org_seed_paused',
      action: 'reactivate',
      reason: 'Contract signed',
    });
    expect(await screen.findByText('Contract signed', { selector: '.tenant-list bdi' })).toBeInTheDocument();
  });

  it('needs the tenant name before it closes, and keeps the form when the server refuses', async () => {
    await tenants.tenant_lifecycle_change_v1({
      organization_id: 'org_seed_paused',
      action: 'schedule_closure',
      reason: 'x',
    });
    const change = vi.spyOn(tenants, 'tenant_lifecycle_change_v1').mockRejectedValue(new Error('refused'));
    renderWithProviders(<TenantsModule />, { identity: staff });
    const { user, panel } = await openTenant('Najd Couriers');
    await user.click(within(panel).getByRole('button', { name: 'Close now' }));
    const form = await screen.findByTestId('tenant-form-close');
    await user.type(within(form).getByLabelText('Reason'), 'Requested');
    await user.type(within(form).getByLabelText('Type Najd Couriers to confirm'), 'Najd');
    expect(within(form).getByRole('button', { name: 'Close now' })).toBeDisabled();
    await user.type(within(form).getByLabelText('Type Najd Couriers to confirm'), ' Couriers');
    await user.click(within(form).getByRole('button', { name: 'Close now' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('Nothing was changed');
    expect(change.mock.calls[0]?.[0]).toMatchObject({ confirm_name: 'Najd Couriers' });
  });

  it('opens a tenant as support for the chosen time, then goes home', async () => {
    const start = vi.spyOn(tenants, 'support_access_start_v1');
    renderWithProviders(<TenantsModule />, { identity: staff });
    const { user, panel } = await openTenant('Najd Couriers');
    await user.click(within(panel).getByRole('button', { name: 'Open as support' }));
    const form = await screen.findByTestId('tenant-form-support_access');
    expect(within(form).getByLabelText('Time')).toHaveValue('60');
    await user.selectOptions(within(form).getByLabelText('Time'), '15');
    await user.type(within(form).getByLabelText('Reason'), 'Check a webhook');
    await user.click(within(form).getByRole('button', { name: 'Open as support' }));
    await waitFor(() => expect(go).toHaveBeenCalledWith('/'));
    expect(refreshSession).toHaveBeenCalled();
    expect(start.mock.calls[0]?.[0]).toEqual({
      organization_id: 'org_seed_paused',
      reason: 'Check a webhook',
      minutes: 15,
      allow_changes: false,
    });
  });

  it('opens a visit that may make changes only when asked', async () => {
    const start = vi.spyOn(tenants, 'support_access_start_v1');
    renderWithProviders(<TenantsModule />, { identity: staff });
    const { user, panel } = await openTenant('Najd Couriers');
    await user.click(within(panel).getByRole('button', { name: 'Open as support' }));
    const form = await screen.findByTestId('tenant-form-support_access');
    await user.click(within(form).getByLabelText('Allow changes'));
    await user.type(within(form).getByLabelText('Reason'), 'Fix a mapping');
    await user.click(within(form).getByRole('button', { name: 'Open as support' }));
    await waitFor(() => expect(start.mock.calls[0]?.[0]).toMatchObject({ allow_changes: true }));
  });

  it('submits once and keeps the closed tenant pending without browser deletion', async () => {
    await tenants.tenant_lifecycle_change_v1({
      organization_id: 'org_seed_paused',
      action: 'close',
      reason: 'x',
    });
    const change = vi.spyOn(tenants, 'tenant_lifecycle_change_v1');
    renderWithProviders(<TenantsModule />, { identity: staff });
    const { user, panel } = await openTenant('Najd Couriers');
    await user.click(within(panel).getByRole('button', { name: 'Erase personal data' }));
    const form = await screen.findByTestId('tenant-form-erase');
    await user.type(within(form).getByLabelText('Reason'), 'Requested');
    await user.type(within(form).getByLabelText('Type Najd Couriers to confirm'), 'Najd Couriers');
    await user.click(within(form).getByRole('button', { name: 'Erase personal data' }));
    await waitFor(() => expect(screen.queryByTestId('tenant-form-erase')).toBeNull());
    expect(change).toHaveBeenCalledTimes(1);
    expect(await within(panel).findByText('Erasure pending')).toBeInTheDocument();
    expect(within(panel).getByText('Closed')).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Erase personal data' })).toBeNull();
  });

  it('does not repeat a legacy response or announce completion when the queue receipt is missing', async () => {
    const organization_id = 'org_seed_paused';
    await tenants.tenant_lifecycle_change_v1({ organization_id, action: 'close', reason: 'x' });
    const legacy = {
      ok: true,
      organization_id,
      action: 'erase' as const,
      lifecycle_status: 'closed' as const,
      closure_scheduled_for: null,
      done: false,
      files: [{ bucket: 'labels', name: 'private-example.pdf' }],
    };
    const change = vi.spyOn(tenants, 'tenant_lifecycle_change_v1').mockResolvedValueOnce(legacy);
    renderWithProviders(<TenantsModule />, { identity: staff });
    const { user, panel } = await openTenant('Najd Couriers');
    await user.click(within(panel).getByRole('button', { name: 'Erase personal data' }));
    const form = await screen.findByTestId('tenant-form-erase');
    await user.type(within(form).getByLabelText('Reason'), 'Requested');
    await user.type(within(form).getByLabelText('Type Najd Couriers to confirm'), 'Najd Couriers');
    await user.click(within(form).getByRole('button', { name: 'Erase personal data' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('Could not confirm the request');
    expect(change).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/private-example/)).toBeNull();
    expect(within(panel).queryByText('Erasure pending')).toBeNull();
  });

  it('uses a distinct request action so older databases cannot start a browser erasure', async () => {
    const args = {
      organization_id: 'org_seed_paused',
      action: 'erase' as const,
      reason: 'Requested',
      confirm_name: 'Najd Couriers',
    };
    const rpc = vi.spyOn(source, 'liveRpc').mockRejectedValue(new Error('tenant_action_not_allowed'));
    await expect(tenants.tenant_lifecycle_change_v1(args)).rejects.toThrow('tenant_action_not_allowed');
    expect(rpc).toHaveBeenCalledExactlyOnceWith('tenant_lifecycle_change_v1', {
      p_args: { ...args, action: 'request_erase' },
    });
  });

  it('ends an active visit from the support tab', async () => {
    await tenants.support_access_start_v1({
      organization_id: 'org_seed_paused',
      reason: 'Check',
      minutes: 30,
      allow_changes: false,
    });
    renderWithProviders(<TenantsModule />, { identity: staff });
    await userEvent.click(await screen.findByTestId('tenants-tab-support'));
    await userEvent.click(await screen.findByRole('button', { name: 'End support access to Najd Couriers' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /End support access/ })).toBeNull());
  });

  it('is in Arabic, including the side panel', async () => {
    renderWithProviders(<TenantsModule />, { locale: 'ar', identity: staff });
    expect((await screen.findAllByText('المستأجرون')).length).toBeGreaterThan(0);
    const { panel } = await openTenant('Najd Couriers');
    expect(
      findUntranslated(panel, ['Contract under review', 'Demo Operator', 'Demo Admin', 'admin@example.test']),
    ).toEqual([]);
  });
});
