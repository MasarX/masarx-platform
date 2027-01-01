// The audit trail tab: readable entries, server-side filters and search, the entry panel, export and the check.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import userEvent from '@testing-library/user-event';
import type { AuditEvent } from '@/lib/api';
import * as source from '@/lib/data-source';
import * as insights from '@/lib/data-source/insights';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import { auditCsv } from '@/lib/audit-csv';
import { auditFieldChanges } from '../_audit-words';
import { AuditModule } from '../audit';

const event = (more: Partial<AuditEvent>): AuditEvent => ({
  id: 'aev_1',
  organization_id: 'org_1',
  created_at: '2026-12-25T07:00:00Z',
  category: 'customers',
  action: 'customers.client_updated',
  outcome: 'success',
  actor_type: 'user',
  actor_user_id: 'usr_1',
  actor_name: 'Example Person',
  source_app: 'portal',
  resource_type: 'client',
  resource_id: 'cli_1',
  resource_label: 'Example Parcel',
  reason: null,
  changes: null,
  metadata: {},
  correlation_id: null,
  seq: 7,
  hash: 'ab12',
  ...more,
});

describe('audit entries', () => {
  it('marks a value as hidden when only the fact of the change was kept', () => {
    expect(
      auditFieldChanges(
        event({ changes: { name: { from: 'A', to: 'B' }, email: { hidden: true }, token: '[REDACTED]' } }),
      ).map(({ field, hidden }) => [field, hidden]),
    ).toEqual([
      ['name', false],
      ['email', true],
      ['token', true],
    ]);
  });

  it('exports text a spreadsheet will not run, with the entry number and seal', () => {
    const csv = auditCsv([event({ resource_label: '=HYPERLINK("x")', reason: 'one, two' })]);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain('"one, two"');
    expect(csv.split('\r\n')[1]).toMatch(/,7,ab12$/);
  });

  it('guards formulas after whitespace and controls while preserving signed numbers', () => {
    const csv = auditCsv([
      event({ resource_label: ' \u00a0\u001f=1', reason: '\n@cmd' }),
      event({ resource_label: '-.5e+2', reason: '+12' }),
    ]);
    expect(csv).toContain(`,' \u00a0\u001f=1,"'\n@cmd",`);
    expect(csv).toContain(',-.5e+2,+12,');
  });
});

describe('AuditActivity', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());
  const open = async (locale: 'en' | 'ar' = 'en', address = '/') => {
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const router = createRouter({
      routeTree: createRootRoute({ component: AuditModule }),
      history: createMemoryHistory({ initialEntries: [address] }),
    });
    await router.load();
    renderWithProviders(<RouterProvider router={router as never} />, { locale, capabilities: ['all'] });
    return router;
  };
  /** A cell's text; the filter lists hold the same words. */
  const cell = (text: string) => screen.queryByText(text, { selector: 'bdi' });

  it('says who did what to which record, and whether it was allowed', async () => {
    await open();
    const row = (await screen.findByText('Role changed')).closest('tr')!;
    expect(within(row).getByText('Rashed Al-Otaibi')).toBeInTheDocument();
    expect(within(row).getByText('Dispatcher')).toBeInTheDocument();
    expect(within(row).getByText('Refused')).toBeInTheDocument();
    // MasarX staff appear to an organization without a name.
    expect(screen.getByText('MasarX support')).toBeInTheDocument();
  });

  it('filters and searches on the server', async () => {
    const list = vi.spyOn(insights, 'listAuditEvents');
    const user = userEvent.setup();
    const router = await open();
    await waitFor(() => expect(cell('Role changed')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Area' }), 'billing');
    await waitFor(() => expect(cell('Role changed')).toBeNull());
    expect(cell('Invoice changed')).toBeInTheDocument();
    // The filter is in the address, so the page can be shared.
    expect(router.state.location.search).toEqual({ category: 'billing' });
    await user.click(screen.getByRole('button', { name: 'Remove filter: Area: Billing' }));
    await user.type(screen.getByPlaceholderText(/Search/), 'Example Parcel');
    await waitFor(() =>
      expect(list.mock.lastCall?.[0]).toEqual({ from: expect.any(String), q: 'Example Parcel' }),
    );
    await waitFor(() => expect(cell('Invoice changed')).toBeNull());
    expect(cell('Client changed')).toBeInTheDocument();
  });

  it('opens a shared link on the same filters', async () => {
    const list = vi.spyOn(insights, 'listAuditEvents');
    await open('en', '/?range=90d&outcome=denied');
    await waitFor(() => expect(cell('Role changed')).toBeInTheDocument());
    expect(cell('Invoice changed')).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Time' })).toHaveValue('90d');
    expect(list.mock.lastCall?.[0]).toMatchObject({ outcome: 'denied' });
  });

  it('opens an entry with before and after, and never shows a private value', async () => {
    const user = userEvent.setup();
    await open();
    await user.click(await screen.findByText('Webhook changed'));
    const entry = await screen.findByTestId('audit-entry');
    expect(within(entry).getByText('Requests per hour').closest('tr')).toHaveTextContent('6001,200');
    expect(within(entry).getByText('Access key').closest('tr')).toHaveTextContent('The value is private');
    expect(within(entry).getByText('1,008')).toBeInTheDocument();
  });

  it('exports what the filters select and reports the check', async () => {
    const save = vi.spyOn(insights, 'exportAuditEvents');
    URL.createObjectURL = vi.fn(() => 'blob:audit');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const user = userEvent.setup();
    await open();
    await screen.findByText('Role changed');
    await user.click(screen.getByRole('button', { name: 'Export' }));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
    expect(save.mock.lastCall?.[0]).toEqual({ from: expect.any(String) });
    vi.spyOn(insights, 'verifyAuditTrail').mockResolvedValue({
      intact: false,
      checked: 40,
      pending: 0,
      first_problem_seq: 12,
      last_seq: 40,
      last_hash: null,
    });
    await user.click(await screen.findByRole('button', { name: 'Check integrity' }));
    expect(await screen.findByText(/altered at entry 12/)).toBeInTheDocument();
  });

  it('polls the queued JSONL job for the same organization before downloading', async () => {
    vi.spyOn(source, 'getCurrentScope').mockReturnValue({ tenant: { id: 'org_1' } });
    URL.createObjectURL = vi.fn(() => 'blob:audit-jsonl');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const user = userEvent.setup();
    await open();
    await screen.findByText('Role changed');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Format' }), 'jsonl');
    const job = { id: 'export_1', format: 'jsonl' };
    const rpc = vi
      .spyOn(source, 'liveRpc')
      .mockResolvedValueOnce({ data: { ...job, status: 'queued' } })
      .mockResolvedValueOnce({ data: { ...job, status: 'ready', content: '{"seq":7}' } });
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Export' }));
      await vi.dynamicImportSettled();
      expect(rpc).toHaveBeenCalledWith(
        'ui_create_audit_export_v1',
        expect.objectContaining({ p_format: 'jsonl', p_organization_id: 'org_1' }),
      );
      expect(URL.createObjectURL).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
        await vi.dynamicImportSettled();
      });
      expect(rpc).toHaveBeenLastCalledWith('ui_get_audit_export_v1', {
        p_id: job.id,
        p_organization_id: 'org_1',
      });
      expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads the next page', async () => {
    vi.spyOn(insights, 'listAuditEvents').mockImplementation(async (_filters, cursor) =>
      cursor
        ? { rows: [event({ id: 'aev_0', resource_label: 'Older client' })], next_cursor: null }
        : { rows: [event({})], next_cursor: { created_at: '2026-12-25T07:00:00Z', id: 'aev_1' } },
    );
    const user = userEvent.setup();
    await open();
    await user.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Older client')).toBeInTheDocument();
    expect(screen.getByText('Example Parcel')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('reads in Arabic', async () => {
    const user = userEvent.setup();
    await open('ar');
    await user.click(await screen.findByText('تغيير الويب هوك'));
    expect(findUntranslated(await screen.findByTestId('audit-entry'))).toEqual([]);
    expect(findUntranslated(screen.getByTestId('audit-filter-bar'))).toEqual([]);
  });

  it('reads nothing without the audit permission', async () => {
    const list = vi.spyOn(insights, 'listAuditEvents');
    renderWithProviders(<AuditModule />, { capabilities: ['observability.read', 'users.read'] });
    expect(await screen.findByText(/do not have permission to view the audit log/)).toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
  });
});
