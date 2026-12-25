// Typed wall-clock times and stored instants agree in the tenant's zone, whatever zone the browser is in.
import { describe, expect, it } from 'vitest';
import { dateTimeInputValueInZone, zonedDateTimeInputToUtc } from './date-input';

const NEW_YORK = 'America/New_York';

describe('wall-clock times in the tenant zone', () => {
  it.each([
    ['Asia/Riyadh', '2026-05-08T10:00', '2026-05-08T07:00:00.000Z'],
    ['Asia/Riyadh', '2026-05-08T01:30', '2026-05-07T22:30:00.000Z'],
    ['Asia/Riyadh', '2026-05-08T00:00', '2026-05-07T21:00:00.000Z'],
    [NEW_YORK, '2026-01-15T10:00', '2026-01-15T15:00:00.000Z'],
    [NEW_YORK, '2026-07-15T10:00', '2026-07-15T14:00:00.000Z'],
    // Either side of both clock changes.
    [NEW_YORK, '2026-03-08T01:59', '2026-03-08T06:59:00.000Z'],
    [NEW_YORK, '2026-03-08T03:00', '2026-03-08T07:00:00.000Z'],
    [NEW_YORK, '2026-11-01T00:59', '2026-11-01T04:59:00.000Z'],
    [NEW_YORK, '2026-11-01T02:00', '2026-11-01T07:00:00.000Z'],
    ['Pacific/Kiritimati', '2026-05-08T10:00', '2026-05-07T20:00:00.000Z'],
  ])('round trips %s %s', (zone, typed, instant) => {
    expect(zonedDateTimeInputToUtc(typed, zone)).toBe(instant);
    expect(dateTimeInputValueInZone(new Date(instant), zone)).toBe(typed);
  });

  it('refuses an hour that clocks skip and takes the first of an hour that repeats', () => {
    expect(zonedDateTimeInputToUtc('2026-03-08T02:30', NEW_YORK)).toBeNull();
    expect(zonedDateTimeInputToUtc('2026-11-01T01:30', NEW_YORK)).toBe('2026-11-01T05:30:00.000Z');
  });

  it.each(['', 'T10:00', '2026-05-08T', '2026-05-08', '2026-02-30T10:00', '2026-05-08T10:00Z'])(
    'refuses %j',
    (value) => expect(zonedDateTimeInputToUtc(value, 'Asia/Riyadh')).toBeNull(),
  );
});
