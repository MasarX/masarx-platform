// dispatch-context-drawer.tsx — Lazy-loaded scanner context drawer bodies for Dispatch.
// Extracted from dispatch.tsx (mirroring zones-drawer.tsx) so the Dispatch entry chunk
// stays well under its bundle-size budget when the phone layout is added (#466).

import { useMemo, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { assignmentLabel, stopKindLabel } from '@/lib/decision-labels';
import { CAP } from '@/lib/capabilities';
import { fill, NUMERIC_DATE_TIME, useI18n, type Translate } from '@/lib/i18n';
import { useResource, useResourceRowsByIds } from '@/lib/queries';
import type {
  BasketItemLookupRow,
  BasketLookupRow,
  DriverLookupRow,
  RouteRunAssignmentRow,
  RouteRunRow,
  RouteStopRow,
  ShipmentCodLookupRow,
  VehicleLookupRow,
} from './dispatch';
import { useRunStops } from './dispatch-run-stops';

export type DispatchContextArea = 'route' | 'basket' | 'driver' | 'vehicle';

export interface DispatchContextDrawerProps {
  area: DispatchContextArea;
  resource: string;
  id: string;
  fallback: RouteRunRow | BasketLookupRow | DriverLookupRow | VehicleLookupRow;
  capability: string;
  runs: RouteRunRow[];
  activeRun: RouteRunRow | undefined;
  activeStops: RouteStopRow[];
  activeBasketItems: BasketItemLookupRow[];
  activeShipmentCodById: Map<string, ShipmentCodLookupRow>;
  assignmentByRunId: Map<string, RouteRunAssignmentRow>;
  codTotalByRunId: Map<string, number>;
  tenantCurrencyIso: string | null;
  routeRunLabel: (runId: string) => string;
  driverDisplayName: (driverId: string | null | undefined) => string;
  vehicleDisplayLabel: (vehicleId: string | null | undefined) => string;
  stopLoadScanStatus: (stop: RouteStopRow) => {
    label: string;
    tone: ChipKind;
    scannedAt: string | null;
  };
  onOpenRouteContext: (routeRunId: string) => void;
  onOpenShipmentContext: (shipmentId: string) => void;
}

function shipmentShortLabel(id: string | null | undefined, t: Translate): string {
  const suffix = String(id ?? '')
    .slice(-6)
    .toUpperCase();
  return suffix ? fill(t('dispatch.shipmentShort'), { suffix }) : t('dispatch.shipmentBare');
}

function readErrorMessage(reason: unknown, t: Translate): string {
  return reason instanceof Error && reason.message ? reason.message : t('dispatch.readError');
}

function isPermissionDeniedError(error: unknown): boolean {
  const message = String(error instanceof Error ? error.message : (error ?? '')).toLowerCase();
  return (
    message.includes('permission') ||
    message.includes('capability') ||
    message.includes('denied') ||
    message.includes('forbidden')
  );
}

function departureConfirmedAt(run: Pick<RouteRunRow, 'metadata'> | null | undefined): string | null {
  const departure = run?.metadata?.route_departure;
  if (!departure || typeof departure !== 'object' || Array.isArray(departure)) return null;
  const confirmedAt = (departure as Record<string, unknown>).confirmed_at;
  return typeof confirmedAt === 'string' && confirmedAt.trim() ? confirmedAt : null;
}

export default function DispatchContextDrawer(props: DispatchContextDrawerProps) {
  const {
    area,
    resource,
    id,
    fallback,
    capability,
    runs,
    activeRun,
    activeStops,
    activeBasketItems,
    activeShipmentCodById,
    assignmentByRunId,
    codTotalByRunId,
    tenantCurrencyIso,
    routeRunLabel,
    driverDisplayName,
    vehicleDisplayLabel,
    stopLoadScanStatus,
    onOpenRouteContext,
    onOpenShipmentContext,
  } = props;

  const { t, fmtDateTime, fmtNumber } = useI18n();
  const query = useResource<Record<string, unknown>>(resource, id);
  const ownerKey = area === 'driver' ? 'driver_user_id' : area === 'vehicle' ? 'vehicle_id' : null;
  const linkedRun = !ownerKey
    ? undefined
    : activeRun?.[ownerKey] === id
      ? activeRun
      : runs.find((run) => run[ownerKey] === id);
  const linkedRunId = area === 'route' ? id : linkedRun?.id;
  const runStops = useRunStops(useMemo(() => (linkedRunId ? [linkedRunId] : []), [linkedRunId]));
  const linkedShipmentsQuery = useResourceRowsByIds<ShipmentCodLookupRow>(
    'shipments',
    runStops.stops.map((stop) => stop.shipment_id),
  );
  const linkedShipmentById = new Map((linkedShipmentsQuery.data?.rows ?? []).map((row) => [row.id, row]));

  function formatContextDate(value: unknown): string {
    if (!value) return '—';
    const date = new Date(String(value));
    return Number.isNaN(date.getTime()) ? String(value) : fmtDateTime(date, NUMERIC_DATE_TIME);
  }

  function linkedShipmentButtons(linkedStops: RouteStopRow[], emptyLabel: string): ReactNode {
    if (!linkedStops.length) {
      return <div className="state__hint">{emptyLabel}</div>;
    }
    return (
      <div style={{ display: 'grid', gap: 8 }}>
        {linkedStops
          .slice()
          .sort((a, b) => a.sequence_order - b.sequence_order)
          .map((stop) => {
            const shipment =
              linkedShipmentById.get(stop.shipment_id) ?? activeShipmentCodById.get(stop.shipment_id);
            const scan = stopLoadScanStatus(stop);
            return (
              <div
                key={stop.id}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'minmax(0, 1fr) auto',
                  gap: 8,
                  alignItems: 'center',
                  border: '1px solid var(--line)',
                  borderRadius: 8,
                  padding: 10,
                }}
              >
                <div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <strong>{shipment?.tracking_number ?? shipmentShortLabel(stop.shipment_id, t)}</strong>
                    <Chip size="xs" kind={scan.tone} label={scan.label} />
                  </div>
                  <div className="state__hint">
                    {fill(t('dispatch.context.stopLine'), {
                      seq: fmtNumber(stop.sequence_order),
                      kind: stopKindLabel(stop.stop_kind, t),
                      window: formatContextDate(stop.planned_window_start_at),
                    })}
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  kind="ghost"
                  iconName="eye"
                  label={t('dispatch.context.openShipment')}
                  capability={CAP.SHIPMENTS_READ}
                  onClick={() => onOpenShipmentContext(stop.shipment_id)}
                />
              </div>
            );
          })}
      </div>
    );
  }

  if (query.error) {
    const denied = isPermissionDeniedError(query.error);
    return (
      <StateView
        kind={denied ? 'denied' : 'error'}
        title={t(`dispatch.context.${area}.unavailable`)}
        hint={readErrorMessage(query.error, t)}
        capability={denied ? capability : undefined}
      />
    );
  }

  const row = query.data ?? (query.isLoading ? fallback : null);
  if (!row && query.isLoading) return <StateView kind="loading" />;
  if (!row) {
    return (
      <StateView
        kind="empty"
        title={t(`dispatch.context.${area}.notFound`)}
        hint={t(`dispatch.context.${area}.notFoundHint`)}
      />
    );
  }

  let rows: KvRow[] = [];
  let linkedStops = runStops.stops;
  const linkedStopCount = runStops.isLoading ? '—' : linkedStops.length;

  if (area === 'route') {
    const run = row as RouteRunRow;
    const assignment = assignmentByRunId.get(id);
    const confirmedAt = departureConfirmedAt(run);
    rows = [
      { key: 'route', label: t('dispatch.kv.route'), value: routeRunLabel(id), mono: true },
      { key: 'status', label: t('dispatch.kv.status'), value: run.status, lookup: 'route_run_status' },
      {
        key: 'planned_date',
        label: t('dispatch.kv.plannedDate'),
        value: run.planned_date ?? '—',
        mono: true,
      },
      { key: 'driver', label: t('dispatch.kv.driver'), value: driverDisplayName(run.driver_user_id) },
      { key: 'vehicle', label: t('dispatch.kv.vehicle'), value: vehicleDisplayLabel(run.vehicle_id) },
      { key: 'stops', label: t('dispatch.kv.stops'), value: linkedStopCount, mono: true },
      {
        key: 'cod_total',
        label: t('dispatch.kv.codOnRun'),
        value: `${tenantCurrencyIso ?? '—'} ${codTotalByRunId.get(id) ?? 0}`,
        mono: true,
      },
      {
        key: 'assignment_mode',
        label: t('dispatch.kv.assignmentMode'),
        value: assignment?.assignment_mode ? assignmentLabel(assignment.assignment_mode, t) : '—',
      },
      {
        key: 'assignment_status',
        label: t('dispatch.kv.assignmentStatus'),
        value: assignment?.assignment_status ? assignmentLabel(assignment.assignment_status, t) : '—',
      },
      {
        key: 'departure',
        label: t('dispatch.kv.departure'),
        value: confirmedAt
          ? fill(t('dispatch.context.confirmedAt'), { date: formatContextDate(confirmedAt) })
          : t('dispatch.context.notConfirmed'),
      },
    ];
  } else if (area === 'basket') {
    const basket = row as BasketLookupRow;
    const shipmentIdsInBasket = new Set(
      activeBasketItems.filter((item) => item.basket_id === id).map((item) => item.shipment_id),
    );
    linkedStops = activeStops.filter((stop) => shipmentIdsInBasket.has(stop.shipment_id));
    rows = [
      {
        key: 'label',
        label: t('dispatch.kv.basket'),
        value: basket.label ?? basket.code ?? t('dispatch.basketFallback'),
      },
      {
        key: 'code',
        label: t('dispatch.kv.code'),
        value: basket.code ?? basket.barcode ?? '—',
        mono: true,
      },
      {
        key: 'type',
        label: t('dispatch.kv.type'),
        value: basket.basket_type ?? '—',
        lookup: basket.basket_type ? 'basket_type' : undefined,
      },
      {
        key: 'state',
        label: t('dispatch.kv.state'),
        value: basket.state ?? '—',
        lookup: basket.state ? 'basket_state' : undefined,
      },
      {
        key: 'capacity',
        label: t('dispatch.kv.capacity'),
        value: `${basket.current_count ?? linkedStops.length} / ${basket.capacity_count ?? '—'}`,
        mono: true,
      },
      {
        key: 'active_route_shipments',
        label: t('dispatch.kv.onActiveRoute'),
        value: linkedStops.length,
        mono: true,
      },
    ];
  } else if (area === 'driver') {
    const driver = row as DriverLookupRow;
    rows = [
      { key: 'name', label: t('dispatch.kv.driver'), value: driver.name ?? driverDisplayName(driver.id) },
      {
        key: 'driver_code',
        label: t('dispatch.kv.driverCode'),
        value: driver.driver_code ?? '—',
        mono: true,
      },
      {
        key: 'status',
        label: t('dispatch.kv.status'),
        value: driver.status ?? '—',
        lookup: driver.status ? 'driver_status' : undefined,
      },
      { key: 'phone', label: t('dispatch.kv.phone'), value: driver.phone ?? '—', mono: true },
      { key: 'email', label: t('dispatch.kv.email'), value: driver.user_email ?? '—', mono: true },
      {
        key: 'route',
        label: t('dispatch.kv.route'),
        value: linkedRun ? routeRunLabel(linkedRun.id) : t('dispatch.context.noRoute'),
      },
      {
        key: 'vehicle',
        label: t('dispatch.kv.vehicle'),
        value: linkedRun ? vehicleDisplayLabel(linkedRun.vehicle_id) : '—',
      },
      { key: 'stops', label: t('dispatch.kv.assignedStops'), value: linkedStopCount, mono: true },
    ];
  } else {
    const vehicle = row as VehicleLookupRow;
    rows = [
      { key: 'vehicle', label: t('dispatch.kv.vehicle'), value: vehicleDisplayLabel(vehicle.id) },
      {
        key: 'plate',
        label: t('dispatch.kv.plate'),
        value: vehicle.plate_number ?? vehicle.plate ?? '—',
        mono: true,
      },
      { key: 'code', label: t('dispatch.kv.code'), value: vehicle.code ?? '—', mono: true },
      {
        key: 'type',
        label: t('dispatch.kv.type'),
        value: vehicle.vehicle_type_label ?? vehicle.type_name ?? '—',
      },
      {
        key: 'status',
        label: t('dispatch.kv.status'),
        value: vehicle.status ?? '—',
        lookup: vehicle.status ? 'vehicle_status' : undefined,
      },
      {
        key: 'route',
        label: t('dispatch.kv.route'),
        value: linkedRun ? routeRunLabel(linkedRun.id) : t('dispatch.context.noRoute'),
      },
      {
        key: 'driver',
        label: t('dispatch.kv.driver'),
        value: linkedRun ? driverDisplayName(linkedRun.driver_user_id) : '—',
      },
      { key: 'stops', label: t('dispatch.kv.routeStops'), value: linkedStopCount, mono: true },
    ];
  }

  return (
    <div data-testid={`dispatch-${area}-context-drawer`} style={{ display: 'grid', gap: 14 }}>
      <p className="state__hint" style={{ margin: 0 }}>
        {t(`dispatch.context.${area}.intro`)}
      </p>
      <KvGrid rows={rows} />
      {ownerKey && linkedRunId ? (
        <Button
          type="button"
          kind="ghost"
          iconName="route"
          label={t('dispatch.context.inspectRoute')}
          capability={CAP.ROUTES_READ}
          onClick={() => onOpenRouteContext(linkedRunId)}
        />
      ) : null}
      <div>
        <h3 className="state__title" style={{ margin: '0 0 8px' }}>
          {t(`dispatch.context.${area}.shipments`)}
        </h3>
        {runStops.isLoading ? (
          <StateView kind="loading" />
        ) : runStops.error ? (
          <StateView kind="error" hint={readErrorMessage(runStops.error, t)} />
        ) : (
          linkedShipmentButtons(linkedStops, t(`dispatch.context.${area}.empty`))
        )}
      </div>
    </div>
  );
}
