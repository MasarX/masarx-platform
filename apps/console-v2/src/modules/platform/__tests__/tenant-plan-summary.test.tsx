import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CAP } from '@/lib/capabilities';
import * as tenants from '@/lib/data-source/tenants';
import { renderWithProviders } from '@/test/render';
import { TenantsModule } from '../tenants';

vi.mock('@/lib/useConsoleNavigator', () => ({ useConsoleNavigator: () => vi.fn() }));

const staff = {
  user: { access_scope_type: 'platform' as const, access_scope_id: null },
  capabilities: [CAP.ORGANIZATIONS_READ, CAP.SAAS_PLANS_READ],
};

afterEach(() => {
  vi.restoreAllMocks();
  tenants.resetTenantSeed();
  localStorage.clear();
});

describe('Tenant directory plans', () => {
  it.each([
    ['en', 'ltr', 'Launch', 'Trial · Limits monitored', 'No plan'],
    ['ar', 'rtl', 'الانطلاق', 'تجريبية · الحدود قيد المراقبة', 'بلا باقة'],
  ] as const)(
    'shows the same plan and policy on the row and in the drawer (%s)',
    async (locale, dir, name, policy, none) => {
      const read = vi.spyOn(tenants, 'ui_platform_tenant_detail_v1');
      renderWithProviders(<TenantsModule />, { locale, identity: staff });
      const row = await screen.findByRole('row', { name: /Swift Express KSA/ });
      expect(document.documentElement.dir).toBe(dir);
      expect(within(row).getByText(name).tagName).toBe('BDI');
      expect(within(row).getByText(policy)).toBeInTheDocument();
      expect(screen.getByRole('row', { name: /Rashed Logistics/ })).toHaveTextContent(none);
      expect(read).not.toHaveBeenCalled();
      await userEvent.click(within(row).getByText('Swift Express KSA'));
      const panel = within(await screen.findByTestId('tenant-panel'));
      expect(panel.getByText(name).tagName).toBe('BDI');
      expect(panel.getByText(policy)).toBeInTheDocument();
      expect(read).toHaveBeenCalledTimes(1);
    },
  );

  it('hides a previously available plan from directory-only staff in both views', async () => {
    renderWithProviders(<TenantsModule />, {
      identity: { ...staff, capabilities: [CAP.ORGANIZATIONS_READ] },
    });
    await userEvent.click(await screen.findByText('Swift Express KSA'));
    expect(await screen.findByTestId('tenant-panel')).toBeInTheDocument();
    expect(screen.queryByText(/Launch|Limits monitored|No plan/)).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Plan' })).toBeNull();
  });

  it('refuses the directory during a support visit even with both staff capabilities', async () => {
    const read = vi.spyOn(tenants, 'ui_platform_tenants_v1');
    renderWithProviders(<TenantsModule />, {
      identity: {
        ...staff,
        supportSession: {
          id: 'visit',
          organization_id: 'org_swift',
          organization_name: 'Swift Express KSA',
          expires_at: '2030-01-01T00:00:00Z',
          allow_changes: false,
        },
      },
    });
    expect(await screen.findByText('Only platform staff can manage tenants.')).toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
    expect(screen.queryByText(/Launch|Limits monitored|No plan/)).toBeNull();
  });

  it('does not claim there is no plan when the server omits the field', async () => {
    const page = await tenants.ui_platform_tenants_v1();
    for (const row of page.tenants) delete row.plan_summary;
    vi.spyOn(tenants, 'ui_platform_tenants_v1').mockResolvedValue(page);
    renderWithProviders(<TenantsModule />, { identity: staff });
    expect(await screen.findByText('Swift Express KSA')).toBeInTheDocument();
    expect(screen.queryByText('No plan')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Plan' })).toBeNull();
  });

  it('keeps missing plan metadata and unrecognized policy values neutral', async () => {
    const page = await tenants.ui_platform_tenants_v1();
    const row = page.tenants.find((item) => item.plan_summary);
    if (!row?.plan_summary) throw new Error('Expected a subscription');
    row.plan_summary = { plan_name_en: null, plan_name_ar: null, status: 'past_due', entitlement_mode: null };
    vi.spyOn(tenants, 'ui_platform_tenants_v1').mockResolvedValue(page);
    renderWithProviders(<TenantsModule />, { identity: staff });
    const result = await screen.findByRole('row', { name: /Swift Express KSA/ });
    expect(within(result).getByText('Not available').tagName).toBe('BDI');
    expect(result).toHaveTextContent('Payment due · Not available');
  });
});
