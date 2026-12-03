// Issue #1453 (R1592 finding 1): the date-cell title. A past instant shows the time since it through
// the shared rule; a future instant shows its date and time, never "now"; a date-only value shows
// "today" or its date, never hours. Expected text is written out by hand from a CI run on the .nvmrc Node.
import * as React from 'react';
import { render } from '@testing-library/react';
import { renderTypedCell } from '../../packages/ui/src/table/cell-renderer-dispatch';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }), usePathname: () => '/' }));

// Local noon on 3 Dec 2026, so "today" is the same calendar day in every runner time zone (QA ruling, condition 3).
const NOW = new Date(2026, 11, 3, 12, 0).getTime();
const HOUR = 3_600_000;
const title = (value: string) =>
  render(<>{renderTypedCell({ key: 'd', label: 'D', renderType: 'date' }, value, { primary: '' }, false)}</>)
    .container.querySelector('span')?.getAttribute('title');

describe.each([
  { locale: 'en', past: '3h ago', future: 'Dec 5, 2026, 9:30 AM', today: 'today', date: 'Nov 20, 2026', later: 'Dec 10, 2026' },
  { locale: 'ar', past: 'قبل 3 ساعات', future: '05\u200f/12\u200f/2026، 9:30 ص', today: 'اليوم', date: '20 نوفمبر 2026', later: '10 ديسمبر 2026' },
])('date cell title in $locale', ({ locale, past, future, today, date, later }) => {
  const originalLocale = process.env.NEXT_PUBLIC_LOCALE;
  beforeEach(() => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    jest.useFakeTimers({ now: NOW });
  });
  afterEach(() => {
    jest.useRealTimers();
    if (originalLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = originalLocale;
  });

  test('a past instant shows the time since it', () => {
    expect(title(new Date(NOW - 3 * HOUR).toISOString())).toBe(past);
  });

  test('a future instant shows its date and time, never "now"', () => {
    // 9:30 local time on 5 Dec, so the text is the same in every runner time zone.
    expect(title(new Date(2026, 11, 5, 9, 30).toISOString())).toBe(future);
  });

  test('a date-only value shows "today" or its date, never hours', () => {
    expect(title('2026-12-03')).toBe(today);
    expect(title('2026-11-20')).toBe(date);
    expect(title('2026-12-10')).toBe(later);
  });
});
