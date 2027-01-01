import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import userEvent from '@testing-library/user-event';
import { DataTable } from '@/components/DataTable';
import * as toasts from '@/components/toastStore';
import { renderWithProviders } from '@/test/render';
import { ImportErrors } from '@/modules/platform/imports-errors';
import { RecordsListModule } from '@/modules/platform/records/list';
import * as records from './data-source/records';
import * as supabase from './supabase';
import { downloadBrowserExport } from './browser-export';
import { englishT } from './i18n';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function observeDownloads() {
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const create = vi.fn(() => 'blob:fixture');
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = create;
      static revokeObjectURL = vi.fn();
    },
  );
  const toast = vi.spyOn(toasts, 'pushToast');
  const rpc = vi.fn();
  vi.spyOn(supabase, 'getSupabaseClient').mockReturnValue({ rpc } as unknown as NonNullable<
    ReturnType<typeof supabase.getSupabaseClient>
  >);
  return { rpc, create, click, toast };
}

describe('local export requests', () => {
  it('waits for a positive acknowledgement on visible and selected table exports', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <DataTable columns={[{ key: 'id', label: 'ID' }]} rows={[{ id: 'private-value' }]} />,
    );
    const { rpc, create, click, toast } = observeDownloads();
    let accept!: (value: unknown) => void;
    rpc.mockReturnValueOnce(
      new Promise((resolve) => {
        accept = resolve;
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(rpc.mock.calls).toEqual([['request_browser_export_v1', { p_kind: 'table_visible_csv' }]]);
    expect(create).not.toHaveBeenCalled();
    accept({ data: true, error: null });
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));

    await user.click(screen.getByLabelText('Select row'));
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'private failure' } });
    await user.click(screen.getByText('Export selected'));
    expect(rpc).toHaveBeenLastCalledWith('request_browser_export_v1', { p_kind: 'table_selected_csv' });
    expect(toast).toHaveBeenLastCalledWith('The export did not finish. Try again.', 'danger');
    expect(create).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('blocks a paged records export when the audit write fails', async () => {
    const user = userEvent.setup();
    vi.spyOn(records, 'exportRecords').mockResolvedValue({ rows: [{ id: 'private-value' }], isCut: false });
    const router = createRouter({
      routeTree: createRootRoute({ component: () => <RecordsListModule resourceKey="vehicle_documents" /> }),
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    renderWithProviders(<RouterProvider router={router as never} />, { capabilities: ['all'] });
    await screen.findAllByTestId('record-row');
    const { rpc, create, toast } = observeDownloads();
    rpc.mockImplementation(async (name) =>
      name === 'request_browser_export_v1'
        ? { data: null, error: { message: 'private failure' } }
        : { data: [], error: null },
    );
    await user.click(screen.getByRole('button', { name: 'Export' }));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith('The export did not finish. Try again.', 'danger'),
    );
    expect(rpc.mock.calls.filter(([name]) => name === 'request_browser_export_v1')).toEqual([
      ['request_browser_export_v1', { p_kind: 'records_csv' }],
    ]);
    expect(create).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it('keeps import details local and shows a safe Arabic error on network failure', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <ImportErrors errors={[{ row: '7', problem: 'private detail' }]} total={1} fileName="private.csv" />,
      { locale: 'ar' },
    );
    const { rpc, create, toast } = observeDownloads();
    rpc.mockRejectedValue(new TypeError('Failed to fetch'));
    await user.click(screen.getByRole('button'));
    expect(rpc.mock.calls).toEqual([['request_browser_export_v1', { p_kind: 'import_errors_csv' }]]);
    expect(create).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('لم يكتمل التصدير. حاول مرة أخرى.', 'danger');
  });

  it.each([null, false, 'true', { ok: true }])(
    'refuses malformed or negative acknowledgement %j',
    async (data) => {
      const { rpc, create } = observeDownloads();
      rpc.mockResolvedValue({ data, error: null });
      expect(await downloadBrowserExport(englishT, 'ledger_csv', 'private.csv', 'private')).toBe(false);
      expect(rpc.mock.calls).toEqual([['request_browser_export_v1', { p_kind: 'ledger_csv' }]]);
      expect(create).not.toHaveBeenCalled();
    },
  );
});
