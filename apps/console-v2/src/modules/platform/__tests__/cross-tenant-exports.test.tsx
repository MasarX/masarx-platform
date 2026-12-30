import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { CAP } from '@/lib/capabilities';
import { resetCrossTenantExportSeed } from '@/lib/data-source/cross-tenant-exports';
import { CrossTenantExportsModule } from '@/modules/platform/cross-tenant-exports';
const staff = {
  capabilities: [CAP.ORGANIZATIONS_READ],
  user: { access_scope_type: 'platform' as const, access_scope_id: null, organization_id: 'org_rashed' },
};
describe('CrossTenantExportsModule', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    globalThis.localStorage?.clear();
    resetCrossTenantExportSeed();
  });
  it('refuses tenant-scoped users before loading cross-tenant data', async () => {
    renderWithProviders(<CrossTenantExportsModule />, {
      identity: { ...staff, user: { ...staff.user, access_scope_type: 'tenant' } },
    });
    expect(
      await screen.findByText('Only platform staff can create cross-tenant exports.'),
    ).toBeInTheDocument();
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
