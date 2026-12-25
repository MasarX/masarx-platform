import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { mapLayout, useMapSize } from './map-layout';
import { MapLibreBackdrop } from './MapLibreBackdrop';
import { useT } from '@/lib/i18n';
import { OpenStreetMapAttribution, type MapBounds } from './OpenStreetMapTileLayer';

export type GeoPointTone = 'good' | 'warn' | 'danger' | 'info' | 'neutral';

export interface GeoPoint {
  id: string;
  lat: number;
  lng: number;
  label: string;
  badge?: string;
  detail?: string;
  tone?: GeoPointTone;
}

interface GeoPointMapProps {
  points: GeoPoint[];
  bounds?: MapBounds | null;
  selectedId?: string | null;
  onSelect?: (pointId: string) => void;
  height?: number;
  title?: string;
  emptyLabel?: string;
  /** Joins the points in the order given with the route line. It shows stop order, not the road driven. */
  route?: boolean;
  tileUrlTemplate?: string | null;
  allowedTileHosts?: string[] | null;
  tileUsageTier?: string | null;
  tileCacheRequired?: boolean | null;
  sameOriginProxyAllowed?: boolean | null;
  tileAttributionLabel?: string | null;
  tileAttributionUrl?: string | null;
}

const MIN_LAT_SPAN = 0.002;
const MIN_LNG_SPAN = 0.002;
const MAX_LAT_SPAN = 170.1022;
const MAX_LNG_SPAN = 360;

function validPoint(point: GeoPoint): boolean {
  return (
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lng) &&
    point.lat >= -85.0511 &&
    point.lat <= 85.0511 &&
    point.lng >= -180 &&
    point.lng <= 180
  );
}

function normalizeBounds(bounds?: MapBounds | null): MapBounds | null {
  if (!bounds) return null;
  if (
    !Number.isFinite(bounds.minLat) ||
    !Number.isFinite(bounds.maxLat) ||
    !Number.isFinite(bounds.minLng) ||
    !Number.isFinite(bounds.maxLng) ||
    bounds.maxLat <= bounds.minLat ||
    bounds.maxLng <= bounds.minLng
  ) {
    return null;
  }
  return bounds;
}

function autoBounds(points: GeoPoint[], configured?: MapBounds | null): MapBounds | null {
  const valid = points.filter(validPoint);
  if (!valid.length) return normalizeBounds(configured);
  const minLat = Math.min(...valid.map((point) => point.lat));
  const maxLat = Math.max(...valid.map((point) => point.lat));
  const minLng = Math.min(...valid.map((point) => point.lng));
  const maxLng = Math.max(...valid.map((point) => point.lng));
  const latPad = Math.max((maxLat - minLat) * 0.18, 0.006);
  const lngPad = Math.max((maxLng - minLng) * 0.18, 0.008);
  return {
    minLat: Math.max(-85.0511, minLat - latPad),
    maxLat: Math.min(85.0511, maxLat + latPad),
    minLng: Math.max(-180, minLng - lngPad),
    maxLng: Math.min(180, maxLng + lngPad),
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampBounds(bounds: MapBounds): MapBounds {
  const latSpan = clamp(bounds.maxLat - bounds.minLat, MIN_LAT_SPAN, MAX_LAT_SPAN);
  const lngSpan = clamp(bounds.maxLng - bounds.minLng, MIN_LNG_SPAN, MAX_LNG_SPAN);
  const latCenter = clamp((bounds.minLat + bounds.maxLat) / 2, -85.0511 + latSpan / 2, 85.0511 - latSpan / 2);
  const lngCenter = clamp((bounds.minLng + bounds.maxLng) / 2, -180 + lngSpan / 2, 180 - lngSpan / 2);
  return {
    minLat: latCenter - latSpan / 2,
    maxLat: latCenter + latSpan / 2,
    minLng: lngCenter - lngSpan / 2,
    maxLng: lngCenter + lngSpan / 2,
  };
}

function zoomBounds(bounds: MapBounds, factor: number): MapBounds {
  const latCenter = (bounds.minLat + bounds.maxLat) / 2;
  const lngCenter = (bounds.minLng + bounds.maxLng) / 2;
  const latSpan = (bounds.maxLat - bounds.minLat) * factor;
  const lngSpan = (bounds.maxLng - bounds.minLng) * factor;
  return clampBounds({
    minLat: latCenter - latSpan / 2,
    maxLat: latCenter + latSpan / 2,
    minLng: lngCenter - lngSpan / 2,
    maxLng: lngCenter + lngSpan / 2,
  });
}

function panBounds(bounds: MapBounds, deltaX: number, deltaY: number, width: number, height: number): MapBounds {
  const lngDelta = (deltaX / Math.max(width, 1)) * (bounds.maxLng - bounds.minLng);
  const latDelta = (deltaY / Math.max(height, 1)) * (bounds.maxLat - bounds.minLat);
  return clampBounds({
    minLat: bounds.minLat + latDelta,
    maxLat: bounds.maxLat + latDelta,
    minLng: bounds.minLng - lngDelta,
    maxLng: bounds.maxLng - lngDelta,
  });
}

function project(point: GeoPoint, bounds: MapBounds, width: number, height: number): { x: number; y: number } {
  const lngSpan = bounds.maxLng - bounds.minLng || 1;
  const latSpan = bounds.maxLat - bounds.minLat || 1;
  return {
    x: ((point.lng - bounds.minLng) / lngSpan) * width,
    y: height - ((point.lat - bounds.minLat) / latSpan) * height,
  };
}

function markerClass(tone: GeoPointTone | undefined, selected: boolean): string {
  return [
    'geo-point-map__marker',
    `geo-point-map__marker--${tone ?? 'neutral'}`,
    selected ? 'is-selected' : '',
  ]
    .filter(Boolean)
    .join(' ');
}

export function GeoPointMap({
  points,
  bounds,
  selectedId,
  onSelect,
  height = 300,
  title = 'Geographic coverage map',
  emptyLabel = 'No geocoded points to plot yet.',
  route = false,
  tileUrlTemplate,
  allowedTileHosts,
  tileUsageTier,
  tileCacheRequired,
  sameOriginProxyAllowed,
  tileAttributionLabel,
  tileAttributionUrl,
}: GeoPointMapProps) {
  const t = useT();
  const { svg, setSvg, width, height: plotHeight } = useMapSize(height);
  const dragRef = useRef<{ x: number; y: number; bounds: MapBounds } | null>(null);
  const [viewBounds, setViewBounds] = useState<MapBounds | null>(null);
  const [grabbing, setGrabbing] = useState(false);
  const plottedPoints = useMemo(() => points.filter(validPoint), [points]);
  const effectiveBounds = useMemo(() => autoBounds(plottedPoints, bounds), [bounds, plottedPoints]);

  useEffect(() => {
    setViewBounds(effectiveBounds ? clampBounds(effectiveBounds) : null);
  }, [effectiveBounds]);

  const activeBounds = viewBounds ?? effectiveBounds;

  const handleZoom = useCallback((factor: number) => {
    setViewBounds((current) => {
      const next = current ?? effectiveBounds;
      return next ? zoomBounds(next, factor) : next;
    });
  }, [effectiveBounds]);

  const handleReset = () => {
    setViewBounds(effectiveBounds ? clampBounds(effectiveBounds) : null);
  };

  const handleWheelDelta = useCallback(
    (deltaY: number) => {
      if (!activeBounds) return;
      handleZoom(deltaY > 0 ? 1.15 : 0.85);
    },
    [activeBounds, handleZoom],
  );

  useEffect(() => {
    if (!svg) return undefined;
    const handleWheel = (event: globalThis.WheelEvent) => {
      event.preventDefault();
      handleWheelDelta(event.deltaY);
    };
    svg.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      svg.removeEventListener('wheel', handleWheel);
    };
  }, [handleWheelDelta, svg]);

  const handleMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!activeBounds) return;
    dragRef.current = {
      x: event.clientX,
      y: event.clientY,
      bounds: activeBounds,
    };
    setGrabbing(true);
  };

  const handleMouseMove = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    setViewBounds(
      panBounds(
        dragRef.current.bounds,
        event.clientX - dragRef.current.x,
        event.clientY - dragRef.current.y,
        width,
        plotHeight,
      ),
    );
  };

  const handleMouseUp = () => {
    dragRef.current = null;
    setGrabbing(false);
  };

  const layout = mapLayout(width, plotHeight);
  const markers = activeBounds ? plottedPoints.map((point) => {
    const position = project(point, activeBounds, width, plotHeight);
    const { x, y } = position;
    const badgeWidth = point.badge ? Math.max(32, point.badge.length * 8 + 12) : 0;
    const badge = point.badge && x >= 0 && x <= width && y >= 0 && y <= plotHeight
      ? layout.place(position, badgeWidth + 4, 28)
      : null;
    return { point, x, y, badge, badgeWidth };
  }) : [];
  const routePoints = markers.map(({ x, y }) => `${x},${y}`).join(' ');

  return (
    <div className="geo-point-map" data-testid="geo-point-map" style={{ minHeight: height }}>
      <div
        className={'geo-point-map__viewport' + (grabbing ? ' is-grabbing' : '')}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
      >
        {activeBounds ? (
          <>
            <div className="geo-point-map__plot">
              <MapLibreBackdrop
                bounds={activeBounds}
                width={width}
                height={plotHeight}
                tileUrlTemplate={tileUrlTemplate}
                allowedTileHosts={allowedTileHosts}
                usageTier={tileUsageTier}
                cacheRequired={tileCacheRequired}
                sameOriginProxyAllowed={sameOriginProxyAllowed}
                attributionLabel={tileAttributionLabel}
                attributionUrl={tileAttributionUrl}
                fallbackWashClassName="geo-point-map__tile-wash"
                fallbackGridClassName="geo-point-map__fallback-grid"
              />
              <svg
                ref={setSvg}
                className="geo-point-map__svg"
                viewBox={`0 0 ${width} ${plotHeight}`}
                preserveAspectRatio="xMidYMid meet"
                role="application"
                aria-label={title}
              >
                {route && markers.length > 1 ? (
                  <g aria-hidden="true">
                    <polyline className="map-route-casing" points={routePoints} />
                    <polyline className="map-route" points={routePoints} />
                  </g>
                ) : null}
                {markers.map(({ point, x, y, badge }) =>
                  badge && (x !== badge.x || y !== badge.y) ? (
                    <line key={point.id} x1={x} y1={y} x2={badge.x} y2={badge.y} stroke="var(--ink-2)" />
                  ) : null,
                )}
                {markers.map(({ point, x, y, badge, badgeWidth }) => {
                  const description = `${point.label}${point.detail ? `, ${point.detail}` : ''}`;
                  const selected = selectedId === point.id;
                  // Labels open toward the centre so a marker near either edge keeps its label on the canvas.
                  const labelBefore = x > width / 2;
                  return (
                    <g
                      key={point.id}
                      className={markerClass(point.tone, selected)}
                      transform={`translate(${badge?.x ?? x} ${badge?.y ?? y})`}
                      role={onSelect ? 'button' : 'img'}
                      tabIndex={onSelect ? 0 : undefined}
                      aria-label={description}
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={() => onSelect?.(point.id)}
                      onKeyDown={(event) => {
                        if (!onSelect) return;
                        if (event.key !== 'Enter' && event.key !== ' ') return;
                        event.preventDefault();
                        onSelect(point.id);
                      }}
                    >
                      {point.badge ? (
                        <>
                          <title>{point.label}</title>
                          {badge ? (
                            <>
                              <rect
                                x={-badgeWidth / 2}
                                y={-12}
                                width={badgeWidth}
                                height={24}
                                rx={12}
                                fill={selected ? 'var(--route)' : 'var(--paper)'}
                                stroke="currentColor"
                                strokeWidth={2}
                              />
                              <text textAnchor="middle" y={4}>
                                {point.badge}
                              </text>
                            </>
                          ) : (
                            <circle r={4} fill="currentColor" />
                          )}
                        </>
                      ) : (
                        <>
                          <circle r={selected ? 13 : 10} />
                          <circle r={selected ? 4.5 : 3.5} className="geo-point-map__marker-core" />
                          {onSelect ? <circle r={34} className="geo-point-map__marker-hit" /> : null}
                          <text
                            x={labelBefore ? -15 : 15}
                            y={4}
                            textAnchor={labelBefore ? 'end' : 'start'}
                            direction="ltr"
                          >
                            {point.label}
                          </text>
                        </>
                      )}
                    </g>
                  );
                })}
              </svg>
            </div>
            <div className="geo-point-map__controls" aria-label={t('shell.map.controls')}>
              <button
                type="button"
                className="geo-point-map__btn"
                aria-label={t('shell.map.zoomIn')}
                onClick={() => handleZoom(0.85)}
              >
                +
              </button>
              <button
                type="button"
                className="geo-point-map__btn"
                aria-label={t('shell.map.zoomOut')}
                onClick={() => handleZoom(1.15)}
              >
                -
              </button>
              <button
                type="button"
                className="geo-point-map__btn geo-point-map__btn--reset"
                aria-label={t('shell.map.resetView')}
                onClick={handleReset}
              >
                {t('shell.map.reset')}
              </button>
            </div>
          </>
        ) : (
          <div className="maplibre-backdrop" data-engine="maplibre" data-policy-status="blocked">
            <div className="maplibre-backdrop__policy-error" role="status">
              <span className="mono">{t('shell.map.setupNeeded')}</span>
              <small>{t('shell.map.setupHint')}</small>
            </div>
          </div>
        )}
        {plottedPoints.length === 0 ? (
          <div className="geo-point-map__empty" role="status">{emptyLabel}</div>
        ) : null}
        <OpenStreetMapAttribution
          className="geo-point-map__attribution"
          label={tileAttributionLabel}
          url={tileAttributionUrl}
        />
      </div>
    </div>
  );
}
