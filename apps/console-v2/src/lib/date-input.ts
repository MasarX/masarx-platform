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

export function isCalendarDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** An instant to format a value with. A bare calendar date reads as midday UTC, so it stays on its own day in the display zone. */
export function calendarDateInstant(value: string): string {
  return isCalendarDate(value) ? `${value}T12:00:00Z` : value;
}

export function toDateTimeInputValue(date: Date): string {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${toDateInputValue(date)}T${hours}:${minutes}`;
}

export function localDateTimeInputToUtc(value: string): string | null {
  const date = new Date(value);
  // A local time skipped at a clock change can otherwise silently move forward.
  if (Number.isNaN(date.getTime()) || toDateTimeInputValue(date) !== value) return null;
  return date.toISOString();
}
