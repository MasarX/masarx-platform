import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { CAP } from '@/lib/capabilities';
import { IdentityProvider, type IdentityProviderMockValue } from '@/lib/identity';
import * as exportsApi from '@/lib/data-source/cross-tenant-exports';
import * as tenantsApi from '@/lib/data-source/tenants';
import { canAccessNavItem, loadNavigation } from '@/shell/navigation';
import { CrossTenantExportsModule } from '@/modules/platform/cross-tenant-exports';
const staff = {
  capabilities: [CAP.ORGANIZATIONS_READ, CAP.PLATFORM_EXPORTS_CREATE],
  user: { access_scope_type: 'platform' as const, access_scope_id: null, organization_id: 'org_rashed' },
};
const supportSession = {
  id: 'visit',
  organization_id: 'org_rashed',
  organization_name: 'Test',
  expires_at: '2099-01-01T00:00:00Z',
  allow_changes: true,
};
describe('CrossTenantExportsModule', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    globalThis.localStorage?.clear();
    exportsApi.resetCrossTenantExportSeed();
  });
  it('refuses tenant-scoped users before loading cross-tenant data', async () => {
    renderWithProviders(<CrossTenantExportsModule />, {
      identity: { ...staff, user: { ...staff.user, access_scope_type: 'tenant' } },
    });
    expect(
      await screen.findByText('Only platform staff can create cross-tenant exports.'),
    ).toBeInTheDocument();
  });
  it.each([
    ['directory-only staff', { capabilities: [CAP.ORGANIZATIONS_READ] }],
    ['staff without directory access', { capabilities: [CAP.PLATFORM_EXPORTS_CREATE] }],
    ['an active support visit', { supportSession }],
  ] as const)('blocks %s before loading the directory or jobs', async (_, overrides) => {
    const jobs = vi.spyOn(exportsApi, 'listCrossTenantExportJobs');
    const tenants = vi.spyOn(tenantsApi, 'ui_platform_tenants_v1');
    const identity = { ...staff, ...overrides };
    renderWithProviders(<CrossTenantExportsModule />, {
      identity: { ...identity, capabilities: [...identity.capabilities] },
    });
    expect(await screen.findByText('You cannot view this here')).toBeInTheDocument();
    expect(screen.queryByTestId('cross-tenant-export-form')).not.toBeInTheDocument();
    expect(jobs).not.toHaveBeenCalled();
    expect(tenants).not.toHaveBeenCalled();
  });
  it('requires export permission and platform scope outside support visits in navigation', () => {
    const item = loadNavigation()
      .groups.flatMap((group) => group.items)
      .find((entry) => entry.routePath === '/platform/exports');
    expect(item?.capability).toBe(CAP.PLATFORM_EXPORTS_CREATE);
    const identity = { isPlatformUser: () => true, supportSession: null, hasCapability: () => true };
    expect(canAccessNavItem(item!, identity)).toBe(true);
    expect(
      canAccessNavItem(item!, { ...identity, hasCapability: (cap) => cap === CAP.ORGANIZATIONS_READ }),
    ).toBe(false);
    expect(canAccessNavItem(item!, { ...identity, isPlatformUser: () => false })).toBe(false);
    expect(canAccessNavItem(item!, { ...identity, supportSession })).toBe(false);
  });
  it.each([
    ['entering support', { supportSession }],
    ['losing export access', { capabilities: [CAP.ORGANIZATIONS_READ] }],
  ] as const)('isolates staff caches and clears jobs on %s', async (_, change) => {
    const page = (id: string, extra: IdentityProviderMockValue = {}) => (
      <IdentityProvider mockValue={{ ...staff, user: { ...staff.user, id }, ...extra }}>
        <CrossTenantExportsModule />
      </IdentityProvider>
    );
    const { rerender, queryClient } = renderWithProviders(page('staff-a'));
    const cached = () =>
      queryClient
        .getQueriesData({ queryKey: ['platform', 'cross-tenant-exports'] })
        .filter(([, data]) => data !== undefined);
    await screen.findByTestId('cross-tenant-export-form');
    const first = cached()[0]?.[0];
    expect(first).toContain('staff-a');
    rerender(page('staff-b'));
    await waitFor(() => expect(cached().map(([key]) => key)).toEqual([expect.arrayContaining(['staff-b'])]));
    rerender(page('staff-b', 'capabilities' in change ? { capabilities: [...change.capabilities] } : change));
    await waitFor(() => expect(cached()).toEqual([]));
    expect(screen.queryByTestId('cross-tenant-export-form')).not.toBeInTheDocument();
  });
  it('requires selected tenants, datasets, ticket and reason, then queues and cancels a job', async () => {
    const user = userEvent.setup();
    renderWithProviders(<CrossTenantExportsModule />, { identity: staff });
    const form = await screen.findByTestId('cross-tenant-export-form');
    await user.click(await within(form).findByLabelText('Najd Couriers'));
    await user.click(within(form).getByLabelText('Users'));
    await user.type(within(form).getByLabelText('Ticket or case reference'), 'T-42');
    await user.type(within(form).getByLabelText('Reason'), 'Incident review');
    await user.click(within(form).getByRole('button', { name: 'Queue export' }));
    const job = await screen.findByTestId(/export-job-export_seed_/);
    expect(within(job).getByText('T-42')).toBeInTheDocument();
    expect(within(job).getByText('Queued')).toBeInTheDocument();
    await user.click(within(job).getByRole('button', { name: 'Cancel job' }));
    await waitFor(() => expect(within(job).getByText('Cancelled')).toBeInTheDocument());
  });
  it('renders the workflow in Arabic without leaking English copy', async () => {
    renderWithProviders(<CrossTenantExportsModule />, { locale: 'ar', identity: staff });
    const page = await screen.findByTestId('cross-tenant-exports-page');
    expect(within(page).getByText('تصدير متعدد المستأجرين')).toBeInTheDocument();
    expect(findUntranslated(page, ['CSV', 'Ticket or case reference', 'Queue export'])).toEqual([]);
  });
});
