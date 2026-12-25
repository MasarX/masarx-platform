// map-projection.ts: Web Mercator maths shared by the maps. The tile engine keeps its proportions, so pins
// only sit on their streets when they are projected into a box of the same shape as the plot.

export interface Viewport {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

const MAX_LAT = 85.0511;
/** About 200 m: closer than this the street tiles have nothing more to show. */
export const MIN_SPAN = 0.002;

function mercator(lat: number): number {
  const rad = (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 180;
  return (Math.log(Math.tan(Math.PI / 4 + rad / 2)) * 180) / Math.PI;
}

function inverseMercator(y: number): number {
  return (2 * Math.atan(Math.exp((y * Math.PI) / 180)) - Math.PI / 2) * (180 / Math.PI);
}

/**
 * Widens a viewport to the shape of the plot. The tile engine keeps the map's
 * proportions, so pins only sit on their streets when they are projected into
 * the same box.
 */
export function fitToPlot(view: Viewport, width: number, height: number): Viewport {
  const lngSpan = Math.min(360, Math.max(MIN_SPAN, view.maxLng - view.minLng));
  const top = mercator(view.maxLat);
  const bottom = mercator(view.minLat);
  const ySpan = Math.max(MIN_SPAN, top - bottom);
  const perPixel = Math.min(360 / width, Math.max(lngSpan / width, ySpan / height));
  const halfLng = (perPixel * width) / 2;
  const halfY = (perPixel * height) / 2;
  const midLng = Math.max(-180 + halfLng, Math.min(180 - halfLng, (view.minLng + view.maxLng) / 2));
  const midY = (top + bottom) / 2;
  return {
    minLng: midLng - halfLng,
    maxLng: midLng + halfLng,
    minLat: inverseMercator(midY - halfY),
    maxLat: inverseMercator(midY + halfY),
  };
}

export function projector(view: Viewport, width: number, height: number) {
  const top = mercator(view.maxLat);
  const bottom = mercator(view.minLat);
  return (lat: number, lng: number) => ({
    x: ((lng - view.minLng) / (view.maxLng - view.minLng)) * width,
    y: ((top - mercator(lat)) / (top - bottom)) * height,
  });
}
