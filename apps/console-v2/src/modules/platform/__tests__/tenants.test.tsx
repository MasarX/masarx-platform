// tenants.test.tsx: platform staff list, act on and open tenants; everyone else is refused.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { CAP } from '@/lib/capabilities';
import { seed } from '@/lib/data-source';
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

  it('uses the configured failed-work limit inclusively in the seed directory', async () => {
    const policy = seed.settings_versions.find(
      (row: { category: string }) => row.category === 'tenant_health_score_policy',
    ).value;
    const failures = policy.dimensions.failed_work;
    const original = failures.count_limit;
    expect(original).toBe(5);
    try {
      for (const countLimit of [12, 11]) {
        failures.count_limit = countLimit;
        tenants.resetTenantSeed();
        const { tenants: rows } = await tenants.ui_platform_tenants_v1();
        const row = rows.find((tenant) => tenant.failed_webhooks_7d + tenant.failed_runs_7d === 11)!;
        expect(row.health).toBe(countLimit === 12 ? 'good' : 'attention');
        expect(row.health_reason_codes?.includes('failed_work_high')).toBe(countLimit === 11);
      }
    } finally {
      failures.count_limit = original;
      tenants.resetTenantSeed();
    }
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

  it.each([
    ['en', 'Health details', 'Show dimensions', 'Access'],
    ['ar', 'تفاصيل السلامة', 'عرض الأبعاد', 'الوصول'],
  ] as const)('reveals configured dimensions and codes in %s', async (locale, heading, toggle, access) => {
    renderWithProviders(<TenantsModule />, { locale, identity: staff });
    const { user, panel } = await openTenant('Najd Couriers');
    expect(within(panel).getByText(heading)).toBeInTheDocument();
    await user.click(within(panel).getByText(toggle));
    expect(within(panel).getByText(access)).toBeVisible();
    expect(within(panel).getByText('tenant_access_blocked', { selector: 'bdi' })).toBeVisible();
    if (locale === 'ar') {
      expect(
        findUntranslated(panel, [
          'Contract under review',
          'Demo Operator',
          'Demo Admin',
          'admin@example.test',
        ]),
      ).toEqual([]);
    }
  });

  it.each([
    ['en', 'Blocked', 'Health details', 'Show dimensions'],
    ['ar', 'متوقّفة', 'تفاصيل السلامة', 'عرض الأبعاد'],
  ] as const)(
    'preserves status without score details on older %s responses',
    async (locale, status, title, toggle) => {
      const detail = await tenants.ui_platform_tenant_detail_v1('org_seed_paused');
      const row = detail.tenant;
      delete row.health_score;
      delete row.health_dimensions;
      delete row.health_reason_codes;
      delete row.health_policy_scope;
      const response = {
        has_more: false,
        next_cursor: null,
        generated_at: row.created_at,
        tenants: [row],
      };
      vi.spyOn(tenants, 'ui_platform_tenants_v1').mockResolvedValue(response);
      vi.spyOn(tenants, 'ui_platform_tenant_detail_v1').mockResolvedValue(detail);
      renderWithProviders(<TenantsModule />, { locale, identity: staff });
      expect(await screen.findByText(status)).toBeVisible();
      const { panel } = await openTenant(row.name);
      expect(within(panel).getByText(status)).toBeVisible();
      expect(within(panel).queryByText(title)).toBeNull();
      expect(within(panel).queryByText(toggle)).toBeNull();
      expect(document.body).not.toHaveTextContent(/undefined|NaN/);
    },
  );

  it.each([
    ['en', false, 'Show dimensions', 'Failed work', 'Shipment volume', 130],
    ['ar', true, 'عرض الأبعاد', 'الأعمال الفاشلة', 'حجم الشحنات', 110],
  ] as const)(
    'shows the share of enabled weight in %s',
    async (locale, disableVolume, toggle, label, volume, total) => {
      const detail = await tenants.ui_platform_tenant_detail_v1('org_seed_paused');
      const row = detail.tenant;
      row.health_policy_scope = 'tenant';
      row.health_dimensions = row
        .health_dimensions!.filter(({ key }) => !disableVolume || key !== 'volume')
        .map((dimension) => (dimension.key === 'failed_work' ? { ...dimension, weight: 40 } : dimension));
      vi.spyOn(tenants, 'ui_platform_tenant_detail_v1').mockResolvedValue(detail);
      renderWithProviders(<TenantsModule />, { locale, identity: staff });
      const { user, panel } = await openTenant(row.name);
      expect(document.documentElement.dir).toBe(locale === 'ar' ? 'rtl' : 'ltr');
      await user.click(within(panel).getByText(toggle));
      const share = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 }).format(
        40 / total,
      );
      expect(within(panel).getByText(label).closest('li')).toHaveTextContent(share);
      expect(Boolean(within(panel).queryByText(volume))).toBe(!disableVolume);
    },
  );

  it.each([
    ['en', 'Next page', 'Needs attention', 'Tenant override', 'Show dimensions', 'Access'],
    ['ar', 'الصفحة التالية', 'تحتاج إلى انتباه', 'تجاوز المستأجر', 'عرض الأبعاد', 'الوصول'],
  ] as const)(
    'opens the configured tenant on page two in %s',
    async (locale, next, status, scope, toggle, access) => {
      const first = (await tenants.ui_platform_tenants_v1()).tenants.find(
        (tenant) => tenant.is_own_organization,
      )!;
      first.name = 'First tenant';
      const detail = await tenants.ui_platform_tenant_detail_v1('org_seed_paused');
      const row = detail.tenant;
      row.shipments_30d = row.shipments_prev_30d;
      row.health_policy_scope = 'tenant';
      row.health = 'attention';
      row.health_score = 54;
      row.health_reason_codes = ['custom_closed'];
      row.health_dimensions = row.health_dimensions!.map((dimension) => {
        if (dimension.key === 'access') return { ...dimension, reason_code: 'custom_closed' };
        if (dimension.key === 'failed_work') return { ...dimension, weight: 40 };
        return { ...dimension, triggered: false, score: 100 };
      });
      const cursor = {
        sort_key: 'name',
        sort_direction: 'asc',
        sort_value: first.name,
        id: first.id,
      } as const;
      const page = {
        generated_at: first.created_at,
        tenants: [first],
        counts: { total: 2, active: 1, stopped: 1, attention: 1 },
        has_more: true,
        next_cursor: cursor,
      };
      const last = { ...page, tenants: [row], counts: null, has_more: false, next_cursor: null };
      const list = vi
        .spyOn(tenants, 'ui_platform_tenants_v1')
        .mockResolvedValueOnce(page)
        .mockResolvedValue(last);
      const read = vi.spyOn(tenants, 'ui_platform_tenant_detail_v1').mockResolvedValue(detail);
      renderWithProviders(<TenantsModule />, { locale, identity: staff });
      expect(await screen.findByText(first.name)).toBeVisible();
      expect(screen.queryByText(row.name)).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: next }));
      const score = `${status} · ${new Intl.NumberFormat(locale).format(54)}`;
      expect(await screen.findByText(score)).toBeVisible();
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor }));
      const { user, panel } = await openTenant(row.name);
      expect(read).toHaveBeenCalledWith(row.id);
      expect(document.documentElement.dir).toBe(locale === 'ar' ? 'rtl' : 'ltr');
      const summary = within(panel).getByRole('status');
      expect(summary).toHaveTextContent(score);
      expect(summary).toHaveTextContent(scope);
      await user.click(within(panel).getByText(toggle));
      const reason = within(panel).getByText('custom_closed', { selector: 'bdi' });
      expect(reason).toBeVisible();
      expect(reason.closest('li')).toHaveTextContent(access);
      const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 });
      expect(reason.closest('li')).toHaveTextContent(percent.format(60 / 130));
      expect(reason.closest('ul')?.children).toHaveLength(4);
      expect(within(panel).queryByText('shipment_volume_drop')).toBeNull();
      expect(within(panel).queryByText('tenant_access_blocked')).toBeNull();
    },
  );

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
