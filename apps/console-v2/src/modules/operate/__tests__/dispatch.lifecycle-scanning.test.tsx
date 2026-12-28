import { describe, it, expect, vi } from 'vitest';
import {
  installDispatchLifecycleMocks,
  mockSuccessfulShipmentContextRead,
  mockDispatchScanReadback,
  expectShipmentContextRead,
} from './dispatch.lifecycle.fixtures';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { clearToasts, getToasts } from '@/components/toastStore';
import { DispatchModule } from '@/modules/operate/dispatch';
import userEvent from '@testing-library/user-event';
import * as ds from '@/lib/data-source';

describe('DispatchModule lifecycle wiring', () => {
  installDispatchLifecycleMocks();

  it('records route load scans through the reusable ops scanner panel', async () => {
    const user = userEvent.setup();
    const readbackSpy = mockDispatchScanReadback('scan_route_load_1', { routeStopScanned: true });
    const scanSpy = vi.spyOn(ds, 'record_scan_event_v1').mockResolvedValue({
      ok: true,
      scan_event_id: 'scan_route_load_1',
      created: true,
    });

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    const scanner = await screen.findByTestId('ops-scanner-panel');
    fireEvent.change(within(scanner).getByTestId('ops-scanner-input'), { target: { value: 'SHP-9381201' } });
    await waitFor(() => {
      expect(within(scanner).getByTestId('ops-scanner-match')).toHaveTextContent('Shipment');
    });
    expect(within(scanner).getByRole('button', { name: /Record load scan/i })).toBeEnabled();

    await user.click(within(scanner).getByRole('button', { name: /Record load scan/i }));

    await waitFor(() => expect(scanSpy).toHaveBeenCalledTimes(1));
    const [payload] = scanSpy.mock.calls[0] as [Record<string, unknown>];
    expect(payload).toMatchObject({
      organization_id: expect.stringMatching(/^org_/),
      scan_type: 'load',
      route_run_id: 'run_2841',
      route_stop_id: 'rs_44000',
      shipment_id: 'shp_9381201',
      barcode: 'SHP-9381201',
    });
    expect(readbackSpy).toHaveBeenCalledWith('scan_events', 'scan_route_load_1');
    expect(readbackSpy).toHaveBeenCalledWith('route_stops', 'rs_44000');
  });

  it('does not mark scanner load scans recorded when the backend write fails', async () => {
    clearToasts();
    const user = userEvent.setup();
    const scanSpy = vi.spyOn(ds, 'record_scan_event_v1').mockRejectedValue(new Error('backend unavailable'));

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    const scanner = await screen.findByTestId('ops-scanner-panel');
    const input = within(scanner).getByTestId('ops-scanner-input');
    fireEvent.change(input, { target: { value: 'SHP-9381201' } });
    await waitFor(() => {
      expect(within(scanner).getByTestId('ops-scanner-match')).toHaveTextContent('Shipment');
    });
    await user.click(within(scanner).getByRole('button', { name: /Record load scan/i }));

    await waitFor(() => expect(scanSpy).toHaveBeenCalledTimes(1));
    expect(await within(scanner).findByText('Scan action failed')).toBeInTheDocument();
    expect(input).toHaveValue('SHP-9381201');
    expect(
      getToasts().some((toast) => toast.message.includes('Load scan could not be recorded. Try again.')),
    ).toBe(true);
    expect(within(scanner).queryByText('Shipment recorded')).not.toBeInTheDocument();
    clearToasts();
  });

  it('does not mark scanner load scans recorded when canonical read-back fails after the write', async () => {
    clearToasts();
    const user = userEvent.setup();
    let failReadback = false;
    const realGet = ds.ui_get_resource_v1;
    vi.spyOn(ds, 'ui_get_resource_v1').mockImplementation(async (resource, id) => {
      if (resource === 'scan_events' && id === 'scan_route_load_readback_gap') {
        return {
          id,
          scan_type: 'load',
          created_at: '2026-05-07T10:00:00.000Z',
        };
      }
      if (failReadback && resource === 'route_stops' && id === 'rs_44000') {
        throw new Error('route stop read-back unavailable');
      }
      return realGet(resource, id);
    });
    const scanSpy = vi.spyOn(ds, 'record_scan_event_v1').mockImplementation(async () => {
      return {
        ok: true,
        scan_event_id: 'scan_route_load_readback_gap',
        created: true,
      };
    });

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    const scanner = await screen.findByTestId('ops-scanner-panel');
    const input = within(scanner).getByTestId('ops-scanner-input');
    fireEvent.change(input, { target: { value: 'SHP-9381201' } });
    await waitFor(() => {
      expect(within(scanner).getByTestId('ops-scanner-match')).toHaveTextContent('Shipment');
    });
    failReadback = true;
    await user.click(within(scanner).getByRole('button', { name: /Record load scan/i }));

    await waitFor(() => expect(scanSpy).toHaveBeenCalledTimes(1));
    expect(await within(scanner).findByText('Scan action failed')).toBeInTheDocument();
    expect(input).toHaveValue('SHP-9381201');
    expect(
      getToasts().some((toast) => toast.message.includes('Load scan could not be recorded. Try again.')),
    ).toBe(true);
    expect(getToasts().some((toast) => toast.message.includes('Load scan recorded'))).toBe(false);
    expect(within(scanner).queryByText('Shipment recorded')).not.toBeInTheDocument();
    clearToasts();
  });

  it('does not mark scanner load scans recorded when the backend returns no scan event id', async () => {
    clearToasts();
    const user = userEvent.setup();
    const scanSpy = vi.spyOn(ds, 'record_scan_event_v1').mockResolvedValue({
      ok: true,
      scan_event_id: '',
      created: true,
    } as Awaited<ReturnType<typeof ds.record_scan_event_v1>>);

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    const scanner = await screen.findByTestId('ops-scanner-panel');
    const input = within(scanner).getByTestId('ops-scanner-input');
    fireEvent.change(input, { target: { value: 'SHP-9381201' } });
    await waitFor(() => {
      expect(within(scanner).getByTestId('ops-scanner-match')).toHaveTextContent('Shipment');
    });
    await user.click(within(scanner).getByRole('button', { name: /Record load scan/i }));

    await waitFor(() => expect(scanSpy).toHaveBeenCalledTimes(1));
    expect(await within(scanner).findByText('Scan action failed')).toBeInTheDocument();
    expect(input).toHaveValue('SHP-9381201');
    expect(
      getToasts().some((toast) => toast.message.includes('Load scan could not be recorded. Try again.')),
    ).toBe(true);
    expect(within(scanner).queryByText('Shipment recorded')).not.toBeInTheDocument();
    clearToasts();
  });

  it('does not mark scanner load scans recorded when the route-stop scan projection stays missing', async () => {
    clearToasts();
    const user = userEvent.setup();
    const realGet = ds.ui_get_resource_v1;
    vi.spyOn(ds, 'ui_get_resource_v1').mockImplementation(async (resource, id) => {
      if (resource === 'scan_events' && id === 'scan_route_load_stale_projection') {
        return { id, scan_type: 'load', created_at: '2026-05-07T10:00:00.000Z' };
      }
      if (resource === 'route_stops' && id === 'rs_44000') {
        const row = await realGet<Record<string, unknown>>(resource, id);
        return {
          ...(row ?? {}),
          id,
          load_scan_count: 0,
          load_scan_status: null,
          last_load_scanned_at: null,
        };
      }
      return realGet<Record<string, unknown>>(resource, id);
    });
    const scanSpy = vi.spyOn(ds, 'record_scan_event_v1').mockResolvedValue({
      ok: true,
      scan_event_id: 'scan_route_load_stale_projection',
      created: true,
    });

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    const scanner = await screen.findByTestId('ops-scanner-panel');
    const input = within(scanner).getByTestId('ops-scanner-input');
    fireEvent.change(input, { target: { value: 'SHP-9381201' } });
    await waitFor(() => {
      expect(within(scanner).getByTestId('ops-scanner-match')).toHaveTextContent('Shipment');
    });
    await user.click(within(scanner).getByRole('button', { name: /Record load scan/i }));

    await waitFor(() => expect(scanSpy).toHaveBeenCalledTimes(1));
    expect(await within(scanner).findByText('Scan action failed')).toBeInTheDocument();
    expect(input).toHaveValue('SHP-9381201');
    expect(
      getToasts().some((toast) => toast.message.includes('Load scan could not be recorded. Try again.')),
    ).toBe(true);
    expect(getToasts().some((toast) => toast.message.includes('Load scan recorded'))).toBe(false);
    expect(within(scanner).queryByText('Shipment recorded')).not.toBeInTheDocument();
    clearToasts();
  });

  it('locks route-stop scanner shipment matches until the shipment row reads back', async () => {
    const user = userEvent.setup();
    const realList = ds.ui_list_resource_complete;
    const realGet = ds.ui_get_resource_v1;
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      const result = await realList(resource, opts);
      if (resource !== 'shipments') return result;
      return {
        ...result,
        rows: result.rows.filter((row) => (row as Record<string, unknown>).id !== 'shp_9381201'),
        total: Math.max(0, result.total - 1),
      };
    });
    vi.spyOn(ds, 'ui_get_resource_v1').mockImplementation(async (resource, id) => {
      if (resource === 'shipments' && id === 'shp_9381201') return null;
      return realGet(resource, id);
    });

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    const scanner = await screen.findByTestId('ops-scanner-panel');
    fireEvent.change(within(scanner).getByTestId('ops-scanner-input'), { target: { value: 'shp_9381201' } });
    await waitFor(() => {
      expect(within(scanner).getByTestId('ops-scanner-match')).toHaveTextContent('Shipment');
    });
    expect(
      within(scanner).getByText('Shipment details must load before this scan can be recorded.'),
    ).toBeInTheDocument();
    expect(within(scanner).getByRole('button', { name: /Record load scan/i })).toBeDisabled();
    expect(within(scanner).queryByRole('button', { name: /Open Shipment context/i })).not.toBeInTheDocument();
  });

  it('keeps focused route-stop handoff visible when enrichment reads fail', async () => {
    const realList = ds.ui_list_resource_complete;
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      if (resource === 'vehicle_directory') {
        throw new Error('vehicle directory unavailable');
      }
      return realList(resource, opts);
    });
    window.history.pushState(null, '', '/operate/dispatch?route_stop=rs_44000');

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    expect(await screen.findByTestId('ops-scanner-panel')).toBeInTheDocument();
    await waitFor(() => {
      expect(document.querySelectorAll('.run-row').length).toBeGreaterThan(0);
    });
    expect(screen.queryByText('Dispatch data did not load')).not.toBeInTheDocument();
    expect(screen.getByTestId('dispatch-enrichment-read-warning')).toHaveTextContent(
      'You can still work on runs',
    );
    await waitFor(() => {
      expect(screen.getByRole('checkbox', { name: 'Select stop 1' })).toBeChecked();
    });
  });

  it('opens shipment context in place from the Dispatch scanner shipment reference', async () => {
    const user = userEvent.setup();
    const shipmentReadSpy = mockSuccessfulShipmentContextRead();
    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    const scanner = await screen.findByTestId('ops-scanner-panel');
    fireEvent.change(within(scanner).getByTestId('ops-scanner-input'), { target: { value: 'SHP-9381201' } });
    const reference = await within(scanner).findByRole('button', {
      name: /Open Shipment context SHP-9381201/i,
    });

    await user.click(reference);

    const drawer = await waitFor(() => {
      const el = document.querySelector('.drawer') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(window.location.pathname).toBe('/operate/dispatch');
    expect(window.location.search).toBe('');
    expect(await within(drawer).findByRole('tab', { name: 'Timeline' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expectShipmentContextRead(drawer, shipmentReadSpy);
    expect(document.querySelector('.pane')).not.toBeNull();
  });

  it('does not render fallback shipment context when the live shipment read fails', async () => {
    const user = userEvent.setup();
    const realGet = ds.ui_get_resource_v1;
    let failDrawerShipmentRead = false;
    vi.spyOn(ds, 'ui_get_resource_v1').mockImplementation(async (resource, id) => {
      if (failDrawerShipmentRead && resource === 'shipments' && id === 'shp_9381201') {
        throw new Error('shipment read unavailable');
      }
      return realGet(resource, id);
    });

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    const scanner = await screen.findByTestId('ops-scanner-panel');
    fireEvent.change(within(scanner).getByTestId('ops-scanner-input'), { target: { value: 'SHP-9381201' } });
    await waitFor(() => {
      expect(within(scanner).getByTestId('ops-scanner-match')).toHaveTextContent('Shipment');
    });
    const reference = await within(scanner).findByRole('button', {
      name: /Open Shipment context SHP-9381201/i,
    });
    expect(reference).toBeEnabled();

    failDrawerShipmentRead = true;
    await user.click(reference);

    const drawer = await waitFor(() => {
      const el = document.querySelector('.drawer') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    expect(await within(drawer).findByText('Shipment context unavailable')).toBeInTheDocument();
    expect(
      within(drawer).getByText('This section could not load. Try again or reload the page.'),
    ).toBeInTheDocument();
    expect(within(drawer).queryByRole('tab', { name: 'Timeline' })).not.toBeInTheDocument();
  });

  it.each([
    {
      code: 'bsk_ruh_north_001',
      action: /Open basket/i,
      drawerTestId: 'dispatch-basket-context-drawer',
      drawerText: /Shipments in this basket on this run/i,
      kind: 'Basket',
      resource: 'baskets',
      resourceId: 'bsk_ruh_north_001',
      markerField: 'label',
      marker: 'READ-BACKED-BASKET-001',
    },
    {
      code: 'Khalid Al-Otaibi',
      action: /Open driver/i,
      drawerTestId: 'dispatch-driver-context-drawer',
      drawerText: /Driver shipments/i,
      kind: 'Driver',
      resource: 'drivers',
      resourceId: 'usr_dr_khalid',
      markerField: 'name',
      marker: 'READ-BACKED-DRIVER-001',
    },
    {
      code: 'veh_van_118',
      action: /Open vehicle/i,
      drawerTestId: 'dispatch-vehicle-context-drawer',
      drawerText: /Vehicle shipments/i,
      kind: 'Vehicle',
      resource: 'vehicle_directory',
      resourceId: 'veh_van_118',
      markerField: 'code',
      marker: 'READ-BACKED-VEHICLE-001',
    },
    {
      code: 'RUN-2841',
      action: /Open run/i,
      drawerTestId: 'dispatch-route-context-drawer',
      drawerText: /Run shipments/i,
      kind: 'Run',
      resource: 'route_runs',
      resourceId: 'run_2841',
      markerField: 'planned_date',
      marker: 'READ-BACKED-ROUTE-001',
    },
  ])(
    'opens $kind scanner references as in-place Dispatch context instead of routing away',
    async ({ code, action, drawerTestId, drawerText, kind, resource, resourceId, markerField, marker }) => {
      const user = userEvent.setup();
      const realGet = ds.ui_get_resource_v1;
      const getResourceSpy = vi
        .spyOn(ds, 'ui_get_resource_v1')
        .mockImplementation(async (requestedResource, id) => {
          const row = await realGet<Record<string, unknown>>(requestedResource, id);
          if (requestedResource === resource && id === resourceId && row) {
            return {
              ...row,
              [markerField]: marker,
            };
          }
          return row;
        });
      renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

      const scanner = await screen.findByTestId('ops-scanner-panel');
      fireEvent.change(within(scanner).getByTestId('ops-scanner-input'), { target: { value: code } });
      await waitFor(() => {
        expect(within(scanner).getByTestId('ops-scanner-match')).toHaveTextContent(kind);
      });

      const actionButtons = within(scanner).getAllByRole('button', { name: action });
      const submitAction = actionButtons.find((button) => button.getAttribute('type') === 'submit');
      expect(submitAction).toBeTruthy();
      expect(submitAction).toBeEnabled();
      await user.click(submitAction!);

      const drawer = await screen.findByTestId(drawerTestId);
      expect(drawer).toHaveTextContent(drawerText);
      await waitFor(() => {
        expect(
          getResourceSpy.mock.calls.some(
            ([requestedResource, id]) => requestedResource === resource && id === resourceId,
          ),
        ).toBe(true);
      });
      expect(await within(drawer).findByText(marker)).toBeInTheDocument();
      expect(window.location.pathname).toBe('/operate/dispatch');
      expect(window.location.search).toBe('');
      expect(document.querySelector('.pane')).not.toBeNull();
    },
  );

  it.each([
    {
      code: 'bsk_ruh_north_001',
      action: /Open basket/i,
      kind: 'Basket',
      resource: 'baskets',
      resourceId: 'bsk_ruh_north_001',
      unavailable: 'Basket details are not available',
    },
    {
      code: 'Khalid Al-Otaibi',
      action: /Open driver/i,
      kind: 'Driver',
      resource: 'drivers',
      resourceId: 'usr_dr_khalid',
      unavailable: 'Driver details are not available',
    },
    {
      code: 'veh_van_118',
      action: /Open vehicle/i,
      kind: 'Vehicle',
      resource: 'vehicle_directory',
      resourceId: 'veh_van_118',
      unavailable: 'Vehicle details are not available',
    },
    {
      code: 'RUN-2841',
      action: /Open run/i,
      kind: 'Run',
      resource: 'route_runs',
      resourceId: 'run_2841',
      unavailable: 'Run details are not available',
    },
  ])(
    'fails closed when $kind context refetch fails',
    async ({ code, action, kind, resource, resourceId, unavailable }) => {
      const user = userEvent.setup();
      const realGet = ds.ui_get_resource_v1;
      let failContextRead = false;
      vi.spyOn(ds, 'ui_get_resource_v1').mockImplementation(async (requestedResource, id) => {
        if (failContextRead && requestedResource === resource && id === resourceId) {
          throw new Error(`${resource} read unavailable`);
        }
        return realGet(requestedResource, id);
      });

      renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

      const scanner = await screen.findByTestId('ops-scanner-panel');
      fireEvent.change(within(scanner).getByTestId('ops-scanner-input'), { target: { value: code } });
      await waitFor(() => {
        expect(within(scanner).getByTestId('ops-scanner-match')).toHaveTextContent(kind);
      });

      const actionButtons = within(scanner).getAllByRole('button', { name: action });
      const submitAction = actionButtons.find((button) => button.getAttribute('type') === 'submit');
      expect(submitAction).toBeTruthy();
      expect(submitAction).toBeEnabled();

      failContextRead = true;
      await user.click(submitAction!);

      const drawer = await waitFor(() => {
        const el = document.querySelector('.drawer') as HTMLElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      expect(await within(drawer).findByText(unavailable)).toBeInTheDocument();
      expect(within(drawer).getByText(`${resource} read unavailable`)).toBeInTheDocument();
      expect(drawer.querySelector('[data-testid$="-context-drawer"]')).toBeNull();
    },
  );

  it('matches the active route scanner by backend directory run code', async () => {
    const user = userEvent.setup();
    const realList = ds.ui_list_resource_complete;
    const listSpy = vi.spyOn(ds, 'ui_list_resource_complete');
    listSpy.mockImplementation(async (resource, opts) => {
      const result = await realList(resource, opts);
      if (resource !== 'route_run_directory') return result;
      return {
        ...result,
        rows: result.rows.map((row) =>
          String((row as Record<string, unknown>).id) === 'run_2841'
            ? { ...row, run_display_id: 'DIR-ROUTE-2841' }
            : row,
        ),
      };
    });

    try {
      renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

      const scanner = await screen.findByTestId('ops-scanner-panel');
      fireEvent.change(within(scanner).getByTestId('ops-scanner-input'), {
        target: { value: 'DIR-ROUTE-2841' },
      });

      await waitFor(() => {
        const match = within(scanner).getByTestId('ops-scanner-match');
        expect(match).toHaveTextContent('Run');
        expect(match).toHaveTextContent('DIR-ROUTE-2841');
      });
    } finally {
      listSpy.mockRestore();
    }
  });

  it('records unmatched scanner codes as unexpected route-load scans', async () => {
    const user = userEvent.setup();
    const readbackSpy = mockDispatchScanReadback('scan_route_load_unexpected_1');
    const scanSpy = vi.spyOn(ds, 'record_scan_event_v1').mockResolvedValue({
      ok: true,
      scan_event_id: 'scan_route_load_unexpected_1',
      created: true,
    });

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    const scanner = await screen.findByTestId('ops-scanner-panel');
    fireEvent.change(within(scanner).getByTestId('ops-scanner-input'), {
      target: { value: 'unexpected-box-9' },
    });
    await waitFor(() => {
      expect(within(scanner).getByTestId('ops-scanner-no-match')).toHaveTextContent('unexpected load scan');
    });
    await user.click(within(scanner).getByRole('button', { name: /Record unexpected load scan/i }));

    await waitFor(() => expect(scanSpy).toHaveBeenCalledTimes(1));
    const [payload] = scanSpy.mock.calls[0] as [Record<string, unknown>];
    expect(payload).toMatchObject({
      organization_id: expect.stringMatching(/^org_/),
      scan_type: 'load',
      route_run_id: 'run_2841',
      barcode: 'UNEXPECTED-BOX-9',
      metadata: expect.objectContaining({
        source: 'console_v2_dispatch',
        action: 'unexpected_route_load_scan',
        classification: 'unexpected',
      }),
    });
    expect(payload).not.toHaveProperty('route_stop_id');
    expect(payload).not.toHaveProperty('shipment_id');
    expect(readbackSpy).toHaveBeenCalledWith('scan_events', 'scan_route_load_unexpected_1');
  });

  it('does not mark unmatched scanner codes recorded when scan-event readback is missing', async () => {
    clearToasts();
    const user = userEvent.setup();
    const realGet = ds.ui_get_resource_v1;
    vi.spyOn(ds, 'ui_get_resource_v1').mockImplementation(async (resource, id) => {
      if (resource === 'scan_events' && id === 'scan_route_load_unexpected_missing') {
        return null;
      }
      return realGet<Record<string, unknown>>(resource, id);
    });
    const scanSpy = vi.spyOn(ds, 'record_scan_event_v1').mockResolvedValue({
      ok: true,
      scan_event_id: 'scan_route_load_unexpected_missing',
      created: true,
    });

    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    const scanner = await screen.findByTestId('ops-scanner-panel');
    const input = within(scanner).getByTestId('ops-scanner-input');
    fireEvent.change(input, { target: { value: 'unexpected-box-9' } });
    await waitFor(() => {
      expect(within(scanner).getByTestId('ops-scanner-no-match')).toHaveTextContent('unexpected load scan');
    });
    await user.click(within(scanner).getByRole('button', { name: /Record unexpected load scan/i }));

    await waitFor(() => expect(scanSpy).toHaveBeenCalledTimes(1));
    expect(await within(scanner).findByText('Scan action failed')).toBeInTheDocument();
    expect(input).toHaveValue('unexpected-box-9');
    expect(
      getToasts().some((toast) =>
        toast.message.includes('Unexpected scan could not be recorded. Try again.'),
      ),
    ).toBe(true);
    expect(within(scanner).queryByText('Unexpected scan recorded')).not.toBeInTheDocument();
    clearToasts();
  });
});
