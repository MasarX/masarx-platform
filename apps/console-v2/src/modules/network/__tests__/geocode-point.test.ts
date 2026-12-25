import { describe, expect, it } from 'vitest';
import { geocodeLatLng } from '../_geocode-point';

const riyadh = { lat: 24.5, lng: 46.75 };

describe('geocodeLatLng', () => {
  it.each([
    ['short columns', { lat: 24.5, lng: 46.75 }],
    ['noisy columns', { lat: 24.499999999999996, lng: 46.75 }],
    ['long columns', { latitude: '24.5', longitude: '46.75' }],
    ['GeoJSON', { coordinates: { type: 'Point', coordinates: [46.75, 24.5] } }],
    ['WKT', { coordinates: 'SRID=4326;POINT(46.75 24.5)' }],
    // ST_SetSRID(ST_MakePoint(46.75, 24.5), 4326)
    ['EWKB hex', { coordinates: '0101000020E610000000000000006047400000000000803840' }],
  ])('reads %s', (_name, row) => {
    expect(geocodeLatLng(row)).toEqual(riyadh);
  });

  it.each([
    [{}],
    [{ lat: null, lng: null }],
    [{ lat: 124, lng: 46 }],
    [{ coordinates: 'not a point' }],
    [{ coordinates: '0102000020E6100000' }],
  ])('returns nothing for %j', (row) => {
    expect(geocodeLatLng(row)).toBeNull();
  });
});
