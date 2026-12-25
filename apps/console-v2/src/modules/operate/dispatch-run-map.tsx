// dispatch-run-map.tsx — map of the selected run. Stops that would print on top of each other share one marker.
import { useMemo } from 'react';
import { GeoPointMap, type GeoPoint } from '@/components/GeoPointMap';
import type { MapBounds } from '@/components/OpenStreetMapTileLayer';
import {
  buildRouteStopGeoPoints,
  type RouteStopMapGeocode,
  type RouteStopMapShipment,
  type RouteStopMapStop,
  type RouteStopMapTileProvider,
} from '@/components/RouteStopMap';
import { useFmtNumber, useT } from '@/lib/i18n';

// Room a "#12 +3" label needs before it touches the next one.
const LABEL_WIDTH = 64;
const LABEL_HEIGHT = 30;

/** Merge stops whose labels would overlap at the map's starting zoom. The first stop of a group names it. */
export function groupStopPoints(
  points: GeoPoint[],
  width: number,
  height: number,
  formatNumber: (value: number) => string = String,
): GeoPoint[] {
  const lats = points.map((point) => point.lat);
  const lngs = points.map((point) => point.lng);
  // GeoPointMap pads its starting view by 18% on each side, with a floor for a single spot.
  const span = (values: number[], floor: number) => {
    const range = Math.max(...values) - Math.min(...values);
    return range + 2 * Math.max(range * 0.18, floor);
  };
  // It then widens the view to the shape of the plot, so both directions share one scale.
  const latScale = Math.cos((Math.max(...lats) * Math.PI) / 180);
  const lngPerPixel = Math.max(span(lngs, 0.008) / width, span(lats, 0.006) / latScale / height);
  const latPerPixel = lngPerPixel * latScale;
  const groups: GeoPoint[][] = [];
  for (const point of points) {
    const group = groups.find(
      ([first]) =>
        Math.abs(first!.lng - point.lng) / lngPerPixel < LABEL_WIDTH &&
        Math.abs(first!.lat - point.lat) / latPerPixel < LABEL_HEIGHT,
    );
    if (group) group.push(point);
    else groups.push([point]);
  }
  return groups.map(([first, ...others]) =>
    others.length === 0
      ? first!
      : {
          ...first!,
          badge: `${first!.badge} +${formatNumber(others.length)}`,
          label: [first!, ...others].map((point) => point.label).join(', '),
          detail: undefined,
        },
  );
}

export function DispatchRunMap({
  stops,
  shipments,
  geocodes,
  tileProvider,
  bounds,
  selectedId,
  onSelect,
  width,
  height,
  testId = 'dispatch-active-run-map',
}: {
  stops: RouteStopMapStop[];
  shipments: RouteStopMapShipment[];
  geocodes: RouteStopMapGeocode[];
  tileProvider: RouteStopMapTileProvider | null;
  bounds: MapBounds | null;
  selectedId?: string | null;
  onSelect?: (stopId: string) => void;
  /** Approximate plot width, used only to decide which labels would collide. */
  width: number;
  height: number;
  testId?: string;
}) {
  const t = useT();
  const formatNumber = useFmtNumber();
  const points = useMemo(
    () =>
      groupStopPoints(
        buildRouteStopGeoPoints(stops, shipments, geocodes, formatNumber),
        width,
        height,
        formatNumber,
      ),
    [stops, shipments, geocodes, formatNumber, width, height],
  );
  return (
    <div className="dispatch-run-map" data-testid={testId}>
      <GeoPointMap
        points={points}
        bounds={bounds}
        selectedId={selectedId}
        onSelect={onSelect}
        height={height}
        title={t('dispatch.map.title')}
        emptyLabel={t('dispatch.map.empty')}
        tileUrlTemplate={tileProvider?.url_template}
        allowedTileHosts={tileProvider?.allowed_hosts}
        tileUsageTier={tileProvider?.usage_tier}
        tileCacheRequired={tileProvider?.cache_required}
        sameOriginProxyAllowed={tileProvider?.same_origin_proxy_allowed}
        tileAttributionLabel={tileProvider?.attribution_label}
        tileAttributionUrl={tileProvider?.attribution_url}
      />
    </div>
  );
}
