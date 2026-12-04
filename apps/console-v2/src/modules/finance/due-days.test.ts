// due-days.test.ts — #1453 (https://github.com/MasarX/masarx-platform/pull/1592#issuecomment-7375591661, finding 7): the billing due date is the one exception to the
// past-only relative-time rule. It keeps its sign by whole day, with no clamp and no date fallback.
// Expected text is written out by hand from a CI run on the .nvmrc Node.
import { describe, expect, it } from 'vitest';
import { formatDueDays } from './_matcher';

const NOW = Date.UTC(2026, 11, 3, 12);
const DAY = 86_400_000;

describe.each([
  { locale: 'en-US', today: 'today', future: 'in 3d', past: '6d ago', old: '10d ago' },
  { locale: 'ar', today: 'اليوم', future: 'خلال 3 أيام', past: 'قبل 6 أيام', old: 'قبل 10 أيام' },
])('formatDueDays ($locale)', ({ locale, today, future, past, old }) => {
  it('today, a future day and past days, rounded to whole days', () => {
    expect(formatDueDays(NOW + 6 * 3_600_000, NOW, locale)).toBe(today);
    expect(formatDueDays(Date.UTC(2026, 11, 6), NOW, locale)).toBe(future);
    expect(formatDueDays(NOW - 6 * DAY, NOW, locale)).toBe(past);
    expect(formatDueDays(NOW - 10 * DAY, NOW, locale)).toBe(old);
  });
});
