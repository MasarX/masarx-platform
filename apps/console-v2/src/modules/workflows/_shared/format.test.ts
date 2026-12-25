import { describe, expect, it } from 'vitest';
import { durationParts } from './format';

describe('durationParts', () => {
  it('uses at most two units, so a long delay never reads as minutes', () => {
    expect(durationParts(350_328 * 60_000)).toEqual([
      [243, 'day'],
      [6, 'hour'],
    ]);
    expect(durationParts(3 * 3_600_000)).toEqual([[3, 'hour']]);
    expect(durationParts(12 * 60_000 + 5_000)).toEqual([
      [12, 'minute'],
      [5, 'second'],
    ]);
  });

  it('keeps short times exact', () => {
    expect(durationParts(1_820)).toEqual([[1.8, 'second']]);
    expect(durationParts(180)).toEqual([[180, 'millisecond']]);
    expect(durationParts(-5)).toEqual([[0, 'millisecond']]);
  });
});
