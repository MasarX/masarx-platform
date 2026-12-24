// ledger-accounts.test.tsx: ledger accounts read in words with the code below, and the whole list exports.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { englishT } from '@/lib/i18n';
import ar from '@/lib/seed-raw/i18n/areas/ar/finance-screens';
import * as api from '@/lib/api';
import { LedgerModule } from '../ledger';
import { ledgerAccountName } from '../_labels';

afterEach(() => {
  vi.restoreAllMocks();
});

const accountCell = async (code: string) => (await screen.findByText(code)).closest('td') as HTMLElement;

describe('Ledger accounts', () => {
  it('names known accounts and leaves an unknown code alone', () => {
    expect(ledgerAccountName(englishT, 'cash_in_transit')).toBe('Cash with drivers');
    expect(ledgerAccountName(englishT, 'client_acme_receivable')).toBe('Owed by client');
    expect(ledgerAccountName(englishT, 'partner_acme_payable')).toBe('Owed to partner');
    expect(ledgerAccountName(englishT, '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830')).toBeNull();
  });

  it('shows the account name above its code and exports every shown entry', async () => {
    const user = userEvent.setup();
    const blobs: Blob[] = [];
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL: (blob: Blob) => (blobs.push(blob), 'blob:ledger'),
        revokeObjectURL: () => {},
      }),
    );
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderWithProviders(<LedgerModule />, { capabilities: ['finance.read'] });
    expect(within(await accountCell('cash_in_transit')).getByText('Cash with drivers')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Export these entries' }));
    const reader = new FileReader();
    reader.readAsText(blobs[0]!);
    await waitFor(() => expect(reader.result).not.toBeNull());
    const csv = String(reader.result);
    expect(csv.split('\n')).toHaveLength(7);
    expect(csv).toContain('cash_in_transit');
    vi.unstubAllGlobals();
  });

  it('says when the totals cover only part of the ledger', async () => {
    const list = api.ui_list_resource_v1;
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      const result = await list(resource, opts);
      return resource === 'finance_events_ledger' ? { ...result, total: 250 } : result;
    });
    renderWithProviders(<LedgerModule />, { capabilities: ['finance.read'] });
    expect(await screen.findByText('Totals cover 6 of 250 entries.')).toBeInTheDocument();
  });

  it('names accounts in Arabic', async () => {
    renderWithProviders(<LedgerModule />, { locale: 'ar', capabilities: ['finance.read'] });
    const cell = await accountCell('cash_in_transit');
    expect(within(cell).getByText(ar.financeUi.account.cash_in_transit)).toBeInTheDocument();
    expect(within(cell).getByText('cash_in_transit').tagName).toBe('BDI');
  });
});
