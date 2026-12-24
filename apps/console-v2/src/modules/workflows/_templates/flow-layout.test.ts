import { describe, expect, it } from 'vitest';
import { FLOW_PADDING, fitZoom, flowColumns, layoutFlow, stepZoom, type FlowStep } from './flow-layout';

const size = { nodeW: 220, nodeH: 78, colGap: 60, rowGap: 26 };
const steps = (n: number): FlowStep[] => Array.from({ length: n }, (_, i) => ({ id: `s${i + 1}` }));

describe('layoutFlow', () => {
  it('wraps the main flow so no card passes the available width', () => {
    for (const width of [340, 700, 1000]) {
      const flow = layoutFlow(steps(7), [], width, size);
      expect(flow.width).toBeLessThanOrEqual(width);
      for (const point of Object.values(flow.positions)) {
        expect(point.x + size.nodeW).toBeLessThanOrEqual(width);
      }
    }
    expect(flowColumns(120, size)).toBe(1);
  });

  it('starts each row at the same edge', () => {
    const flow = layoutFlow(steps(5), [], 700, size);
    expect(flow.columns).toBe(2);
    expect(flow.positions.s3).toEqual({ x: FLOW_PADDING, y: FLOW_PADDING + 104 });
  });

  it('places branch steps below the main flow without stacking them', () => {
    const main: FlowStep[] = [{ id: 'a', error_path: 'e', manual_path: 'm' }, { id: 'b' }];
    const flow = layoutFlow(main, [{ id: 'e' }, { id: 'm' }, { id: 'stray' }], 700, size);
    const spots = Object.values(flow.positions).map(({ x, y }) => `${x}:${y}`);
    expect(new Set(spots).size).toBe(5);
    expect(flow.positions.e!.x).toBe(flow.positions.a!.x);
    expect(flow.positions.e!.y).toBeGreaterThan(flow.positions.b!.y);
    expect(flow.edges.map((edge) => edge.kind)).toEqual(['main', 'error', 'manual']);
  });

  it('keeps every line out of the cards', () => {
    const main = steps(7);
    main[2]!.error_path = 'e';
    const flow = layoutFlow(main, [{ id: 'e' }], 1000, size);
    for (const edge of flow.edges) {
      for (let i = 1; i < edge.points.length; i += 1) {
        const from = edge.points[i - 1]!;
        const to = edge.points[i]!;
        const midX = (from.x + to.x) / 2;
        const midY = (from.y + to.y) / 2;
        for (const { x, y } of Object.values(flow.positions)) {
          const inside = midX > x && midX < x + size.nodeW && midY > y && midY < y + size.nodeH;
          expect(inside).toBe(false);
        }
      }
    }
  });

  it('mirrors for Arabic', () => {
    const flow = layoutFlow(steps(3), [], 1000, size, true);
    expect(flow.positions.s1!.x).toBeGreaterThan(flow.positions.s2!.x);
    expect(flow.positions.s3!.x).toBeGreaterThanOrEqual(0);
  });
});

describe('zoom', () => {
  it('moves in steps and stops at its limits', () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1.5, 1)).toBe(1.5);
    expect(stepZoom(0.5, -1)).toBe(0.5);
  });

  it('zooms out until a long flow fits', () => {
    expect(fitZoom(steps(3), [], { width: 1000, height: 600 }, size)).toBe(1);
    const zoom = fitZoom(steps(16), [], { width: 700, height: 500 }, size);
    expect(zoom).toBeLessThan(1);
    const flow = layoutFlow(steps(16), [], 700 / zoom, size);
    expect(flow.height * zoom).toBeLessThanOrEqual(500);
  });
});
