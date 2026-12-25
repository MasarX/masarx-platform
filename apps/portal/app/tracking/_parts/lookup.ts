export const MAX_NUMBERS = 50;

/** Splits what was pasted (lines, commas, tabs, spaces) into numbers, once each. */
export function readNumbers(input: string): string[] {
  const seen = new Set<string>();
  return input
    .split(/[\s,،;؛]+/)
    .map((entry) => entry.trim())
    .filter((entry) => {
      const key = entry.toUpperCase();
      if (!entry || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export type FoundRow = Record<string, unknown>;

const NUMBER_FIELDS = ["tracking_number", "client_reference_number", "carrier_reference_number"];

/** Which numbers no returned shipment carries. */
export function unmatched(numbers: string[], rows: FoundRow[]): string[] {
  const known = new Set(rows.flatMap((row) => NUMBER_FIELDS.map((field) => String(row[field] ?? "").toUpperCase())));
  return numbers.filter((number) => !known.has(number.toUpperCase()));
}

/** Rows in the order the numbers were typed; the rest keep the server's order after them. */
export function inTypedOrder(numbers: string[], rows: FoundRow[]): FoundRow[] {
  const position = new Map(numbers.map((number, index) => [number.toUpperCase(), index]));
  const rank = (row: FoundRow) =>
    Math.min(...NUMBER_FIELDS.map((field) => position.get(String(row[field] ?? "").toUpperCase()) ?? numbers.length));
  return rows
    .map((row, index) => ({ row, index, rank: rank(row) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.row);
}

const STEP: Record<string, number> = {
  picked_up: 1,
  at_hub: 1,
  pending_dispatch: 1,
  in_transit: 2,
  out_for_delivery: 2,
  delivery_failed: 2,
  on_hold: 2,
  delivered: 3,
};

/** How far along: 0 created, 1 picked up, 2 on the way, 3 delivered. A cancelled or returned shipment has no such line. */
export function stepOf(status: unknown): number | null {
  const key = String(status ?? "").toLowerCase();
  return ["cancelled", "returned", "return_to_origin"].includes(key) ? null : (STEP[key] ?? 0);
}

/** The newest thing that happened to the shipment itself; system and staff records are left out. */
export function latestUpdate(events: { event_source: string; event_type: string; event_time: string; status?: string | null; metadata?: Record<string, unknown> | null }[] | null | undefined) {
  let latest: { time: string; status: string | null; type: string } | null = null;
  for (const event of events ?? []) {
    if (event.event_source !== "shipment_action" || !event.event_time) continue;
    if (latest && Date.parse(event.event_time) <= Date.parse(latest.time)) continue;
    const status = event.metadata?.canonical_status;
    latest = { time: event.event_time, status: typeof status === "string" ? status : null, type: event.event_type };
  }
  return latest;
}
