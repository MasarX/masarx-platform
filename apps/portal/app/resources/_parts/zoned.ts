/** Offset of a time zone at an instant, in minutes. */
function offset(at: number, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    }).formatToParts(at).map((part) => [part.type, Number(part.value)])
  ) as Record<string, number>;
  const wall = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  return Math.round((wall - Math.floor(at / 1000) * 1000) / 60_000);
}

/** An instant as the value of a date and time field, read in the organization's time zone; "" when there is none. */
export function toZonedInput(value: unknown, timeZone: string): string {
  const at = value ? new Date(String(value)).getTime() : Number.NaN;
  return Number.isNaN(at) ? "" : new Date(at + offset(at, timeZone) * 60_000).toISOString().slice(0, 16);
}

/** The instant a date and time field means in the organization's time zone; null when it is empty or not a date. */
export function fromZonedInput(value: string, timeZone: string): string | null {
  const wall = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) ? new Date(`${value.slice(0, 16)}:00Z`).getTime() : Number.NaN;
  if (Number.isNaN(wall)) return null;
  // Second pass settles times next to a clock change.
  const guess = wall - offset(wall, timeZone) * 60_000;
  return new Date(wall - offset(guess, timeZone) * 60_000).toISOString();
}
