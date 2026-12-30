import { createUiClient } from "@masarx/api";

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
export type Lookup = { resource: string; filterKey: string };

/** Fields returned by the shipment resolver that identify the same shipment. */
export const NUMBER_FIELDS = [
  "id",
  "tracking_number",
  "client_reference_number",
  "carrier_reference_number",
  "lmd_system_reference",
] as const;

export function normalizedIdentifier(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toUpperCase();
}

export function normalizedPhone(value: unknown): string {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits;
}

/** Which numbers no returned shipment carries. */
export function unmatched(
  numbers: string[],
  rows: FoundRow[],
  matchedInputs?: ReadonlySet<string>,
): string[] {
  const known = new Set(
    rows.flatMap((row) =>
      NUMBER_FIELDS.map((field) => normalizedIdentifier(row[field])),
    ),
  );
  return numbers.filter((number) => {
    const key = normalizedIdentifier(number);
    return !(matchedInputs?.has(key) || known.has(key));
  });
}

/** Rows in the order the numbers were typed; the rest keep the server's order after them. */
export function inTypedOrder(
  numbers: string[],
  rows: FoundRow[],
  matchedRows?: ReadonlyMap<string, number>,
): FoundRow[] {
  const position = new Map(
    numbers.map((number, index) => [normalizedIdentifier(number), index]),
  );
  const rank = (row: FoundRow) =>
    Math.min(
      matchedRows?.get(String(row.id ?? "")) ?? numbers.length,
      ...NUMBER_FIELDS.map(
        (field) =>
          position.get(normalizedIdentifier(row[field])) ?? numbers.length,
      ),
    );
  return rows
    .map((row, index) => ({ row, index, rank: rank(row) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.row);
}

type FilterRule = { type: "rule"; key: string; op: "eq"; value: string };

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const phonePattern = /^[+()\-\s\d.]+$/;

const groupFilter = (key: string, values: string[]) => ({
  type: "group" as const,
  op: "or" as const,
  rules: values.map((value): FilterRule => ({
    type: "rule",
    key,
    op: "eq",
    value,
  })),
});

const rowKey = (row: FoundRow) => String(row.id ?? "");

/**
 * Resolve a pasted list without treating the resolver's union result as a per-input map.
 * References and raw phone values can be mapped in one scoped read each. Inputs that
 * remain ambiguous use independent resolver reads so one denied or failed input cannot
 * discard successful matches.
 */
export async function find({ resource, filterKey }: Lookup, numbers: string[]) {
  const ui = createUiClient();
  const read = (value: string[]) =>
    ui.listResource(
      resource,
      {
        type: "group",
        op: "and",
        rules: [
          {
            type: "rule",
            key: filterKey,
            op: "eq",
            value: value.length === 1 ? value[0] : value,
          },
        ],
      },
      100,
    );
  const answer = await read(numbers);
  const rows = [...((answer.items ?? []) as FoundRow[])];
  const rowsById = new Map(rows.map((row) => [rowKey(row), row]));
  const matchedInputs = new Set<string>();
  const matchedRows = new Map<string, number>();
  const typedPosition = new Map(
    numbers.map((number, index) => [normalizedIdentifier(number), index]),
  );
  const mark = (input: string, row: FoundRow) => {
    const key = normalizedIdentifier(input);
    const id = rowKey(row);
    if (!key || !id) return;
    matchedInputs.add(key);
    const position = typedPosition.get(key);
    if (
      position !== undefined &&
      (!matchedRows.has(id) || position < matchedRows.get(id)!)
    )
      matchedRows.set(id, position);
  };
  for (const row of rows) {
    for (const number of numbers) {
      if (
        NUMBER_FIELDS.some(
          (field) =>
            normalizedIdentifier(row[field]) === normalizedIdentifier(number),
        )
      )
        mark(number, row);
    }
  }

  const resolveBatch = async (
    batchResource: string,
    key: string,
    values: string[],
  ) => {
    if (!values.length) return [] as FoundRow[];
    try {
      const result = await ui.listResource(
        batchResource,
        groupFilter(key, values),
        100,
      );
      return (result.items ?? []) as FoundRow[];
    } catch {
      return [] as FoundRow[];
    }
  };

  let remaining = unmatched(numbers, rows, matchedInputs);
  if (
    resource === "shipments" &&
    filterKey === "identifier" &&
    remaining.length
  ) {
    const referenceInputs = remaining.filter(
      (value) => !uuidPattern.test(value) && !phonePattern.test(value),
    );
    const phoneInputs = remaining.filter(
      (value) => phonePattern.test(value) && normalizedPhone(value).length >= 7,
    );

    const [references, recipients] = await Promise.all([
      resolveBatch(
        "shipment_reference_numbers",
        "reference_value",
        referenceInputs,
      ),
      resolveBatch("recipients", "phone_number", phoneInputs),
    ]);
    for (const reference of references) {
      const shipment = rowsById.get(String(reference.shipment_id ?? ""));
      if (!shipment) continue;
      const value = normalizedIdentifier(reference.reference_value);
      const input = referenceInputs.find(
        (candidate) => normalizedIdentifier(candidate) === value,
      );
      if (input) mark(input, shipment);
    }
    for (const recipient of recipients) {
      const recipientPhone = normalizedPhone(recipient.phone_number);
      const shipmentRows = rows.filter(
        (row) => String(row.recipient_id ?? "") === String(recipient.id ?? ""),
      );
      for (const input of phoneInputs) {
        if (recipientPhone && recipientPhone === normalizedPhone(input))
          shipmentRows.forEach((row) => mark(input, row));
      }
    }
    remaining = unmatched(numbers, rows, matchedInputs);
  }

  if (remaining.length) {
    const fallback = await Promise.allSettled(
      remaining.map(async (number) => ({
        number,
        items: ((await read([number])).items ?? []) as FoundRow[],
      })),
    );
    for (const result of fallback) {
      if (result.status !== "fulfilled" || !result.value.items.length) continue;
      for (const found of result.value.items) {
        const id = rowKey(found);
        const row = rowsById.get(id);
        const visible = row ?? found;
        if (!row && id) {
          rows.push(found);
          rowsById.set(id, found);
        }
        mark(result.value.number, visible);
      }
    }
  }
  const missing = unmatched(numbers, rows, matchedInputs);
  return {
    rows: inTypedOrder(numbers, rows, matchedRows),
    missing,
    more: Math.max(0, (answer.total ?? rows.length) - rows.length),
  };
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
  return ["cancelled", "returned", "return_to_origin"].includes(key)
    ? null
    : (STEP[key] ?? 0);
}

/** The newest thing that happened to the shipment itself; system and staff records are left out. */
export function latestUpdate(
  events:
    | {
        event_source: string;
        event_type: string;
        event_time: string;
        status?: string | null;
        metadata?: Record<string, unknown> | null;
      }[]
    | null
    | undefined,
) {
  let latest: { time: string; status: string | null; type: string } | null =
    null;
  for (const event of events ?? []) {
    if (event.event_source !== "shipment_action" || !event.event_time) continue;
    if (latest && Date.parse(event.event_time) <= Date.parse(latest.time))
      continue;
    const status = event.metadata?.canonical_status;
    latest = {
      time: event.event_time,
      status: typeof status === "string" ? status : null,
      type: event.event_type,
    };
  }
  return latest;
}
