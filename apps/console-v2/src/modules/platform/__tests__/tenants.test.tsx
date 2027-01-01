// tenants.test.tsx: platform staff list, act on and open tenants; everyone else is refused.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createClient } from '@supabase/supabase-js';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { CAP } from '@/lib/capabilities';
import * as source from '@/lib/data-source';
import * as tenants from '@/lib/data-source/tenants';
import * as supabase from '@/lib/supabase';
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

const member = 'ce5dc76b-ee35-4ca1-918b-f64e512a4b43';
const pending: tenants.SupportRequest = {
  id: 'a7318488-56a2-4ccf-9d0b-57ea6745c528',
  mine: false,
  staff_name: 'Support Agent',
  ticket_reference: 'T-123',
  reason: 'Check a webhook',
  minutes: 15,
  allow_changes: false,
  status: 'pending',
};

async function openRequest(request: tenants.SupportRequest, locale: 'en' | 'ar' = 'en') {
  const read = vi.spyOn(tenants, 'ui_support_requests_v1').mockResolvedValue([request]);
  renderWithProviders(<TenantsModule />, { identity: staff, locale });
  const { user, panel } = await openTenant('Najd Couriers');
  const name = locale === 'ar' ? 'الدخول كدعم' : 'Open as support';
  await user.click(within(panel).getByRole('button', { name }));
  const dialog = within(await screen.findByRole('dialog'));
  await dialog.findByText(request.staff_name);
  const rpc = vi.spyOn(source, 'liveRpc');
  return { user, dialog, read, rpc };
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

  it('waits for separate approval before opening a tenant for the chosen time', async () => {
    const request = vi.spyOn(tenants, 'support_access_request_v1');
    const start = vi.spyOn(tenants, 'support_access_start_v1');
    const { queryClient } = renderWithProviders(<TenantsModule />, { identity: staff });
    const { user, panel } = await openTenant('Najd Couriers');
    await user.click(within(panel).getByRole('button', { name: 'Open as support' }));
    const form = await screen.findByTestId('tenant-form-support_access');
    expect(within(form).getByLabelText('Time')).toHaveValue('60');
    await user.selectOptions(within(form).getByLabelText('Time'), '15');
    await user.type(within(form).getByLabelText('Reason'), 'Check a webhook');
    await user.type(within(form).getByLabelText('Ticket reference'), 'T-123');
    await user.click(within(form).getByRole('button', { name: 'Request access' }));
    expect(await screen.findByText(/Waiting for another/)).toBeInTheDocument();
    expect(start).not.toHaveBeenCalled();
    expect(request.mock.calls[0]?.[0]).toMatchObject({ ticket_reference: 'T-123', minutes: 15 });
    const [pending] = await tenants.ui_support_requests_v1('org_seed_paused');
    vi.spyOn(tenants, 'ui_support_requests_v1').mockResolvedValue([{ ...pending!, status: 'approved' }]);
    await queryClient.invalidateQueries({ queryKey: ['tenant_admin', 'requests'] });
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByRole('button', { name: 'Open as support' }));
    await waitFor(() => expect(go).toHaveBeenCalledWith('/'));
    expect(refreshSession).toHaveBeenCalled();
    expect(start.mock.calls[0]?.[0]).toEqual({
      organization_id: 'org_seed_paused',
      reason: 'Check a webhook',
      minutes: 15,
      allow_changes: false,
    });
  });

  it.each([pending, { ...pending, on_behalf_of_user_id: null }])(
    'approves a plain request with only its request ID (case %#)',
    async (request) => {
      const { user, dialog, read, rpc } = await openRequest(request);
      expect(dialog.queryByText('Represented member')).toBeNull();
      rpc.mockResolvedValueOnce({ data: { ok: true } });
      read.mockResolvedValue([]);
      await user.click(dialog.getByRole('button', { name: 'Approve' }));
      await waitFor(() => expect(dialog.queryByText(pending.staff_name)).toBeNull());
      expect(rpc.mock.calls).toEqual([['support_access_approve_v1', { p_request_id: pending.id }]]);
    },
  );

  it('shows the requester separately and confirms the exact represented member in Arabic', async () => {
    const { user, dialog, read, rpc } = await openRequest({ ...pending, on_behalf_of_user_id: member }, 'ar');
    expect(dialog.getByText('مقدّم الطلب').parentElement).toHaveTextContent(pending.staff_name);
    expect(dialog.getByText('العضو الممثَّل').parentElement).toHaveTextContent(member);
    expect(dialog.getByText(member).tagName).toBe('BDI');
    rpc.mockResolvedValueOnce({ data: { ok: true } });
    read.mockResolvedValue([]);
    await user.click(dialog.getByRole('button', { name: 'موافقة' }));
    await waitFor(() => expect(dialog.queryByText(member)).toBeNull());
    expect(rpc.mock.calls).toEqual([
      ['support_access_approve_v1', { p_request_id: pending.id, p_on_behalf_of_user_id: member }],
    ]);
  });

  it.each([false, true])('blocks malformed identity before acting (mine = %s)', async (mine) => {
    const { dialog, rpc } = await openRequest({
      ...pending,
      mine,
      status: mine ? 'approved' : 'pending',
      on_behalf_of_user_id: mine ? '' : 'bad-id',
    });
    expect(dialog.getByRole('alert')).toHaveTextContent('Cannot verify the represented member');
    expect(dialog.queryByRole('button', { name: /Approve|Open as support/ })).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([false, true])('reports a denial and refreshes without retrying (mine = %s)', async (mine) => {
    const { user, dialog, read, rpc } = await openRequest({
      ...pending,
      mine,
      status: mine ? 'approved' : 'pending',
      on_behalf_of_user_id: member,
    });
    rpc.mockResolvedValueOnce({ data: { ok: false, message: 'support_identity_mismatch' } });
    read.mockResolvedValue([]);
    await user.click(dialog.getByRole('button', { name: mine ? 'Open as support' : 'Approve' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('Could not confirm support access');
    await waitFor(() => expect(dialog.queryByText(member)).toBeNull());
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(go).not.toHaveBeenCalled();
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it.each([
    { mine: false, method: 'support_access_approve_v1', message: 'support_access_request_not_pending' },
    {
      mine: true,
      method: 'support_access_start_approved_v1',
      message: 'support_access_request_not_approved',
    },
  ])('refreshes after a PostgREST 403 on replay of $method', async ({ mine, method, message }) => {
    const { user, dialog, read } = await openRequest({
      ...pending,
      mine,
      status: mine ? 'approved' : 'pending',
      on_behalf_of_user_id: member,
    });
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ ok: false, code: '42501', message, details: null, hint: null }, { status: 403 }),
    );
    const client = createClient('https://support.example.test', crypto.randomUUID(), {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch },
    });
    vi.spyOn(supabase, 'getSupabaseClient').mockReturnValue(client);
    read.mockResolvedValue([]);
    await user.click(dialog.getByRole('button', { name: mine ? 'Open as support' : 'Approve' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('Could not confirm support access');
    await waitFor(() => expect(dialog.queryByText(member)).toBeNull());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      `https://support.example.test/rest/v1/rpc/${method}`,
      expect.objectContaining({ method: 'POST' }),
    );
    expect(dialog.getByRole('alert')).not.toHaveTextContent(message);
    expect(refreshSession).not.toHaveBeenCalled();
    expect(go).not.toHaveBeenCalled();
  });

  it('shows the member before starting the exact approved request', async () => {
    const { user, dialog, rpc } = await openRequest({
      ...pending,
      mine: true,
      status: 'approved',
      on_behalf_of_user_id: member,
    });
    expect(dialog.getByText('Represented member').parentElement).toHaveTextContent(member);
    rpc.mockResolvedValueOnce({
      data: { ok: true, request_id: pending.id, session: { id: 'visit', on_behalf_of_user_id: member } },
    });
    await user.click(dialog.getByRole('button', { name: 'Open as support' }));
    await waitFor(() => expect(go).toHaveBeenCalledWith('/'));
    expect(rpc).toHaveBeenNthCalledWith(1, 'support_access_start_approved_v1', { p_request_id: pending.id });
    expect(refreshSession).toHaveBeenCalled();
  });

  it('keeps the dialog open if a successful start drops the represented member', async () => {
    const { user, dialog, read, rpc } = await openRequest({
      ...pending,
      mine: true,
      status: 'approved',
      on_behalf_of_user_id: member,
    });
    rpc.mockResolvedValueOnce({
      data: { ok: true, request_id: pending.id, session: { id: 'visit', on_behalf_of_user_id: null } },
    });
    await user.click(dialog.getByRole('button', { name: 'Open as support' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('Could not confirm support access');
    expect(read).toHaveBeenCalledTimes(2);
    expect(rpc.mock.calls).toEqual([['support_access_start_approved_v1', { p_request_id: pending.id }]]);
    expect(refreshSession).not.toHaveBeenCalled();
    expect(go).not.toHaveBeenCalled();
  });

  it('requests a visit that may make changes only when asked', async () => {
    const start = vi.spyOn(tenants, 'support_access_request_v1');
    renderWithProviders(<TenantsModule />, { identity: staff });
    const { user, panel } = await openTenant('Najd Couriers');
    await user.click(within(panel).getByRole('button', { name: 'Open as support' }));
    const form = await screen.findByTestId('tenant-form-support_access');
    await user.click(within(form).getByLabelText('Allow changes'));
    await user.type(within(form).getByLabelText('Reason'), 'Fix a mapping');
    await user.type(within(form).getByLabelText('Ticket reference'), 'T-123');
    await user.click(within(form).getByRole('button', { name: 'Request access' }));
    await waitFor(() => expect(start.mock.calls[0]?.[0]).toMatchObject({ allow_changes: true }));
  });

  it('keeps calling until the erasure is finished', async () => {
    await tenants.tenant_lifecycle_change_v1({
      organization_id: 'org_seed_paused',
      action: 'close',
      reason: 'x',
    });
    const step = {
      ok: true,
      organization_id: 'org_seed_paused',
      action: 'erase' as const,
      closure_scheduled_for: null,
    };
    const files = [{ bucket: 'labels', name: 'a.pdf' }];
    const deleted = vi.spyOn(tenants, 'deleteTenantFiles').mockResolvedValue();
    const change = vi
      .spyOn(tenants, 'tenant_lifecycle_change_v1')
      .mockResolvedValueOnce({ ...step, lifecycle_status: 'closed', done: false, files })
      .mockResolvedValueOnce({ ...step, lifecycle_status: 'closed', done: false })
      .mockResolvedValueOnce({ ...step, lifecycle_status: 'erased', done: true });
    renderWithProviders(<TenantsModule />, { identity: staff });
    const { user, panel } = await openTenant('Najd Couriers');
    await user.click(within(panel).getByRole('button', { name: 'Erase personal data' }));
    const form = await screen.findByTestId('tenant-form-erase');
    await user.type(within(form).getByLabelText('Reason'), 'Requested');
    await user.type(within(form).getByLabelText('Type Najd Couriers to confirm'), 'Najd Couriers');
    await user.click(within(form).getByRole('button', { name: 'Erase personal data' }));
    await waitFor(() => expect(screen.queryByTestId('tenant-form-erase')).toBeNull());
    expect(change).toHaveBeenCalledTimes(3);
    expect(deleted.mock.calls).toEqual([[files]]);
  });

  it('deletes the listed files of a tenant, and stops when the server refuses', async () => {
    const remove = vi.fn(async (names: string[]): Promise<{ data: unknown[]; error: null }> => ({
      data: names,
      error: null,
    }));
    const from = vi.fn((_bucket: string) => ({ remove }));
    vi.spyOn(supabase, 'getSupabaseClient').mockReturnValue({ storage: { from } } as never);
    const files = [
      { bucket: 'labels', name: 'a.pdf' },
      { bucket: 'fieldops-evidence', name: 'b.jpg' },
      { bucket: 'labels', name: 'c.pdf' },
    ];
    await tenants.deleteTenantFiles(files);
    expect(from.mock.calls).toEqual([['labels'], ['fieldops-evidence']]);
    expect(remove.mock.calls).toEqual([[['a.pdf', 'c.pdf']], [['b.jpg']]]);
    remove.mockResolvedValue({ data: [], error: null });
    await expect(tenants.deleteTenantFiles(files)).rejects.toThrow('No file was deleted from labels');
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
