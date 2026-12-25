// A geocode's position, whichever way the read returns it: separate columns,
// GeoJSON, WKT, or the hex text PostgREST gives for a `geography(POINT)` column.
export interface LatLng {
  lat: number;
  lng: number;
}

function valid(lat: unknown, lng: unknown): LatLng | null {
  if (lat == null || lng == null || lat === '' || lng === '') return null;
  // Six decimals is about 10 cm; more is floating-point noise.
  const point = { lat: Number(Number(lat).toFixed(6)), lng: Number(Number(lng).toFixed(6)) };
  return Math.abs(point.lat) <= 90 && Math.abs(point.lng) <= 180 ? point : null;
}

/** EWKB: byte order, geometry type (with an SRID flag), optional SRID, then x and y. */
function fromEwkb(hex: string): LatLng | null {
  if (!/^0[01][0-9a-f]+$/i.test(hex) || hex.length < 42 || hex.length % 2) return null;
  const view = new DataView(new Uint8Array(hex.match(/../g)!.map((byte) => parseInt(byte, 16))).buffer);
  const little = view.getUint8(0) === 1;
  const type = view.getUint32(1, little);
  if ((type & 0xff) !== 1) return null;
  const start = type & 0x20000000 ? 9 : 5;
  if (view.byteLength < start + 16) return null;
  return valid(view.getFloat64(start + 8, little), view.getFloat64(start, little));
}

export function geocodeLatLng(row: Record<string, unknown>): LatLng | null {
  const columns = valid(row.lat ?? row.latitude, row.lng ?? row.longitude);
  if (columns) return columns;
  const stored = row.coordinates;
  if (typeof stored === 'string') {
    const wkt = /POINT\s*\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s*\)/i.exec(stored);
    return wkt ? valid(wkt[2], wkt[1]) : fromEwkb(stored.trim());
  }
  if (stored && typeof stored === 'object') {
    const { coordinates, lat, latitude, lng, longitude } = stored as Record<string, unknown>;
    if (Array.isArray(coordinates)) return valid(coordinates[1], coordinates[0]);
    return valid(lat ?? latitude, lng ?? longitude);
  }
  return null;
}
