import { describe, it, expect, vi } from 'vitest';
import {
  installDispatchLifecycleMocks,
  expectInvalidatedResource,
  expectInvalidatedCompleteResource,
  findScanOutResultDrawerClose,
} from './dispatch.lifecycle.fixtures';
import { screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { getToasts } from '@/components/toastStore';
import { DispatchModule } from '@/modules/operate/dispatch';
import userEvent from '@testing-library/user-event';
import * as ds from '@/lib/data-source';

describe('DispatchModule lifecycle wiring', () => {
  installDispatchLifecycleMocks();

  it('confirms route-run departure through ui_confirm_route_run_departure_v1', async () => {
    const user = userEvent.setup();
    const reconcileSpy = vi.spyOn(ds, 'route_run_scan_out_reconciliation_v1').mockResolvedValue({
      ok: true,
      expected: 3,
      scanned: 3,
      discrepancies: [],
      run_id: 'rr_test',
    });
    const confirmSpy = vi.spyOn(ds, 'ui_confirm_route_run_departure_v1').mockResolvedValue({
      ok: true,
      departure_confirmed_at: '2026-05-06T08:00:00.000Z',
      run_id: 'rr_test',
    });

    const { queryClient } = renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    await waitFor(() => {
      expect(document.querySelector('.run-row.is-active')).not.toBeNull();
    });

    expect(screen.getByRole('button', { name: /Confirm departure/i })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /Reconcile scan-out/i }));
    await waitFor(() => {
      expect(reconcileSpy).toHaveBeenCalledTimes(1);
    });
    await user.click(await findScanOutResultDrawerClose(/None/i));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Confirm departure/i })).not.toBeDisabled();
    });

    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    await user.click(screen.getByRole('button', { name: /Confirm departure/i }));

    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledTimes(1);
    });
    const [runId] = confirmSpy.mock.calls[0] as [string];
    expect(runId).toEqual(expect.any(String));
    expect(runId.length).toBeGreaterThan(0);
    await waitFor(() => {
      expectInvalidatedResource(invalidate, 'route_runs');
      expectInvalidatedResource(invalidate, 'route_stops');
      expectInvalidatedResource(invalidate, 'route_run_directory');
      expectInvalidatedResource(invalidate, 'route_run_assignments');
      expectInvalidatedResource(invalidate, 'route_run_assignment_events');
      expectInvalidatedCompleteResource(invalidate, 'route_runs');
      expectInvalidatedCompleteResource(invalidate, 'route_stops');
      expectInvalidatedCompleteResource(invalidate, 'route_run_directory');
      expectInvalidatedCompleteResource(invalidate, 'route_run_assignments');
    });
  }, 10000);

  it('shows backend scan-out detail when route-run departure is blocked', async () => {
    const user = userEvent.setup();
    vi.spyOn(ds, 'route_run_scan_out_reconciliation_v1').mockResolvedValue({
      ok: true,
      expected: 3,
      scanned: 3,
      discrepancies: [],
      run_id: 'rr_test',
    });
    vi.spyOn(ds, 'ui_confirm_route_run_departure_v1').mockRejectedValue(
      new Error(
        'confirm_route_run_departure_v1 route_run rr_test is not ready for departure (missing 1, duplicate 1, unexpected 1); missing_route_stop_ids ["stop_1"], duplicate_route_stop_ids ["stop_2"], unexpected_barcodes ["BOX-9"]',
      ),
    );

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    await waitFor(() => {
      expect(document.querySelector('.run-row.is-active')).not.toBeNull();
    });
    await user.click(screen.getByRole('button', { name: /Reconcile scan-out/i }));
    await user.click(await findScanOutResultDrawerClose(/None/i));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Confirm departure/i })).not.toBeDisabled();
    });

    await user.click(screen.getByRole('button', { name: /Confirm departure/i }));

    await waitFor(() => {
      expect(
        getToasts().some(
          (toast) =>
            toast.message.includes('missing stops stop_1') &&
            toast.message.includes('unexpected barcodes BOX-9'),
        ),
      ).toBe(true);
    });
  }, 10000);

  it('keeps departure blocked until the latest scan-out reconciliation is clear', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(ds, 'ui_confirm_route_run_departure_v1').mockResolvedValue({
      ok: true,
      departure_confirmed_at: '2026-05-06T08:00:00.000Z',
      run_id: 'rr_test',
    });
    const reconcileSpy = vi
      .spyOn(ds, 'route_run_scan_out_reconciliation_v1')
      .mockResolvedValueOnce({
        ok: true,
        expected: 3,
        scanned: 2,
        discrepancies: ['Missing shipment SHP-1'],
        run_id: 'rr_test',
      })
      .mockResolvedValueOnce({
        ok: true,
        expected: 3,
        scanned: 3,
        discrepancies: [],
        run_id: 'rr_test',
      });

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    await waitFor(() => {
      expect(document.querySelector('.run-row.is-active')).not.toBeNull();
    });

    expect(screen.getByRole('button', { name: /Confirm departure/i })).toBeDisabled();
    expect(screen.getByTestId('departure-gate-hint')).toHaveTextContent(/scan-out reconciliation first/i);

    await user.click(screen.getByRole('button', { name: /Reconcile scan-out/i }));
    await waitFor(() => expect(reconcileSpy).toHaveBeenCalledTimes(1));
    await user.click(await findScanOutResultDrawerClose('Missing shipment SHP-1'));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Confirm departure/i })).toBeDisabled();
      expect(screen.getByTestId('departure-gate-hint')).toHaveTextContent(/Resolve scan-out discrepancies/i);
    });

    await user.click(screen.getByRole('button', { name: /Reconcile scan-out/i }));
    await waitFor(() => expect(reconcileSpy).toHaveBeenCalledTimes(2));
    await user.click(await findScanOutResultDrawerClose(/None/i));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Confirm departure/i })).not.toBeDisabled();
    });

    await user.click(screen.getByRole('button', { name: /Confirm departure/i }));
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
  }, 20000);

  it('keeps departure enabled when scan-out readback refreshes the assignment projection', async () => {
    const user = userEvent.setup();
    let scanOutCompleted = false;
    const realList = ds.ui_list_resource_complete;
    const listSpy = vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      const result = await realList(resource, opts);
      if (resource !== 'route_run_assignments') return result;
      return {
        ...result,
        rows: result.rows.map((row) => ({
          ...row,
          assignment_version: scanOutCompleted
            ? Number((row as Record<string, unknown>).assignment_version ?? 0) + 1
            : (row as Record<string, unknown>).assignment_version,
        })),
      };
    });
    const reconcileSpy = vi.spyOn(ds, 'route_run_scan_out_reconciliation_v1').mockImplementation(async () => {
      scanOutCompleted = true;
      return {
        ok: true,
        expected: 3,
        scanned: 3,
        discrepancies: [],
        run_id: 'rr_test',
      };
    });

    try {
      renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

      await waitFor(() => {
        expect(document.querySelector('.run-row.is-active')).not.toBeNull();
      });
      await user.click(screen.getByRole('button', { name: /Reconcile scan-out/i }));
      await waitFor(() => expect(reconcileSpy).toHaveBeenCalledTimes(1));
      await user.click(await findScanOutResultDrawerClose(/None/i));

      await waitFor(() => {
        const confirmDeparture = screen.getByRole('button', { name: /Confirm departure/i });
        expect(confirmDeparture).not.toBeDisabled();
        expect(confirmDeparture).toHaveAttribute('title', 'Latest scan-out matched 3/3.');
        expect(screen.getByText(/Scan-out clear/i)).toBeInTheDocument();
      });
    } finally {
      listSpy.mockRestore();
    }
  }, 15000);

  it('keeps scan-out and departure permission-gated for read-scoped route operators', async () => {
    const user = userEvent.setup();
    const reconcileSpy = vi.spyOn(ds, 'route_run_scan_out_reconciliation_v1').mockResolvedValue({
      ok: true,
      expected: 3,
      scanned: 3,
      discrepancies: [],
      run_id: 'rr_test',
    });
    const confirmSpy = vi.spyOn(ds, 'ui_confirm_route_run_departure_v1').mockResolvedValue({
      ok: true,
      departure_confirmed_at: '2026-05-06T08:00:00.000Z',
      run_id: 'rr_test',
    });

    renderWithProviders(<DispatchModule />, { capabilities: ['routes.read'] });

    await waitFor(() => {
      expect(document.querySelector('.run-row.is-active')).not.toBeNull();
    });

    const reconcileButton = screen.getByRole('button', { name: /Reconcile scan-out/i });
    const confirmButton = screen.getByRole('button', { name: /Confirm departure/i });
    expect(reconcileButton).toBeDisabled();
    expect(confirmButton).toBeDisabled();
    expect(reconcileButton).toHaveAttribute(
      'title',
      'Route update permission required to reconcile scan-out.',
    );

    await user.click(reconcileButton);
    await user.click(confirmButton);
    expect(reconcileSpy).not.toHaveBeenCalled();
    expect(confirmSpy).not.toHaveBeenCalled();
  }, 10000);
});
