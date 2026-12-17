// dispatch-phone-board.tsx — Phone-width (<= 720px) single-pane Dispatch layout (#466).
// Lazy-loaded by dispatch.tsx so the desktop/tablet dispatch entry chunk stays within budget.

import {
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { NewRowsStrip, StaleLabel } from '@/components/LiveStatus';
import type { MapBounds } from '@/components/OpenStreetMapTileLayer';
import {
  buildRouteStopGeoPoints,
  RouteStopMap,
  type RouteStopMapGeocode,
  type RouteStopMapTileProvider,
} from '@/components/RouteStopMap';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { stopKindLabel } from '@/lib/decision-labels';
import { CAP } from '@/lib/capabilities';
import { routeLoadScanFailureKey } from './route-load-scan';
import { fill, HOUR_MINUTE, useI18n } from '@/lib/i18n';
import type { LiveConnection } from '@/lib/live-connection';
import type {
  DispatchPhonePane,
  RouteRunAlternateCapacityRequest,
  RouteRunAssignmentRow,
  RouteRunDirectoryRow,
  RouteRunRow,
  RouteStopRow,
  RouteStopTaskRow,
  ShipmentCodLookupRow,
} from './dispatch';

const ALTERNATE_CAPACITY_ASSIGNMENT_MODE = 'alternate_capacity_pool';
const PHONE_PANES: readonly DispatchPhonePane[] = ['runs', 'map', 'stop'];

export interface DispatchPhoneBoardProps {
  fieldId: string;
  runs: RouteRunRow[];
  heldRuns: {
    visible: RouteRunRow[];
    updated: Set<string>;
    newCount: number;
    show: () => void;
  };
  stops: RouteStopRow[];
  activeRun: RouteRunRow | undefined;
  activeRunId: string | null;
  activeRunDirectory: RouteRunDirectoryRow | undefined;
  activeStops: RouteStopRow[];
  activeRunVisibleStopCount: number;
  activeStopsRestricted: boolean;
  activeDepartureConfirmedAt: string | null;
  activeShipmentCodById: Map<string, ShipmentCodLookupRow>;
  activeRouteStopTaskByStopId: Map<string, RouteStopTaskRow>;
  shipments: ShipmentCodLookupRow[];
  geocodes: RouteStopMapGeocode[];
  mapTileProvider: RouteStopMapTileProvider | null;
  mapDefaultViewport: MapBounds | null;
  runDirectoryById: Map<string, RouteRunDirectoryRow>;
  stopsCountByRunId: Map<string, number>;
  assignmentByRunId: Map<string, RouteRunAssignmentRow>;
  selectedStops: Set<string>;
  selectedStopSourceRunIds: Set<string>;
  selectedStopsDisabledReason: string | undefined;
  bulkReassignTargetRuns: RouteRunRow[];
  bulkMoveTargetRunId: string;
  resolvedBulkMoveTargetRunId: string;
  setBulkMoveTargetRunId: (runId: string) => void;
  phonePane: DispatchPhonePane;
  setPhonePane: (pane: DispatchPhonePane) => void;
  pickedStopId: string | null | undefined;
  setPickedStopId: (stopId: string | null | undefined) => void;
  phoneReassignOpen: boolean;
  setPhoneReassignOpen: Dispatch<SetStateAction<boolean>>;
  setActiveRunId: (runId: string | null) => void;
  setSelectedStops: (stops: Set<string>) => void;
  toggleStopSelection: (stopId: string) => void;
  live: LiveConnection;
  writePauseReasonId: string | undefined;
  canWriteRoutes: boolean;
  dispatchRefreshPending: boolean;
  reassignPending: boolean;
  runAssignPending: boolean;
  scanEventPending: boolean;
  tenantCurrencyIso: string | null;
  departureGateStatus: string;
  departureGateLabel: string;
  visibleKpisCount: number;
  kpiCards: ReactNode;
  gateHintBanner: ReactNode;
  enrichmentWarningBanner: ReactNode;
  runsEmptyState: ReactNode;
  scannerPanel: ReactNode;
  insightRailContent: ReactNode;
  routeRunLabel: (runId: string) => string;
  vehicleDisplayLabel: (vehicleId: string | null) => string;
  isPartnerRun: (runId: string) => boolean;
  partnerNameForRun: (runId: string) => string | null;
  runDriverLabel: (run: RouteRunRow) => string;
  statusLabel: (category: string, value: unknown) => string;
  statusTone: (category: string, value: unknown) => string;
  alternateCapacityForRun: (run: RouteRunRow) => RouteRunAlternateCapacityRequest | null;
  hasReassignOwnerTarget: (run: RouteRunRow) => boolean;
  lifecycleDisabledReasonForRun: (run: RouteRunRow | null | undefined) => string | undefined;
  lifecycleDisabledReasonForStop: (stop: RouteStopRow | null | undefined) => string | undefined;
  lifecycleDisabledReasonForSelectedStops: (selectedIds: Iterable<string>) => string | undefined;
  stopLoadScanStatus: (stop: RouteStopRow) => {
    label: string;
    tone: ChipKind;
    scannedAt: string | null;
  };
  stopDeliveryOption: (stop: RouteStopRow) => {
    label: string;
    tone: ChipKind;
    instruction: string | null;
  } | null;
  stopCloseoutDisabledReason: (task: RouteStopTaskRow | null) => string | null;
  onRefreshDispatch: () => Promise<void>;
  onBulkReassign: (targetRunId: string) => Promise<void>;
  onDropToRun: (targetRunId: string, stopId: string) => Promise<void>;
  onOpenAssignDriver: (runId: string) => void;
  onAssignAlternateCapacity: (runId: string) => Promise<void>;
  onOpenShipmentContext: (shipmentId: string, initialTab?: string) => void;
  onOpenStopCloseout: (
    stop: RouteStopRow,
    task: RouteStopTaskRow,
    expectedCod: number | null,
    currency: string | null,
  ) => void;
  onRecordLoadScan: (stop: RouteStopRow) => Promise<void>;
}

export default function DispatchPhoneBoard(props: DispatchPhoneBoardProps) {
  const {
    fieldId,
    runs,
    heldRuns,
    stops,
    activeRun,
    activeRunId,
    activeRunDirectory,
    activeStops,
    activeRunVisibleStopCount,
    activeStopsRestricted,
    activeDepartureConfirmedAt,
    activeShipmentCodById,
    activeRouteStopTaskByStopId,
    shipments,
    geocodes,
    mapTileProvider,
    mapDefaultViewport,
    runDirectoryById,
    stopsCountByRunId,
    assignmentByRunId,
    selectedStops,
    selectedStopSourceRunIds,
    selectedStopsDisabledReason,
    bulkReassignTargetRuns,
    bulkMoveTargetRunId,
    resolvedBulkMoveTargetRunId,
    setBulkMoveTargetRunId,
    phonePane,
    setPhonePane,
    pickedStopId,
    setPickedStopId,
    phoneReassignOpen,
    setPhoneReassignOpen,
    setActiveRunId,
    setSelectedStops,
    toggleStopSelection,
    live,
    writePauseReasonId,
    canWriteRoutes,
    dispatchRefreshPending,
    reassignPending,
    runAssignPending,
    scanEventPending,
    tenantCurrencyIso,
    departureGateStatus,
    departureGateLabel,
    visibleKpisCount,
    kpiCards,
    gateHintBanner,
    enrichmentWarningBanner,
    runsEmptyState,
    scannerPanel,
    insightRailContent,
    routeRunLabel,
    vehicleDisplayLabel,
    isPartnerRun,
    partnerNameForRun,
    runDriverLabel,
    statusLabel,
    statusTone,
    alternateCapacityForRun,
    hasReassignOwnerTarget,
    lifecycleDisabledReasonForRun,
    lifecycleDisabledReasonForStop,
    lifecycleDisabledReasonForSelectedStops,
    stopLoadScanStatus,
    stopDeliveryOption,
    stopCloseoutDisabledReason,
    onRefreshDispatch,
    onBulkReassign,
    onDropToRun,
    onOpenAssignDriver,
    onAssignAlternateCapacity,
    onOpenShipmentContext,
    onOpenStopCloseout,
    onRecordLoadScan,
  } = props;

  const { dir, t, tCount, fmtCurrency, fmtTime, fmtTimeRange } = useI18n();
  const phoneTabsRef = useRef<HTMLDivElement | null>(null);
  const phoneTabButtonRefs = useRef<Partial<Record<DispatchPhonePane, HTMLButtonElement | null>>>({});

  // Sync --dispatch-tabs-h to the sticky phone tablist so scroll-padding-top
  // clears both the topbar and pane tabs (WCAG 2.4.11, #466).
  useEffect(() => {
    const root = document.documentElement;
    const tabsEl = phoneTabsRef.current;
    if (!tabsEl) return undefined;
    const sync = () => {
      const height = Math.ceil(tabsEl.getBoundingClientRect().height);
      if (height > 0) root.style.setProperty('--dispatch-tabs-h', `${height}px`);
    };
    sync();
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        root.style.removeProperty('--dispatch-tabs-h');
      };
    }
    const observer = new ResizeObserver(sync);
    observer.observe(tabsEl);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--dispatch-tabs-h');
    };
  }, []);

  const sortedActiveStops = useMemo(
    () => activeStops.slice().sort((a, b) => a.sequence_order - b.sequence_order),
    [activeStops],
  );
  const activeStop = useMemo(() => {
    if (pickedStopId === null) return null;
    if (typeof pickedStopId === 'string') {
      return sortedActiveStops.find((stop) => stop.id === pickedStopId) ?? sortedActiveStops[0] ?? null;
    }
    return sortedActiveStops[0] ?? null;
  }, [pickedStopId, sortedActiveStops]);
  const activeStopId = activeStop?.id ?? null;
  const activeStopIdx = activeStop ? sortedActiveStops.findIndex((stop) => stop.id === activeStop.id) : -1;
  const activeRunMapPoints = useMemo(
    () => buildRouteStopGeoPoints(sortedActiveStops, shipments, geocodes),
    [sortedActiveStops, shipments, geocodes],
  );
  const stopCardReassignIds = useMemo(
    () => (selectedStops.size > 0 ? Array.from(selectedStops) : activeStop ? [activeStop.id] : []),
    [selectedStops, activeStop],
  );
  const stopCardReassignSourceRunIds = useMemo(
    () =>
      new Set(
        stopCardReassignIds
          .map((stopId) => stops.find((stop) => stop.id === stopId)?.route_run_id)
          .filter((runId): runId is string => typeof runId === 'string' && Boolean(runId)),
      ),
    [stopCardReassignIds, stops],
  );
  const stopCardReassignDisabledReason = lifecycleDisabledReasonForSelectedStops(stopCardReassignIds);
  const stopCardReassignTargetRuns = runs.filter(
    (run) =>
      !stopCardReassignDisabledReason &&
      !stopCardReassignSourceRunIds.has(run.id) &&
      !lifecycleDisabledReasonForRun(run) &&
      hasReassignOwnerTarget(run),
  );
  const resolvedStopCardTargetRunId = stopCardReassignTargetRuns.some((run) => run.id === bulkMoveTargetRunId)
    ? bulkMoveTargetRunId
    : (stopCardReassignTargetRuns[0]?.id ?? '');

  function selectPhoneRun(runId: string, nextPane: DispatchPhonePane) {
    const nextStops = stops
      .filter((stop) => stop.route_run_id === runId)
      .slice()
      .sort((a, b) => a.sequence_order - b.sequence_order);
    setActiveRunId(runId);
    setPickedStopId(nextStops[0]?.id ?? null);
    setSelectedStops(new Set());
    setPhoneReassignOpen(false);
    setPhonePane(nextPane);
  }

  function handlePhoneTabKeyDown(pane: DispatchPhonePane, event: ReactKeyboardEvent<HTMLButtonElement>) {
    const idx = PHONE_PANES.indexOf(pane);
    const isRtl = dir === 'rtl';
    let nextIdx: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIdx = (idx + (isRtl ? -1 : 1) + PHONE_PANES.length) % PHONE_PANES.length;
    } else if (event.key === 'ArrowLeft') {
      nextIdx = (idx + (isRtl ? 1 : -1) + PHONE_PANES.length) % PHONE_PANES.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = PHONE_PANES.length - 1;
    }
    if (nextIdx === null) return;
    event.preventDefault();
    const nextPane = PHONE_PANES[nextIdx]!;
    setPhonePane(nextPane);
    phoneTabButtonRefs.current[nextPane]?.focus();
  }

  function renderPhoneReassignControls(opts: {
    targetRuns: RouteRunRow[];
    targetRunId: string;
    disabledReason: string | undefined;
    onSubmit: (targetRunId: string) => void;
    testIdPrefix: string;
  }) {
    const moveDisabled =
      reassignPending || !canWriteRoutes || !opts.targetRunId || Boolean(opts.disabledReason);
    return (
      <div className="dispatch-reassign-box" data-testid={`${opts.testIdPrefix}-reassign-box`}>
        <label className="field">
          <span className="field__label">{t('dispatch.stops.targetOwner')}</span>
          <select
            aria-label={t('dispatch.stops.targetOwner')}
            data-testid={`${opts.testIdPrefix}-target-owner`}
            value={opts.targetRunId}
            onChange={(event) => setBulkMoveTargetRunId(event.target.value)}
            disabled={reassignPending || opts.targetRuns.length === 0}
          >
            {opts.targetRuns.length === 0 ? <option value="">{t('dispatch.stops.noOwner')}</option> : null}
            {opts.targetRuns.map((run) => (
              <option key={run.id} value={run.id}>
                {`${routeRunLabel(run.id)} - ${runDriverLabel(run) || t('dispatch.stops.unassigned')}`}
              </option>
            ))}
          </select>
        </label>
        <Button
          type="button"
          kind="primary"
          label={t('dispatch.stops.moveSelected')}
          capability={CAP.ROUTES_WRITE}
          disabled={moveDisabled}
          pausedReasonId={writePauseReasonId}
          title={!canWriteRoutes ? t('dispatch.perm.routesWrite') : opts.disabledReason}
          testId={`${opts.testIdPrefix}-move-selected`}
          onClick={() => {
            if (opts.targetRunId) opts.onSubmit(opts.targetRunId);
          }}
        />
      </div>
    );
  }

  const activeRunPartnerOwned = activeRun
    ? (activeRunDirectory?.is_partner_run ?? isPartnerRun(activeRun.id))
    : false;
  const activeRunDriverLabel = activeRun
    ? activeRunPartnerOwned
      ? (activeRunDirectory?.partner_name ?? partnerNameForRun(activeRun.id) ?? '—')
      : runDriverLabel(activeRun)
    : '—';
  const departureGateChipKind: ChipKind =
    departureGateStatus === 'clear' || departureGateStatus === 'confirmed'
      ? 'good'
      : departureGateStatus === 'blocked'
        ? 'danger'
        : 'warn';
  const mapPreviewStop = activeStop ?? sortedActiveStops[0] ?? null;

  const runContextStrip = activeRun ? (
    <div className="run-context-strip">
      <div className="run-context-strip__main">
        <span className="run-context-strip__id mono">
          <bdi>{routeRunLabel(activeRun.id)}</bdi>
        </span>
        <span className="run-context-strip__driver">{activeRunDriverLabel}</span>
      </div>
      <Chip size="xs" kind={departureGateChipKind} label={departureGateLabel} />
    </div>
  ) : null;

  return (
    <>
      <details className="dispatch-kpi-disclosure" data-testid="dispatch-kpi-disclosure">
        <summary>
          <span>{fill(t('dispatch.phone.kpiSummary'), { n: visibleKpisCount })}</span>
          <span className="dispatch-kpi-disclosure__peek">
            {fill(tCount('dispatch.phone.kpiPeek', runs.length), {
              stops: tCount('dispatch.runs.stopCount', stops.length),
            })}
          </span>
          <Icon name="chevD" size={15} />
        </summary>
        {kpiCards}
      </details>

      {gateHintBanner}
      {enrichmentWarningBanner}

      <div className="dispatch-phone" data-testid="dispatch-phone-layout">
        <div
          ref={phoneTabsRef}
          className="dispatch-pane-tabs"
          role="tablist"
          aria-label={t('dispatch.phone.paneSwitcherAria')}
        >
          {PHONE_PANES.map((pane) => {
            const selected = phonePane === pane;
            const tabId = `${fieldId}-tab-${pane}`;
            const panelId = `${fieldId}-panel-${pane}`;
            const iconName = pane === 'runs' ? 'truck' : pane === 'map' ? 'map' : 'pin';
            const label =
              pane === 'runs'
                ? t('dispatch.phone.tabRuns')
                : pane === 'map'
                  ? t('dispatch.phone.tabMap')
                  : t('dispatch.phone.tabStop');
            const badge =
              pane === 'runs'
                ? String(runs.length)
                : pane === 'map'
                  ? String(activeRunMapPoints.length)
                  : activeStop
                    ? `#${activeStop.sequence_order}`
                    : '—';
            const badgeEmpty = pane === 'stop' && !activeStop;
            return (
              <button
                key={pane}
                ref={(node) => {
                  phoneTabButtonRefs.current[pane] = node;
                }}
                type="button"
                role="tab"
                id={tabId}
                className="dispatch-tab"
                aria-selected={selected}
                aria-controls={panelId}
                tabIndex={selected ? 0 : -1}
                data-testid={`dispatch-phone-tab-${pane}`}
                onClick={() => setPhonePane(pane)}
                onKeyDown={(event) => handlePhoneTabKeyDown(pane, event)}
              >
                <Icon name={iconName} size={14} />
                <span className="dispatch-tab__label">{label}</span>
                <span className={`dispatch-tab__badge${badgeEmpty ? ' dispatch-tab__badge--empty' : ''}`}>
                  <bdi>{badge}</bdi>
                </span>
                {pane === 'runs' && heldRuns.newCount > 0 ? (
                  <span
                    className="dispatch-tab__dot"
                    aria-hidden="true"
                    data-testid="dispatch-runs-unread-dot"
                  />
                ) : null}
              </button>
            );
          })}
        </div>

        <StaleLabel live={live} />
        <NewRowsStrip
          count={heldRuns.newCount}
          path="live.newRuns"
          onShow={() => {
            heldRuns.show();
            setPhonePane('runs');
          }}
        />

        {/* Phone Pane 1 — Runs */}
        <section
          className="dispatch-pane"
          role="tabpanel"
          id={`${fieldId}-panel-runs`}
          aria-labelledby={`${fieldId}-tab-runs`}
          hidden={phonePane !== 'runs'}
          data-testid="dispatch-phone-panel-runs"
        >
          <div className="pane__header">
            <span className="pane__title" id="dispatch-pane-runs-title">
              {fill(t('dispatch.runs.title'), { n: runs.length })}
            </span>
            <button
              className="pane__refresh"
              title={t('common.refresh')}
              type="button"
              aria-label={t('common.refresh')}
              disabled={dispatchRefreshPending}
              onClick={() => void onRefreshDispatch()}
            >
              <Icon name="refresh" size={15} />
            </button>
          </div>
          <div>
            {heldRuns.visible.length === 0
              ? runsEmptyState
              : heldRuns.visible.map((r) => {
                  const tone = statusTone('route_run_status', r.status) as
                    'good' | 'warn' | 'danger' | 'info' | 'neutral';
                  const directory = runDirectoryById.get(r.id);
                  const partnerOwned = directory?.is_partner_run ?? isPartnerRun(r.id);
                  const stopCount = directory?.stop_count ?? stopsCountByRunId.get(r.id) ?? 0;
                  const driverLabel = partnerOwned
                    ? (directory?.partner_name ?? partnerNameForRun(r.id) ?? '—')
                    : runDriverLabel(r);
                  const vehicleLabel = partnerOwned
                    ? t('dispatch.partnerVehicle')
                    : (directory?.vehicle_label ?? vehicleDisplayLabel(r.vehicle_id ?? null));
                  const isActive = r.id === activeRunId;
                  const runUpdated = heldRuns.updated.has(r.id);
                  const cls = ['run-row'];
                  if (isActive) cls.push('is-active');
                  if (runUpdated) cls.push('is-updated');
                  const runLifecycleDisabledReason = lifecycleDisabledReasonForRun(r);
                  const activeAssignment = assignmentByRunId.get(r.id);
                  const alternateCapacity = alternateCapacityForRun(r);
                  const alternateCapacityAlreadyAssigned =
                    activeAssignment?.assignment_mode === ALTERNATE_CAPACITY_ASSIGNMENT_MODE;
                  const alternateCapacityBlockedByCurrentOwner =
                    activeAssignment &&
                    !alternateCapacityAlreadyAssigned &&
                    !['cancelled', 'canceled', 'completed', 'refused'].includes(
                      String(activeAssignment.assignment_status ?? '').toLowerCase(),
                    );
                  const alternateCapacityDisabledReason =
                    runLifecycleDisabledReason ??
                    (alternateCapacityBlockedByCurrentOwner ? t('dispatch.runs.clearOwner') : undefined);
                  const canMoveSelectedHere =
                    selectedStops.size > 0 &&
                    !selectedStopsDisabledReason &&
                    !selectedStopSourceRunIds.has(r.id) &&
                    !runLifecycleDisabledReason &&
                    hasReassignOwnerTarget(r);
                  return (
                    <div key={r.id} className={cls.join(' ')} data-testid={`dispatch-phone-run-${r.id}`}>
                      <button
                        type="button"
                        className="run-row__select-btn"
                        onClick={() => selectPhoneRun(r.id, 'stop')}
                      >
                        <div className="run-row__head">
                          <span className="run-row__id mono">
                            <bdi>{routeRunLabel(r.id)}</bdi>
                          </span>
                          <span className="run-row__driver">{driverLabel}</span>
                          <span className="run-row__chips">
                            {partnerOwned ? (
                              <Chip size="xs" kind="info" label={t('dispatch.partnerVehicle')} />
                            ) : null}
                            {runUpdated ? <Chip size="xs" kind="info" label={t('live.updated')} /> : null}
                            <Chip size="xs" kind={tone} label={statusLabel('route_run_status', r.status)} />
                          </span>
                        </div>
                        <div className="run-row__meta">
                          <span>
                            <bdi>{vehicleLabel}</bdi>
                          </span>
                          <span>{tCount('dispatch.runs.stopCount', stopCount)}</span>
                          {r.planned_start_at ? (
                            <span className="mono">
                              {fill(t('dispatch.runs.start'), {
                                time: fmtTime(r.planned_start_at, HOUR_MINUTE),
                              })}
                            </span>
                          ) : null}
                        </div>
                      </button>
                      <div className="run-row__actions">
                        {canMoveSelectedHere ? (
                          <Button
                            label={t('dispatch.runs.moveHere')}
                            kind="ghost"
                            capability={CAP.ROUTES_WRITE}
                            disabled={reassignPending}
                            pausedReasonId={writePauseReasonId}
                            onClick={() => void onBulkReassign(r.id)}
                          />
                        ) : null}
                        <Button
                          label={t('dispatch.runs.assignDriver')}
                          iconName="user"
                          kind="ghost"
                          capability={CAP.ROUTES_WRITE}
                          disabled={runAssignPending || Boolean(runLifecycleDisabledReason)}
                          title={runLifecycleDisabledReason}
                          pausedReasonId={writePauseReasonId}
                          onClick={() => {
                            if (runLifecycleDisabledReason) {
                              pushToast(runLifecycleDisabledReason, 'warn');
                              return;
                            }
                            onOpenAssignDriver(r.id);
                          }}
                        />
                        {alternateCapacity ? (
                          <Button
                            label={
                              alternateCapacityAlreadyAssigned
                                ? t('dispatch.runs.capacityAssigned')
                                : t('dispatch.runs.assignCapacity')
                            }
                            iconName="shuffle"
                            kind="ghost"
                            capability={CAP.ROUTES_WRITE}
                            disabled={
                              runAssignPending ||
                              alternateCapacityAlreadyAssigned ||
                              Boolean(alternateCapacityDisabledReason)
                            }
                            title={
                              alternateCapacityDisabledReason ??
                              fill(t('dispatch.runs.capacityRequest'), {
                                demand: alternateCapacity.demandClass ?? t('dispatch.runs.alternate'),
                                id: alternateCapacity.marketplaceRequestId,
                              })
                            }
                            pausedReasonId={writePauseReasonId}
                            onClick={() => {
                              if (alternateCapacityDisabledReason) {
                                pushToast(alternateCapacityDisabledReason, 'warn');
                                return;
                              }
                              if (!alternateCapacityAlreadyAssigned) {
                                void onAssignAlternateCapacity(r.id);
                              }
                            }}
                          />
                        ) : null}
                        <Button
                          label={t('dispatch.phone.viewMap')}
                          iconName="map"
                          kind={isActive ? 'primary' : undefined}
                          onClick={() => selectPhoneRun(r.id, 'map')}
                        />
                      </div>
                    </div>
                  );
                })}
          </div>
        </section>

        {/* Phone Pane 2 — Map */}
        <section
          className="dispatch-pane"
          role="tabpanel"
          id={`${fieldId}-panel-map`}
          aria-labelledby={`${fieldId}-tab-map`}
          hidden={phonePane !== 'map'}
          data-testid="dispatch-phone-panel-map"
        >
          {runContextStrip}
          <div className="map-pane-body">
            {phonePane === 'map' ? (
              <RouteStopMap
                testId="dispatch-active-run-map"
                stops={sortedActiveStops}
                shipments={shipments}
                geocodes={geocodes}
                selectedId={activeStopId}
                onSelect={(stopId) => {
                  setPickedStopId(stopId);
                  setPhoneReassignOpen(false);
                  setPhonePane('stop');
                }}
                tileProvider={mapTileProvider}
                bounds={mapDefaultViewport}
                height={260}
                title={t('dispatch.map.title')}
                emptyLabel={!activeRun ? t('dispatch.stops.selectRun') : t('dispatch.map.empty')}
              />
            ) : null}
            {mapPreviewStop ? (
              (() => {
                const previewShip = activeShipmentCodById.get(mapPreviewStop.shipment_id);
                const previewTracking =
                  previewShip?.tracking_number ?? String(mapPreviewStop.shipment_id).slice(0, 14);
                const previewCod =
                  typeof previewShip?.cod_amount === 'number' ? (previewShip.cod_amount as number) : null;
                const previewScan = stopLoadScanStatus(mapPreviewStop);
                return (
                  <>
                    <div
                      className="map-stop-pills"
                      role="group"
                      aria-label={fill(t('dispatch.phone.allStopsTitle'), { n: sortedActiveStops.length })}
                    >
                      {sortedActiveStops.map((s) => {
                        const isSelected = s.id === mapPreviewStop.id;
                        return (
                          <button
                            key={s.id}
                            type="button"
                            className={`stop-pill-btn${isSelected ? ' is-active' : ''}`}
                            aria-pressed={isSelected}
                            onClick={() => setPickedStopId(s.id)}
                          >
                            <bdi>{`#${s.sequence_order}`}</bdi>
                          </button>
                        );
                      })}
                    </div>
                    <div className="map-preview-card" data-testid="dispatch-phone-map-preview">
                      <div className="map-preview-card__head">
                        <span className="map-preview-card__title">
                          <bdi>{`#${mapPreviewStop.sequence_order} · ${previewTracking}`}</bdi>
                        </span>
                        <Chip size="xs" kind={previewScan.tone} label={previewScan.label} />
                      </div>
                      <div className="map-preview-card__meta">
                        <span>{stopKindLabel(mapPreviewStop.stop_kind, t)}</span>
                        <span className="mono">
                          <bdi>
                            {fmtTimeRange(
                              mapPreviewStop.planned_window_start_at,
                              mapPreviewStop.planned_window_end_at,
                            )}
                          </bdi>
                        </span>
                        <span className="mono">
                          <bdi>{previewCod != null ? fmtCurrency(previewCod) : '—'}</bdi>
                        </span>
                      </div>
                      <Button
                        kind="primary"
                        onClick={() => {
                          setPickedStopId(mapPreviewStop.id);
                          setPhoneReassignOpen(false);
                          setPhonePane('stop');
                        }}
                      >
                        <span>
                          {fill(t('dispatch.phone.openStopCta'), { seq: mapPreviewStop.sequence_order })}
                        </span>
                        <Icon name="chevR" size={14} />
                      </Button>
                    </div>
                  </>
                );
              })()
            ) : (
              <StateView
                kind="empty"
                hint={
                  !activeRun
                    ? t('dispatch.stops.selectRun')
                    : activeStopsRestricted
                      ? tCount('dispatch.stops.restricted', activeRunVisibleStopCount)
                      : t('dispatch.map.empty')
                }
                action={
                  <div className="dispatch-empty-actions">
                    <Button
                      kind="primary"
                      iconName="truck"
                      label={t('dispatch.phone.backToRuns')}
                      onClick={() => setPhonePane('runs')}
                    />
                  </div>
                }
              />
            )}
          </div>
        </section>

        {/* Phone Pane 3 — Stop Detail + Multi-Select All Stops + Persistent Run Disclosures */}
        <section
          className="dispatch-pane"
          role="tabpanel"
          id={`${fieldId}-panel-stop`}
          aria-labelledby={`${fieldId}-tab-stop`}
          hidden={phonePane !== 'stop'}
          data-testid="dispatch-phone-panel-stop"
        >
          {runContextStrip}
          <div className="stop-pane-body">
            {activeStop ? (
              (() => {
                const ship = activeShipmentCodById.get(activeStop.shipment_id);
                const stopCod = typeof ship?.cod_amount === 'number' ? (ship.cod_amount as number) : null;
                const stopTask = activeRouteStopTaskByStopId.get(activeStop.id) ?? null;
                const stopLifecycleDisabledReason = lifecycleDisabledReasonForStop(activeStop);
                const shipmentLabel = ship?.tracking_number ?? String(activeStop.shipment_id).slice(0, 14);
                const closeoutDisabledReason =
                  stopLifecycleDisabledReason ?? stopCloseoutDisabledReason(stopTask);
                const loadScan = stopLoadScanStatus(activeStop);
                const deliveryOption = stopDeliveryOption(activeStop);
                return (
                  <>
                    <div className="stop-stepper">
                      <button
                        type="button"
                        className="stop-stepper__btn"
                        aria-label={t('dispatch.phone.prevStopAria')}
                        disabled={activeStopIdx <= 0}
                        onClick={() => {
                          if (activeStopIdx > 0) {
                            setPickedStopId(sortedActiveStops[activeStopIdx - 1]!.id);
                            setPhoneReassignOpen(false);
                          }
                        }}
                      >
                        <Icon name="chevL" size={16} />
                      </button>
                      <span className="stop-stepper__label">
                        {fill(t('dispatch.phone.stopOf'), {
                          seq: activeStop.sequence_order,
                          total: sortedActiveStops.length,
                        })}
                      </span>
                      <button
                        type="button"
                        className="stop-stepper__btn"
                        aria-label={t('dispatch.phone.nextStopAria')}
                        disabled={activeStopIdx < 0 || activeStopIdx >= sortedActiveStops.length - 1}
                        onClick={() => {
                          if (activeStopIdx >= 0 && activeStopIdx < sortedActiveStops.length - 1) {
                            setPickedStopId(sortedActiveStops[activeStopIdx + 1]!.id);
                            setPhoneReassignOpen(false);
                          }
                        }}
                      >
                        <Icon name="chevR" size={16} />
                      </button>
                    </div>

                    <div className="stop-card" data-testid="dispatch-phone-stop-card">
                      <div className="stop-card__head">
                        <div>
                          <div className="stop-card__eyebrow">{t('dispatch.phone.stopEyebrow')}</div>
                          <Button
                            className="stop-card__tracking-btn"
                            kind="ghost"
                            iconName="eye"
                            capability={CAP.SHIPMENTS_READ}
                            ariaLabel={fill(t('dispatch.phone.openShipmentAria'), {
                              tracking: shipmentLabel,
                            })}
                            label={<bdi>{shipmentLabel}</bdi>}
                            onClick={() => onOpenShipmentContext(activeStop.shipment_id)}
                          />
                        </div>
                        <div className="stop-card__chips">
                          <Chip
                            kind={loadScan.tone}
                            label={
                              loadScan.scannedAt ? (
                                <>
                                  {loadScan.label}
                                  {' · '}
                                  <bdi>{fmtTime(loadScan.scannedAt, HOUR_MINUTE)}</bdi>
                                </>
                              ) : (
                                loadScan.label
                              )
                            }
                          />
                          {deliveryOption ? (
                            <Chip kind={deliveryOption.tone} label={deliveryOption.label} />
                          ) : null}
                          {deliveryOption?.instruction ? (
                            <span className="state__hint">
                              <bdi>{deliveryOption.instruction}</bdi>
                            </span>
                          ) : null}
                        </div>
                      </div>

                      <div className="stop-kv">
                        <div className="stop-kv__item">
                          <span className="stop-kv__k">{t('dispatch.stops.colKind')}</span>
                          <span className="stop-kv__v">{stopKindLabel(activeStop.stop_kind, t)}</span>
                        </div>
                        <div className="stop-kv__item">
                          <span className="stop-kv__k">{t('dispatch.stops.colCod')}</span>
                          <span className="stop-kv__v mono">
                            <bdi>{stopCod != null ? fmtCurrency(stopCod) : '—'}</bdi>
                          </span>
                        </div>
                        <div className="stop-kv__item stop-kv__item--full">
                          <span className="stop-kv__k">{t('dispatch.stops.colWindow')}</span>
                          <span className="stop-kv__v mono">
                            <bdi>
                              {fmtTimeRange(
                                activeStop.planned_window_start_at,
                                activeStop.planned_window_end_at,
                              )}
                            </bdi>
                          </span>
                        </div>
                      </div>

                      <div className="stop-actions-grid">
                        <Button
                          className="btn--full"
                          label={t('dispatch.stops.closeStop')}
                          iconName="check"
                          kind="primary"
                          capability={CAP.TASKS_COMPLETE}
                          disabled={Boolean(closeoutDisabledReason)}
                          title={closeoutDisabledReason ?? undefined}
                          pausedReasonId={writePauseReasonId}
                          onClick={() => {
                            if (!stopTask || closeoutDisabledReason) return;
                            onOpenStopCloseout(
                              activeStop,
                              stopTask,
                              stopCod,
                              ship?.cod_currency ?? tenantCurrencyIso,
                            );
                          }}
                        />
                        <Button
                          label={t('dispatch.stops.scanLoad')}
                          iconName="scan"
                          capability={CAP.TASKS_COMPLETE}
                          disabled={
                            Boolean(activeDepartureConfirmedAt) ||
                            scanEventPending ||
                            Boolean(stopLifecycleDisabledReason)
                          }
                          title={
                            stopLifecycleDisabledReason ??
                            (activeDepartureConfirmedAt ? t('dispatch.stops.departureConfirmed') : undefined)
                          }
                          pausedReasonId={writePauseReasonId}
                          onClick={async () => {
                            if (stopLifecycleDisabledReason) {
                              pushToast(stopLifecycleDisabledReason, 'warn');
                              return;
                            }
                            try {
                              await onRecordLoadScan(activeStop);
                            } catch (err) {
                              pushToast(
                                t(routeLoadScanFailureKey(err, 'dispatch.toast.loadScanFailed')),
                                'danger',
                              );
                            }
                          }}
                        />
                        <Button
                          label={
                            selectedStops.size > 0
                              ? fill(t('dispatch.phone.reassignCount'), { n: selectedStops.size })
                              : t('dispatch.phone.reassign')
                          }
                          iconName="shuffle"
                          capability={CAP.ROUTES_WRITE}
                          disabled={reassignPending || Boolean(stopLifecycleDisabledReason)}
                          title={stopLifecycleDisabledReason}
                          ariaExpanded={phoneReassignOpen}
                          pausedReasonId={writePauseReasonId}
                          onClick={() => setPhoneReassignOpen((open) => !open)}
                        />
                        <Button
                          className="btn--full"
                          label={t('dispatch.stops.evidence')}
                          iconName="file"
                          kind="ghost"
                          capability={CAP.SHIPMENTS_READ}
                          onClick={() => onOpenShipmentContext(activeStop.shipment_id, 'evidence')}
                        />
                      </div>

                      {phoneReassignOpen
                        ? renderPhoneReassignControls({
                            targetRuns: stopCardReassignTargetRuns,
                            targetRunId: resolvedStopCardTargetRunId,
                            disabledReason: stopCardReassignDisabledReason,
                            testIdPrefix: 'dispatch-phone-stop',
                            onSubmit: (targetRunId) => {
                              if (selectedStops.size > 0) {
                                void onBulkReassign(targetRunId);
                              } else {
                                void onDropToRun(targetRunId, activeStop.id);
                              }
                            },
                          })
                        : null}
                    </div>
                  </>
                );
              })()
            ) : (
              <StateView
                kind="empty"
                title={
                  activeStopsRestricted
                    ? t('dispatch.actions.stopDetailsRestricted')
                    : t('dispatch.phone.emptyStopTitle')
                }
                hint={
                  !activeRun
                    ? t('dispatch.stops.selectRun')
                    : activeStopsRestricted
                      ? tCount('dispatch.stops.restricted', activeRunVisibleStopCount)
                      : activeStops.length === 0
                        ? t('dispatch.stops.empty')
                        : t('dispatch.phone.emptyStopHint')
                }
                action={
                  <div className="dispatch-empty-actions">
                    <Button
                      kind="primary"
                      iconName="truck"
                      label={t('dispatch.phone.backToRuns')}
                      onClick={() => setPhonePane('runs')}
                    />
                    {activeRun ? (
                      <Button
                        iconName="map"
                        label={t('dispatch.phone.openMap')}
                        onClick={() => setPhonePane('map')}
                      />
                    ) : null}
                  </div>
                }
              />
            )}

            {/* All stops in run — multi-select bulk reassign disclosure */}
            {sortedActiveStops.length > 0 ? (
              <details className="dispatch-disclosure" data-testid="dispatch-phone-all-stops">
                <summary>
                  <span>{fill(t('dispatch.phone.allStopsTitle'), { n: sortedActiveStops.length })}</span>
                  {selectedStops.size > 0 ? (
                    <Chip
                      size="xs"
                      kind="info"
                      label={fill(t('dispatch.phone.selectedBadge'), { n: selectedStops.size })}
                    />
                  ) : null}
                  <Icon name="chevD" size={15} />
                </summary>
                <div className="dispatch-disclosure__body">
                  <div>
                    {sortedActiveStops.slice(0, 40).map((s) => {
                      const checked = selectedStops.has(s.id);
                      const sShip = activeShipmentCodById.get(s.shipment_id);
                      const sLabel = sShip?.tracking_number ?? String(s.shipment_id).slice(0, 14);
                      const sScan = stopLoadScanStatus(s);
                      return (
                        <div key={s.id} className={`stop-list-item${checked ? ' is-selected' : ''}`}>
                          <label className="stop-check-label">
                            <input
                              type="checkbox"
                              aria-label={fill(t('dispatch.stops.selectStop'), { seq: s.sequence_order })}
                              checked={checked}
                              onChange={() => toggleStopSelection(s.id)}
                            />
                          </label>
                          <button
                            type="button"
                            className="stop-list-item__jump"
                            onClick={() => {
                              setPickedStopId(s.id);
                              setPhoneReassignOpen(false);
                            }}
                          >
                            <span className="mono">
                              <strong>
                                <bdi>{`#${s.sequence_order} · ${sLabel}`}</bdi>
                              </strong>
                            </span>
                            <Chip size="xs" kind={sScan.tone} label={sScan.label} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                  {selectedStops.size > 0
                    ? renderPhoneReassignControls({
                        targetRuns: bulkReassignTargetRuns,
                        targetRunId: resolvedBulkMoveTargetRunId,
                        disabledReason: selectedStopsDisabledReason,
                        testIdPrefix: 'dispatch-phone-bulk',
                        onSubmit: (targetRunId) => void onBulkReassign(targetRunId),
                      })
                    : null}
                </div>
              </details>
            ) : null}

            {/* Persistent run-level disclosures — stay accessible even when activeStop == null */}
            {activeRun ? (
              <>
                <details className="dispatch-disclosure" data-testid="dispatch-phone-scanner">
                  <summary>
                    <span>{t('dispatch.scanner.panelTitle')}</span>
                    <Icon name="chevD" size={15} />
                  </summary>
                  <div className="dispatch-disclosure__body">{scannerPanel}</div>
                </details>

                <details className="dispatch-disclosure" data-testid="dispatch-phone-insights">
                  <summary>
                    <span>{t('dispatch.phone.insightsTitle')}</span>
                    <Icon name="chevD" size={15} />
                  </summary>
                  <div className="dispatch-disclosure__body dispatch-disclosure__body--flush">
                    {insightRailContent}
                  </div>
                </details>
              </>
            ) : null}
          </div>
        </section>
      </div>
    </>
  );
}
