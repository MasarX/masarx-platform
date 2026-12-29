// settlements-list.test.tsx: totals, stage totals, the list view and bulk approval on the settlements page.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as api from '@/lib/api';
import ar from '@/lib/seed-raw/i18n/areas/ar/finance-screens';
import { SettlementsModule } from '../settlements';
import { formatSettlementBatchRef } from '../settlements-overview';
import { ownViewKey } from '@/test/helpers/saved-view';

const realCompleteList = api.ui_list_resource_complete;
const HOUR = 3_600_000;

function batch(
  id: string,
  status: string,
  expected: number,
  collected: number,
  updatedHoursAgo = 5,
  over = {},
) {
  return {
    id,
    organization_id: 'org_rashed',
    kind: 'cod',
    scope_type: 'driver_shift',
    status,
    updated_at: new Date(Date.now() - updatedHoursAgo * HOUR).toISOString(),
    expected_amount: expected,
    collected_amount: collected,
    remitted_amount: 0,
    variance_flag: false,
    posted_at: status === 'posted' ? new Date(Date.now() - 24 * HOUR).toISOString() : null,
    ...over,
  };
}

const rows = [
  batch('sb_open', 'open', 4820, 4820),
  batch('sb_lock_a', 'locked', 3000, 3000),
  batch('sb_lock_b', 'locked', 170, 170, 24 * 243),
  batch('sb_short', 'locked', 6240, 4180, 5, { variance_flag: true }),
  batch('sb_posted', 'posted', 2110, 2110),
];

beforeEach(() => {
  localStorage.removeItem(ownViewKey('settlement_batches'));
  vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(async (resource, opts) =>
    resource === 'settlement_batches' || resource === 'settlement_batch_summary'
      ? { rows, total: rows.length }
      : realCompleteList(resource, opts),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

const writer = ['settlements.read', 'settlements.write'];

async function openList(capabilities = writer) {
  const user = userEvent.setup();
  renderWithProviders(<SettlementsModule />, { capabilities });
  await screen.findByText('sb_open');
  await user.click(screen.getByRole('button', { name: 'List' }));
  await screen.findByRole('table');
  return user;
}

describe('Settlements totals, list and bulk approval', () => {
  it('totals each stage and names empty stages once instead of drawing empty columns', async () => {
    renderWithProviders(<SettlementsModule />, { capabilities: writer });
    await screen.findByText('sb_open');
    const strip = document.querySelector('.kpi-strip') as HTMLElement;
    const tile = (label: string) => within(strip).getByText(label).closest('.kpi')?.textContent;
    expect(tile('Waiting for approval')).toContain('9,410');
    expect(tile('Waiting for approval')).toContain('3 batches');
    expect(tile('Difference to review')).toContain('-2,060');
    expect(tile('Posted in the last 7 days')).toContain('2,110');
    expect(within(screen.getByRole('region', { name: 'Locked' })).getByText('9,410')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Approved' })).not.toBeInTheDocument();
    expect(screen.getByText(/^No batches in Approved.*Canceled$/)).toBeInTheDocument();
  });

  it('shows the exact wait and names codes in words', async () => {
    await openList();
    const row = screen.getByText('sb_lock_b').closest('tr') as HTMLElement;
    expect(within(row).getByText('243d')).toBeInTheDocument();
    expect(within(row).getByText('Driver shift')).toBeInTheDocument();
    expect(screen.queryByText('driver_shift')).not.toBeInTheDocument();
  });

  it('approves the selected batches one by one through apply_settlement_v1', async () => {
    const spy = vi.spyOn(api, 'apply_settlement_v1').mockImplementation(
      async (args) =>
        ({
          ok: true,
          settlement_batch_id: args.settlement_batch_id,
          status: 'approved',
        }) as Awaited<ReturnType<typeof api.apply_settlement_v1>>,
    );
    const user = await openList();
    for (const id of ['sb_lock_a', 'sb_lock_b']) {
      await user.click(within(screen.getByText(id).closest('tr') as HTMLElement).getByRole('checkbox'));
    }
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve batches' });
    expect(within(dialog).getByText('Approve 2 batches?')).toBeInTheDocument();
    expect(spy).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Approve batches' }));
    await waitFor(() =>
      expect(spy.mock.calls.map(([args]) => args.settlement_batch_id)).toEqual(['sb_lock_a', 'sb_lock_b']),
    );
  });

  it('keeps bulk approval off for a batch over the difference limit, a wrong stage, or a reader', async () => {
    const user = await openList();
    const pick = (id: string) =>
      user.click(within(screen.getByText(id).closest('tr') as HTMLElement).getByRole('checkbox'));
    await pick('sb_short');
    const approve = screen.getByRole('button', { name: 'Approve' });
    expect(approve).toBeDisabled();
    expect(approve).toHaveAttribute(
      'title',
      'Open batches over the difference limit one by one to review them.',
    );
    await pick('sb_short');
    await pick('sb_open');
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  });

  it('reports each failure by batch and keeps the dialog open', async () => {
    vi.spyOn(api, 'apply_settlement_v1').mockImplementation(async (args) => {
      if (args.settlement_batch_id === 'sb_lock_a') throw new Error('not locked any more');
      return { ok: true, settlement_batch_id: args.settlement_batch_id, status: 'approved' } as Awaited<
        ReturnType<typeof api.apply_settlement_v1>
      >;
    });
    const user = await openList();
    for (const id of ['sb_lock_a', 'sb_lock_b']) {
      await user.click(within(screen.getByText(id).closest('tr') as HTMLElement).getByRole('checkbox'));
    }
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve batches' });
    await user.click(within(dialog).getByRole('button', { name: 'Approve batches' }));
    expect(await within(dialog).findByText('not locked any more')).toBeInTheDocument();
    expect(await within(dialog).findByText('Approved')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Approve batches' })).not.toBeInTheDocument();
  });

  it('skips a batch whose difference appeared after the dialog opened', async () => {
    const live = rows.map((row) => ({ ...row }));
    vi.mocked(api.ui_list_resource_complete).mockImplementation(async (resource, opts) =>
      resource === 'settlement_batches' || resource === 'settlement_batch_summary'
        ? { rows: live.map((row) => ({ ...row })), total: live.length }
        : realCompleteList(resource, opts),
    );
    const spy = vi.spyOn(api, 'apply_settlement_v1').mockImplementation(async (args) => {
      Object.assign(
        live.find((row) => row.id === 'sb_lock_b')!,
        { collected_amount: 20 },
      );
      return { ok: true, settlement_batch_id: args.settlement_batch_id, status: 'approved' } as Awaited<
        ReturnType<typeof api.apply_settlement_v1>
      >;
    });
    const user = await openList();
    for (const id of ['sb_lock_a', 'sb_lock_b']) {
      await user.click(within(screen.getByText(id).closest('tr') as HTMLElement).getByRole('checkbox'));
    }
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog', { name: 'Approve batches' });
    await user.click(within(dialog).getByRole('button', { name: 'Approve batches' }));
    expect(await within(dialog).findByText(/^Open batches over the difference limit/)).toBeInTheDocument();
    expect(spy.mock.calls.map(([args]) => args.settlement_batch_id)).toEqual(['sb_lock_a']);
  });

  it('asks before approving one row, and never from the list when its difference needs review', async () => {
    const spy = vi.spyOn(api, 'apply_settlement_v1');
    const user = await openList();
    const menu = (id: string) =>
      within(screen.getByText(id).closest('tr') as HTMLElement).getByRole('button', { name: /Row actions/ });
    await user.click(menu('sb_lock_a'));
    await user.click(await screen.findByRole('option', { name: /^Approve/ }));
    expect(await screen.findByText('Approve 1 batch?')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(menu('sb_short'));
    await user.click(await screen.findByRole('option', { name: /Approve/ }));
    expect(screen.queryByText('Approve 1 batch?')).not.toBeInTheDocument();
    expect(spy).not.toHaveBeenCalled();
  });

  it('keeps bulk approval off without settlements.write', async () => {
    const user = await openList(['settlements.read']);
    await user.click(
      within(screen.getByText('sb_lock_a').closest('tr') as HTMLElement).getByRole('checkbox'),
    );
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled();
  });

  it('shows the totals and the board in Arabic', async () => {
    renderWithProviders(<SettlementsModule />, { locale: 'ar', capabilities: writer });
    await screen.findByText('sb_open');
    expect(screen.getByText(ar.financeUi.settlements.kpi.waiting)).toBeInTheDocument();
    const parts = [...document.querySelectorAll('.kpi-strip, .kanban, .page-header__actions')];
    expect(parts).toHaveLength(3);
    expect(parts.flatMap((element) => findUntranslated(element))).toEqual([]);
  });

  it('formats raw 36-char UUID settlement batch ids as compact references on cards and tables (P2-3)', async () => {
    const rawUuid = '30b08c0e-251a-493f-847e-bac92c4e30be';
    expect(formatSettlementBatchRef({ id: rawUuid })).toBe('#30B08C0E');
    expect(formatSettlementBatchRef({ id: rawUuid, batch_number: 'SB-2026-001' })).toBe('SB-2026-001');
    expect(formatSettlementBatchRef({ id: 'sb_open' })).toBe('sb_open');

    const uuidRows = [batch(rawUuid, 'open', 1200, 1200)];
    vi.mocked(api.ui_list_resource_complete).mockImplementation(async (resource, opts) =>
      resource === 'settlement_batches' || resource === 'settlement_batch_summary'
        ? { rows: uuidRows, total: 1 }
        : realCompleteList(resource, opts),
    );
    renderWithProviders(<SettlementsModule />, { capabilities: writer });
    const cardRef = await screen.findByText('#30B08C0E');
    expect(cardRef.tagName).toBe('BDI');
    expect(document.body.textContent).not.toContain(rawUuid);
  });
});
