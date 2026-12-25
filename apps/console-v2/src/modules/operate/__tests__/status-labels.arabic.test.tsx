// Driver, vehicle, stop and label job statuses read in the console language, never as stored values.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import * as ds from '@/lib/data-source';
import DispatchContextDrawer from '../dispatch-context-drawer';
import { RouteTab } from '../shipment-tabs';
import { ShipmentContextPanel, type Shipment } from '../shipments';

const SHIPMENT = { id: 'shp_1', tracking_number: 'SHP-1', status: 'pending', service_type: 'standard' };

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem('console-v2.locale');
});

function mockLists(rowsByResource: Record<string, Record<string, unknown>[]>) {
  vi.spyOn(ds, 'ui_list_resource_v1').mockImplementation(async (resource) => {
    const rows = rowsByResource[resource] ?? [];
    return { rows, total: rows.length, page: 0, page_size: 25 } as never;
  });
  vi.spyOn(ds, 'ui_get_resource_v1').mockImplementation(
    async (resource) => (resource === 'shipments' ? SHIPMENT : null) as never,
  );
}

const valueOf = (label: string) =>
  screen
    .getAllByText(label, { selector: '.kvgrid__key' })
    .at(-1)!
    .parentElement!.querySelector('.kvgrid__val');

describe('dispatch context drawer', () => {
  it.each([
    ['driver', 'drivers', 'suspended', 'Suspended', 'موقوف'],
    ['vehicle', 'vehicle_directory', 'in_maintenance', 'In maintenance', 'في الصيانة'],
    ['vehicle', 'vehicle_directory', 'oos', 'Out of service', 'خارج الخدمة'],
  ] as const)('labels the %s status (%s: %s)', async (area, resource, status, en, ar) => {
    const row = { id: 'row_1', status };
    vi.spyOn(api, 'ui_get_resource_v1').mockResolvedValue(row);
    for (const [locale, label, text] of [
      ['en', 'Status', en],
      ['ar', 'الحالة', ar],
    ] as const) {
      const { unmount } = renderWithProviders(
        <DispatchContextDrawer
          area={area}
          resource={resource}
          id={row.id}
          capability="routes.read"
          fallback={row as never}
          runs={[]}
          activeRun={undefined}
          stops={[]}
          activeStops={[]}
          activeBasketItems={[]}
          activeShipmentCodById={new Map()}
          assignmentByRunId={new Map()}
          codTotalByRunId={new Map()}
          tenantCurrencyIso="SAR"
          routeRunLabel={() => 'R1'}
          driverDisplayName={() => 'D1'}
          vehicleDisplayLabel={() => 'V1'}
          stopLoadScanStatus={() => ({ label: '', tone: 'neutral', scannedAt: null })}
          onOpenRouteContext={vi.fn()}
          onOpenShipmentContext={vi.fn()}
        />,
        { locale, capabilities: ['all'] },
      );
      await screen.findByTestId(`dispatch-${area}-context-drawer`);
      expect(valueOf(label)).toHaveTextContent(new RegExp(`^${text}$`));
      unmount();
    }
  });
});

describe('Route section', () => {
  it.each([
    [{ metadata: { closeout: { state: 'delivered' } } }, 'Delivered', 'تم التسليم'],
    [{ metadata: { closeout: { state: 'failed' } } }, 'Failed attempt', 'محاولة فاشلة'],
    [{ metadata: { closeout: { state: 'open' } } }, 'Open', 'مفتوح'],
    [{ metadata: { closeout: { state: 'unknown' } } }, 'Unknown', 'غير معروف'],
    [{ status: 'in_progress' }, 'In progress', 'قيد التنفيذ'],
    [{}, '—', '—'],
  ])('labels the stop status of %j', async (stop, en, ar) => {
    mockLists({ route_stops: [{ id: 'rs_1', shipment_id: SHIPMENT.id, sequence_order: 1, ...stop }] });
    for (const [locale, label, text] of [
      ['en', 'Status', en],
      ['ar', 'الحالة', ar],
    ] as const) {
      const { unmount } = renderWithProviders(<RouteTab shipment={SHIPMENT as unknown as Shipment} />, {
        locale,
        capabilities: ['all'],
      });
      await screen.findByText(label, { selector: '.kvgrid__key' });
      expect(valueOf(label)).toHaveTextContent(new RegExp(`^${text}$`));
      unmount();
    }
  });
});

describe('Labels section', () => {
  it.each([
    ['pending', 'قيد الانتظار'],
    ['in_progress', 'قيد التنفيذ'],
    ['succeeded', 'نجح'],
    ['failed', 'فشل'],
    ['queued', 'في قائمة الانتظار'],
  ])('labels a %s label job', async (status, text) => {
    mockLists({
      shipment_directory: [{ id: SHIPMENT.id }],
      label_jobs: [{ id: 'lj_1', shipment_id: SHIPMENT.id, status, queued_at: '2026-05-07T08:00:00Z' }],
    });
    renderWithProviders(<ShipmentContextPanel shipmentId={SHIPMENT.id} initialTab="labels" />, {
      locale: 'ar',
      capabilities: ['all'],
    });
    expect(await screen.findByText(text, { selector: 'td, td *' })).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`: ${text}$`))).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(new RegExp(status.replace('_', ' '), 'i'));
  });
});
