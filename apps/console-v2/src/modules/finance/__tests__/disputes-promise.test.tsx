// Disputes show the time left against the tenant's promise, never an age in hundreds of days.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import { DisputesModule } from '../disputes';

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn(), useRouter: () => undefined }));

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const dispute = (id: string, status: string, hours: number) => ({
  id,
  dispute_id: id,
  contract_id: 'mctr_1',
  category: 'execution',
  status,
  created_at: ago(hours),
  metadata: { shipment_ref: `SHP-${id}`, amount_sar: 150 },
  opened_by_label: `Filer ${id}`,
  escalation_count: 0,
  is_escalated: false,
});
const rows = [
  dispute('d_new', 'submitted', 12),
  dispute('d_late', 'under_review', 80),
  dispute('d_old', 'submitted', 24 * 240),
  dispute('d_done', 'resolved', 24 * 300),
];
const realList = api.ui_list_resource_v1;
const realComplete = api.ui_list_resource_complete;
const mine = (resource: string) => resource === 'marketplace_disputes' || resource === 'dispute_directory';
const page = { rows, total: rows.length, page: 0, page_size: rows.length } as never;

beforeEach(() => {
  vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (r, o) => (mine(r) ? page : realList(r, o)));
  vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(async (r, o) =>
    mine(r) ? page : realComplete(r, o),
  );
  vi.spyOn(api, 'resolveSettings').mockResolvedValue({
    category: 'dispute_resolution_policy',
    value: { sla_hours: 72 },
    resolved_from: 'tenant',
    ladder_path: [],
    settings_resolution_id: 'srlv_test',
    override_of: null,
  } as never);
});
afterEach(() => vi.restoreAllMocks());

const render = (locale: 'en' | 'ar' = 'en') =>
  renderWithProviders(<DisputesModule />, { locale, capabilities: ['disputes.read', 'disputes.write'] });
const rowOf = async (id: string) => (await screen.findByText(id)).closest('tr') as HTMLElement;

describe('Dispute promise', () => {
  it('shows time left, time late, and nothing once closed', async () => {
    render();
    expect(within(await rowOf('d_new')).getByText('59h left')).toBeInTheDocument();
    expect(within(await rowOf('d_late')).getByText('8h late')).toBeInTheDocument();
    expect(within(await rowOf('d_old')).getByText('Over 30 days late')).toBeInTheDocument();
    expect(within(await rowOf('d_done')).queryByText(/left|late/)).not.toBeInTheDocument();
    expect(within(await rowOf('d_new')).getByText('Filer d_new')).toBeInTheDocument();
  });

  it('filters by tab', async () => {
    const user = userEvent.setup();
    render();
    await rowOf('d_new');
    await user.click(screen.getByRole('tab', { name: 'Late 2' }));
    expect(screen.queryByText('d_new')).not.toBeInTheDocument();
    expect(screen.getByText('d_old')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Closed 1' }));
    expect(screen.getByText('d_done')).toBeInTheDocument();
    expect(screen.queryByText('d_old')).not.toBeInTheDocument();
  });

  it('says in the drawer that the promise passed', async () => {
    const user = userEvent.setup();
    render();
    await user.click(await screen.findByText('d_late'));
    expect(await screen.findByText('The 72-hour promise passed 8h ago')).toBeInTheDocument();
  });

  it('reads in Arabic', async () => {
    render('ar');
    const row = await rowOf('d_old');
    expect(row.textContent).toMatch(/[\u0600-\u06FF]/);
    expect(row.textContent).not.toMatch(/late|execution|submitted|financeUi/i);
  });
});
