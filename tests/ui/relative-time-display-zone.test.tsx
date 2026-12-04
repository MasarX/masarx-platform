// Issue #1453 (https://github.com/MasarX/masarx-platform/pull/1592#issuecomment-7388857930, findings 2 and 5, web): relative times and their dates use the display time zone the
// caller passes, never the runner's or the browser's. Each case sits near midnight, so the date shows which
// zone was used. Expected text is written out by hand; it is never built from Intl, the helpers or a catalog.
import * as React from 'react';
import { render, screen } from '@testing-library/react';
import { formatRelativeTime } from '@masarx/config';
import { ActivityTimeline } from '../../packages/ui/src/detail/activity-timeline';
import { CommentThread } from '../../packages/ui/src/comments/comment-thread';
import { renderTypedCell } from '../../packages/ui/src/table/cell-renderer-dispatch';
import { resolveUiTimeZone } from '../../packages/ui/src/i18n';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }), usePathname: () => '/' }));

// 22:30 UTC is 01:30 the next day in Riyadh.
const NOW = Date.parse('2026-04-21T22:30:00.000Z');
const DAY = 86_400_000;
const TEN_DAYS_AGO = new Date(NOW - 10 * DAY).toISOString();

describe.each([
  {
    locale: 'en',
    rule: { UTC: 'Apr 14, 2026', 'Asia/Riyadh': 'Apr 15, 2026' },
    date: { UTC: 'Apr 11, 2026', 'Asia/Riyadh': 'Apr 12, 2026' },
    title: { UTC: 'Apr 11, 2026, 10:30 PM', 'Asia/Riyadh': 'Apr 12, 2026, 1:30 AM' },
    hours: '3h ago',
    cellToday: { UTC: 'Apr 22, 2026', 'Asia/Riyadh': 'today' },
  },
  {
    locale: 'ar',
    rule: { UTC: '14 أبريل 2026', 'Asia/Riyadh': '15 أبريل 2026' },
    date: { UTC: '11 أبريل 2026', 'Asia/Riyadh': '12 أبريل 2026' },
    title: { UTC: '11‏/04‏/2026، 10:30 م', 'Asia/Riyadh': '12‏/04‏/2026، 1:30 ص' },
    hours: 'قبل 3 ساعات',
    cellToday: { UTC: '22 أبريل 2026', 'Asia/Riyadh': 'اليوم' },
  },
] as const)('display time zone in $locale', ({ locale, rule, date, title, hours, cellToday }) => {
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

  test.each(['UTC', 'Asia/Riyadh'] as const)('the web rule writes its 7-day date in %s', (zone) => {
    expect(formatRelativeTime(NOW - 7 * DAY, NOW, locale, zone)).toBe(rule[zone]);
  });

  test.each(['UTC', 'Asia/Riyadh'] as const)('activity timeline: date and full title in %s, never the browser default', (zone) => {
    const { container } = render(
      <ActivityTimeline timeZone={zone} entries={[{ id: 'e1', timestamp: TEN_DAYS_AGO, type: 'created' }]} />,
    );
    const time = container.querySelector('time');
    expect(time?.textContent).toBe(date[zone]);
    expect(time?.getAttribute('title')).toBe(title[zone]);
  });

  test('activity timeline: a recent entry reads relative in the app language', () => {
    const at = new Date(NOW - 3 * 3_600_000).toISOString();
    const { container } = render(<ActivityTimeline timeZone="Asia/Riyadh" entries={[{ id: 'e2', timestamp: at, type: 'created' }]} />);
    expect(container.querySelector('time')?.textContent).toBe(hours);
  });

  test.each(['UTC', 'Asia/Riyadh'] as const)('comment thread: a 10-day-old comment shows its date in %s', (zone) => {
    render(<CommentThread timeZone={zone} comments={[{ id: 'c1', userId: 'u1', userName: 'Synthetic', body: 'b', createdAt: TEN_DAYS_AGO }]} />);
    expect(screen.getByText(date[zone]).tagName).toBe('TIME');
  });

  // An organization zone the runtime's Intl does not know, or a blank one, reads UTC instead of breaking the column.
  test.each(['Not/A_Zone', '', '  ', null])('resolveUiTimeZone(%p) reads UTC and the date column still renders', (timezone) => {
    const zone = resolveUiTimeZone({ timezone });
    expect(zone).toBe('UTC');
    const cell = render(<>{renderTypedCell({ key: 'd', label: 'D', renderType: 'date' }, TEN_DAYS_AGO, { primary: '' }, false, undefined, zone)}</>)
      .container.querySelector('span');
    expect(cell?.textContent).toBe(date.UTC);
    expect(cell?.getAttribute('title')).toBe(date.UTC);
  });

  test('resolveUiTimeZone keeps a zone the runtime knows, trimmed', () => {
    expect(resolveUiTimeZone({ timezone: ' Asia/Riyadh ' })).toBe('Asia/Riyadh');
  });

  test.each(['UTC', 'Asia/Riyadh'] as const)('date cell: "today" and older dates follow %s', (zone) => {
    const cell = (value: string) =>
      render(<>{renderTypedCell({ key: 'd', label: 'D', renderType: 'date' }, value, { primary: '' }, false, undefined, zone)}</>)
        .container.querySelector('span');
    // 22 April is today in Riyadh (01:30) but tomorrow in UTC (22:30 on the 21st).
    expect(cell('2026-04-22')?.getAttribute('title')).toBe(cellToday[zone]);
    const older = cell(TEN_DAYS_AGO);
    expect(older?.getAttribute('title')).toBe(date[zone]);
    // The visible date uses the UI locale and the display zone's day, as the title does (https://github.com/MasarX/masarx-platform/pull/1592#issuecomment-7402126085, finding 3).
    expect(older?.textContent).toBe(date[zone]);
  });
});
