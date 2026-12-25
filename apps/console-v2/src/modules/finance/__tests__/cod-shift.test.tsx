// cod-shift.test.tsx: COD rows are grouped by driver and collection day, with the waiting time next to the driver.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as api from '@/lib/api';
import ar from '@/lib/seed-raw/i18n/areas/ar/finance-screens';
import shellAr from '@/lib/seed-raw/i18n/areas/ar/shell';
import { CodModule } from '../cod';
import { ownViewKey } from '@/test/helpers/saved-view';

const realCompleteList = api.ui_list_resource_complete;
const HOUR = 3_600_000;

function entry(id: string, status: string, driver: string, hoursAgo: number, remitted = 0) {
  return {
    id,
    organization_id: 'org_rashed',
    subject_id: `shipment_${id}`,
    currency: 'SAR',
    collected_at: status === 'pending' ? undefined : new Date(Date.now() - hoursAgo * HOUR).toISOString(),
    created_at: new Date(Date.now() - hoursAgo * HOUR).toISOString(),
    metadata: {
      tracking: `TRK-${id}`,
      expected: 240,
      collected: status === 'pending' ? 0 : 240,
      remitted,
      status,
      driver,
      branch_id: 'branch_riyadh',
      driver_user_id: 'driver_user_1',
      settlement_context_ready: true,
    },
  };
}

beforeEach(() => {
  localStorage.removeItem(ownViewKey('cod'));
  const rows = [
    entry('WAIT', 'collected', 'Driver One', 2),
    entry('PAID', 'remitted', 'Driver One', 2, 240),
    entry('PENDING', 'pending', 'Driver One', 24 * 243),
    entry('OTHER', 'collected', 'Driver Two', 2),
  ];
  vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
    if (resource === 'cod_entries') return { rows, total: rows.length };
    if (resource === 'settlement_batches' || resource === 'workflow_run_directory')
      return { rows: [], total: 0 };
    return realCompleteList(resource, opts);
  });
  vi.spyOn(api, 'compute_cod_payment_collection_summary_v1').mockResolvedValue({
    scope: { organization_id: 'org_rashed' },
    expected: 960,
    collected: 720,
    remitted: 240,
    variance: -240,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function renderCod(capabilities: string[], locale?: 'ar') {
  renderWithProviders(<CodModule />, {
    locale,
    capabilities,
    identity: { capabilities, user: { organization_id: 'org_rashed' } },
  });
}

// The list opens grouped by shift, and the toolbar says so.
async function openedByShift(labels: { menu: string; option: string }) {
  const user = userEvent.setup();
  await screen.findByText('TRK-WAIT');
  expect(
    screen.getByRole('button', { name: new RegExp(`${labels.menu}.*${labels.option}`) }),
  ).toBeInTheDocument();
  return user;
}
const EN = { menu: 'Group', option: 'Shift' };

const groups = () => [...document.querySelectorAll<HTMLElement>('.dt-group-row')];

describe('COD list by shift', () => {
  it('groups rows by driver and day and shows the waiting time after the driver', async () => {
    renderCod(['cod.read', 'finance.read', 'finance.write']);
    await openedByShift(EN);
    expect(groups()).toHaveLength(3);
    expect(groups()[0]).toHaveTextContent(/Driver One · /);
    expect(groups()[1]).toHaveTextContent('Driver One · Not collected yet');
    const headers = screen.getAllByRole('columnheader').map((cell) => cell.textContent);
    expect(headers.indexOf('Waiting')).toBe(headers.indexOf('Driver') + 1);
    const row = (id: string) => screen.getByText(`TRK-${id}`).closest('tr') as HTMLElement;
    expect(within(row('WAIT')).getByText('2h')).toBeInTheDocument();
    expect(within(row('PAID')).queryByText('2h')).not.toBeInTheDocument();
    expect(within(row('PENDING')).getByText('243d')).toBeInTheDocument();
  });

  it('opens the existing cash count for the whole shift, and only for finance writers', async () => {
    renderCod(['cod.read', 'finance.read', 'finance.write']);
    const user = await openedByShift(EN);
    await user.click(within(groups()[2]!).getByTitle('Group actions'));
    await user.click(await screen.findByRole('option', { name: /Record cashier counts/ }));
    expect(await screen.findByRole('dialog', { name: 'Bulk cashier count' })).toBeInTheDocument();
  });

  it('hides shift actions without finance.write', async () => {
    renderCod(['cod.read', 'finance.read']);
    await openedByShift(EN);
    expect(groups()).toHaveLength(3);
    expect(screen.queryByTitle('Group actions')).not.toBeInTheDocument();
  });

  it('shows the waiting column and shift names in Arabic', async () => {
    renderCod(['all'], 'ar');
    await openedByShift({ menu: shellAr.shell.table.group, option: ar.financeUi.cod.shift });
    expect(screen.getByRole('columnheader', { name: ar.financeUi.cod.waiting })).toBeInTheDocument();
    expect(groups()[1]).toHaveTextContent(ar.financeUi.cod.notCollected);
    expect(findUntranslated(document.querySelector('.dt__table thead') as Element)).toEqual([]);
  });
});
