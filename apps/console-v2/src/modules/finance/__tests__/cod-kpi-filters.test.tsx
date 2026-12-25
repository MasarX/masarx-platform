// cod-kpi-filters.test.tsx — the COD summary tiles filter the reconciliation rows (#2580):
// toggle buttons synced to `?kpi=`, keyboard activation, a non-colour pressed cue,
// a clear-filter reset, and English plus Arabic copy.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as api from '@/lib/api';
import ar from '@/lib/seed-raw/i18n/areas/ar/finance';
import { CodModule } from '../cod';
import { ownViewKey } from '@/test/helpers/saved-view';

const OLD = '2026-05-15T05:26:47.233Z';

function codRow(
  id: string,
  tracking: string,
  status: string,
  amounts: { expected: number; collected: number; remitted: number },
  at: string,
) {
  return {
    id,
    organization_id: 'org_rashed',
    subject_id: `shipment_${id}`,
    currency: 'SAR',
    collected_at: at,
    created_at: at,
    metadata: {
      tracking,
      ...amounts,
      discrepancy: amounts.collected - amounts.expected,
      status,
      branch_id: 'branch_riyadh',
      driver_user_id: 'driver_user_1',
      settlement_context_ready: true,
    },
  };
}

beforeEach(() => {
  localStorage.removeItem(ownViewKey('cod'));
  window.history.replaceState(null, '', '/finance/cod');
  const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const realCompleteList = api.ui_list_resource_complete;
  vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
    if (resource === 'settlement_batches') return { rows: [], total: 0 };
    if (resource === 'workflow_run_directory') return { rows: [], total: 0 };
    if (resource !== 'cod_entries') return realCompleteList(resource, opts);
    return {
      rows: [
        // Collected cash still with the driver; `collected` hides the aging chip, so never over SLA.
        codRow(
          'cod_unremitted',
          'TRK-UNREMITTED',
          'collected',
          { expected: 240, collected: 240, remitted: 0 },
          OLD,
        ),
        // Short by 50, collected an hour ago.
        codRow(
          'cod_variance',
          'TRK-VARIANCE',
          'shortfall',
          { expected: 300, collected: 250, remitted: 250 },
          recent,
        ),
        // Balanced but still pending months after collection.
        codRow(
          'cod_over_sla',
          'TRK-OVER-SLA',
          'pending',
          { expected: 120, collected: 120, remitted: 120 },
          OLD,
        ),
      ],
      total: 3,
    };
  });
  vi.spyOn(api, 'compute_cod_payment_collection_summary_v1').mockResolvedValue({
    scope: { organization_id: 'org_rashed' },
    expected: 660,
    collected: 610,
    remitted: 370,
    variance: -50,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

const ALL = ['TRK-UNREMITTED', 'TRK-VARIANCE', 'TRK-OVER-SLA'];

function visibleTracking(): string[] {
  return ALL.filter((tracking) => screen.queryByText(tracking) !== null);
}

function tile(name: RegExp | string): HTMLElement {
  const group = screen.getByRole('group', { name: /Filter COD rows by summary|تصفية صفوف/ });
  return within(group).getByRole('button', { name: typeof name === 'string' ? new RegExp(name) : name });
}

function kpiParam(): string | null {
  return new URLSearchParams(window.location.search).get('kpi');
}

async function renderCod({ locale, firstRow = 'TRK-OVER-SLA' }: { locale?: 'ar'; firstRow?: string } = {}) {
  renderWithProviders(<CodModule />, {
    locale,
    capabilities: ['cod.read', 'finance.read'],
    identity: { capabilities: ['cod.read', 'finance.read'], user: { organization_id: 'org_rashed' } },
  });
  await screen.findByText(firstRow);
}

function filterSummary(): string | null | undefined {
  return document.querySelector('.kpi-filter-bar__text')?.textContent;
}

describe('COD summary tiles as filters', () => {
  it('renders the four tiles as toggle buttons with Expected pressed and every row shown', async () => {
    await renderCod();
    const group = screen.getByRole('group', { name: 'Filter COD rows by summary' });
    const buttons = within(group).getAllByRole('button');
    expect(buttons).toHaveLength(4);
    for (const button of buttons) expect(button).toHaveAttribute('type', 'button');
    expect(tile('Expected')).toHaveAttribute('aria-pressed', 'true');
    expect(tile('Collected, not remitted')).toHaveAttribute('aria-pressed', 'false');
    expect(tile('Variance')).toHaveAttribute('aria-pressed', 'false');
    expect(tile('Over handover SLA')).toHaveAttribute('aria-pressed', 'false');
    // Totals still come from the summary RPC; the unremitted tile shows collected minus remitted.
    expect(within(tile('Collected, not remitted')).getByText('240')).toHaveClass('kpi__value');
    expect(within(tile('Collected, not remitted')).getByText('610').tagName).toBe('BDI');
    expect(within(tile('Over handover SLA')).getByText('1')).toHaveClass('kpi__value');
    // The Expected tile keeps the collected and remitted rates the old tiles showed.
    expect(within(tile('Expected')).getByText('92%').tagName).toBe('BDI');
    expect(within(tile('Expected')).getByText('56%').tagName).toBe('BDI');
    expect(visibleTracking()).toEqual(ALL);
    expect(document.querySelector('.kpi-filter-bar')).toBeNull();
  });

  it('filters on a click, marks the pressed tile without relying on colour, and clears on a second click', async () => {
    const user = userEvent.setup();
    await renderCod();

    await user.click(tile('Collected, not remitted'));
    await waitFor(() => expect(visibleTracking()).toEqual(['TRK-UNREMITTED']));
    expect(kpiParam()).toBe('unremitted');
    expect(tile('Collected, not remitted')).toHaveAttribute('aria-pressed', 'true');
    expect(tile('Collected, not remitted').querySelector('svg.kpi__check')).not.toBeNull();
    expect(tile('Expected')).toHaveAttribute('aria-pressed', 'false');
    expect(tile('Expected').querySelector('svg.kpi__check')).toBeNull();
    expect(filterSummary()).toBe('Showing Collected, not remitted: 1 of 3');

    await user.click(tile('Collected, not remitted'));
    await waitFor(() => expect(visibleTracking()).toEqual(ALL));
    expect(kpiParam()).toBeNull();
    expect(tile('Expected')).toHaveAttribute('aria-pressed', 'true');
  });

  it('toggles with Enter and Space from the keyboard', async () => {
    const user = userEvent.setup();
    await renderCod();

    tile('Variance').focus();
    expect(tile('Variance')).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(visibleTracking()).toEqual(['TRK-VARIANCE']));
    expect(kpiParam()).toBe('variance');

    tile('Over handover SLA').focus();
    await user.keyboard(' ');
    await waitFor(() => expect(visibleTracking()).toEqual(['TRK-OVER-SLA']));
    expect(kpiParam()).toBe('over_sla');
    expect(tile('Variance')).toHaveAttribute('aria-pressed', 'false');

    await user.keyboard(' ');
    await waitFor(() => expect(visibleTracking()).toEqual(ALL));
    expect(kpiParam()).toBeNull();
  });

  it('reads the filter from the URL, follows history changes and keeps other params when cleared', async () => {
    window.history.replaceState(null, '', '/finance/cod?tab=open&kpi=over_sla');
    const user = userEvent.setup();
    await renderCod();
    expect(visibleTracking()).toEqual(['TRK-OVER-SLA']);
    expect(tile('Over handover SLA')).toHaveAttribute('aria-pressed', 'true');

    act(() => {
      window.history.pushState(null, '', '/finance/cod?tab=open&kpi=variance');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => expect(visibleTracking()).toEqual(['TRK-VARIANCE']));
    expect(filterSummary()).toBe('Showing Variance: 1 of 3');

    await user.click(screen.getByRole('button', { name: 'Clear filter' }));
    await waitFor(() => expect(visibleTracking()).toEqual(ALL));
    expect(window.location.search).toBe('?tab=open');
    expect(document.querySelector('.kpi-filter-bar')).toBeNull();
  });

  it('ignores an unknown filter value', async () => {
    window.history.replaceState(null, '', '/finance/cod?kpi=everything');
    await renderCod();
    expect(visibleTracking()).toEqual(ALL);
    expect(tile('Expected')).toHaveAttribute('aria-pressed', 'true');
  });

  it('clears an active filter from the Expected tile', async () => {
    window.history.replaceState(null, '', '/finance/cod?kpi=variance');
    const user = userEvent.setup();
    await renderCod({ firstRow: 'TRK-VARIANCE' });
    expect(visibleTracking()).toEqual(['TRK-VARIANCE']);
    await user.click(tile('Expected'));
    await waitFor(() => expect(visibleTracking()).toEqual(ALL));
    expect(kpiParam()).toBeNull();
  });

  it('labels the tiles, the filter summary and the reset in Arabic', async () => {
    const user = userEvent.setup();
    await renderCod({ locale: 'ar' });
    const group = screen.getByRole('group', { name: ar.cod.kpi.filterGroup });
    expect(within(group).getByRole('button', { name: new RegExp(ar.cod.kpi.unremitted) })).toHaveAttribute(
      'aria-pressed',
      'false',
    );

    await user.click(within(group).getByRole('button', { name: new RegExp(ar.cod.kpi.overSla) }));
    await waitFor(() => expect(visibleTracking()).toEqual(['TRK-OVER-SLA']));
    const bar = document.querySelector('.kpi-filter-bar') as HTMLElement;
    expect(filterSummary()).toContain(ar.cod.kpi.overSla);
    expect(within(bar).getByRole('button', { name: ar.cod.kpi.clearFilter })).toBeInTheDocument();
    expect([group, bar].flatMap((element) => findUntranslated(element))).toEqual([]);

    await user.click(within(bar).getByRole('button', { name: ar.cod.kpi.clearFilter }));
    await waitFor(() => expect(visibleTracking()).toEqual(ALL));
  });
});
