import { describe, expect, it } from 'vitest';
import { fitToPlot, projector } from './map-projection';

const RIYADH = { minLat: 24.62, maxLat: 24.81, minLng: 46.55, maxLng: 46.8 };

describe('map projection', () => {
  it.each([
    [300, 128],
    [400, 900],
  ])('keeps one scale in both directions on a %i by %i plot, as the street tiles do', (width, height) => {
    const project = projector(fitToPlot(RIYADH, width, height), width, height);
    const centre = project(24.7136, 46.6753);
    const east = project(24.7136, 46.6853);
    // At this latitude, 0.01 degrees of longitude is as wide as 0.01 * cos(latitude) of latitude is high.
    const north = project(24.7136 + 0.01 * Math.cos((24.7136 * Math.PI) / 180), 46.6753);
    expect((centre.y - north.y) / (east.x - centre.x)).toBeCloseTo(1, 3);
    for (const [lat, lng] of [
      [RIYADH.minLat, RIYADH.minLng],
      [RIYADH.maxLat, RIYADH.maxLng],
    ] as const) {
      const corner = project(lat, lng);
      expect(corner.x).toBeGreaterThanOrEqual(-0.001);
      expect(corner.x).toBeLessThanOrEqual(width + 0.001);
      expect(corner.y).toBeGreaterThanOrEqual(-0.001);
      expect(corner.y).toBeLessThanOrEqual(height + 0.001);
    }
  });
});
