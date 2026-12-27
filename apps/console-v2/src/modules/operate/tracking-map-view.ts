// tracking-map-view.ts: viewport maths and pin grouping for the tracking map.
import type { TrackedShipment } from './tracking-map-data';
import { MIN_SPAN, type Viewport } from '@/components/map-projection';
import { STATUS_GROUPS, type StatusGroup } from './tracking-map-status';

export { fitToPlot, projector, type Viewport } from '@/components/map-projection';

export function zoomView(view: Viewport, factor: number): Viewport {
  const lat = (view.minLat + view.maxLat) / 2;
  const lng = (view.minLng + view.maxLng) / 2;
  const halfLat = Math.max(MIN_SPAN, (view.maxLat - view.minLat) * factor) / 2;
  const halfLng = Math.max(MIN_SPAN, (view.maxLng - view.minLng) * factor) / 2;
  return { minLat: lat - halfLat, maxLat: lat + halfLat, minLng: lng - halfLng, maxLng: lng + halfLng };
}

/** Moves the view by a share of its own size: 0.25 is a quarter of the map. */
export function panView(view: Viewport, right: number, up: number): Viewport {
  const lng = (view.maxLng - view.minLng) * right;
  const lat = (view.maxLat - view.minLat) * up;
  return {
    minLat: view.minLat + lat,
    maxLat: view.maxLat + lat,
    minLng: view.minLng + lng,
    maxLng: view.maxLng + lng,
  };
}

export function boundsOf(
  points: Array<{ lat: number; lng: number }>,
  padding: { lat: number; lng: number },
): Viewport | null {
  if (!points.length) return null;
  const lats = points.map((point) => point.lat);
  const lngs = points.map((point) => point.lng);
  return {
    minLat: Math.min(...lats) - padding.lat,
    maxLat: Math.max(...lats) + padding.lat,
    minLng: Math.min(...lngs) - padding.lng,
    maxLng: Math.max(...lngs) + padding.lng,
  };
}

export interface PlottedShipment extends TrackedShipment {
  location: { lat: number; lng: number };
  x: number;
  y: number;
}

export interface PinGroup {
  key: string;
  x: number;
  y: number;
  members: PlottedShipment[];
  /** The most urgent status inside. */
  group: StatusGroup;
  /** All members share one address: zooming cannot separate them. */
  samePlace: boolean;
}

/**
 * Projects only the points that can be painted in the current viewport.
 *
 * Keeping the cull in the projection pass avoids retaining a second array of
 * every projected shipment on each live refresh. `outsideCount` remains
 * available for the search affordance, while the returned array is the only
 * collection that proceeds to grouping and SVG layout.
 */
export function projectInViewport(
  shipments: TrackedShipment[],
  project: (lat: number, lng: number) => { x: number; y: number },
  width: number,
  height: number,
  overscan = 0,
): { visible: PlottedShipment[]; outsideCount: number } {
  const minX = -Math.max(0, overscan);
  const minY = -Math.max(0, overscan);
  const maxX = width + Math.max(0, overscan);
  const maxY = height + Math.max(0, overscan);
  const visible: PlottedShipment[] = [];
  let outsideCount = 0;
  for (const item of shipments) {
    if (!item.location) continue;
    const position = project(item.location.lat, item.location.lng);
    if (position.x < minX || position.y < minY || position.x > maxX || position.y > maxY) {
      outsideCount += 1;
      continue;
    }
    visible.push({ ...item, location: item.location, ...position });
  }
  return { visible, outsideCount };
}

function toPinGroup(key: string, x: number, y: number, members: PlottedShipment[]): PinGroup {
  const [first] = members;
  return {
    key,
    x,
    y,
    members,
    group: STATUS_GROUPS.find((group) => members.some((member) => member.group === group)) ?? 'waiting',
    samePlace: members.every(
      (member) => member.location.lat === first!.location.lat && member.location.lng === first!.location.lng,
    ),
  };
}

/**
 * Groups pins by the policy's grid. Shipments to one address always share a
 * marker, whatever the policy says: drawn separately they would hide each other.
 */
export function groupPins(
  shipments: PlottedShipment[],
  clustering: { enabled: boolean; gridPx: number; minCount: number },
): PinGroup[] {
  const places = new Map<string, PlottedShipment[]>();
  for (const shipment of shipments) {
    const key = `${shipment.location.lat},${shipment.location.lng}`;
    const place = places.get(key);
    if (place) place.push(shipment);
    else places.set(key, [shipment]);
  }
  const single = (key: string, members: PlottedShipment[]) =>
    toPinGroup(key, members[0]!.x, members[0]!.y, members);
  if (!clustering.enabled || clustering.gridPx <= 0) {
    return Array.from(places, ([key, members]) => single(key, members));
  }

  const { gridPx, minCount } = clustering;
  const cells = new Map<string, Array<[string, PlottedShipment[]]>>();
  for (const [key, members] of places) {
    const cell = `${Math.floor(members[0]!.x / gridPx)}_${Math.floor(members[0]!.y / gridPx)}`;
    const entry = cells.get(cell);
    if (entry) entry.push([key, members]);
    else cells.set(cell, [[key, members]]);
  }
  return Array.from(cells).flatMap(([cell, entries]) => {
    const members = entries.flatMap(([, place]) => place);
    if (entries.length === 1 || members.length < minCount) {
      return entries.map(([key, place]) => single(key, place));
    }
    const mean = (axis: 'x' | 'y') => members.reduce((sum, member) => sum + member[axis], 0) / members.length;
    return [toPinGroup(cell, mean('x'), mean('y'), members)];
  });
}
