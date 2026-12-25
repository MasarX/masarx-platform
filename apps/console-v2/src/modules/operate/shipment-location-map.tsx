// Click-to-place delivery point for the create form. Draws on the same open-map backdrop and
// `map_policy` tile settings as the other console maps; it does not look addresses up.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { MapLibreBackdrop } from '@/components/MapLibreBackdrop';
import { useMapSize } from '@/components/map-layout';
import { OpenStreetMapAttribution, type MapBounds } from '@/components/OpenStreetMapTileLayer';
import { useT } from '@/lib/i18n';

export interface MapTileProvider {
  url_template?: string | null;
  allowed_hosts?: string[] | null;
  usage_tier?: string | null;
  cache_required?: boolean | null;
  same_origin_proxy_allowed?: boolean | null;
  attribution_label?: string | null;
  attribution_url?: string | null;
}

export interface LocationPoint {
  lat: number;
  lng: number;
}

interface ShipmentLocationMapProps {
  point: LocationPoint | null;
  onChange: (point: LocationPoint) => void;
  viewport: MapBounds;
  tileProvider: MapTileProvider;
}

/** Centre and width of the visible area, in Web Mercator units where the world is 1 wide. */
interface View {
  x: number;
  y: number;
  w: number;
}

const HEIGHT = 300;
const MAX_LAT = 85.0511;
// Raster tiles stop at zoom 18.
const TILE = 256;
const MAX_ZOOM = 18;
const CLICK_SLOP = 4;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const lngToX = (lng: number) => (lng + 180) / 360;
const latToY = (lat: number) => {
  const rad = (clamp(lat, -MAX_LAT, MAX_LAT) * Math.PI) / 180;
  return 0.5 - Math.log(Math.tan(Math.PI / 4 + rad / 2)) / (2 * Math.PI);
};
const yToLat = (y: number) => (Math.atan(Math.sinh((0.5 - y) * 2 * Math.PI)) * 180) / Math.PI;
const round6 = (value: number) => Math.round(value * 1e6) / 1e6;

function fitView(bounds: MapBounds, aspect: number): View {
  const left = lngToX(bounds.minLng);
  const right = lngToX(bounds.maxLng);
  const top = latToY(bounds.maxLat);
  const bottom = latToY(bounds.minLat);
  return { x: (left + right) / 2, y: (top + bottom) / 2, w: Math.max(right - left, (bottom - top) * aspect) };
}

// Keep the visible area inside the world.
function insideWorld(view: View, aspect: number): View {
  const w = Math.min(view.w, 1, aspect);
  const h = w / aspect;
  return { x: clamp(view.x, w / 2, 1 - w / 2), y: clamp(view.y, h / 2, 1 - h / 2), w };
}

export default function ShipmentLocationMap({
  point,
  onChange,
  viewport,
  tileProvider,
}: ShipmentLocationMapProps) {
  const t = useT();
  const hintId = useId();
  const { setSvg, width, height } = useMapSize(HEIGHT);
  const aspect = width / height;
  const [moved, setMoved] = useState<View | null>(null);
  const [drag, setDrag] = useState<{ dx: number; dy: number } | null>(null);
  const dragStart = useRef<{ x: number; y: number } | null>(null);

  const view = insideWorld(moved ?? fitView(viewport, aspect), aspect);
  const h = view.w / aspect;
  const left = view.x - view.w / 2;
  const top = view.y - h / 2;
  const right = left + view.w;
  const bottom = top + h;
  // The backdrop rebuilds its tiles when this object changes.
  const bounds = useMemo<MapBounds>(
    () => ({
      minLng: left * 360 - 180,
      maxLng: right * 360 - 180,
      minLat: yToLat(bottom),
      maxLat: yToLat(top),
    }),
    [left, right, top, bottom],
  );
  const pin = point
    ? { x: ((lngToX(point.lng) - left) / view.w) * width, y: ((latToY(point.lat) - top) / h) * height }
    : null;
  const pinOutside = Boolean(pin && (pin.x < 0 || pin.x > width || pin.y < 0 || pin.y > height));

  // Typed coordinates can land outside the visible area; bring the pin back into view.
  const lat = point?.lat;
  const lng = point?.lng;
  useEffect(() => {
    if (!pinOutside || lat == null || lng == null) return;
    setMoved({ x: lngToX(lng), y: latToY(lat), w: view.w });
  }, [pinOutside, lat, lng, view.w]);

  function placeAt(x: number, y: number) {
    onChange({
      lat: round6(yToLat(top + (clamp(y, 0, height) / height) * h)),
      lng: round6((left + (clamp(x, 0, width) / width) * view.w) * 360 - 180),
    });
  }

  function zoom(factor: number) {
    // Zooming keeps the pin, once there is one, in the middle.
    const centre = point ? { x: lngToX(point.lng), y: latToY(point.lat) } : view;
    setMoved({ ...centre, w: clamp(view.w * factor, width / (TILE * 2 ** MAX_ZOOM), 1) });
  }

  function onPointerDown(event: PointerEvent<SVGSVGElement>) {
    if (event.button !== 0) return;
    dragStart.current = { x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event: PointerEvent<SVGSVGElement>) {
    const start = dragStart.current;
    if (!start) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (drag || Math.hypot(dx, dy) > CLICK_SLOP) setDrag({ dx, dy });
  }

  function onPointerUp(event: PointerEvent<SVGSVGElement>) {
    const start = dragStart.current;
    dragStart.current = null;
    if (!start) return;
    if (drag) {
      setDrag(null);
      setMoved({ ...view, x: view.x - (drag.dx / width) * view.w, y: view.y - (drag.dy / height) * h });
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    placeAt(event.clientX - rect.left, event.clientY - rect.top);
  }

  function onKeyDown(event: KeyboardEvent<SVGSVGElement>) {
    const step = event.shiftKey ? 50 : 10;
    const from = pin ?? { x: width / 2, y: height / 2 };
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const move = moves[event.key];
    if (move) placeAt(from.x + move[0], from.y + move[1]);
    else if (event.key === 'Enter' || event.key === ' ') placeAt(width / 2, height / 2);
    else if (event.key === '+' || event.key === '=') zoom(0.5);
    else if (event.key === '-') zoom(2);
    else return;
    event.preventDefault();
  }

  // The view is fixed while dragging, so the tiles are not rebuilt on every move.
  const shift = drag ? { transform: `translate(${drag.dx}px, ${drag.dy}px)` } : undefined;

  return (
    <div className="shipment-location">
      <div className="geo-point-map shipment-location__map" style={{ minHeight: HEIGHT }}>
        <div className="geo-point-map__viewport">
          <div className="geo-point-map__plot">
            <div className="shipment-location__tiles" style={shift}>
              <MapLibreBackdrop
                bounds={bounds}
                width={width}
                height={height}
                tileUrlTemplate={tileProvider.url_template}
                allowedTileHosts={tileProvider.allowed_hosts}
                usageTier={tileProvider.usage_tier}
                cacheRequired={tileProvider.cache_required}
                sameOriginProxyAllowed={tileProvider.same_origin_proxy_allowed}
                attributionLabel={tileProvider.attribution_label}
                attributionUrl={tileProvider.attribution_url}
                fallbackWashClassName="geo-point-map__tile-wash"
                fallbackGridClassName="geo-point-map__fallback-grid"
              />
            </div>
            <svg
              ref={setSvg}
              className={`geo-point-map__svg shipment-location__surface${drag ? ' is-grabbing' : ''}`}
              viewBox={`0 0 ${width} ${height}`}
              role="application"
              tabIndex={0}
              aria-label={t('shipments.create.pinMap')}
              aria-describedby={hintId}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={() => {
                dragStart.current = null;
                setDrag(null);
              }}
              onKeyDown={onKeyDown}
            >
              {pin ? (
                <g
                  className="shipment-location__pin"
                  data-testid="shipment-location-pin"
                  transform={`translate(${pin.x + (drag?.dx ?? 0)} ${pin.y + (drag?.dy ?? 0)})`}
                >
                  <path d="M0 0C-3-8-11-13-11-21a11 11 0 1 1 22 0C11-13 3-8 0 0Z" />
                  <circle cy={-21} r={4} />
                </g>
              ) : null}
            </svg>
          </div>
          <OpenStreetMapAttribution
            className="geo-point-map__attribution"
            label={tileProvider.attribution_label}
            url={tileProvider.attribution_url}
          />
          <div className="geo-point-map__controls" role="group" aria-label={t('shell.map.controls')}>
            <button
              type="button"
              className="geo-point-map__btn"
              aria-label={t('shell.map.zoomIn')}
              onClick={() => zoom(0.5)}
            >
              +
            </button>
            <button
              type="button"
              className="geo-point-map__btn"
              aria-label={t('shell.map.zoomOut')}
              onClick={() => zoom(2)}
            >
              −
            </button>
            <button
              type="button"
              className="geo-point-map__btn geo-point-map__btn--reset"
              onClick={() => setMoved(null)}
            >
              {t('shell.map.reset')}
            </button>
          </div>
        </div>
      </div>
      <p id={hintId} className="shipment-create__hint">
        {t('shipments.create.pinHint')}
      </p>
    </div>
  );
}
