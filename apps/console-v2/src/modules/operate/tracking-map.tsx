// tracking-map.tsx: the operator's map of shipments by delivery address.
//
// Backed by public.shipments + v_shipment_directory + api.geocodes (joined by
// address in tracking-map-data.ts), public.branches (resource key `hubs`),
// public.canonical_districts, and resolve_settings('map_policy').
//
// The map never invents a setting: without a default viewport, grid size or
// minimum count in `map_policy` it says which one is missing. The cloud key is
// `clustering.grid_px`; the workspace seed still stores `clustering.grid`.

import { useCallback, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { mapLayout, useMapSize } from '@/components/map-layout';
import { MapLibreBackdrop } from '@/components/MapLibreBackdrop';
import { OpenStreetMapAttribution } from '@/components/OpenStreetMapTileLayer';
import { buildDecisionTrailDrawerSpec } from '@/components/decisionTrail';
import { LiveChip, StaleBanner, StaleLabel } from '@/components/LiveStatus';
import { pushToast } from '@/components/toastStore';
import { useDrawer } from '@/hooks/useOverlay';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';
import { useLiveConnection } from '@/lib/live-connection';
import { useResolveSettings, useResourceList } from '@/lib/queries';
import { openShipmentContextDrawer } from './shipment-drawer';
import { mapNumber, useLatestFrameValue, useTrackedShipments, type TrackedShipment } from './tracking-map-data';
import { placeLabel, ShipmentList, StatusLegend, urgencyOrder } from './tracking-map-list';
import { MapSettingsPanel, type MapPolicyValue } from './tracking-map-settings';
import { STATUS_GROUPS, StatusShape, statusLabel, type StatusGroup } from './tracking-map-status';
import {
  boundsOf,
  fitToPlot,
  groupPins,
  panView,
  projectInViewport,
  projector,
  zoomView,
  type PinGroup,
  type Viewport,
} from './tracking-map-view';
import './tracking-map.css';

export { resolveTrackingGeocodeCoordinates } from './tracking-map-data';

interface HubRow extends Record<string, unknown> {
  id: string;                       // SSOT: branches.id ('hubs' aliases branches)
  code: string;                     // SSOT: branches.code
  name: string;                     // SSOT: branches.name
  city: string;                     // SSOT: REMOVE — projection (resolve via branches.address->>'city' JSONB)
  cutoff_time: string;              // SSOT: REMOVE — projection (resolve via branches.operating_hours JSONB / policy)
  lat?: number | string | null;
  lng?: number | string | null;
  latitude?: number | string | null;
  longitude?: number | string | null;
  coordinates?: {
    lat?: number | string | null;
    lng?: number | string | null;
    latitude?: number | string | null;
    longitude?: number | string | null;
  } | null;
}

// W34c — canonical districts row shape consumed for ambient label rendering.
// SSOT: `public.canonical_districts` (city_code + name_canonical + optional
// `centroid_lat`/`centroid_lng` jsonb projection). Districts without
// centroids are skipped (no synthetic fallback coordinates).
interface CanonicalDistrictRow extends Record<string, unknown> {
  id: string;
  city_code: string;
  name_canonical?: string | null;
  name_arabic?: string | null;
  name_ar?: string | null;
  name?: string | null;
  centroid_lat?: number | null;
  centroid_lng?: number | null;
}

type HubMarker =
  | { id: string; located: true; lat: number; lng: number; label: string }
  | { id: string; located: false; label: string };

// Hub coordinates come only from the branch record. A hub without them is named
// under the map instead of being drawn at a made-up place.
function toHubMarker(hub: HubRow): HubMarker {
  const lat = mapNumber(hub.lat ?? hub.latitude ?? hub.coordinates?.lat ?? hub.coordinates?.latitude);
  const lng = mapNumber(hub.lng ?? hub.longitude ?? hub.coordinates?.lng ?? hub.coordinates?.longitude);
  if (lat == null || lng == null || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return { id: hub.id, located: false, label: hub.name };
  }
  return { id: hub.id, located: true, lat, lng, label: hub.name };
}

/** What the list shows: everything in view, shipments without a location, or one address. */
type ListMode = 'view' | 'unlocated' | ReadonlySet<string>;

const DRAG_THRESHOLD_PX = 4;
const PAN_STEP = 0.2;
const ZOOM_IN = 0.6;

function matchesSearch(item: TrackedShipment, needle: string): boolean {
  return [
    item.tracking,
    item.recipient,
    item.district,
    item.city,
    item.row.client_reference_number,
    item.row.carrier_reference_number,
  ].some((value) => String(value ?? '').toLowerCase().includes(needle));
}

type LocatedShipment = { location: { lat: number; lng: number } };

export function TrackingMapModule() {
  const { t, tCount, fmtNumber, locale } = useI18n();
  const { width: W, height: H, setSvg } = useMapSize(600);
  const drawer = useDrawer();
  const { scope, currentTenantId } = useIdentity();
  const canRead = useCapability(CAP.SHIPMENTS_READ);
  const tenantId = scope.tenant?.id ?? currentTenantId() ?? null;
  const tenantListOpts = useMemo(
    () => (tenantId ? { filter: { organization_id: tenantId } } : undefined),
    [tenantId],
  );
  const tenantSettingsScope = useMemo(
    () => (tenantId ? { organization_id: tenantId } : undefined),
    [tenantId],
  );

  // Null until the operator moves the map: then the policy's own view applies.
  const [chosenView, setChosenView] = useState<Viewport | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<StatusGroup>>(new Set());
  const [search, setSearch] = useState('');
  const [listMode, setListMode] = useState<ListMode>('view');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ x: number; y: number; moved: boolean } | null>(null);

  const policyQuery = useResolveSettings('map_policy', tenantSettingsScope);
  const policy = policyQuery.data;
  const tracked = useTrackedShipments(tenantId, canRead);
  const live = useLiveConnection({ topic: 'shipments', enabled: canRead, dataUpdatedAt: tracked.dataUpdatedAt });
  const { data: hubsData } = useResourceList<HubRow>('hubs', tenantListOpts);
  const { data: districtsData } = useResourceList<CanonicalDistrictRow>('canonical_districts');

  const policyValue = (policy?.value as MapPolicyValue | undefined) ?? {};
  const clustering = policyValue.clustering ?? {};
  const gridPxResolved = clustering.grid_px ?? clustering.grid ?? null;
  const minCountResolved = clustering.min_count ?? null;
  const gridPx = gridPxResolved ?? 0;
  const minCount = minCountResolved ?? 0;
  const showLegend = policyValue.show_legend === true || clustering.show_legend === true;
  const clusteringEnabled = clustering.enabled !== false;
  const mapTileProvider = policyValue.tile_provider;
  const baseView = chosenView ?? policyValue.default_viewport ?? null;
  const view = useMemo(() => (baseView ? fitToPlot(baseView, W, H) : null), [baseView, W, H]);
  const project = useMemo(() => (view ? projector(view, W, H) : null), [view, W, H]);

  const needle = search.trim().toLowerCase();
  const applyFirstSnapshotImmediately = useCallback(
    (previous: TrackedShipment[], next: TrackedShipment[]) => previous.length === 0 && next.length > 0,
    [],
  );
  const liveItems = useLatestFrameValue(tracked.items, applyFirstSnapshotImmediately);
  const items = liveItems;
  const matches = useMemo(
    () => items.filter((item) => !needle || matchesSearch(item, needle)).sort(urgencyOrder),
    [items, needle],
  );
  const unlocated = useMemo(() => matches.filter((item) => !item.location), [matches]);
  const located = useMemo(
    () => matches.filter((item): item is TrackedShipment & LocatedShipment => item.location != null),
    [matches],
  );
  const projected = useMemo(
    () => (project ? projectInViewport(matches, project, W, H) : { visible: [], outsideCount: 0 }),
    [matches, project, W, H],
  );
  const inside = projected.visible;
  const shown = useMemo(() => inside.filter((item) => !hidden.has(item.group)), [inside, hidden]);
  const outsideCount = projected.outsideCount;
  // Every group the tenant has keeps its legend row, so rows do not jump while the map moves.
  const legendCounts = useMemo(() => {
    const counts = new Map<StatusGroup, number>();
    for (const item of items) counts.set(item.group, 0);
    for (const item of inside) counts.set(item.group, (counts.get(item.group) ?? 0) + 1);
    return counts;
  }, [items, inside]);
  const groups = useMemo(
    () => groupPins(shown, { enabled: clusteringEnabled, gridPx, minCount }),
    [shown, clusteringEnabled, gridPx, minCount],
  );
  const hubMarkers = useMemo(() => (hubsData?.rows ?? []).map(toHubMarker), [hubsData?.rows]);
  const missingHubMarkers = hubMarkers.filter((hub) => !hub.located);
  const overlay = useMemo(() => {
    if (!project) return { pins: [], counts: [], namedHubs: [], districts: [] };
    // Reserve the actual rendered footprints before placing names. Zoom and
    // resize both change which points are clustered and which labels fit.
    const layout = mapLayout(W, H);
    const pins = groups.flatMap((group) => (group.members.length === 1 ? group.members : []));
    for (const pin of pins) layout.reserve(pin, 18, 18);
    const visibleHubs = hubMarkers.flatMap((hub) => {
      if (!hub.located) return [];
      const point = project(hub.lat, hub.lng);
      if (point.x < 0 || point.y < 0 || point.x > W || point.y > H) return [];
      layout.reserve(point, 22, 22);
      return [{ ...hub, ...point }];
    });
    const counts = groups
      .filter((group) => group.members.length > 1)
      .map((cluster) => {
        const count = fmtNumber(cluster.members.length);
        const radius = Math.max(14, count.length * 4 + 6);
        const point = layout.place(cluster, 2 * radius + 2, 2 * radius + 2);
        if (!point) layout.reserve(cluster, 8, 8);
        return { cluster, count, radius, point };
      });
    const placeName = (point: { x: number; y: number }, name: string) => layout.place(point, name.length * 9 + 10, 22);
    const namedHubs = visibleHubs.map((hub) => ({ ...hub, namePosition: placeName(hub, hub.label) }));
    const seenDistricts = new Set<string>();
    const districts = (districtsData?.rows ?? []).flatMap((district) => {
      if (typeof district.centroid_lat !== 'number' || typeof district.centroid_lng !== 'number') return [];
      const centroid = project(district.centroid_lat, district.centroid_lng);
      if (centroid.x < 0 || centroid.y < 0 || centroid.x > W || centroid.y > H) return [];
      const localName = locale === 'ar' ? district.name_arabic ?? district.name_ar : null;
      const name = (localName ?? district.name_canonical ?? district.name)?.trim();
      if (!name) return [];
      const dedupeKey = `${String(district.city_code ?? '').trim().toLowerCase()}|${name.toLowerCase()}`;
      if (seenDistricts.has(dedupeKey)) return [];
      seenDistricts.add(dedupeKey);
      const point = placeName(centroid, name);
      return point ? [{ ...point, id: district.id, name }] : [];
    });
    return { pins, counts, namedHubs, districts };
  }, [districtsData?.rows, fmtNumber, groups, hubMarkers, locale, project, W, H]);
  const { pins, counts, namedHubs, districts } = overlay;

  function moveTo(next: Viewport) {
    setChosenView(next);
    if (listMode !== 'unlocated') setListMode('view');
  }

  function zoomToPoints(points: readonly LocatedShipment[]) {
    const { lat, lng } = policyValue.zoom_padding ?? {};
    if (lat == null || lng == null) {
      pushToast(t('trackingMap.toast.zoomUnavailable'), 'warn');
      return;
    }
    const bounds = boundsOf(points.map((point) => point.location), { lat, lng });
    if (bounds) moveTo(bounds);
  }

  function openGroup(group: PinGroup) {
    if (group.samePlace) setListMode(new Set(group.members.map((member) => member.id)));
    else zoomToPoints(group.members);
  }

  function openShipment(item: TrackedShipment) {
    setSelectedId(item.id);
    openShipmentContextDrawer(
      {
        open: (spec) =>
          drawer.open({
            ...spec,
            footer: (
              <Button
                label={t('trackingMap.actions.decisionLog')}
                iconName="history"
                onClick={() => drawer.open(buildDecisionTrailDrawerSpec(item.row, 'shipment', undefined, t))}
              />
            ),
          }),
      },
      item.id,
      { fallbackShipment: item.row as Record<string, unknown> },
      t,
    );
  }

  function toggleGroup(group: StatusGroup) {
    setHidden((current) => {
      const next = new Set(current);
      if (!next.delete(group)) next.add(group);
      return next;
    });
  }

  // The layer follows the pointer through its style, so a drag does not re-render every pin.
  function handlePointerDown(event: PointerEvent<SVGSVGElement>) {
    if (event.button !== 0 || (event.target as Element).closest('[role="button"]')) return;
    dragRef.current = { x: event.clientX, y: event.clientY, moved: false };
  }
  function handlePointerMove(event: PointerEvent<SVGSVGElement>) {
    const drag = dragRef.current;
    if (!drag || !layerRef.current) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      drag.moved = true;
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    layerRef.current.style.transform = `translate(${dx}px, ${dy}px)`;
  }
  function endDrag(event: PointerEvent<SVGSVGElement>, commit: boolean) {
    const drag = dragRef.current;
    dragRef.current = null;
    if (layerRef.current) layerRef.current.style.transform = '';
    if (!drag?.moved || !commit || !view) return;
    moveTo(panView(view, -(event.clientX - drag.x) / W, (event.clientY - drag.y) / H));
  }

  function handleMapKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget || !view) return;
    const pan: Record<string, [number, number]> = {
      ArrowRight: [PAN_STEP, 0],
      ArrowLeft: [-PAN_STEP, 0],
      ArrowUp: [0, PAN_STEP],
      ArrowDown: [0, -PAN_STEP],
    };
    const step = pan[event.key];
    if (step) moveTo(panView(view, ...step));
    else if (event.key === '+' || event.key === '=') moveTo(zoomView(view, ZOOM_IN));
    else if (event.key === '-') moveTo(zoomView(view, 1 / ZOOM_IN));
    else return;
    event.preventDefault();
  }

  const pills: ReactNode[] = [
    <LiveChip key="live" live={live} />,
    policy && !clusteringEnabled ? (
      <Chip key="off" size="xs" kind="warn" label={t('trackingMap.pills.off')} />
    ) : null,
  ].filter(Boolean) as ReactNode[];
  const settingsButton = (
    <Button
      key="settings"
      label={t('trackingMap.actions.inspect')}
      iconName="settings"
      kind="ghost"
      onClick={() => drawer.open({ title: t('trackingMap.policy.title'), body: <MapSettingsPanel tenantId={tenantId} /> })}
    />
  );
  const frame = (content: ReactNode, actions: ReactNode[] = []) => (
    <div className="page">
      <PageHeader moduleKey="trackingMap" pills={pills} actions={actions} />
      {content}
      {drawer.node}
    </div>
  );

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader moduleKey="trackingMap" />
        <StateView kind="denied" capability={CAP.SHIPMENTS_READ} hint={t('trackingMap.denied')} />
      </div>
    );
  }
  if (tracked.isError || (policyQuery.isError && !policy)) {
    const retry = () => {
      tracked.retry();
      if (policyQuery.isError) void policyQuery.refetch();
    };
    return frame(<StateView kind="error" onRetry={retry} />);
  }
  if (tracked.isLoading) return frame(<StateView kind="loading" />);
  if (policy && (!policyValue.default_viewport || gridPxResolved == null || minCountResolved == null)) {
    const missingKeys = [
      policyValue.default_viewport ? null : t('trackingMap.missing.defaultViewport'),
      gridPxResolved == null ? t('trackingMap.missing.gridSize') : null,
      minCountResolved == null ? t('trackingMap.missing.minCount') : null,
    ].filter(Boolean);
    return frame(
      <StateView
        kind="error"
        title={t('trackingMap.incomplete.title')}
        hint={fill(t('trackingMap.incomplete.hint'), { keys: missingKeys.join(t('trackingMap.listSeparator')) })}
      />,
      [settingsButton],
    );
  }
  if (!view || !project) return frame(<StateView kind="loading" />);

  const legend = fill(tCount('trackingMap.legend', minCount), { grid: fmtNumber(gridPx) });
  const wrapLegend = locale === 'ar' || W < legend.length * 9 + 24;

  const place = typeof listMode === 'object' ? listMode : null;
  const listItems =
    listMode === 'unlocated'
      ? unlocated.filter((item) => !hidden.has(item.group))
      : place
        ? shown.filter((item) => place.has(item.id))
        : shown;
  const listTitle =
    listMode === 'unlocated' ? 'trackingMap.noLocation' : place ? 'trackingMap.atOnePlace' : 'trackingMap.shipmentsInView';

  return frame(
    <>
      <StaleBanner live={live} />
      <div className="tracking-map-layout">
        <div className="map-canvas">
          <div
            className="tracking-map__plot"
            role="group"
            aria-label={t('trackingMap.mapLabel')}
            tabIndex={0}
            onKeyDown={handleMapKeys}
          >
            <div ref={layerRef} className="tracking-map__layer">
              <MapLibreBackdrop
                bounds={view}
                width={W}
                height={H}
                tileUrlTemplate={mapTileProvider?.url_template}
                allowedTileHosts={mapTileProvider?.allowed_hosts}
                usageTier={mapTileProvider?.usage_tier}
                cacheRequired={mapTileProvider?.cache_required}
                sameOriginProxyAllowed={mapTileProvider?.same_origin_proxy_allowed}
                attributionLabel={mapTileProvider?.attribution_label}
                attributionUrl={mapTileProvider?.attribution_url}
                fallbackWashClassName="tracking-map__tile-wash"
                fallbackGridClassName="tracking-map__fallback-grid"
              />
              <svg
                ref={setSvg}
                className="tracking-map__pins"
                viewBox={`0 0 ${W} ${H}`}
                preserveAspectRatio="xMidYMid meet"
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={(event) => endDrag(event, true)}
                onPointerCancel={(event) => endDrag(event, false)}
              >
                {counts.map(({ cluster, point, radius }) =>
                  point && Math.hypot(point.x - cluster.x, point.y - cluster.y) > radius ? (
                    <line key={cluster.key} x1={cluster.x} y1={cluster.y} x2={point.x} y2={point.y} stroke="var(--ink-3)" />
                  ) : null,
                )}
                {districts.map(({ id, x, y, name }) => (
                  <text
                    key={id}
                    className="tracking-map__district"
                    x={x}
                    y={y + 4}
                    textAnchor="middle"
                    fill="var(--ink-2)"
                    fontSize="var(--text-xs)"
                    fontWeight={500}
                  >
                    {name}
                  </text>
                ))}
                {namedHubs.map(({ id, x, y, label, namePosition }) => (
                  <g key={id}>
                    <rect x={x - 9} y={y - 9} width={18} height={18} rx={3} fill="var(--paper)" stroke="var(--ink)" strokeWidth={1.5} />
                    <rect x={x - 4} y={y - 4} width={8} height={8} fill="var(--ink)" />
                    {namePosition ? (
                      <text
                        x={namePosition.x}
                        y={namePosition.y + 4}
                        textAnchor="middle"
                        fill="var(--ink)"
                        fontSize="var(--text-xs)"
                        fontWeight={600}
                      >
                        {label}
                      </text>
                    ) : (
                      <title>{label}</title>
                    )}
                  </g>
                ))}
                {/* Single pins stay out of the tab order: the list beside the map holds
                    exactly the same shipments, one stop each. */}
                {pins.map((pin) => {
                  const name = fill(t('trackingMap.openShipment'), {
                    tracking: pin.tracking,
                    detail: `${statusLabel(pin.row.status)}, ${placeLabel(pin, t)}`,
                  });
                  return (
                    <g
                      key={pin.id}
                      role="button"
                      tabIndex={-1}
                      aria-label={name}
                      data-status-group={pin.group}
                      className="tracking-map-pin"
                      transform={`translate(${pin.x} ${pin.y})`}
                      onClick={() => openShipment(pin)}
                      onKeyDown={(event) => {
                        if (event.key !== 'Enter' && event.key !== ' ') return;
                        event.preventDefault();
                        openShipment(pin);
                      }}
                    >
                      <title>{name}</title>
                      <circle r={16} className={pin.id === selectedId ? 'tracking-map-pin__halo' : 'tracking-map-pin__target'} />
                      <StatusShape group={pin.group} />
                    </g>
                  );
                })}
                {counts.map(({ cluster, count, radius, point }) => {
                  const baseAria = fill(
                    t(cluster.samePlace ? 'trackingMap.openPlace' : 'trackingMap.openCluster'),
                    { shipments: tCount('trackingMap.shipmentCount', cluster.members.length), status: t(`trackingMap.status.${cluster.group}`) },
                  );
                  // WCAG 2.5.3: when a cluster renders a visible numeral (e.g. "2" in Arabic where dual uses
                  // "شحنتان" without digits), include that exact visible numeral in the accessible name.
                  const clusterAria = point && !baseAria.includes(count) ? `${count} — ${baseAria}` : baseAria;
                  return (
                  <g
                    key={cluster.key}
                    role="button"
                    tabIndex={0}
                    className="tracking-map-pin"
                    data-status-group={cluster.group}
                    aria-label={clusterAria}
                    onClick={() => openGroup(cluster)}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter' && event.key !== ' ') return;
                      event.preventDefault();
                      openGroup(cluster);
                    }}
                  >
                    {cluster.members.some((member) => member.id === selectedId || place?.has(member.id)) ? (
                      <circle className="tracking-map-pin__halo" cx={point?.x ?? cluster.x} cy={point?.y ?? cluster.y} r={radius + 5} />
                    ) : null}
                    <circle
                      className={`tracking-map-cluster tracking-map-cluster--${cluster.group}`}
                      cx={point?.x ?? cluster.x}
                      cy={point?.y ?? cluster.y}
                      r={point ? radius : 4}
                    />
                    {point ? (
                      <text
                        x={point.x}
                        y={point.y + 4}
                        textAnchor="middle"
                        fill="var(--ink)"
                        fontFamily="var(--font-mono)"
                        fontSize="var(--text-xs)"
                        fontWeight={600}
                      >
                        {count}
                      </text>
                    ) : (
                      <title>{count}</title>
                    )}
                  </g>
                  );
                })}
              </svg>
            </div>
          </div>
          <StatusLegend counts={legendCounts} hidden={hidden} onToggle={toggleGroup} />
          <div className="tracking-map-controls" role="group" aria-label={t('trackingMap.controls')}>
            <button type="button" aria-label={t('trackingMap.zoomIn')} title={t('trackingMap.zoomIn')} onClick={() => moveTo(zoomView(view, ZOOM_IN))}>
              <Icon name="plus" size={16} />
            </button>
            <button type="button" aria-label={t('trackingMap.zoomOut')} title={t('trackingMap.zoomOut')} onClick={() => moveTo(zoomView(view, 1 / ZOOM_IN))}>
              <span aria-hidden="true">−</span>
            </button>
            <button
              type="button"
              aria-label={t('trackingMap.resetZoom')}
              title={t('trackingMap.resetZoom')}
              onClick={() => {
                setChosenView(null);
                setListMode('view');
              }}
            >
              <Icon name="scan" size={16} />
            </button>
          </div>
          <OpenStreetMapAttribution
            className="tracking-map__attribution"
            label={mapTileProvider?.attribution_label}
            url={mapTileProvider?.attribution_url}
          />
          {!clusteringEnabled ? null : wrapLegend ? (
            showLegend ? (
              <div className="tracking-map__legend">{legend}</div>
            ) : null
          ) : (
            <svg className="tracking-map__legend">
              {showLegend ? (
                <text
                  x={W / 2}
                  y="50%"
                  dominantBaseline="middle"
                  textAnchor="middle"
                  fill="var(--ink-2)"
                  fontFamily="var(--font-mono)"
                  fontSize="var(--text-xs)"
                >
                  {legend}
                </text>
              ) : null}
            </svg>
          )}
          {missingHubMarkers.length > 0 ? (
            <div data-testid="hub-missing-location" className="tracking-map__missing">
              <span className="eyebrow">{t('trackingMap.missingLocation')}</span>{' '}
              {missingHubMarkers.map((hub) => (
                <Chip key={hub.id} size="xs" kind="warn" label={fill(t('trackingMap.hubUnavailable'), { hub: hub.label })} />
              ))}
            </div>
          ) : null}
        </div>

        <div className="tracking-map-sidebar">
          <div className="tracking-map-list__head">
            <label className="search-input">
              <Icon name="search" size={14} />
              <input
                type="search"
                value={search}
                placeholder={t('trackingMap.searchPlaceholder')}
                aria-label={t('trackingMap.searchLabel')}
                onChange={(event) => {
                  setSearch(event.target.value);
                  if (place) setListMode('view');
                }}
              />
            </label>
            <div className="tracking-map-list__title" role="status">
              <h2>{t(listTitle)} <span className="mono">{fmtNumber(listItems.length)}</span></h2>
            </div>
            {listMode !== 'view' ? (
              <Button size="sm" label={t('trackingMap.backToView')} onClick={() => setListMode('view')} />
            ) : null}
            {listMode === 'view' && needle && outsideCount > 0 ? (
              <Button
                size="sm"
                label={fill(t('trackingMap.showOutside'), { count: fmtNumber(outsideCount) })}
                onClick={() => zoomToPoints(located)}
              />
            ) : null}
            {listMode !== 'unlocated' && unlocated.length > 0 && !tracked.isLocating ? (
              <Button
                size="sm"
                label={fill(t('trackingMap.showUnlocated'), { count: fmtNumber(unlocated.length) })}
                onClick={() => setListMode('unlocated')}
              />
            ) : null}
            <StaleLabel live={live} />
          </div>
          <ShipmentList
            // A new filter starts from its first rows again.
            key={`${needle}|${typeof listMode === 'string' ? listMode : 'place'}|${STATUS_GROUPS.filter((group) => hidden.has(group)).join()}`}
            items={listItems}
            selectedId={selectedId}
            onOpen={(item) => openShipment(item)}
            emptyLabel={t(needle ? 'trackingMap.emptySearch' : 'trackingMap.emptyView')}
          />
          {tracked.hasMore ? (
            <div className="tracking-map-list__more">
              <span>
                {fill(t('trackingMap.loadedOf'), { loaded: fmtNumber(items.length), total: fmtNumber(tracked.total) })}
              </span>
              <Button label={t('trackingMap.loadMore')} disabled={tracked.isLoadingMore} onClick={tracked.loadMore} />
            </div>
          ) : null}
        </div>
      </div>
    </>,
    [settingsButton],
  );
}
