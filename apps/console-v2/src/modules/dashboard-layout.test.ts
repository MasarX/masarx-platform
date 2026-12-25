// dashboard-layout.test.ts: a view never leaves a hole at the end of a row.
import { describe, expect, it } from 'vitest';
import { widgetSpans, type WidgetSize } from './dashboard-layout';

const wide = (...sizes: WidgetSize[]) => widgetSpans(sizes).map((span) => span.wide);

describe('widgetSpans', () => {
  it('fills the rows of the default views', () => {
    expect(wide('xl', 'l', 'm', 'm')).toEqual([12, 7, 5, 12]);
    expect(wide('xl', 'l', 'l', 'm', 'm')).toEqual([12, 6, 6, 6, 6]);
  });

  it('leaves a row that is already full alone', () => {
    expect(wide('m', 'm', 'm')).toEqual([4, 4, 4]);
    expect(wide('s', 's', 's', 's')).toEqual([3, 3, 3, 3]);
  });

  it('makes every row add up to 12, whatever the order', () => {
    const sizes: WidgetSize[] = ['s', 'm', 'l', 'xl'];
    for (let seed = 0; seed < 4 ** 5; seed += 1) {
      const view = Array.from({ length: 5 }, (_, index) => sizes[Math.floor(seed / 4 ** index) % 4]!);
      for (const key of ['wide', 'narrow'] as const) {
        let used = 0;
        for (const span of widgetSpans(view)) {
          used += span[key];
          expect(used).toBeLessThanOrEqual(12);
          if (used === 12) used = 0;
        }
        expect(used).toBe(0);
      }
    }
  });

  it('treats a missing size as medium and an empty view as empty', () => {
    expect(widgetSpans([undefined])).toEqual([{ wide: 12, narrow: 12 }]);
    expect(widgetSpans([])).toEqual([]);
  });
});
