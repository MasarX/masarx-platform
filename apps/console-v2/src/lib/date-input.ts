const DAY_MS = 86_400_000;

export function toDateInputValue(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** The calendar day of an instant in `timeZone`, as a date input value. UTC would give yesterday after midnight in Riyadh. */
export function dateInputValueInZone(instant: Date, timeZone: string): string {
  // en-CA writes the calendar date as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
}

/** Whether an instant falls on the current day, or later, in `timeZone`. */
export function isTodayInZone(value: string | null | undefined, timeZone: string): boolean {
  const at = Date.parse(value ?? '');
  return Number.isFinite(at) && dateInputValueInZone(new Date(at), timeZone) >= dateInputValueInZone(new Date(), timeZone);
}

export function isCalendarDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** An instant to format a value with. A bare calendar date reads as midday UTC, so it stays on its own day in the display zone. */
export function calendarDateInstant(value: string): string {
  return isCalendarDate(value) ? `${value}T12:00:00Z` : value;
}

/** The wall-clock time of an instant in `timeZone`, as a datetime-local input value. */
export function dateTimeInputValueInZone(instant: Date, timeZone: string): string {
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(instant);
  return `${dateInputValueInZone(instant, timeZone)}T${time}`;
}

/**
 * The instant (ISO, UTC) of a `YYYY-MM-DDTHH:mm` wall-clock time in `timeZone`, or null when that time does not
 * exist there: a bad value, or an hour skipped when clocks go forward. An hour that repeats when clocks go back
 * reads as its first occurrence.
 */
export function zonedDateTimeInputToUtc(value: string, timeZone: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const wall = Date.parse(`${value}Z`);
  if (Number.isNaN(wall)) return null;
  // The zone's offset a day either side covers a clock change near the typed time.
  const candidates = [-DAY_MS, DAY_MS].map((shift) => {
    const near = wall + shift;
    return wall - (Date.parse(`${dateTimeInputValueInZone(new Date(near), timeZone)}Z`) - near);
  });
  const match = candidates
    .sort((a, b) => a - b)
    .find((instant) => dateTimeInputValueInZone(new Date(instant), timeZone) === value);
  return match === undefined ? null : new Date(match).toISOString();
}
