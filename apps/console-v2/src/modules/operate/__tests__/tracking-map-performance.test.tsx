import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { groupPins, projectInViewport, type PlottedShipment } from '../tracking-map-view';
import { useLatestFrameValue, type TrackedShipment } from '../tracking-map-data';

function plotted(index: number, x: number, y: number): PlottedShipment {
  return {
    id: `shipment-${index}`,
    row: { id: `shipment-${index}`, tracking_number: `SHP-${index}` },
    tracking: `SHP-${index}`,
    group: 'waiting',
    recipient: null,
    city: null,
    district: null,
    location: { lat: y, lng: x },
    x,
    y,
  };
}

describe('tracking map performance pipeline', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('culls thousands of projected markers before grouping', () => {
    const shipments = Array.from(
      { length: 10_000 },
      (_, index) => plotted(index, index, index) as TrackedShipment,
    );
    const result = projectInViewport(shipments, (lat, lng) => ({ x: lng, y: lat }), 100, 100);

    expect(result.visible).toHaveLength(101);
    expect(result.outsideCount).toBe(9_899);
    expect(result.visible[0]?.id).toBe('shipment-0');
    expect(result.visible.at(-1)?.id).toBe('shipment-100');
  });

  it('clusters ten thousand synthetic markers in one linear pass', () => {
    const markers = Array.from({ length: 10_000 }, (_, index) =>
      plotted(index, index % 1000, Math.floor(index / 100)),
    );
    const started = performance.now();
    const groups = groupPins(markers, { enabled: true, gridPx: 48, minCount: 2 });
    const elapsed = performance.now() - started;
    const memberCount = groups.reduce((sum, group) => sum + group.members.length, 0);

    expect(memberCount).toBe(markers.length);
    expect(groups.length).toBeLessThan(markers.length);
    expect(elapsed).toBeLessThan(1_000);
  });

  it('coalesces a burst of live snapshots to the latest paint frame', () => {
    const first = { version: 1 };
    const second = { version: 2 };
    const third = { version: 3 };
    const { result, rerender } = renderHook(
      ({ value }: { value: { version: number } }) => useLatestFrameValue(value),
      {
        initialProps: { value: first },
      },
    );

    rerender({ value: second });
    rerender({ value: third });
    expect(result.current).toBe(first);
    act(() => vi.advanceTimersByTime(16));
    expect(result.current).toBe(third);
  });
});
