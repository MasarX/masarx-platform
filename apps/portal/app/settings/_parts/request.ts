/** What a change request sends back. `code` is a message key, so the person reads it in their own language. */
export type RequestResult = {
  status: "idle" | "error" | "success";
  code?: string;
  /** Extra text that is already in the person's language, such as which permission is missing. */
  detail?: string | null;
  versionId?: string;
  eventId?: string;
};

export const NOT_SENT: RequestResult = { status: "idle" };

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuid = (value: string) => UUID.test(value);

/** `2026-12-26T09:00` as the clock reads in the given time zone, as an exact moment. Null when it is not a date. */
export function momentInZone(value: string, timeZone: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return null;
  const asUtc = Date.parse(`${value.slice(0, 16)}:00Z`);
  if (Number.isNaN(asUtc)) return null;
  const offset = (moment: number) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
        .formatToParts(moment)
        .map((part) => [part.type, part.value]),
    );
    return (
      Date.parse(
        `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00Z`,
      ) - moment
    );
  };
  const guess = asUtc - offset(asUtc);
  return new Date(asUtc - offset(guess)).toISOString();
}

/** The start date a form sent: empty means as soon as it is approved. */
export function readStart(
  value: FormDataEntryValue | null,
): { ok: true; at: string | null } | { ok: false } {
  const raw = String(value ?? "").trim();
  if (!raw) return { ok: true, at: null };
  const date = new Date(raw);
  return Number.isNaN(date.getTime())
    ? { ok: false }
    : { ok: true, at: date.toISOString() };
}
