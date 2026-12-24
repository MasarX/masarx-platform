// The match table: line states, matching from a line, unmatching from a line, and who may do either.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import { BankReconModule } from '../bank-recon';

const realList = api.ui_list_resource_v1;
const realComplete = api.ui_list_resource_complete;
const AT = '2026-04-25T11:30:00Z';

const account = (id: string, name: string, organization_id = 'org_rashed') => ({
  id,
  organization_id,
  key: id,
  name,
  bank_name: 'NCB',
  currency: 'SAR',
  iban_last4: '8421',
  is_active: true,
});
const line = (id: string, amount: number, extra: Record<string, unknown> = {}) => ({
  id,
  organization_id: 'org_rashed',
  event_type: 'bank_statement',
  account_type: 'bank_account',
  account_id: 'ba_ncb_ruh',
  direction: 'in',
  amount,
  currency: 'SAR',
  occurred_at: AT,
  attached: false,
  ...extra,
});
const batch = (id: string, amount: number) => ({
  id,
  organization_id: 'org_rashed',
  kind: 'cod',
  scope_type: 'driver_shift',
  expected_amount: amount,
  collected_amount: amount,
  currency: 'SAR',
  status: 'open',
});

let accounts = [account('ba_ncb_ruh', 'NCB Riyadh Operations'), account('ba_stc_pay', 'STC Pay Clearing')];
const lines = [
  line('fe_one', 4820, { description: 'Riyadh cash deposit' }),
  line('fe_two', 900, { description: 'Counter deposit' }),
  line('fe_none', 77, { description: 'Bank fee', direction: 'out' }),
  line('fe_done', 2110, { description: 'Jeddah cash deposit', attached: true }),
];
const batches = [batch('sb_1', 4820), batch('sb_2', 900), batch('sb_3', 900)];
const matches = [
  {
    id: 'brm_1',
    organization_id: 'org_rashed',
    bank_statement_event_id: 'fe_done',
    resource_type: 'settlement_batch',
    resource_id: 'sb_9',
    matched_amount: 2110,
    currency: 'SAR',
    status: 'matched',
  },
];

function rowsFor(resource: string): unknown[] | null {
  switch (resource) {
    case 'bank_accounts':
      return accounts;
    case 'finance_events_bank_statement':
      return lines;
    case 'bank_recon_matches':
      return matches;
    case 'settlement_batch_summary':
      return batches;
    case 'billing_invoice_directory':
      return [];
    default:
      return null;
  }
}
const page = (rows: unknown[]) => ({ rows, total: rows.length, page: 0, page_size: rows.length }) as never;

beforeEach(() => {
  accounts = [account('ba_ncb_ruh', 'NCB Riyadh Operations'), account('ba_stc_pay', 'STC Pay Clearing')];
  vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
    const rows = rowsFor(resource);
    return rows ? page(rows) : realList(resource, opts);
  });
  vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
    const rows = rowsFor(resource);
    return rows ? page(rows) : realComplete(resource, opts);
  });
});
afterEach(() => vi.restoreAllMocks());

function open(capabilities = ['finance.read', 'finance.write'], locale: 'en' | 'ar' = 'en') {
  renderWithProviders(<BankReconModule />, { capabilities, locale });
  return userEvent.setup();
}
const rowOf = async (text: string) =>
  (await screen.findByRole('cell', { name: text })).closest('tr') as HTMLElement;

describe('Bank reconciliation match table', () => {
  it('shows open lines by default with what each one can match', async () => {
    const user = open();
    expect(within(await rowOf('Riyadh cash deposit')).getByText('1 possible record')).toBeInTheDocument();
    expect(within(await rowOf('Counter deposit')).getByText('2 possible records')).toBeInTheDocument();
    const fee = await rowOf('Bank fee');
    expect(within(fee).getByText(/-.*77/)).toBeInTheDocument();
    expect(screen.queryByRole('cell', { name: 'Jeddah cash deposit' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /^Matched/ }));
    expect(within(await rowOf('Jeddah cash deposit')).getByText(/sb_9/)).toBeInTheDocument();
  });

  it('switches the table to the selected account', async () => {
    const user = open();
    await rowOf('Riyadh cash deposit');
    const other = within(screen.getByRole('group', { name: 'Bank accounts' })).getByRole('button', {
      name: /STC Pay/,
    });
    await user.click(other);
    expect(other).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('cell', { name: 'Riyadh cash deposit' })).not.toBeInTheDocument();
  });

  it('matches a line to the chosen record through the existing RPC', async () => {
    const match = vi
      .spyOn(api, 'bank_recon_match_v1')
      .mockResolvedValue({ bank_recon_match_id: 'brm_new' } as never);
    const user = open();
    await user.click(await rowOf('Counter deposit'));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /sb_3/ }));
    await waitFor(() => expect(match).toHaveBeenCalledTimes(1));
    expect(match.mock.calls[0]![0]).toMatchObject({
      bank_statement_event_id: 'fe_two',
      bank_statement_occurred_at: AT,
      resource_type: 'settlement_batch',
      resource_id: 'sb_3',
      matched_amount: 900,
      currency: 'SAR',
    });
  });

  it('opens the unmatch form on the match of the line it came from', async () => {
    const user = open();
    await user.click(await screen.findByRole('tab', { name: /^Matched/ }));
    await user.click(await rowOf('Jeddah cash deposit'));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Unmatch' }));
    await waitFor(() => expect(screen.getByRole('dialog').querySelector('select')).toHaveValue('brm_1'));
  });

  it.each([
    ['read-only staff', ['finance.read'], 'org_rashed'],
    ["another tenant's account", ['finance.read', 'finance.write'], 'org_other'],
  ])('does not let %s match a line', async (_who, capabilities, organization) => {
    accounts = [account('ba_ncb_ruh', 'NCB Riyadh Operations', organization)];
    const match = vi.spyOn(api, 'bank_recon_match_v1');
    const user = open(capabilities);
    await user.click(await rowOf('Riyadh cash deposit'));
    const button = within(await screen.findByRole('dialog')).queryByRole('button', { name: /sb_1/ });
    if (button) {
      expect(button).toBeDisabled();
      await user.click(button);
    }
    expect(match).not.toHaveBeenCalled();
  });

  it('reads in Arabic', async () => {
    const user = open(undefined, 'ar');
    await user.click(await rowOf('Counter deposit'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('table', { name: /[\u0600-\u06FF]/ })).toBeInTheDocument();
    expect(dialog.textContent).not.toMatch(/financeUi|Match|Possible|Bank side/);
  });
});
