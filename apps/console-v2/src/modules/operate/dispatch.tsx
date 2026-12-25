// dispatch.tsx — Operator Dispatch Canvas (3-pane: runs / stops / insight rail).
//
// Backed by:
//   - public.route_runs / route_run_assignments (202604061430)
//   - public.route_stops                          (202601231130)
//   - public.vehicles + vehicle_assignments       (202601231000)
//   - api.ui_execute_route_stop_reassign_v1       (202604101715)
//   - api.ui_execute_route_run_assign_v1          (202604061430)
//   - api.ui_confirm_route_run_departure_v1       (202604101500)
//   - public.route_run_scan_out_reconciliation_v1 (202604101500)
//   - resolve_settings('route_assignment_policy') (ladder; resolve_settings_merged)
//
// All mutations go through TanStack Query mutation hooks (cache invalidation,
// retry policy, devtools), never directly through `api.*`.

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useRouter } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { type ChipKind } from '@/components/Chip';
import {
  ConflictProvider,
  ConflictToast,
  LiveChip,
  NewRowsStrip,
  StaleBanner,
  StaleLabel,
  useWritePause,
} from '@/components/LiveStatus';
import { PageHeader } from '@/components/PageHeader';
import { Icon } from '@/components/Icon';
import { StateView } from '@/components/StateView';
import { Dot } from '@/components/Dot';
import { ReferencePicker } from '@/components/ReferencePicker';
import { type RouteStopMapGeocode } from '@/components/RouteStopMap';
import {
  OpsScannerPanel,
  type OpsScannerCandidate,
  type OpsScannerMatch,
  type OpsScannerNoMatch,
} from '@/components/OpsScannerPanel';
import { openShipmentContextDrawer } from '@/modules/operate/shipment-drawer';
import type { Shipment } from '@/modules/operate/shipments';
import {
  useDashboardPeriodFigures,
  useCompleteResourceList,
  useResourceListsByFilters,
  useResourceRowsByIds,
  useResolveSettings,
  useExecuteRouteStopReassign,
  useExecuteRouteRunAssign,
  useExecuteRouteRunAssignmentResponse,
  useConfirmRouteRunDeparture,
  useReconcileRouteRunScanOut,
  useTransitionTask,
  useScanEvent,
  useResolveMobilePolicy,
  qk,
} from '@/lib/queries';
import { useDrawer, useModal } from '@/hooks/useOverlay';
import { pushToast } from '@/components/toastStore';
import { useCapability, useIdentity } from '@/lib/identity';
import { HOUR_MINUTE, fill, useFmtList, useI18n } from '@/lib/i18n';
import { assignmentLabel, stopKindLabel } from '@/lib/decision-labels';
import { humanizeToken } from '@/lib/display-text';
import { useLiveConnection } from '@/lib/live-connection';
import { useEditConflict, useHeldRows } from './live-rows';
import { routeLoadScanFailureKey } from './route-load-scan';
import {
  ui_get_resource_v1,
  ui_list_resource_complete,
  type RouteRunAssignmentResponseParams,
  type RouteRunAssignTarget,
} from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { readUrlParam, useUrlSource } from '@/lib/url-params';

import {
  ALTERNATE_CAPACITY_ASSIGNMENT_MODE,
  type BasketItemLookupRow,
  type BasketLookupRow,
  dispatchMutationErrorMessage,
  dispatchReadErrorMessage,
  type DispatchRefreshSnapshot,
  dispatchRunDriverLabel,
  shipmentShortLabel,
  type DispatchRunView,
  type DispatchStopView,
  dispatchText,
  type DriverLookupRow,
  isDriverAssignableToRouteRun,
  isRouteStopExecuteTask,
  type MapPolicyValue,
  nonBlankText,
  objectRecord,
  routeAssignmentExpectedStatus,
  type RouteAssignmentResponseAction,
  routeAssignmentResponseActionLabel,
  routeRunAlternateCapacityIsVisibleInDispatch,
  routeRunAlternateCapacityRequest,
  type RouteRunAssignmentEventRow,
  routeRunAssignmentIsVisibleInDispatch,
  routeRunAssignmentModeIsPartner,
  routeRunAssignmentResponseIsVisibleInDispatch,
  type RouteRunAssignmentRow,
  routeRunAssignTargetForDriver,
  routeRunDepartureConfirmedAt,
  routeRunDirectoryDisplayId,
  type RouteRunDirectoryRow,
  routeRunDispatchGateFingerprint,
  routeRunIsFinished,
  type RouteRunRow,
  routeRunStopFingerprint,
  routeRunTenantActionDisabledReason,
  routeStopCloseoutActionMatches,
  routeStopCloseoutDisabledReason,
  routeStopDeliveryOption,
  routeStopIsLoaded,
  routeStopLoadScanStatus,
  routeStopPodProofRequirements,
  type RouteStopReassignEventRow,
  routeStopReassignOwnerTargetForRun,
  routeStopReassignResultTargetRunId,
  routeStopResult,
  type RouteStopRow,
  type RouteStopTaskRow,
  routeStopTenantActionDisabledReason,
  type ScanOutGateSnapshot,
  shipmentAddressIdForDispatchMap,
  type ShipmentCodLookupRow,
  type ShipmentContactLookupRow,
  statusLabel,
  statusTone,
  type VehicleLookupRow,
} from './dispatch-model';
import { openStopCloseoutModal } from './dispatch-stop-closeout';
import { DispatchRunMap } from './dispatch-run-map';
import { DispatchMovePanel } from './dispatch-move-panel';
import { PeriodFigureCards } from '../period-figures';
import { RunList } from './dispatch-runs-pane';
import {
  AssignmentRefusalForm,
  RunAssignment,
  RunDriverRequests,
  RunLimits,
  RunRulesAndHistory,
} from './dispatch-run-side';
import type { DispatchStopAction } from './dispatch-stop-actions';
import { RunHeader, RunLoadBar, StopsEmpty, StopsTable } from './dispatch-stops-pane';
import './dispatch.css';

export * from './dispatch-model';

const NO_RUNS: RouteRunRow[] = [];
const NO_STOPS: RouteStopRow[] = [];
// Matches AppShell.tsx, shell.css, components.css and DESIGN.md phone breakpoint.
const PHONE_QUERY = '(max-width: 720px)';
export type DispatchPhonePane = 'runs' | 'stops' | 'map' | 'limits' | 'history';
const DispatchPhoneBoard = lazy(() => import('./dispatch-phone-board'));
const DispatchContextDrawer = lazy(() => import('./dispatch-context-drawer'));

export function DispatchModule() {
  const fieldId = useId();
  const { t, tCount, fmtNumber, fmtTime } = useI18n();
  const { scope, user } = useIdentity();
  const fmtList = useFmtList();
  const queryClient = useQueryClient();
  const router = useRouter({ warn: false });
  const canRead = useCapability(CAP.ROUTES_READ);
  const canReadRoutePlans = useCapability(CAP.ROUTE_PLANS_READ);
  const canWriteRoutes = useCapability(CAP.ROUTES_WRITE);
  const canCompleteTasks = useCapability(CAP.TASKS_COMPLETE);
  const handleOpenRoutePlans = useCallback(
    (event: ReactMouseEvent<HTMLAnchorElement>) => {
      if (
        !router ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        event.button !== 0
      ) {
        return;
      }
      event.preventDefault();
      void router.navigate({ to: '/operate/route-plans' as never });
    },
    [router],
  );
  const drawer = useDrawer();
  const modal = useModal();
  const readQueryOptions = useMemo(() => ({ enabled: canRead }), [canRead]);

  const { data: figures, refetch: refetchFigures } = useDashboardPeriodFigures(1_440, scope.tenant?.id, readQueryOptions);
  const runsQuery = useCompleteResourceList<RouteRunRow>('route_runs', undefined, readQueryOptions);
  const stopsQuery = useCompleteResourceList<RouteStopRow>('route_stops', undefined, readQueryOptions);
  const { data: runsData, isLoading: runsLoading } = runsQuery;
  const { data: stopsData, isLoading: stopsLoading } = stopsQuery;
  const live = useLiveConnection({
    topic: 'routes',
    enabled: canRead,
    dataUpdatedAt: Math.min(runsQuery.dataUpdatedAt, stopsQuery.dataUpdatedAt),
  });
  const writePause = useWritePause(live);
  // Stop closeout edit: the stop row as it was when the form opened (#405 conflict toast).
  const [closeoutBaseline, setCloseoutBaseline] = useState<RouteStopRow | null>(null);
  const closeoutCurrent = closeoutBaseline
    ? (stopsData?.rows.find((row) => row.id === closeoutBaseline.id) ?? null)
    : null;
  const closeoutConflict = useEditConflict(closeoutBaseline, closeoutCurrent, live.state);
  // W24 — additive directory projection. The canonical SSOT remains the
  // `route_runs` + `route_stops` reads above; this read enriches the
  // surface with branch/driver/vehicle labels, derived counters, and the
  // active assignment projection through `v_route_run_directory`.
  const runDirectoryQuery = useCompleteResourceList<RouteRunDirectoryRow>(
    'route_run_directory',
    undefined,
    readQueryOptions,
  );
  const runDirectoryById = useMemo(() => {
    const m = new Map<string, RouteRunDirectoryRow>();
    for (const r of runDirectoryQuery.data?.rows ?? []) m.set(r.id, r);
    return m;
  }, [runDirectoryQuery.data]);
  const routeRunLabel = useCallback(
    (routeRunId: string) => routeRunDirectoryDisplayId(routeRunId, runDirectoryById.get(routeRunId)),
    [runDirectoryById],
  );
  const dispatchReadError = runsQuery.isError
    ? runsQuery.error
    : stopsQuery.isError
      ? stopsQuery.error
      : runDirectoryQuery.isError
        ? runDirectoryQuery.error
        : null;
  const tenantSettingsScope = useMemo(
    () => (scope.tenant?.id ? { organization_id: scope.tenant.id } : undefined),
    [scope.tenant?.id],
  );
  const { data: mapPolicy } = useResolveSettings('map_policy', tenantSettingsScope, readQueryOptions);
  const mapPolicyValue = (mapPolicy?.value as MapPolicyValue | undefined) ?? null;
  const mapTileProvider = mapPolicyValue?.tile_provider ?? null;
  const mapDefaultViewport = mapPolicyValue?.default_viewport ?? null;
  const { data: routePolicy } = useResolveSettings('route_assignment_policy', undefined, readQueryOptions);
  // CLAIM-OPERATIONS-WIRING (Phase C1) — canonical resolver call for the
  // COD float limit. The chip below renders the ladder-resolved value
  // strictly; when the resolver has not yet produced a numeric value the
  // insight card surfaces a loud error StateView (no fallback constants).
  const { data: codFloatPolicy, isLoading: codFloatLoading } = useResolveSettings(
    'cod.float.max_per_driver',
    undefined,
    readQueryOptions,
  );
  const codFloatLimit =
    typeof codFloatPolicy?.value === 'number'
      ? (codFloatPolicy.value as number)
      : null;
  // Without a tenant currency, fmtCurrency shows the number without inventing a currency.
  const { data: tenantCurrencyPolicy } = useResolveSettings('tenant_currency', undefined, readQueryOptions);
  const tenantCurrencyIso =
    (tenantCurrencyPolicy?.value as { iso_code?: string } | undefined)?.iso_code ?? null;
  // Drivers roster (for the "Assign driver…" picker on each run row + driver
  // display-name resolution since `route_runs.driver_user_id` is a uuid).
  const driversQuery = useCompleteResourceList<DriverLookupRow>('drivers', undefined, readQueryOptions);
  const drivers = useMemo<DriverLookupRow[]>(
    () => driversQuery.data?.rows ?? [],
    [driversQuery.data?.rows],
  );
  // W29 — vehicles resolve through the canonical fleet directory projection
  // used by the fleet screens. SSOT remains public.vehicles, while the
  // operator surface reads v_vehicle_directory for labels, type, and status.
  const vehiclesQuery = useCompleteResourceList<VehicleLookupRow>('vehicle_directory', undefined, readQueryOptions);
  const vehicles = useMemo<VehicleLookupRow[]>(
    () => vehiclesQuery.data?.rows ?? [],
    [vehiclesQuery.data?.rows],
  );
  // W14-1 — shipments lookup so the COD float aggregate over a run's stops
  // resolves through canonical `shipments.cod_amount` (the FE used to read a
  // fictional `route_stops.cod_amount` alias).
  const shipmentsQuery = useCompleteResourceList<ShipmentCodLookupRow>('shipments', undefined, readQueryOptions);
  const shipments = useMemo<ShipmentCodLookupRow[]>(
    () => shipmentsQuery.data?.rows ?? [],
    [shipmentsQuery.data?.rows],
  );
  const shipmentAddressById = useMemo(() => {
    const m = new Map<string, string>();
    for (const shipment of shipments) {
      const addressId = shipmentAddressIdForDispatchMap(shipment);
      if (addressId) m.set(shipment.id, addressId);
    }
    return m;
  }, [shipments]);
  const basketsQuery = useCompleteResourceList<BasketLookupRow>('baskets', undefined, readQueryOptions);
  const basketItemsQuery = useCompleteResourceList<BasketItemLookupRow>(
    'basket_items',
    undefined,
    readQueryOptions,
  );
  const baskets = useMemo<BasketLookupRow[]>(
    () => basketsQuery.data?.rows ?? [],
    [basketsQuery.data?.rows],
  );
  const basketById = useMemo(() => {
    const m = new Map<string, BasketLookupRow>();
    for (const row of baskets) m.set(row.id, row);
    return m;
  }, [baskets]);
  const activeBasketItems = useMemo(
    () => (basketItemsQuery.data?.rows ?? []).filter((row) => !row.removed_at),
    [basketItemsQuery.data?.rows],
  );

  // OPERATIONS REAUDIT D4 (W9-4) — three new SSOT exposures consumed in the
  // dispatch insight rail: assignment projection (current state) + assignment
  // event ledger (run-level audit) + stop reassignment ledger (stop-level
  // audit). All read through the canonical `useResourceList` registry path
  // (registered in seed-raw/registry.js + lib/data-source.ts) so the
  // production swap is a single getSupabaseClient() branch flip.
  const runAssignQuery = useCompleteResourceList<RouteRunAssignmentRow>(
    'route_run_assignments',
    undefined,
    readQueryOptions,
  );
  const runAssignEventsQuery = useCompleteResourceList<RouteRunAssignmentEventRow>(
    'route_run_assignment_events',
    undefined,
    readQueryOptions,
  );
  const stopReassignEventsQuery = useCompleteResourceList<RouteStopReassignEventRow>(
    'route_stop_reassignment_events',
    undefined,
    readQueryOptions,
  );
  const routeStopTasksQuery = useCompleteResourceList<RouteStopTaskRow>('tasks', undefined, readQueryOptions);

  const reassignMutation = useExecuteRouteStopReassign();
  const confirmDepartureMutation = useConfirmRouteRunDeparture();
  const reconcileMutation = useReconcileRouteRunScanOut();
  const transitionTaskMutation = useTransitionTask();
  const scanEventMutation = useScanEvent();
  // CLAIM-OPERATIONS-WIRING (Phase C1) — `useExecuteRouteRunAssign` exists at
  // queries.ts:302 but no module imported it (gap row in
  // __audit__/CROSSWALK/OPERATIONS.md). Wire it in here so the operator can
  // assign a driver to a free-form route_run from the canvas — not just at
  // pickup-wave granularity.
  const runAssignMutation = useExecuteRouteRunAssign();
  const runAssignmentResponseMutation = useExecuteRouteRunAssignmentResponse();
  const activeTenantId = dispatchText(scope.tenant?.id);

  // Runs and stops render straight from the canonical queries, so readiness,
  // the restricted-stops state and Refresh describe the same snapshot (#689).
  const runs = runsData?.rows ?? NO_RUNS;
  const heldRuns = useHeldRows(runs, (run) => run.id);
  const stops = stopsData?.rows ?? NO_STOPS;
  const [pickedRunId, setActiveRunId] = useState<string | null>(null);
  // A picked run that is no longer listed falls back to the first run in the same render.
  const activeRunId =
    pickedRunId && runs.some((run) => run.id === pickedRunId) ? pickedRunId : (runs[0]?.id ?? null);
  const [isPhone, setIsPhone] = useState<boolean>(() =>
    typeof window !== 'undefined' ? (window.matchMedia?.(PHONE_QUERY).matches ?? false) : false,
  );
  const [phonePane, setPhonePane] = useState<DispatchPhonePane>('runs');
  const [openStopId, setOpenStopId] = useState<string | null>(null);
  const [selectedStops, setSelectedStops] = useState<Set<string>>(new Set());
  const [moveTargetRunId, setMoveTargetRunId] = useState('');
  // 'focus' when a button opened it, 'open' when it appeared because a stop was ticked.
  const [movePanel, setMovePanel] = useState<null | 'open' | 'focus'>(null);
  const [scanOutGateByRunId, setScanOutGateByRunId] = useState<Record<string, ScanOutGateSnapshot>>({});
  const focusedRouteStopRef = useRef<string | null>(null);
  const [assignDriverRunId, setAssignDriverRunId] = useState<string | null>(null);
  const assignableDrivers = useMemo<DriverLookupRow[]>(() => {
    const selectedRun = runs.find((run) => run.id === assignDriverRunId) ?? null;
    return drivers.filter((driver) =>
      isDriverAssignableToRouteRun(driver, selectedRun, scope.tenant?.id ?? null),
    );
  }, [assignDriverRunId, drivers, runs, scope.tenant?.id]);

  useEffect(() => {
    const query = typeof window !== 'undefined' ? window.matchMedia?.(PHONE_QUERY) : undefined;
    if (!query) return undefined;
    const onChange = () => setIsPhone(query.matches);
    setIsPhone(query.matches);
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []);

  // Drop selected stops that are no longer in the canonical list.
  useEffect(() => {
    const liveStopIds = new Set(stops.map((s) => s.id));
    setSelectedStops((current) => {
      const kept = new Set(Array.from(current).filter((id) => liveStopIds.has(id)));
      return kept.size === current.size ? current : kept;
    });
  }, [stops]);

  function dispatchLifecycleDisabledReasonForRun(run: RouteRunRow | null | undefined): string | undefined {
    return routeRunTenantActionDisabledReason(run, activeTenantId, t);
  }

  function dispatchLifecycleDisabledReasonForStop(stop: RouteStopRow | null | undefined): string | undefined {
    const run = stop ? runs.find((row) => row.id === stop.route_run_id) : null;
    return routeStopTenantActionDisabledReason(stop, run, activeTenantId, t);
  }

  function dispatchLifecycleDisabledReasonForSelectedStops(
    selectedIds: Iterable<string>,
    targetRun?: RouteRunRow | null,
  ): string | undefined {
    const selectedByRun = new Map<string, number>();
    if (targetRun) {
      const targetReason = dispatchLifecycleDisabledReasonForRun(targetRun);
      if (targetReason) return t('dispatch.tenant.selected');
    }
    for (const stopId of selectedIds) {
      const stop = stops.find((row) => row.id === stopId);
      if (dispatchLifecycleDisabledReasonForStop(stop)) {
        return t('dispatch.tenant.selected');
      }
      if (stop?.route_run_id) {
        selectedByRun.set(stop.route_run_id, (selectedByRun.get(stop.route_run_id) ?? 0) + 1);
      }
    }
    for (const [runId, selectedCount] of selectedByRun) {
      const sourceStopCount = stops.filter((stop) => stop.route_run_id === runId).length;
      if (sourceStopCount > 0 && selectedCount >= sourceStopCount) {
        return t('dispatch.tenant.wholeRoute');
      }
    }
    return undefined;
  }

  // W14-1 — sibling-resource indices (memoized). These replace the previously
  // rendered FE alias fields (driver / vehicle / cod_total / partner) with
  // canonical projections joined at render time.
  const driverByUserId = useMemo<Map<string, DriverLookupRow>>(() => {
    const m = new Map<string, DriverLookupRow>();
    for (const d of drivers) m.set(d.id, d);
    return m;
  }, [drivers]);
  const vehicleById = useMemo<Map<string, VehicleLookupRow>>(() => {
    const m = new Map<string, VehicleLookupRow>();
    for (const v of vehicles) m.set(v.id, v);
    return m;
  }, [vehicles]);
  const shipmentCodById = useMemo<Map<string, ShipmentCodLookupRow>>(() => {
    const m = new Map<string, ShipmentCodLookupRow>();
    for (const s of shipments) m.set(s.id, s);
    return m;
  }, [shipments]);
  const assignmentByRunId = useMemo<Map<string, RouteRunAssignmentRow>>(() => {
    const m = new Map<string, RouteRunAssignmentRow>();
    for (const a of runAssignQuery.data?.rows ?? []) m.set(a.route_run_id, a);
    return m;
  }, [runAssignQuery.data]);
  const routeStopTaskByStopId = useMemo<Map<string, RouteStopTaskRow>>(() => {
    const m = new Map<string, RouteStopTaskRow>();
    for (const task of routeStopTasksQuery.data?.rows ?? []) {
      if (!isRouteStopExecuteTask(task)) continue;
      const stopId = task.resource_id;
      if (typeof stopId === 'string' && stopId) m.set(stopId, task);
    }
    return m;
  }, [routeStopTasksQuery.data]);
  // Per-run stop count + completed count + cod aggregate are derived from
  // canonical sources, never from FE-aliased columns. Completion is inferred
  // from `route_stop_reassignment_events`-aware progress when the run carries
  // a started_at timestamp; until backend exposes a per-stop status we surface
  // only the total stop count (canonical) and leave completion blank.
  const stopsCountByRunId = useMemo<Map<string, number>>(() => {
    const m = new Map<string, number>();
    for (const s of stops) {
      m.set(s.route_run_id, (m.get(s.route_run_id) ?? 0) + 1);
    }
    return m;
  }, [stops]);
  const stopProgressByRunId = useMemo(() => {
    const m = new Map<string, { total: number; loaded: number; closed: number }>();
    for (const stop of stops) {
      const counts = m.get(stop.route_run_id) ?? { total: 0, loaded: 0, closed: 0 };
      counts.total += 1;
      if (routeStopIsLoaded(stop)) counts.loaded += 1;
      if (routeStopResult(stop, routeStopTaskByStopId.get(stop.id))) counts.closed += 1;
      m.set(stop.route_run_id, counts);
    }
    return m;
  }, [stops, routeStopTaskByStopId]);
  const codTotalByRunId = useMemo<Map<string, number>>(() => {
    const m = new Map<string, number>();
    for (const s of stops) {
      const ship = shipmentCodById.get(s.shipment_id);
      const cod = typeof ship?.cod_amount === 'number' ? (ship.cod_amount as number) : 0;
      m.set(s.route_run_id, (m.get(s.route_run_id) ?? 0) + cod);
    }
    return m;
  }, [stops, shipmentCodById]);
  const stopFingerprintByRunId = useMemo<Map<string, string>>(() => {
    const grouped = new Map<string, string[]>();
    for (const s of stops) {
      const list = grouped.get(s.route_run_id) ?? [];
      list.push(routeRunStopFingerprint([s]));
      grouped.set(s.route_run_id, list);
    }
    const fingerprints = new Map<string, string>();
    for (const [runId, parts] of grouped) {
      fingerprints.set(runId, parts.sort().join('|'));
    }
    return fingerprints;
  }, [stops]);
  const dispatchGateFingerprintByRunId = useMemo<Map<string, string>>(() => {
    const fingerprints = new Map<string, string>();
    for (const r of runs) {
      const assignment = assignmentByRunId.get(r.id);
      fingerprints.set(
        r.id,
        routeRunDispatchGateFingerprint(r, assignment, stopFingerprintByRunId.get(r.id) ?? ''),
      );
    }
    return fingerprints;
  }, [assignmentByRunId, runs, stopFingerprintByRunId]);

  // W14-1 — display helpers. Each one routes through the canonical lookup;
  // when the join can't resolve we fall back to the canonical id so the cell
  // never renders an empty value.
  const driverDisplayName = useCallback(
    (uid: string | null | undefined): string => {
      if (!uid) return '—';
      const d = driverByUserId.get(uid);
      return d?.name ?? t('dispatch.driverFallback');
    },
    [driverByUserId, t],
  );
  const vehicleDisplayLabel = useCallback(
    (vid: string | null | undefined): string => {
      if (!vid) return '—';
      const v = vehicleById.get(vid);
      return v?.plate_number ?? v?.plate ?? v?.code ?? t('dispatch.vehicleFallback');
    },
    [vehicleById, t],
  );
  const basketDisplayLabel = useCallback((basket: BasketLookupRow | null | undefined): string => {
    if (!basket) return t('dispatch.basketFallback');
    const type = basket.basket_type ? statusLabel('basket_type', basket.basket_type) : t('dispatch.basketFallback');
    const current = basket.current_count ?? 0;
    const capacity = basket.capacity_count ?? '—';
    return `${type} · ${current}/${capacity}`;
  }, [t]);
  const isPartnerRun = useCallback(
    (runId: string): boolean => {
      // W71-Operate (Cycle F-R-11) closure — partner-fleet gate resolves
      // through canonical `route_assignment_mode.metadata.is_partner`
      // instead of an inline `'partner_fleet'` literal compare. AGENTS.md
      // §2 (ZERO HARDCODING) + §6 (row-driven by configuration).
      const a = assignmentByRunId.get(runId);
      return routeRunAssignmentModeIsPartner(a?.assignment_mode);
    },
    [assignmentByRunId],
  );
  const partnerNameForRun = useCallback(
    (runId: string): string | null => {
      const a = assignmentByRunId.get(runId);
      return (
        a?.partner?.partner_name ??
        a?.partner?.partner_id ??
        (a?.assignment_mode ? statusLabel('route_assignment_mode', a.assignment_mode) : null)
      );
    },
    [assignmentByRunId],
  );

  const urlSource = useUrlSource();
  const focusParam = readUrlParam('route_stop', urlSource) ?? readUrlParam('focus', urlSource);
  useEffect(() => {
    const focus = focusParam;
    if (!focus || focusedRouteStopRef.current === focus) return;
    const stop = stops.find((row) => row.id === focus || row.shipment_id === focus);
    if (!stop) return;
    focusedRouteStopRef.current = focus;
    setActiveRunId(stop.route_run_id);
    setOpenStopId(stop.id);
    if (isPhone) setPhonePane('stops');
    else setSelectedStops(new Set([stop.id]));
  }, [focusParam, isPhone, stops]);

  // No active run until both core reads are in, so no action or restriction shows early.
  const activeRun = runsLoading || stopsLoading ? undefined : runs.find((r) => r.id === activeRunId);
  const activeRouteOrgId = activeRun?.organization_id ?? scope.tenant?.id ?? null;
  const activeRunDirectory = activeRun ? runDirectoryById.get(activeRun.id) : undefined;
  const podPolicyScope = useMemo(
    () => ({
      tenant: activeRouteOrgId ? { id: activeRouteOrgId } : undefined,
    }),
    [activeRouteOrgId],
  );
  const podPolicyQuery = useResolveMobilePolicy('pod_policy', podPolicyScope);
  const podProofRequirements = useMemo(
    () => routeStopPodProofRequirements(podPolicyQuery.data?.value, t, tCount),
    [podPolicyQuery.data?.value, t, tCount],
  );
  const activeStops = useMemo(
    () => stops.filter((stop) => stop.route_run_id === activeRunId),
    [stops, activeRunId],
  );
  // The map only displays the selected run, so resolve its stop addresses.
  const dispatchMapAddressIds = useMemo(
    () =>
      Array.from(
        new Set(
          activeStops
            .map((stop) => shipmentAddressById.get(stop.shipment_id))
            .filter((id): id is string => Boolean(id)),
        ),
      ).sort(),
    [shipmentAddressById, activeStops],
  );
  const dispatchMapGeocodeFilters = useMemo(
    () => dispatchMapAddressIds.map((address_id) => ({ address_id })),
    [dispatchMapAddressIds],
  );
  const geocodesQuery = useResourceListsByFilters<RouteStopMapGeocode>(
    'geocodes',
    dispatchMapGeocodeFilters,
    { page_size: 5 },
    readQueryOptions,
  );
  const geocodes = useMemo<RouteStopMapGeocode[]>(
    () => geocodesQuery.data?.rows ?? [],
    [geocodesQuery.data?.rows],
  );
  const activeRunDirectoryStopCount =
    typeof activeRunDirectory?.stop_count === 'number' ? activeRunDirectory.stop_count : null;
  const activeRunObservedStopCount = activeRun ? (stopsCountByRunId.get(activeRun.id) ?? activeStops.length) : 0;
  const activeRunVisibleStopCount =
    activeRunDirectoryStopCount == null
      ? activeRunObservedStopCount
      : Math.max(activeRunDirectoryStopCount, activeRunObservedStopCount);
  const activeStopsRestricted =
    Boolean(activeRun) && activeRunVisibleStopCount > 0 && activeStops.length === 0;
  const activeStopsRestrictedReason = activeStopsRestricted
    ? t('dispatch.restrictedReason')
    : undefined;
  const activeShipmentIds = useMemo(
    () => Array.from(new Set(activeStops.map((stop) => stop.shipment_id).filter(Boolean))).sort(),
    [activeStops],
  );
  const activeStopIds = useMemo(
    () => Array.from(new Set(activeStops.map((stop) => stop.id).filter(Boolean))).sort(),
    [activeStops],
  );
  const activeShipmentRowsQuery = useResourceRowsByIds<ShipmentCodLookupRow>('shipments', activeShipmentIds, {
    enabled: activeShipmentIds.length > 0,
  });
  // Recipient and city come from the shipment directory; `shipments` rows only hold their ids.
  const activeShipmentContactsQuery = useResourceRowsByIds<ShipmentContactLookupRow>(
    'shipment_directory',
    activeShipmentIds,
    { enabled: activeShipmentIds.length > 0 },
  );
  const shipmentContactById = useMemo(
    () => new Map((activeShipmentContactsQuery.data?.rows ?? []).map((row) => [row.id, row])),
    [activeShipmentContactsQuery.data?.rows],
  );
  const activeRouteStopTasksQuery = useResourceListsByFilters<RouteStopTaskRow>(
    'tasks',
    activeStopIds.map((stopId) => ({
      task_type: 'route_stop_execute',
      resource_type: 'route_stop',
      resource_id: stopId,
    })),
    { page_size: 5 },
    { enabled: activeStopIds.length > 0 },
  );
  const dispatchCriticalReadError = dispatchReadError;
  const dispatchEnrichmentReadError =
    (driversQuery.isError ? driversQuery.error : null) ??
    (vehiclesQuery.isError ? vehiclesQuery.error : null) ??
    (shipmentsQuery.isError ? shipmentsQuery.error : null) ??
    (geocodesQuery.isError ? geocodesQuery.error : null) ??
    (basketsQuery.isError ? basketsQuery.error : null) ??
    (basketItemsQuery.isError ? basketItemsQuery.error : null) ??
    (runAssignQuery.isError ? runAssignQuery.error : null) ??
    (runAssignEventsQuery.isError ? runAssignEventsQuery.error : null) ??
    (stopReassignEventsQuery.isError ? stopReassignEventsQuery.error : null) ??
    (routeStopTasksQuery.isError ? routeStopTasksQuery.error : null) ??
    (activeShipmentRowsQuery.isError ? activeShipmentRowsQuery.error : null) ??
    (activeShipmentContactsQuery.isError ? activeShipmentContactsQuery.error : null) ??
    (activeRouteStopTasksQuery.isError ? activeRouteStopTasksQuery.error : null);
  const activeShipmentCodById = useMemo(() => {
    const m = new Map(shipmentCodById);
    for (const shipment of activeShipmentRowsQuery.data?.rows ?? []) m.set(shipment.id, shipment);
    return m;
  }, [activeShipmentRowsQuery.data?.rows, shipmentCodById]);
  const activeRouteStopTaskByStopId = useMemo(() => {
    const m = new Map(routeStopTaskByStopId);
    for (const task of activeRouteStopTasksQuery.data?.rows ?? []) {
      if (!isRouteStopExecuteTask(task)) continue;
      const stopId = task.resource_id;
      if (typeof stopId === 'string' && stopId) m.set(stopId, task);
    }
    return m;
  }, [activeRouteStopTasksQuery.data?.rows, routeStopTaskByStopId]);
  const activeScannerCandidates = useMemo<OpsScannerCandidate[]>(() => {
    const candidates: OpsScannerCandidate[] = activeStops.map((stop) => {
      const ship = activeShipmentCodById.get(stop.shipment_id);
      const missingShipmentReadback = !ship?.id;
      return {
        id: stop.id,
        kind: 'shipment',
        kindLabel: t('dispatch.scanner.kindShipment'),
        label: ship?.tracking_number ?? shipmentShortLabel(stop.shipment_id, t),
        description: fill(t('dispatch.scanner.stopDescription'), {
          seq: fmtNumber(stop.sequence_order),
          kind: stopKindLabel(stop.stop_kind, t),
        }),
        barcodes: [ship?.tracking_number, stop.shipment_id, stop.id],
        actionLabel: t('dispatch.scanner.recordLoadScan'),
        actionDescription: activeRun
          ? fill(t('dispatch.scanner.routeLoadScan'), { route: routeRunLabel(activeRun.id) })
          : t('dispatch.scanner.routeLoadScanBare'),
        disabled: missingShipmentReadback,
        disabledReason: missingShipmentReadback
          ? t('dispatch.scanner.shipmentNotLoaded')
          : undefined,
        payload: { route_stop_id: stop.id, shipment_id: stop.shipment_id },
      };
    });
    const activeShipmentIds = new Set(activeStops.map((stop) => stop.shipment_id));
    const basketCounts = new Map<string, number>();
    for (const item of activeBasketItems) {
      if (!activeShipmentIds.has(item.shipment_id)) continue;
      basketCounts.set(item.basket_id, (basketCounts.get(item.basket_id) ?? 0) + 1);
    }
    for (const basket of baskets) {
      const basketId = basket.id;
      const shipmentCount = basketCounts.get(basketId) ?? 0;
      const sameRouteOrg = activeRouteOrgId && basket.organization_id
        ? basket.organization_id === activeRouteOrgId
        : false;
      if (activeRouteOrgId && !sameRouteOrg && shipmentCount === 0) continue;
      const basketTypeLabel = basket?.basket_type ? statusLabel('basket_type', basket.basket_type) : t('dispatch.basketFallback');
      const basketStateLabel = basket?.state ? statusLabel('basket_state', basket.state) : undefined;
      const basketLabel = basket?.label ?? basket?.code ?? basketDisplayLabel(basket);
      candidates.push({
        id: `basket:${basketId}`,
        kind: 'basket',
        kindLabel: t('dispatch.scanner.kindBasket'),
        label: String(basketLabel),
        description: shipmentCount
          ? fill(tCount('dispatch.scanner.basketActive', shipmentCount), { type: basketTypeLabel })
          : fill(t('dispatch.scanner.basketNone'), { type: basketTypeLabel }),
        barcodes: [basketId, basket?.barcode, basket?.code, basket?.label],
        actionLabel: t('dispatch.scanner.openBasket'),
        actionDescription: shipmentCount
          ? t('dispatch.scanner.openBasketLinked')
          : t('dispatch.scanner.openBasketPlain'),
        resultLabel: t('dispatch.scanner.basketOpened'),
        statusLabel: basketStateLabel,
        statusTone: basket?.state ? statusTone('basket_state', basket.state) as ChipKind : 'neutral',
        payload: { basket_id: basketId },
      });
    }
    for (const assignedDriver of drivers) {
      const runForDriver = activeRun?.driver_user_id === assignedDriver.id
        ? activeRun
        : runs.find((run) => run.driver_user_id === assignedDriver.id);
      const sameRouteOrg = activeRouteOrgId && assignedDriver.organization_id
        ? assignedDriver.organization_id === activeRouteOrgId
        : false;
      if (activeRouteOrgId && !sameRouteOrg && !runForDriver) continue;
      candidates.push({
        id: `driver:${assignedDriver.id}`,
        kind: 'driver',
        kindLabel: t('dispatch.scanner.kindDriver'),
        label: driverDisplayName(assignedDriver.id),
        description: runForDriver
          ? fill(t('dispatch.scanner.assignedTo'), { route: routeRunLabel(runForDriver.id) })
          : t('dispatch.scanner.driverProfile'),
        barcodes: [assignedDriver.id, assignedDriver.driver_code, assignedDriver.name, assignedDriver.phone],
        actionLabel: t('dispatch.scanner.openDriver'),
        actionDescription: t('dispatch.scanner.openDriverProfile'),
        resultLabel: t('dispatch.scanner.driverOpened'),
        statusLabel: assignedDriver.status ? statusLabel('driver_status', assignedDriver.status) : undefined,
        statusTone: assignedDriver.status ? statusTone('driver_status', assignedDriver.status) as ChipKind : 'neutral',
        payload: { driver_id: assignedDriver.id },
      });
    }
    for (const assignedVehicle of vehicles) {
      const runForVehicle = activeRun?.vehicle_id === assignedVehicle.id
        ? activeRun
        : runs.find((run) => run.vehicle_id === assignedVehicle.id);
      const sameRouteOrg = activeRouteOrgId && assignedVehicle.organization_id
        ? assignedVehicle.organization_id === activeRouteOrgId
        : false;
      if (activeRouteOrgId && !sameRouteOrg && !runForVehicle) continue;
      candidates.push({
        id: `vehicle:${assignedVehicle.id}`,
        kind: 'vehicle',
        kindLabel: t('dispatch.scanner.kindVehicle'),
        label: vehicleDisplayLabel(assignedVehicle.id),
        description: runForVehicle
          ? fill(t('dispatch.scanner.vehicleOn'), { route: routeRunLabel(runForVehicle.id) })
          : t('dispatch.scanner.vehicleProfile'),
        barcodes: [assignedVehicle.id, assignedVehicle.plate_number, assignedVehicle.plate, assignedVehicle.code],
        actionLabel: t('dispatch.scanner.openVehicle'),
        actionDescription: t('dispatch.scanner.openVehicleProfile'),
        resultLabel: t('dispatch.scanner.vehicleOpened'),
        statusLabel: assignedVehicle.status ? statusLabel('vehicle_status', assignedVehicle.status) : undefined,
        statusTone: assignedVehicle.status ? statusTone('vehicle_status', assignedVehicle.status) as ChipKind : 'neutral',
        payload: { vehicle_id: assignedVehicle.id },
      });
    }
    if (activeRun) {
      const directory = runDirectoryById.get(activeRun.id);
      const assignment = assignmentByRunId.get(activeRun.id);
      const routeLabel = routeRunDirectoryDisplayId(activeRun.id, directory);
      candidates.push({
        id: `route:${activeRun.id}`,
        kind: 'route',
        kindLabel: t('dispatch.scanner.kindRoute'),
        label: routeLabel,
        description: fill(tCount('dispatch.scanner.routeActive', activeRunVisibleStopCount), {
          driver: driverDisplayName(activeRun.driver_user_id),
        }),
        barcodes: [activeRun.id, routeLabel],
        actionLabel: t('dispatch.scanner.openRoute'),
        actionDescription: t('dispatch.scanner.openRouteDispatch'),
        resultLabel: t('dispatch.scanner.routeOpened'),
        statusLabel: activeRun.status
          ? statusLabel('route_run_status', activeRun.status)
          : assignment?.assignment_status ? assignmentLabel(assignment.assignment_status, t) : undefined,
        statusTone: activeRun.status ? statusTone('route_run_status', activeRun.status) as ChipKind : 'neutral',
        payload: { route_run_id: activeRun.id },
      });
    }
    return candidates;
  }, [
    activeBasketItems,
    activeRouteOrgId,
    activeRun,
    activeRunVisibleStopCount,
    activeShipmentCodById,
    activeStops,
    assignmentByRunId,
    basketDisplayLabel,
    baskets,
    driverDisplayName,
    drivers,
    fmtNumber,
    routeRunLabel,
    runDirectoryById,
    runs,
    t,
    tCount,
    vehicleDisplayLabel,
    vehicles,
  ]);
  const dispatchRefreshPending =
    runsQuery.isFetching ||
    stopsQuery.isFetching ||
    runDirectoryQuery.isFetching ||
    runAssignQuery.isFetching ||
    runAssignEventsQuery.isFetching ||
    stopReassignEventsQuery.isFetching ||
    routeStopTasksQuery.isFetching ||
    activeShipmentRowsQuery.isFetching ||
    activeRouteStopTasksQuery.isFetching;
  const activeDispatchGateFingerprint = activeRunId
    ? (dispatchGateFingerprintByRunId.get(activeRunId) ?? '')
    : '';
  const activeDepartureConfirmedAt = routeRunDepartureConfirmedAt(activeRun);
  const activeScanOutGateRaw = activeRunId ? scanOutGateByRunId[activeRunId] : undefined;
  const activeScanOutGate =
    activeScanOutGateRaw?.fingerprint === activeDispatchGateFingerprint
      ? activeScanOutGateRaw
      : undefined;
  const staleScanOutGate = Boolean(activeScanOutGateRaw && !activeScanOutGate);
  const departureGateStatus =
    !activeRun
      ? 'missing-run'
      : activeDepartureConfirmedAt
        ? 'confirmed'
      : activeScanOutGate?.status === 'clear'
        ? 'clear'
        : activeScanOutGate?.status === 'blocked'
          ? 'blocked'
          : staleScanOutGate
            ? 'stale'
            : 'required';
  const departureGateLabel =
    departureGateStatus === 'confirmed'
      ? t('dispatch.gate.confirmed')
      : departureGateStatus === 'clear'
      ? t('dispatch.gate.clear')
      : departureGateStatus === 'blocked'
        ? t('dispatch.gate.blocked')
        : departureGateStatus === 'stale'
          ? t('dispatch.gate.stale')
          : t('dispatch.gate.required');
  const departureGateHint =
    departureGateStatus === 'confirmed'
      ? fill(t('dispatch.gate.confirmedAt'), {
        time: fmtTime(activeDepartureConfirmedAt ?? '', HOUR_MINUTE),
      })
      : departureGateStatus === 'clear'
      ? fill(t('dispatch.gate.matched'), { scanned: activeScanOutGate?.scanned ?? 0, expected: activeScanOutGate?.expected ?? 0 })
      : departureGateStatus === 'blocked'
        ? fill(t('dispatch.gate.blockedHint'), { scanned: activeScanOutGate?.scanned ?? 0, expected: activeScanOutGate?.expected ?? 0 })
        : departureGateStatus === 'stale'
          ? t('dispatch.gate.staleHint')
          : t('dispatch.gate.requiredHint');
  const activeRunLifecycleDisabledReason = dispatchLifecycleDisabledReasonForRun(activeRun);
  const activeRunAssignment = activeRun ? assignmentByRunId.get(activeRun.id) : undefined;
  const activeRunAssignmentSelfDriver = Boolean(user.id && activeRunAssignment?.driver_user_id === user.id);
  const activeRunAssignmentCanRespond = canWriteRoutes || activeRunAssignmentSelfDriver;
  const activeRunAssignmentResponseDisabledReason =
    activeRunLifecycleDisabledReason ??
    (activeRunAssignmentCanRespond
      ? undefined
      : t('dispatch.perm.respond'));
  const scanOutReconciliationDisabledReason =
    (!activeRun ? t('dispatch.selectRunFirst') : undefined) ??
    activeRunLifecycleDisabledReason ??
    activeStopsRestrictedReason ??
    (!canWriteRoutes ? t('dispatch.perm.reconcile') : undefined);
  const scanOutReconciliationDisabled =
    Boolean(scanOutReconciliationDisabledReason) || reconcileMutation.isPending;
  const reconcileScanOutLabel = activeStopsRestricted ? (
    <>
      <span>{t('dispatch.actions.reconcile')}</span>
      <span className="cap-lock" title={activeStopsRestrictedReason}>
        <Icon name="lock" size={9} />
        <span>{t('dispatch.actions.stopDetailsRestricted')}</span>
      </span>
    </>
  ) : (
    t('dispatch.actions.reconcile')
  );
  const confirmDepartureDisabled =
    !activeRun ||
    Boolean(activeRunLifecycleDisabledReason) ||
    departureGateStatus !== 'clear' ||
    reconcileMutation.isPending ||
    confirmDepartureMutation.isPending;

  const refreshDispatchFromCanonical = useCallback(async (options?: { toast?: boolean; throwOnError?: boolean }) => {
    void refetchFigures();
    try {
      const [
        runsResult,
        stopsResult,
        runDirectoryResult,
        runAssignResult,
        runAssignEventsResult,
        stopReassignEventsResult,
        routeStopTasksResult,
        activeShipmentsResult,
        activeRouteStopTasksResult,
      ] = await Promise.all([
        runsQuery.refetch(),
        stopsQuery.refetch(),
        runDirectoryQuery.refetch(),
        runAssignQuery.refetch(),
        runAssignEventsQuery.refetch(),
        stopReassignEventsQuery.refetch(),
        routeStopTasksQuery.refetch(),
        activeShipmentRowsQuery.refetch(),
        activeRouteStopTasksQuery.refetch(),
      ]);
      const error = [
        runsResult,
        stopsResult,
        runDirectoryResult,
        runAssignResult,
        runAssignEventsResult,
        stopReassignEventsResult,
        routeStopTasksResult,
        activeShipmentsResult,
        activeRouteStopTasksResult,
      ].find((result) => result.error)?.error;
      if (error) throw error;
      if (options?.toast) pushToast(t('dispatch.toast.refreshed'), 'good');
      return {
        runs: runsResult.data?.rows ?? [],
        stops: stopsResult.data?.rows ?? [],
        runDirectory: runDirectoryResult.data?.rows ?? [],
        runAssignments: runAssignResult.data?.rows ?? [],
        runAssignmentEvents: runAssignEventsResult.data?.rows ?? [],
        routeStopTasks: routeStopTasksResult.data?.rows ?? [],
        activeRouteStopTasks: activeRouteStopTasksResult.data?.rows ?? [],
      } satisfies DispatchRefreshSnapshot;
    } catch (err) {
      pushToast(t('dispatch.toast.refreshFailed'), 'danger');
      if (options?.throwOnError) throw err;
      return null;
    }
  }, [
    runAssignEventsQuery,
    runAssignQuery,
    runDirectoryQuery,
    routeStopTasksQuery,
    activeShipmentRowsQuery,
    activeRouteStopTasksQuery,
    runsQuery,
    stopReassignEventsQuery,
    stopsQuery,
    t,
  ]);

  const assertCanonicalReadback = useCallback(async (resource: string, id: string, label: string) => {
    const row = await queryClient.fetchQuery({
      queryKey: qk.resource(resource, id),
      queryFn: () => ui_get_resource_v1<Record<string, unknown>>(resource, id),
      staleTime: 0,
    });
    if (!row) throw new Error(`${label} read-back unavailable`);
    return row;
  }, [queryClient]);

  const assertScanEventReadback = useCallback(async (scanEventId: string | null | undefined) => {
    const id = String(scanEventId ?? '').trim();
    if (!id) throw new Error('Scan event read-back unavailable');
    await assertCanonicalReadback('scan_events', id, 'Scan event');
  }, [assertCanonicalReadback]);

  const assertRouteStopLoadScanProjection = useCallback(async (stop: RouteStopRow) => {
    const row = await assertCanonicalReadback('route_stops', stop.id, 'Route stop') as RouteStopRow;
    const status = routeStopLoadScanStatus(row);
    if (status.tone === 'neutral') {
      throw new Error('Route stop load-scan projection did not update');
    }
  }, [assertCanonicalReadback]);

  const assertRouteStopCloseoutReadback = useCallback(async (stop: RouteStopRow, task: RouteStopTaskRow) => {
    await assertCanonicalReadback('tasks', task.id, 'Stop closeout task');
    await assertCanonicalReadback('route_stops', stop.id, 'Route stop');
    await assertCanonicalReadback('shipments', stop.shipment_id, 'Shipment');
    await assertCanonicalReadback('route_runs', stop.route_run_id, 'Route run');
    const actions = await ui_list_resource_complete<Record<string, unknown>>('shipment_actions', {
      filter: { shipment_id: stop.shipment_id },
      sort: { key: 'timestamp', dir: 'desc' },
      page_size: 25,
    });
    if (!actions.rows.some((row) => routeStopCloseoutActionMatches(row, stop.id))) {
      throw new Error('Shipment action closeout read-back unavailable');
    }
  }, [assertCanonicalReadback]);

  async function handleRefreshDispatch() {
    await refreshDispatchFromCanonical({ toast: true });
  }

  // Drag-drop reassign (single stop → run) with optimistic move + rollback.
  const onDropToRun = useCallback(
    async (targetRunId: string, stopId: string) => {
      if (!stopId) return;
      const stop = stops.find((s) => s.id === stopId);
      if (!stop) return;
      const sourceRunId = stop.route_run_id;
      if (sourceRunId === targetRunId) return;
      const targetRun = runs.find((run) => run.id === targetRunId) ?? null;
      const tenantReason =
        dispatchLifecycleDisabledReasonForStop(stop) ??
        dispatchLifecycleDisabledReasonForRun(targetRun);
      if (tenantReason) {
        pushToast(tenantReason, 'warn');
        return;
      }
      if (!canWriteRoutes) {
        pushToast(t('dispatch.perm.reassign'), 'warn');
        return;
      }
      const target = routeStopReassignOwnerTargetForRun(
        targetRun,
        targetRun ? assignmentByRunId.get(targetRun.id) : null,
        targetRun ? runDirectoryById.get(targetRun.id) : null,
      );
      if (!target) {
        pushToast(t('dispatch.toast.needOwner'), 'warn');
        return;
      }
      try {
        const result = await reassignMutation.mutateAsync({
          stopIds: [stopId],
          target,
        });
        await refreshDispatchFromCanonical({ throwOnError: true });
        const newRunId = routeStopReassignResultTargetRunId(result) ?? targetRunId;
        setActiveRunId(newRunId);
        setOpenStopId(null);
        pushToast(fill(t('dispatch.toast.reassignedOne'), { seq: stop.sequence_order, run: routeRunLabel(newRunId) }), 'good');
      } catch {
        pushToast(t('dispatch.toast.reassignFailed'), 'danger');
      }
    },
    [assignmentByRunId, runDirectoryById, stops, reassignMutation, canWriteRoutes, refreshDispatchFromCanonical, t],
  );

  async function handleBulkReassign(targetRunId: string) {
    const ids = Array.from(selectedStops);
    if (!ids.length) {
      pushToast(t('dispatch.toast.selectStops'), 'info');
      return;
    }
    const targetRun = runs.find((run) => run.id === targetRunId) ?? null;
    const disabledReason = dispatchLifecycleDisabledReasonForSelectedStops(ids, targetRun);
    if (disabledReason) {
      pushToast(disabledReason, 'warn');
      return;
    }
    const target = routeStopReassignOwnerTargetForRun(
      targetRun,
      targetRun ? assignmentByRunId.get(targetRun.id) : null,
      targetRun ? runDirectoryById.get(targetRun.id) : null,
    );
    if (!target) {
      pushToast(t('dispatch.toast.needOwner'), 'warn');
      return;
    }
    try {
      const result = await reassignMutation.mutateAsync({
        stopIds: ids,
        target,
      });
      await refreshDispatchFromCanonical({ throwOnError: true });
      const newRunId = routeStopReassignResultTargetRunId(result) ?? targetRunId;
      setActiveRunId(newRunId);
      setOpenStopId(null);
      pushToast(fill(tCount('dispatch.toast.reassignedMany', ids.length), { run: routeRunLabel(newRunId) }), 'good');
      setSelectedStops(new Set());
      setMovePanel(null);
    } catch {
      pushToast(t('dispatch.toast.bulkFailed'), 'danger');
    }
  }

  function toggleStopSelection(id: string) {
    setSelectedStops((p) => {
      const next = new Set(p);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleConfirmDeparture() {
    if (!activeRun) {
      pushToast(t('dispatch.selectRunFirst'), 'info');
      return;
    }
    const tenantReason = dispatchLifecycleDisabledReasonForRun(activeRun);
    if (tenantReason) {
      pushToast(tenantReason, 'warn');
      return;
    }
    if (!canWriteRoutes || !canCompleteTasks) {
      pushToast(t('dispatch.perm.departure'), 'warn');
      return;
    }
    if (departureGateStatus !== 'clear') {
      pushToast(departureGateHint, 'warn');
      return;
    }
    try {
      const res = await confirmDepartureMutation.mutateAsync(activeRun.id);
      await refreshDispatchFromCanonical({ throwOnError: true });
      pushToast(
        fill(t('dispatch.toast.departureConfirmed'), {
          run: routeRunLabel(activeRun.id),
          time: fmtTime(res.departure_confirmed_at, { hour: 'numeric', minute: '2-digit', second: '2-digit' }),
        }),
        'good',
      );
    } catch (err) {
      pushToast(dispatchMutationErrorMessage(err, t('dispatch.toast.departureFailed'), t, fmtList), 'danger');
    }
  }

  const waitForRunAssignmentVisibleInDispatch = useCallback(async (runId: string, driverId: string) => {
    let lastSnapshot: DispatchRefreshSnapshot | null = null;
    const selectedDriver = drivers.find((driver) => driver.id === driverId) ?? null;
    // Two unnamed drivers read the same on screen, so this check falls back to the id.
    const nameOrId = (id: string | null | undefined) => driverByUserId.get(id ?? '')?.name ?? id ?? '';
    const expectedDriverLabel = String(selectedDriver?.name ?? driverId).trim();
    const expectedVehicleId = nonBlankText(selectedDriver?.vehicle_id);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      lastSnapshot = await refreshDispatchFromCanonical({ throwOnError: true });
      if (!lastSnapshot) continue;
      const expectedStopIds = lastSnapshot.stops
        .filter((stop) => stop.route_run_id === runId)
        .map((stop) => stop.id)
        .filter(Boolean);
      const assignedDriverVisible = lastSnapshot.runAssignments.some((assignment) =>
        assignment.route_run_id === runId &&
        assignment.driver_user_id === driverId &&
        !['cancelled', 'canceled', 'completed'].includes(String(assignment.assignment_status ?? '').toLowerCase()),
      );
      const directoryRun = lastSnapshot.runDirectory.find((row) => row.id === runId);
      const refreshedRun = lastSnapshot.runs.find((run) => run.id === runId);
      const renderedRunRowDriverVisible =
        dispatchRunDriverLabel(directoryRun, refreshedRun, nameOrId) === expectedDriverLabel;
      const assignedVehicleVisible = !expectedVehicleId || (
        lastSnapshot.runAssignments.some((assignment) =>
          assignment.route_run_id === runId &&
          assignment.driver_user_id === driverId &&
          assignment.vehicle_id === expectedVehicleId,
        ) &&
        refreshedRun?.vehicle_id === expectedVehicleId &&
        directoryRun?.assignment_vehicle_id === expectedVehicleId
      );
      if (
        lastSnapshot &&
        assignedDriverVisible &&
        assignedVehicleVisible &&
        renderedRunRowDriverVisible &&
        routeRunAssignmentIsVisibleInDispatch(
          runId,
          expectedStopIds,
          lastSnapshot.runAssignments,
          [...lastSnapshot.routeStopTasks, ...lastSnapshot.activeRouteStopTasks],
        )
      ) {
        return;
      }
      if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
    const latestStopCount = lastSnapshot?.stops.filter((stop) => stop.route_run_id === runId).length ?? 0;
    const stopHint = latestStopCount ? ' and a route-stop task row' : '';
    throw new Error(`Driver assignment read-back did not expose the selected driver and vehicle${stopHint} in Dispatch`);
  }, [driverByUserId, drivers, refreshDispatchFromCanonical]);

  const waitForAlternateCapacityVisibleInDispatch = useCallback(async (runId: string) => {
    let lastSnapshot: DispatchRefreshSnapshot | null = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      lastSnapshot = await refreshDispatchFromCanonical({ throwOnError: true });
      if (
        lastSnapshot &&
        routeRunAlternateCapacityIsVisibleInDispatch(
          runId,
          lastSnapshot.runAssignments,
          lastSnapshot.runDirectory,
        )
      ) {
        return;
      }
      if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
    const latestMode = lastSnapshot?.runDirectory.find((row) => row.id === runId)?.assignment_mode ?? 'missing';
    throw new Error(`Alternate capacity assignment read-back did not expose partner ownership in Dispatch (${latestMode})`);
  }, [refreshDispatchFromCanonical]);

  const waitForRunAssignmentResponseVisibleInDispatch = useCallback(async (
    runId: string,
    expectedStatus: string,
  ) => {
    let lastSnapshot: DispatchRefreshSnapshot | null = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      lastSnapshot = await refreshDispatchFromCanonical({ throwOnError: true });
      if (
        lastSnapshot &&
        routeRunAssignmentResponseIsVisibleInDispatch(
          runId,
          expectedStatus,
          lastSnapshot.runAssignments,
          lastSnapshot.runAssignmentEvents,
        )
      ) {
        return;
      }
      if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
    const latestStatus = lastSnapshot?.runAssignments.find((row) => row.route_run_id === runId)?.assignment_status ?? 'missing';
    throw new Error(`Assignment response read-back did not expose ${expectedStatus} in Dispatch (${latestStatus})`);
  }, [refreshDispatchFromCanonical]);

  async function handleRouteAssignmentResponse(
    runId: string,
    actionKey: RouteAssignmentResponseAction,
    params: RouteRunAssignmentResponseParams = {},
  ) {
    const run = runs.find((row) => row.id === runId) ?? null;
    const assignment = assignmentByRunId.get(runId);
    const tenantReason = dispatchLifecycleDisabledReasonForRun(run);
    if (tenantReason) {
      pushToast(tenantReason, 'warn');
      return;
    }
    const selfDriver = Boolean(user.id && assignment?.driver_user_id === user.id);
    if (!canWriteRoutes && !selfDriver) {
      pushToast(t('dispatch.perm.respondToast'), 'warn');
      return;
    }
    try {
      const expectedStatus = routeAssignmentExpectedStatus(actionKey);
      const responseParams: RouteRunAssignmentResponseParams = {
        ...params,
        idempotency_key:
          params.idempotency_key ??
          `console-v2-assignment-response-${actionKey}-${runId}-v${assignment?.assignment_version ?? 0}`,
        response_metadata: {
          ...(params.response_metadata ?? {}),
          console_surface: 'operate.dispatch',
          route_run_id: runId,
        },
      };
      setActiveRunId(runId);
      await runAssignmentResponseMutation.mutateAsync({
        runId,
        actionKey,
        params: responseParams,
      });
      await waitForRunAssignmentResponseVisibleInDispatch(runId, expectedStatus);
      pushToast(
        fill(t('dispatch.toast.responseRecorded'), {
          action: routeAssignmentResponseActionLabel(actionKey, t),
          run: routeRunLabel(runId),
        }),
        'good',
      );
    } catch {
      pushToast(t('dispatch.toast.responseFailed'), 'danger');
    }
  }

  function openRouteAssignmentRefusal(runId: string) {
    modal.open({
      title: fill(t('dispatch.assignment.refuseTitle'), { run: routeRunLabel(runId) }),
      body: (
        <AssignmentRefusalForm
          onCancel={() => modal.close()}
          onSubmit={(payload) => {
            modal.close();
            void handleRouteAssignmentResponse(runId, 'route_runs.refuse_assignment', payload);
          }}
        />
      ),
    });
  }

  async function handleAssignDriver(runId: string, driverId: string) {
    const run = runs.find((row) => row.id === runId) ?? null;
    const tenantReason = dispatchLifecycleDisabledReasonForRun(run);
    if (tenantReason) {
      pushToast(tenantReason, 'warn');
      return;
    }
    // Canonical 6-arg target shape per migration
    // 202604061430_uc076_route_run_assignment_lifecycle_foundation_v1.sql:1147
    // (api wrapper). The hook invalidates qk.list('route_runs') so the run
    // row driver string refreshes after success.
    try {
      const selectedDriver = drivers.find((d) => d.id === driverId) ?? null;
      const target = routeRunAssignTargetForDriver(selectedDriver ?? { id: driverId }, scope.tenant?.id);

      setActiveRunId(runId);
      await runAssignMutation.mutateAsync({
        runId,
        target,
      });
      pushToast(
        fill(t('dispatch.toast.driverAssigned'), {
          run: routeRunLabel(runId),
          driver: driverDisplayName(driverId),
        }),
        'good',
      );
      void waitForRunAssignmentVisibleInDispatch(runId, driverId).catch(() => {
        void refreshDispatchFromCanonical({ throwOnError: false });
      });
    } catch (err) {
      pushToast(dispatchMutationErrorMessage(err, t('dispatch.toast.driverAssignFailed'), t, fmtList), 'danger');
    }
  }

  async function handleAssignAlternateCapacity(runId: string) {
    const run = runs.find((row) => row.id === runId) ?? null;
    const tenantReason = dispatchLifecycleDisabledReasonForRun(run);
    if (tenantReason) {
      pushToast(tenantReason, 'warn');
      return;
    }
    const request = routeRunAlternateCapacityRequest(run);
    if (!request) {
      pushToast(t('dispatch.toast.capacityMissing'), 'warn');
      return;
    }
    try {
      const target: RouteRunAssignTarget = {
        assignment_mode: ALTERNATE_CAPACITY_ASSIGNMENT_MODE,
        use_alternate_capacity: true,
        idempotency_key: `console-v2-alt-capacity-${runId}`,
      };
      if (scope.tenant?.id) target.organization_id = scope.tenant.id;

      setActiveRunId(runId);
      await runAssignMutation.mutateAsync({ runId, target });
      await waitForAlternateCapacityVisibleInDispatch(runId);
      pushToast(
        fill(t('dispatch.toast.capacityAssigned'), {
          run: routeRunLabel(runId),
          demand: request.demandClass ?? t('dispatch.toast.alternateCapacity'),
        }),
        'good',
      );
    } catch {
      pushToast(t('dispatch.toast.capacityFailed'), 'danger');
    }
  }

  async function handleReconcileScanOut() {
    if (!activeRun) {
      pushToast(t('dispatch.selectRunFirst'), 'info');
      return;
    }
    const tenantReason = dispatchLifecycleDisabledReasonForRun(activeRun);
    if (tenantReason) {
      pushToast(tenantReason, 'warn');
      return;
    }
    if (activeStopsRestrictedReason) {
      pushToast(activeStopsRestrictedReason, 'warn');
      return;
    }
    if (!canWriteRoutes) {
      pushToast(t('dispatch.perm.reconcile'), 'warn');
      return;
    }
    try {
      const res = await reconcileMutation.mutateAsync(activeRun.id);
      const refreshed = await refreshDispatchFromCanonical({ throwOnError: true });
      const refreshedRun = refreshed?.runs.find((run) => run.id === activeRun.id) ?? activeRun;
      const refreshedAssignment =
        refreshed?.runAssignments.find((assignment) => assignment.route_run_id === activeRun.id) ??
        assignmentByRunId.get(activeRun.id);
      const refreshedStopFingerprint = refreshed
        ? routeRunStopFingerprint(refreshed.stops.filter((stop) => stop.route_run_id === activeRun.id))
        : activeDispatchGateFingerprint;
      const refreshedGateFingerprint = routeRunDispatchGateFingerprint(
        refreshedRun,
        refreshedAssignment,
        refreshedStopFingerprint,
      );
      setScanOutGateByRunId((current) => ({
        ...current,
        [activeRun.id]: {
          runId: activeRun.id,
          status: res.discrepancies.length === 0 ? 'clear' : 'blocked',
          expected: res.expected,
          scanned: res.scanned,
          discrepancies: res.discrepancies,
          checkedAt: new Date().toISOString(),
          fingerprint: refreshedGateFingerprint,
        },
      }));
      drawer.open({
        title: fill(t('dispatch.reconcile.title'), { run: routeRunLabel(activeRun.id) }),
        size: 'sm',
        body: (
          <div>
            <div className="card" style={{ marginBottom: '8px' }}>
              <div className="eyebrow">{t('dispatch.reconcile.expected')}</div>
              <div style={{ fontFamily: 'var(--font-display)', fontSize: '24px', fontWeight: 600 }}>{res.expected}</div>
            </div>
            <div className="card" style={{ marginBottom: '8px' }}>
              <div className="eyebrow">{t('dispatch.reconcile.scanned')}</div>
              <div style={{ fontFamily: 'var(--font-display)', fontSize: '24px', fontWeight: 600 }}>{res.scanned}</div>
            </div>
            <div className="card">
              <div className="eyebrow">{t('dispatch.reconcile.discrepancies')}</div>
              {res.discrepancies.length === 0 ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Dot kind="good" />
                  <span>{t('dispatch.reconcile.none')}</span>
                </div>
              ) : (
                <ul style={{ margin: 0, paddingInlineStart: '18px' }}>
                  {res.discrepancies.map((d, i) => (
                    <li key={i} className="mono" style={{ fontSize: '11px' }}>{d}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        ),
      });
    } catch {
      pushToast(t('dispatch.toast.reconcileFailed'), 'danger');
    }
  }

  async function recordLoadScan(stop: RouteStopRow, barcodeOverride?: string) {
    const tenantReason = dispatchLifecycleDisabledReasonForStop(stop);
    if (tenantReason) {
      pushToast(tenantReason, 'warn');
      return;
    }
    const ship = activeShipmentCodById.get(stop.shipment_id);
    if (!ship?.id) {
      throw new Error('Shipment row read-back is required before recording a route load scan');
    }
    const barcode = String(barcodeOverride || ship?.tracking_number || stop.shipment_id).trim();
    if (!barcode) {
      pushToast(t('dispatch.toast.barcodeRequired'), 'warn');
      return;
    }

    const scanResult = await scanEventMutation.mutateAsync({
      organization_id: activeRun?.organization_id ?? stop.organization_id ?? scope.tenant?.id,
      scan_type: 'load',
      route_run_id: stop.route_run_id,
      route_stop_id: stop.id,
      branch_id: activeRun?.branch_id ?? undefined,
      client_id: stop.client_id,
      shipment_id: stop.shipment_id,
      barcode,
      idempotency_key: `console-v2-load:${stop.route_run_id}:${stop.id}:${barcode.toUpperCase()}`,
      metadata: {
        source: 'console_v2_dispatch',
        action: 'route_load_scan',
      },
    });
    await assertScanEventReadback(scanResult.scan_event_id);
    await assertRouteStopLoadScanProjection(stop);
    await assertCanonicalReadback('route_runs', stop.route_run_id, 'Route run');
    await refreshDispatchFromCanonical({ throwOnError: true });
    pushToast(fill(t('dispatch.toast.loadScanRecorded'), { barcode }), 'good');
  }

  async function recordUnexpectedLoadScan(scan: OpsScannerNoMatch) {
    const barcode = String(scan.normalizedCode || scan.code || '').trim();
    if (!barcode) {
      pushToast(t('dispatch.toast.barcodeRequired'), 'warn');
      return;
    }
    if (!activeRun) {
      pushToast(t('dispatch.toast.selectRunUnexpected'), 'warn');
      return;
    }
    const tenantReason = dispatchLifecycleDisabledReasonForRun(activeRun);
    if (tenantReason) {
      pushToast(tenantReason, 'warn');
      return;
    }

    const scanResult = await scanEventMutation.mutateAsync({
      organization_id: activeRun.organization_id ?? scope.tenant?.id,
      scan_type: 'load',
      route_run_id: activeRun.id,
      branch_id: activeRun.branch_id ?? undefined,
      barcode,
      idempotency_key: `console-v2-load-unexpected:${activeRun.id}:${barcode.toUpperCase()}`,
      metadata: {
        source: 'console_v2_dispatch',
        action: 'unexpected_route_load_scan',
        classification: 'unexpected',
      },
    });
    await assertScanEventReadback(scanResult.scan_event_id);
    await assertCanonicalReadback('route_runs', activeRun.id, 'Route run');
    await refreshDispatchFromCanonical({ throwOnError: true });
    pushToast(fill(t('dispatch.toast.unexpectedRecorded'), { barcode }), 'warn');
  }

  function shipmentContextFallback(shipmentId: string): Partial<Shipment> {
    const row = activeShipmentCodById.get(shipmentId);
    return {
      ...(row ?? {}),
      id: shipmentId,
      tracking_number: row?.tracking_number ?? shipmentId,
      cod_amount: row?.cod_amount ?? undefined,
      cod_currency: row?.cod_currency ?? undefined,
    } as Partial<Shipment>;
  }

  function openShipmentContext(shipmentId: string, initialTab = 'timeline') {
    const fallback = shipmentContextFallback(shipmentId);
    openShipmentContextDrawer(drawer, shipmentId, {
      fallbackShipment: fallback,
      initialTab,
    });
  }

  function openContextDrawer(
    title: string,
    area: 'route' | 'basket' | 'driver' | 'vehicle',
    resource: string,
    id: string,
    fallback: RouteRunRow | BasketLookupRow | DriverLookupRow | VehicleLookupRow,
    capability: string,
  ) {
    drawer.open({
      title,
      body: (
        <Suspense fallback={<StateView kind="loading" />}>
          <DispatchContextDrawer
            area={area}
            resource={resource}
            id={id}
            fallback={fallback}
            capability={capability}
            runs={runs}
            stops={stops}
            activeRun={activeRun}
            activeStops={activeStops}
            activeBasketItems={activeBasketItems}
            activeShipmentCodById={activeShipmentCodById}
            assignmentByRunId={assignmentByRunId}
            codTotalByRunId={codTotalByRunId}
            tenantCurrencyIso={tenantCurrencyIso}
            routeRunLabel={routeRunLabel}
            driverDisplayName={driverDisplayName}
            vehicleDisplayLabel={vehicleDisplayLabel}
            stopLoadScanStatus={(stop) => routeStopLoadScanStatus(stop, t, tCount)}
            onOpenRouteContext={openRouteContext}
            onOpenShipmentContext={openShipmentContext}
          />
        </Suspense>
      ),
    });
  }

  function openRouteContext(routeRunId: string) {
    const run = runs.find((row) => row.id === routeRunId);
    if (!run) {
      pushToast(t('dispatch.toast.routeUnavailable'), 'warn');
      return;
    }
    openContextDrawer(
      fill(t('dispatch.context.routeTitle'), { label: routeRunLabel(routeRunId) }),
      'route',
      'route_runs',
      routeRunId,
      run,
      CAP.ROUTES_READ,
    );
  }

  function openBasketContext(basketId: string) {
    const basket = basketById.get(basketId);
    if (!basket) {
      pushToast(t('dispatch.toast.basketUnavailable'), 'warn');
      return;
    }
    openContextDrawer(
      fill(t('dispatch.context.basketTitle'), { label: basket.label ?? basket.code ?? t('dispatch.basketFallback') }),
      'basket',
      'baskets',
      basketId,
      basket,
      CAP.BASKETS_READ,
    );
  }

  function openDriverContext(driverId: string) {
    const driver = driverByUserId.get(driverId);
    if (!driver) {
      pushToast(t('dispatch.toast.driverUnavailable'), 'warn');
      return;
    }
    openContextDrawer(
      fill(t('dispatch.context.driverTitle'), { label: driverDisplayName(driver.id) }),
      'driver',
      'drivers',
      driverId,
      driver,
      CAP.FLEET_READ,
    );
  }

  function openVehicleContext(vehicleId: string) {
    const vehicle = vehicleById.get(vehicleId);
    if (!vehicle) {
      pushToast(t('dispatch.toast.vehicleUnavailable'), 'warn');
      return;
    }
    openContextDrawer(
      fill(t('dispatch.context.vehicleTitle'), { label: vehicleDisplayLabel(vehicle.id) }),
      'vehicle',
      'vehicle_directory',
      vehicleId,
      vehicle,
      CAP.FLEET_READ,
    );
  }

  function scannerOpenCapability(match: OpsScannerMatch): string | undefined {
    switch (match.candidate.kind) {
      case 'shipment':
        return CAP.SHIPMENTS_READ;
      case 'basket':
        return CAP.BASKETS_READ;
      case 'driver':
      case 'vehicle':
        return CAP.FLEET_READ;
      case 'route':
        return CAP.ROUTES_READ;
      default:
        return undefined;
    }
  }

  function openScannerContext(match: OpsScannerMatch) {
    const payload = match.candidate.payload ?? {};
    const shipmentId = payload.shipment_id;
    if (match.candidate.kind === 'shipment' && typeof shipmentId === 'string') {
      openShipmentContext(shipmentId);
      return;
    }
    const basketId = payload.basket_id;
    if (match.candidate.kind === 'basket' && typeof basketId === 'string') {
      openBasketContext(basketId);
      return;
    }
    const driverId = payload.driver_id;
    if (match.candidate.kind === 'driver' && typeof driverId === 'string') {
      openDriverContext(driverId);
      return;
    }
    const vehicleId = payload.vehicle_id;
    if (match.candidate.kind === 'vehicle' && typeof vehicleId === 'string') {
      openVehicleContext(vehicleId);
      return;
    }
    const routeRunId = payload.route_run_id;
    if (match.candidate.kind === 'route' && typeof routeRunId === 'string') {
      openRouteContext(routeRunId);
      return;
    }
    pushToast(t('dispatch.toast.scannerUnavailable'), 'warn');
  }

  function openStopCloseout(stop: RouteStopRow, task: RouteStopTaskRow, expectedCod: number | null, currency: string | null) {
    openStopCloseoutModal({
      stop,
      task,
      expectedCod,
      currency,
      fieldId,
      modal,
      organizationId: activeRun?.organization_id ?? stop.organization_id ?? scope.tenant?.id ?? '',
      podPolicyLoading: podPolicyQuery.isLoading,
      podProofRequirements,
      transitionTask: transitionTaskMutation,
      disabledReasonForStop: dispatchLifecycleDisabledReasonForStop,
      onBaselineChange: (open) =>
        setCloseoutBaseline(open ? (stopsData?.rows.find((row) => row.id === stop.id) ?? null) : null),
      onOpenProof: () => openShipmentContext(stop.shipment_id, 'evidence'),
      onSaved: async () => {
        await assertRouteStopCloseoutReadback(stop, task);
        setCloseoutBaseline(null);
        await refreshDispatchFromCanonical({ throwOnError: true });
      },
      t,
      tCount,
    });
  }

  const selectedStopSourceRunIds = new Set(
    Array.from(selectedStops)
      .map((stopId) => stops.find((stop) => stop.id === stopId)?.route_run_id)
      .filter((runId): runId is string => typeof runId === 'string' && Boolean(runId)),
  );
  const selectedStopsDisabledReason = dispatchLifecycleDisabledReasonForSelectedStops(selectedStops);
  const canTakeSelectedStops = (run: RouteRunRow) =>
    !selectedStopsDisabledReason &&
    !selectedStopSourceRunIds.has(run.id) &&
    !dispatchLifecycleDisabledReasonForRun(run) &&
    Boolean(routeStopReassignOwnerTargetForRun(run, assignmentByRunId.get(run.id), runDirectoryById.get(run.id)));

  // Resolve through the `v_route_run_directory` projection when it is in, else from the canonical rows.
  function toRunView(run: RouteRunRow): DispatchRunView {
    const directory = runDirectoryById.get(run.id);
    const partnerOwned = directory?.is_partner_run ?? isPartnerRun(run.id);
    const stopCount = directory?.stop_count ?? stopsCountByRunId.get(run.id) ?? 0;
    const departed = Boolean(routeRunDepartureConfirmedAt(run));
    const counts = stopProgressByRunId.get(run.id);
    const disabledReason = dispatchLifecycleDisabledReasonForRun(run);
    const assignment = assignmentByRunId.get(run.id);
    const request = routeRunAlternateCapacityRequest(run);
    const capacityAssigned = assignment?.assignment_mode === ALTERNATE_CAPACITY_ASSIGNMENT_MODE;
    const capacityBlockedByOwner =
      assignment &&
      !capacityAssigned &&
      !['cancelled', 'canceled', 'completed', 'refused'].includes(
        String(assignment.assignment_status ?? '').toLowerCase(),
      );
    return {
      run,
      label: routeRunLabel(run.id),
      owner: partnerOwned
        ? (directory?.partner_name ?? partnerNameForRun(run.id) ?? '—')
        : dispatchRunDriverLabel(directory, run, driverDisplayName),
      vehicle: partnerOwned
        ? t('dispatch.partnerVehicle')
        : (directory?.vehicle_label ?? vehicleDisplayLabel(run.vehicle_id ?? null)),
      partnerOwned,
      stopCount,
      codTotal: codTotalByRunId.get(run.id) ?? 0,
      departed,
      // Only stops this user can read are counted, so a restricted run shows its stop count instead.
      progress:
        counts && counts.total > 0 && counts.total === stopCount && !routeRunIsFinished(run)
          ? { kind: departed ? 'closed' : 'loaded', done: departed ? counts.closed : counts.loaded, total: stopCount }
          : null,
      statusLabel: statusLabel('route_run_status', run.status),
      statusTone: statusTone('route_run_status', run.status) as ChipKind,
      updated: heldRuns.updated.has(run.id),
      disabledReason,
      capacity: request && {
        request,
        assigned: capacityAssigned,
        disabledReason: disabledReason ?? (capacityBlockedByOwner ? t('dispatch.runs.clearOwner') : undefined),
      },
      canMoveHere: canWriteRoutes && selectedStops.size > 0 && canTakeSelectedStops(run),
    };
  }

  const runViews = heldRuns.visible.map(toRunView);
  const activeRunView = activeRun ? { ...toRunView(activeRun), stopCount: activeRunVisibleStopCount } : undefined;
  const moveTargets = runs.filter(canTakeSelectedStops).map(toRunView);
  const resolvedMoveTargetRunId = moveTargets.some((view) => view.run.id === moveTargetRunId)
    ? moveTargetRunId
    : (moveTargets.find((view) => !routeRunIsFinished(view.run))?.run.id ?? '');

  const stopViews = activeStops
    .slice()
    .sort((a, b) => a.sequence_order - b.sequence_order)
    .map((stop): DispatchStopView => {
      const shipment = activeShipmentCodById.get(stop.shipment_id);
      const contact = shipmentContactById.get(stop.shipment_id);
      const task = activeRouteStopTaskByStopId.get(stop.id) ?? null;
      const disabledReason = dispatchLifecycleDisabledReasonForStop(stop);
      return {
        stop,
        task,
        shipmentLabel: shipment?.tracking_number ?? shipmentShortLabel(stop.shipment_id, t),
        recipient: nonBlankText(contact?.recipient_label) ?? null,
        city: nonBlankText(contact?.destination_city) ?? null,
        cod: typeof shipment?.cod_amount === 'number' ? shipment.cod_amount : null,
        currency: shipment?.cod_currency ?? tenantCurrencyIso,
        loaded: routeStopIsLoaded(stop),
        loadScan: routeStopLoadScanStatus(stop, t, tCount),
        deliveryOption: routeStopDeliveryOption(stop, t),
        result: routeStopResult(stop, task),
        disabledReason,
        closeDisabledReason:
          disabledReason ??
          routeStopCloseoutDisabledReason(
            { task, departureConfirmedAt: activeDepartureConfirmedAt, pending: transitionTaskMutation.isPending },
            t,
          ) ??
          undefined,
      };
    });

  function openMovePanel(stopIds: Set<string>) {
    const disabledReason = dispatchLifecycleDisabledReasonForSelectedStops(stopIds);
    if (disabledReason) {
      pushToast(disabledReason, 'warn');
      return;
    }
    setSelectedStops(stopIds);
    setMovePanel('focus');
  }

  function clearSelection() {
    setSelectedStops(new Set());
    setMovePanel(null);
  }

  function actionsForStop(view: DispatchStopView): DispatchStopAction[] {
    const { stop, task, disabledReason, closeDisabledReason } = view;
    return [
      {
        key: 'close',
        label: t('dispatch.stops.closeStop'),
        iconName: 'check',
        capability: CAP.TASKS_COMPLETE,
        disabled: Boolean(closeDisabledReason),
        reason: closeDisabledReason,
        run: () => {
          if (!task || closeDisabledReason) return;
          openStopCloseout(stop, task, view.cod, view.currency);
        },
      },
      {
        key: 'scan',
        label: t('dispatch.stops.scanLoad'),
        iconName: 'scan',
        capability: CAP.TASKS_COMPLETE,
        disabled: Boolean(activeDepartureConfirmedAt) || scanEventMutation.isPending || Boolean(disabledReason),
        reason: disabledReason ?? (activeDepartureConfirmedAt ? t('dispatch.stops.departureConfirmed') : undefined),
        run: () => {
          if (disabledReason) {
            pushToast(disabledReason, 'warn');
            return;
          }
          recordLoadScan(stop).catch((err) =>
            pushToast(t(routeLoadScanFailureKey(err, 'dispatch.toast.loadScanFailed')), 'danger'),
          );
        },
      },
      {
        key: 'move',
        label: t('dispatch.stops.moveToRun'),
        iconName: 'shuffle',
        capability: CAP.ROUTES_WRITE,
        disabled: reassignMutation.isPending || Boolean(disabledReason),
        reason: disabledReason,
        // Moving from the row of an unselected stop is about that stop alone.
        run: () => openMovePanel(selectedStops.has(stop.id) ? selectedStops : new Set([stop.id])),
      },
      {
        key: 'shipment',
        label: t('dispatch.stops.openShipment'),
        iconName: 'package',
        capability: CAP.SHIPMENTS_READ,
        disabled: false,
        run: () => openShipmentContext(stop.shipment_id),
      },
      {
        key: 'evidence',
        label: t('dispatch.stops.evidence'),
        iconName: 'file',
        capability: CAP.SHIPMENTS_READ,
        disabled: false,
        run: () => openShipmentContext(stop.shipment_id, 'evidence'),
      },
    ];
  }

  if (!canRead) {
    return (
      <div className="page page--dispatch">
        <PageHeader eyebrow="" titlePlain={t('dispatch.title')} />
        <StateView
          kind="denied"
          capability={CAP.ROUTES_READ}
          hint={t('dispatch.denied')}
        />
      </div>
    );
  }

  if (dispatchCriticalReadError) {
    return (
      <div className="page page--dispatch">
        <PageHeader eyebrow="" titlePlain={t('dispatch.title')} />
        <StateView
          kind="error"
          title={t('dispatch.loadErrorTitle')}
          hint={dispatchReadErrorMessage(dispatchCriticalReadError, t)}
        />
      </div>
    );
  }

  const scanner = (
    <div className={`dispatch-scan${activeDepartureConfirmedAt ? ' is-locked' : ''}`}>
      <OpsScannerPanel
        title={t('dispatch.scanner.panelTitle')}
        candidates={activeScannerCandidates}
        capability={CAP.TASKS_COMPLETE}
        actionDisabled={(match, actionableNoMatch) =>
          Boolean(activeDepartureConfirmedAt) &&
          (actionableNoMatch || !match || match.candidate.kind === 'shipment')
        }
        actionDisabledReason={t('dispatch.scanner.lockedReason')}
        actionCapability={(match) => {
          if (!match) return CAP.TASKS_COMPLETE;
          return ['basket', 'driver', 'vehicle', 'route'].includes(match.candidate.kind)
            ? scannerOpenCapability(match)
            : CAP.TASKS_COMPLETE;
        }}
        busy={scanEventMutation.isPending}
        noMatchActionLabel={t('dispatch.scanner.noMatchAction')}
        noMatchDescription={t('dispatch.scanner.noMatchDescription')}
        canOpenCandidate={(match) =>
          !match.candidate.disabled &&
          ['shipment', 'basket', 'driver', 'vehicle', 'route'].includes(match.candidate.kind)
        }
        openCandidateCapability={scannerOpenCapability}
        onOpenCandidate={openScannerContext}
        onCommit={async (match: OpsScannerMatch) => {
          if (['basket', 'driver', 'vehicle', 'route'].includes(match.candidate.kind)) {
            openScannerContext(match);
            return;
          }
          const stop = activeStops.find((row) => row.id === match.candidate.id);
          if (!stop) {
            pushToast(t('dispatch.toast.scannerNotActionable'), 'warn');
            return;
          }
          try {
            await recordLoadScan(stop, match.code);
          } catch (err) {
            pushToast(t(routeLoadScanFailureKey(err, 'dispatch.toast.loadScanFailed')), 'danger');
            throw err;
          }
        }}
        onNoMatchCommit={async (scan) => {
          try {
            await recordUnexpectedLoadScan(scan);
          } catch (err) {
            pushToast(t(routeLoadScanFailureKey(err, 'dispatch.toast.unexpectedFailed')), 'danger');
            throw err;
          }
        }}
      />
    </div>
  );

  const gate = {
    status: departureGateStatus,
    label: departureGateLabel,
    hint: departureGateHint,
    tone: (['clear', 'confirmed'].includes(departureGateStatus)
      ? 'good'
      : departureGateStatus === 'blocked'
        ? 'danger'
        : 'warn') as ChipKind,
  };
  // The next step is the filled button: check the load, then confirm departure.
  const checkLoadButton = (
    <Button
      label={reconcileScanOutLabel}
      iconName="check"
      kind={departureGateStatus === 'clear' || departureGateStatus === 'confirmed' ? undefined : 'primary'}
      capability={CAP.ROUTES_WRITE}
      disabled={scanOutReconciliationDisabled}
      title={scanOutReconciliationDisabledReason}
      pausedReasonId={writePause.reasonId}
      onClick={handleReconcileScanOut}
    />
  );
  const confirmDepartureButton = (
    <Button
      label={t('dispatch.actions.confirmDeparture')}
      iconName="truck"
      kind={departureGateStatus === 'clear' ? 'primary' : undefined}
      capabilities={[CAP.ROUTES_WRITE, CAP.TASKS_COMPLETE]}
      disabled={confirmDepartureDisabled}
      title={activeRunLifecycleDisabledReason ?? departureGateHint}
      pausedReasonId={writePause.reasonId}
      onClick={handleConfirmDeparture}
    />
  );
  const capacity = activeRunView?.capacity;
  const capacityButton =
    activeRun && capacity ? (
      <Button
        label={t(capacity.assigned ? 'dispatch.runs.capacityAssigned' : 'dispatch.runs.assignCapacity')}
        iconName="shuffle"
        kind="ghost"
        size={isPhone ? undefined : 'sm'}
        capability={CAP.ROUTES_WRITE}
        disabled={runAssignMutation.isPending || capacity.assigned || Boolean(capacity.disabledReason)}
        title={
          capacity.disabledReason ??
          fill(t('dispatch.runs.capacityRequest'), {
            demand: capacity.request.demandClass ? humanizeToken(capacity.request.demandClass) : t('dispatch.runs.alternate'),
          })
        }
        pausedReasonId={writePause.reasonId}
        onClick={() => void handleAssignAlternateCapacity(activeRun.id)}
      />
    ) : null;
  const openAssignDriver = () => {
    if (activeRun) setAssignDriverRunId(activeRun.id);
  };

  const mapProps = { shipments, geocodes, tileProvider: mapTileProvider, bounds: mapDefaultViewport };
  const orderedStops = stopViews.map((view) => view.stop);
  const stopLimit = objectRecord(routePolicy?.value)?.default_capacity;
  const runLimits = activeRunView ? (
    <RunLimits
      view={activeRunView}
      stopLimit={typeof stopLimit === 'number' ? stopLimit : null}
      cashLimit={codFloatLimit}
      cashLimitLoading={codFloatLoading}
      cashLimitScope={codFloatPolicy?.resolved_from}
      currency={tenantCurrencyIso}
    />
  ) : null;
  const runAssignment = activeRunView ? (
    <RunAssignment
      view={activeRunView}
      assignment={activeRunAssignment}
      canRespond={activeRunAssignmentCanRespond && !activeRunLifecycleDisabledReason}
      respondDisabledReason={activeRunAssignmentResponseDisabledReason}
      isResponding={runAssignmentResponseMutation.isPending}
      onRespond={(action) => {
        if (action === 'route_runs.refuse_assignment') {
          openRouteAssignmentRefusal(activeRunView.run.id);
          return;
        }
        void handleRouteAssignmentResponse(activeRunView.run.id, action);
      }}
    />
  ) : null;
  const driverRequests = activeRun ? (
    <RunDriverRequests
      runId={activeRun.id}
      tasks={routeStopTasksQuery.data?.rows ?? []}
      driverLabelForId={driverDisplayName}
    />
  ) : null;
  const rulesAndHistory = activeRun ? (
    <RunRulesAndHistory
      runId={activeRun.id}
      policy={routePolicy}
      tenantId={scope.tenant?.id}
      assignmentEvents={runAssignEventsQuery.data?.rows ?? []}
      stopMoves={stopReassignEventsQuery.data?.rows ?? []}
    />
  ) : null;

  const liveChip = <LiveChip live={live} />;
  const header = (
    <PageHeader eyebrow="" titlePlain={t('dispatch.title')} pills={[liveChip]} />
  );
  const kpiCards = (
    <div
      className="kpi-strip dispatch-kpis"
      role="region"
      aria-label={t('dispatch.phone.summary')}
      tabIndex={isPhone ? 0 : undefined}
    >
      <PeriodFigureCards figures={figures?.figures ?? []} range={t('dashboard.range.24h')} />
    </div>
  );
  const enrichmentWarningBanner = dispatchEnrichmentReadError ? (
    <div
      className="state__hint"
      data-testid="dispatch-enrichment-read-warning"
      style={{
        paddingBlock: 'var(--s-1)',
        paddingInline: isPhone ? 'var(--s-3)' : 'var(--s-4)',
        maxWidth: '100%',
      }}
    >
      {t('dispatch.enrichmentWarning')}
    </div>
  ) : null;
  const runsEmptyState = (
    <StateView
      kind="empty"
      title={t('dispatch.runs.empty')}
      hint={t(canReadRoutePlans ? 'dispatch.runs.emptyHint' : 'dispatch.runs.emptyNoAccessHint')}
      action={
        canReadRoutePlans ? (
          <a
            className="btn btn--primary"
            href="/operate/route-plans"
            onClick={handleOpenRoutePlans}
          >
            <Icon name="workflow" size={12} />
            <span>{t('dispatch.runs.openRoutePlans')}</span>
          </a>
        ) : undefined
      }
    />
  );
  const stopsEmpty = (
    <StopsEmpty
      hasRun={Boolean(activeRun)}
      restrictedCount={activeStopsRestricted ? activeRunVisibleStopCount : null}
    />
  );
  const runList = (
    <RunList
      views={runViews}
      activeRunId={activeRunId}
      emptyState={runsEmptyState}
      refreshPending={dispatchRefreshPending}
      movePending={reassignMutation.isPending}
      pausedReasonId={writePause.reasonId}
      onRefresh={() => void handleRefreshDispatch()}
      onSelect={(runId) => {
        setActiveRunId(runId);
        setOpenStopId(null);
        if (isPhone) {
          clearSelection();
          setPhonePane('stops');
        }
      }}
      onMoveHere={(runId) => void handleBulkReassign(runId)}
      onDropStop={isPhone ? undefined : (runId, stopId) => void onDropToRun(runId, stopId)}
      rowTestId={isPhone ? (runId) => `dispatch-phone-run-${runId}` : undefined}
    >
      <StaleLabel live={live} />
      <NewRowsStrip count={heldRuns.newCount} path="live.newRuns" onShow={heldRuns.show} />
    </RunList>
  );
  const movePanelNode =
    movePanel && selectedStops.size > 0 ? (
      <DispatchMovePanel
        count={selectedStops.size}
        targets={moveTargets}
        targetRunId={resolvedMoveTargetRunId}
        onTargetChange={setMoveTargetRunId}
        disabledReason={selectedStopsDisabledReason}
        pending={reassignMutation.isPending}
        currency={tenantCurrencyIso}
        autoFocus={movePanel === 'focus'}
        pausedReasonId={writePause.reasonId}
        onSubmit={(runId) => void handleBulkReassign(runId)}
        onClose={() => setMovePanel(null)}
      />
    ) : null;

  return (
    <div className="page page--dispatch">
      {isPhone ? null : header}
      <StaleBanner live={live} />
      {runsLoading || stopsLoading ? (
        <>
          {isPhone ? header : kpiCards}
          <StateView kind="loading" />
        </>
      ) : isPhone ? (
        <Suspense fallback={<StateView kind="loading" />}>
          <DispatchPhoneBoard
            fieldId={fieldId}
            pane={phonePane}
            onPaneChange={(next) => {
              setPhonePane(next);
              if (next === 'runs') clearSelection();
            }}
            runView={activeRunView}
            stopViews={stopViews}
            openStopId={openStopId}
            onOpenStop={setOpenStopId}
            selected={selectedStops}
            onToggleStop={toggleStopSelection}
            onClearSelection={clearSelection}
            actionsFor={actionsForStop}
            gate={gate}
            liveChip={liveChip}
            listHeader={<>{header}{kpiCards}</>}
            notices={enrichmentWarningBanner}
            runList={runList}
            scanner={scanner}
            stopsEmpty={stopsEmpty}
            map={(onSelect, selectedId) => (
              <DispatchRunMap
                {...mapProps}
                stops={orderedStops}
                selectedId={selectedId}
                onSelect={onSelect}
                width={360}
                height={380}
              />
            )}
            limits={<>{runLimits}{runAssignment}{driverRequests}</>}
            history={rulesAndHistory}
            movePanel={movePanelNode}
            onMoveSelected={() => openMovePanel(selectedStops)}
            moveDisabledReason={canWriteRoutes ? selectedStopsDisabledReason : t('dispatch.perm.routesWrite')}
            movePending={reassignMutation.isPending}
            assignPending={runAssignMutation.isPending}
            onAssignDriver={openAssignDriver}
            capacityButton={capacityButton}
            checkLoadButton={checkLoadButton}
            confirmDepartureButton={confirmDepartureButton}
            pausedReason={writePause.reason}
            pausedReasonId={writePause.reasonId}
          />
        </Suspense>
      ) : (
        <>
          {kpiCards}
          {enrichmentWarningBanner}
          <div className="three-pane dispatch-board">
            <div className="pane">{runList}</div>

            <div className="pane">
              <h2 className="pane__title sr-only" id="dispatch-pane-stops-title">{t('dispatch.stops.title')}</h2>
              {activeRunView ? (
                <>
                  <RunHeader
                    view={activeRunView}
                    gate={gate}
                    selectedCount={selectedStops.size}
                    moveDisabledReason={canWriteRoutes ? selectedStopsDisabledReason : t('dispatch.perm.routesWrite')}
                    movePending={reassignMutation.isPending}
                    movePanelOpen={Boolean(movePanelNode)}
                    assignPending={runAssignMutation.isPending}
                    onAssignDriver={openAssignDriver}
                    onMoveStops={() => openMovePanel(selectedStops)}
                    onClearSelection={clearSelection}
                    capacityButton={capacityButton}
                  />
                  <RunLoadBar
                    view={activeRunView}
                    scanner={scanner}
                    checkLoadButton={checkLoadButton}
                    confirmDepartureButton={confirmDepartureButton}
                    pausedReason={writePause.reason}
                  />
                </>
              ) : null}
              <div className="pane__body" role="region" aria-labelledby="dispatch-pane-stops-title" tabIndex={0}>
                {activeRunView && stopViews.length > 0 ? (
                  <StopsTable
                    views={stopViews}
                    departed={activeRunView.departed}
                    selected={selectedStops}
                    actionsFor={actionsForStop}
                    pausedReasonId={writePause.reasonId}
                    onToggle={(stopId) => {
                      if (!selectedStops.has(stopId) && !movePanel && canWriteRoutes) setMovePanel('open');
                      toggleStopSelection(stopId);
                    }}
                    onOpenShipment={(view) => openShipmentContext(view.stop.shipment_id)}
                  />
                ) : (
                  stopsEmpty
                )}
              </div>
            </div>

            <div className="pane">
              <h2 className="pane__title sr-only" id="dispatch-pane-insights-title">{t('dispatch.insight.title')}</h2>
              {movePanelNode}
              <div
                className="pane__body dispatch-side"
                role="region"
                aria-labelledby="dispatch-pane-insights-title"
                tabIndex={0}
                hidden={Boolean(movePanelNode)}
              >
                {activeRun ? (
                  <>
                    <div className="dispatch-side__map">
                      <DispatchRunMap {...mapProps} stops={orderedStops} width={320} height={176} />
                      <Button
                        className="dispatch-side__map-open"
                        size="sm"
                        iconName="map"
                        label={t('dispatch.map.open')}
                        onClick={() =>
                          modal.open({
                            title: `${t('dispatch.map.title')} · ${routeRunLabel(activeRun.id)}`,
                            body: (
                              <DispatchRunMap
                                {...mapProps}
                                stops={orderedStops}
                                width={560}
                                height={460}
                                testId="dispatch-large-run-map"
                              />
                            ),
                          })
                        }
                      />
                    </div>
                    {runLimits}
                    {runAssignment}
                    {driverRequests}
                    <details className="dispatch-rules" data-testid="dispatch-rules-history">
                      <summary>
                        <Icon name="history" size={14} />
                        <span>{t('dispatch.insight.rulesHistory')}</span>
                        <Icon name="chevD" size={14} />
                      </summary>
                      {rulesAndHistory}
                    </details>
                  </>
                ) : (
                  <StateView kind="empty" hint={t('dispatch.insight.selectRun')} />
                )}
              </div>
            </div>
          </div>
        </>
      )}

      {drawer.node}
      <ConflictProvider
        value={
          closeoutConflict.conflict ? (
            <ConflictToast
              title={t('live.conflict.stopTitle')}
              onReview={() => {
                closeoutConflict.dismiss();
                modal.close();
              }}
              onKeep={closeoutConflict.dismiss}
            />
          ) : null
        }
      >
        {modal.node}
      </ConflictProvider>
      {assignDriverRunId ? (
        <ReferencePicker
          open
          title={t('dispatch.insight.assignDriver')}
          source={{
            kind: 'reference',
            items: assignableDrivers as unknown as Array<Record<string, unknown>>,
            display: (d) => driverDisplayName((d as { id: string }).id),
            value: (d) => (d as { id: string }).id,
            sub: (d) => {
              const driver = d as unknown as DriverLookupRow;
              return driver.driver_code || driver.phone || '';
            },
            section: t('dispatch.insight.driversSection'),
          }}
          onClose={() => setAssignDriverRunId(null)}
          onPick={(val) => {
            setAssignDriverRunId(null);
            if (typeof val === 'string') void handleAssignDriver(assignDriverRunId, val);
          }}
        />
      ) : null}
    </div>
  );
}
