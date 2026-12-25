import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import { seed } from '@/lib/seed-loader';
import { LedgerModule } from '../ledger';
import { ownViewKey } from '@/test/helpers/saved-view';

const realListResource = api.ui_list_resource_v1;
const realCompleteList = api.ui_list_resource_complete;

const projectedLedgerRows = [
  {
    id: 'fel_projected_1',
    occurred_at: '2026-04-25T10:30:00Z',
    account_id: 'client_projected_batch',
    direction: 'out',
    amount: 184220,
    event_type: 'billing',
    settlement_batch_id: 'sb_4518',
    metadata: {},
  },
  {
    id: 'fel_projected_2',
    occurred_at: '2026-04-24T18:00:00Z',
    account_id: 'partner_projected_batch',
    direction: 'in',
    amount: 92140,
    event_type: 'payout',
    settlement_batch_id: 'sb_4517',
    metadata: {},
  },
  {
    id: 'fel_metadata_only',
    occurred_at: '2026-04-25T11:30:00Z',
    account_id: 'legacy_metadata_only',
    direction: 'in',
    amount: 2110,
    event_type: 'cod_collected',
    settlement_batch_id: null,
    metadata: { batch_id: 'sb_legacy_only' },
  },
  {
    id: 'fel_metadata_same_batch',
    occurred_at: '2026-04-25T11:45:00Z',
    account_id: 'metadata_same_batch_ignored',
    direction: 'out',
    amount: 1050,
    event_type: 'cod_collected',
    metadata: { batch_id: 'sb_4518' },
  },
];

function listFromRows<T>(rows: T[], opts?: api.ListOpts) {
  const filter = opts?.filter ?? {};
  const filteredRows = rows.filter((row) => {
    const record = row as Record<string, unknown>;
    for (const [key, value] of Object.entries(filter)) {
      if (value != null && value !== '' && record[key] !== value) {
        return false;
      }
    }
    return true;
  });
  return Promise.resolve({
    rows: filteredRows,
    total: filteredRows.length,
    page: 0,
    page_size: filteredRows.length,
  });
}

function renderLedger() {
  return renderWithProviders(<LedgerModule />, {
    capabilities: ['finance.read', 'finance.write'],
  });
}

function visibleAccountOrder(): string[] {
  const rows = Array.from(document.querySelectorAll('tbody tr'));
  return rows.map((row) => {
    const cells = row.querySelectorAll('td');
    // Cells: checkbox, When, Event, Account, Dir, Debit, Credit, Batch.
    return cells[3]?.textContent?.trim() ?? '';
  });
}

beforeEach(() => {
  localStorage.removeItem(ownViewKey('finance_events_ledger'));
  window.history.pushState(null, '', '/');

  vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
    if (resource === 'finance_events_ledger') {
      return listFromRows(projectedLedgerRows, opts);
    }
    return realListResource(resource, opts);
  });

  vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
    if (resource === 'finance_events_ledger') {
      return listFromRows(projectedLedgerRows, opts);
    }
    return realCompleteList(resource, opts);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  window.history.pushState(null, '', '/');
});

describe('LedgerModule projected settlement_batch_id contract', () => {
  it('displays projected settlement_batch_id and ignores metadata.batch_id', async () => {
    const user = userEvent.setup();
    renderLedger();

    await waitFor(() => {
      expect(screen.getByText('client_projected_batch')).toBeInTheDocument();
      expect(screen.getByText('legacy_metadata_only')).toBeInTheDocument();
    });

    const projectedRow = screen.getByText('client_projected_batch').closest('tr');
    expect(projectedRow).not.toBeNull();
    expect(within(projectedRow!).getByText('sb_4518')).toBeInTheDocument();

    const metadataOnlyRow = screen.getByText('legacy_metadata_only').closest('tr');
    expect(metadataOnlyRow).not.toBeNull();
    const metadataBatchCell = metadataOnlyRow!.querySelectorAll('td')[7];
    expect(screen.queryByText('sb_legacy_only')).not.toBeInTheDocument();
    expect(metadataBatchCell?.textContent?.trim()).toBe('—');

    // A metadata-only row must not be treated as settlement-linked for Reverse.
    await user.click(within(metadataOnlyRow!).getByRole('button', { name: /Row actions/ }));
    const metadataReverseOption = await screen.findByRole('option', { name: /^Reverse/i });
    expect(metadataReverseOption).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('filters the Batch column strictly by projected settlement_batch_id', async () => {
    const promptSpy = vi.spyOn(window, 'prompt').mockReturnValue('sb_4518');
    const user = userEvent.setup();
    renderLedger();

    await waitFor(() => {
      expect(screen.getByText('client_projected_batch')).toBeInTheDocument();
      expect(screen.getByText('metadata_same_batch_ignored')).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Filter' }));
    await user.click(await screen.findByRole('option', { name: /^Filter by Batch/i }));

    expect(promptSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.getByText('client_projected_batch')).toBeInTheDocument();
      expect(screen.queryByText('partner_projected_batch')).not.toBeInTheDocument();
      expect(screen.queryByText('legacy_metadata_only')).not.toBeInTheDocument();
      expect(screen.queryByText('metadata_same_batch_ignored')).not.toBeInTheDocument();
    });
  });

  it('sorts the Batch column by projected settlement_batch_id', async () => {
    const user = userEvent.setup();
    renderLedger();

    await waitFor(() => {
      expect(screen.getByText('client_projected_batch')).toBeInTheDocument();
    });

    const batchHeader = screen.getByRole('columnheader', { name: /Batch/ });
    await user.click(batchHeader);

    expect(batchHeader.querySelector('.sort-mark')?.textContent).toBe('▲');
    const ascAccounts = visibleAccountOrder().slice(0, 2);
    expect(ascAccounts).toEqual(['partner_projected_batch', 'client_projected_batch']);

    await user.click(batchHeader);

    expect(batchHeader.querySelector('.sort-mark')?.textContent).toBe('▼');
    const descAccounts = visibleAccountOrder().slice(0, 2);
    expect(descAccounts).toEqual(['client_projected_batch', 'partner_projected_batch']);
  });

  it('seeds finance_events_ledger rows with settlement_batch_id and without metadata.batch_id', () => {
    const seedRows = seed.finance_events_ledger as Array<{
      id: string;
      settlement_batch_id?: string | null;
      metadata?: Record<string, unknown>;
    }>;

    expect(Array.isArray(seedRows)).toBe(true);
    expect(seedRows.length).toBeGreaterThan(0);

    for (const row of seedRows) {
      expect(typeof row.settlement_batch_id).toBe('string');
      expect(row.settlement_batch_id?.length).toBeGreaterThan(0);
      expect(row.metadata).not.toHaveProperty('batch_id');
    }
  });
});
