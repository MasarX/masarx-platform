export type ChangeRow = Record<string, unknown>;
export type ChangeOutcome = "pending_review" | "applied" | "rejected";

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Kinds that stop the delivery: they name a reason, not a new value on the shipment. */
export const STOPS = ["cancel", "return"];

const APPLY_PROBLEMS: Record<string, string> = {
  shipment_route_frozen: "route_frozen",
  shipment_status_not_allowed: "moved_on",
  shipment_delete_window_expired: "moved_on",
  shipment_return_already_open: "return_exists",
  shipment_return_already_completed: "return_exists",
};
/** The words key for why a request could not be applied. */
export const applyProblem = (code: unknown) => APPLY_PROBLEMS[text(code)] ?? text(code);

export type ChangeLine = { field: string; before: string; asked: string; current: string };

function at(snapshot: Record<string, unknown> | null, field: string): string {
  if (field === "address.map_pin") {
    const pin = record(record(snapshot?.address)?.map_pin);
    return pin ? [pin.lat, pin.lng].filter((part) => part !== null && part !== undefined && part !== "").join(", ") : "";
  }
  const value = field.split(".").reduce<unknown>((current, key) => record(current)?.[key], snapshot);
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value).trim();
}

function pin(snapshot: Record<string, unknown> | null) {
  const value = record(record(snapshot?.address)?.map_pin);
  const lat = Number(value?.lat ?? Number.NaN);
  const lng = Number(value?.lng ?? Number.NaN);
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

/** Straight line between two places, in kilometres. */
export function distanceKm(from: { lat: number; lng: number }, to: { lat: number; lng: number }) {
  const rad = Math.PI / 180;
  const half =
    Math.sin(((to.lat - from.lat) * rad) / 2) ** 2 +
    Math.cos(from.lat * rad) * Math.cos(to.lat * rad) * Math.sin(((to.lng - from.lng) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(half)));
}

/** One customer change request, read from a customer_shipment_changes row. */
export function readChange(row: ChangeRow) {
  const metadata = record(row.metadata);
  const status = text(row.status);
  const reason = text(row.status_reason);
  const stored = text(row.request_outcome) || text(metadata?.request_outcome);
  const outcome: ChangeOutcome =
    stored === "applied" || stored === "rejected"
      ? stored
      : status === "resolved" && (reason === "applied" || reason === "rejected")
        ? reason
        : "pending_review";
  const before = record(metadata?.before_snapshot);
  const asked = record(metadata?.requested_snapshot);
  const current = record(metadata?.current_snapshot);
  const listed = row.changed_fields ?? metadata?.changed_fields;
  const fields = [
    ...new Set(
      (Array.isArray(listed) ? listed : [])
        .map(text)
        .filter(Boolean)
        .map((field) => (field.startsWith("address.map_pin.") ? "address.map_pin" : field))
    ),
  ];
  const lines: ChangeLine[] = fields
    .filter((field) => field !== "notes")
    .map((field) => ({ field, before: at(before, field), asked: at(asked, field), current: at(current, field) }));
  const from = pin(before);
  const to = pin(asked);
  return {
    id: text(row.id),
    shipmentId: text(row.resource_type) === "shipment" || !row.resource_type ? text(row.resource_id) : "",
    tracking: text(row.tracking_number) || text(metadata?.tracking_number),
    reference: text(metadata?.client_reference_number),
    type: text(row.request_type_key) || text(metadata?.request_type),
    channel: text(row.requester_channel) || text(metadata?.requester_channel),
    summary: text(row.change_summary) || text(metadata?.change_summary),
    shipmentStatus: text(row.shipment_status_snapshot),
    createdAt: text(row.created_at),
    dueAt: text(row.sla_due_at),
    outcome,
    resolved: status === "resolved" || status === "closed",
    notes: text(metadata?.notes),
    reviewReason: text(metadata?.review_reason),
    applyError: record(metadata?.last_apply_error),
    lines,
    /** The shipment holds neither the old nor the asked value: something else changed it. */
    movedOn: lines.some((line) => line.current && line.current !== line.before && line.current !== line.asked),
    distance: fields.includes("address.map_pin") && from && to ? distanceKm(from, to) : null,
  };
}

export type Change = ReturnType<typeof readChange>;

export type ReviewAnswer = Record<string, unknown> & { ok?: boolean; error?: unknown };

/** A decision counts only when the server names this request, the expected result and the shipment as it is now. */
export function reviewConfirmed(answer: unknown, id: string, decision: "approved" | "rejected") {
  const payload = record(answer);
  const snapshot = record(payload?.current_snapshot);
  return (
    payload?.ok === true &&
    (payload.error === null || payload.error === undefined) &&
    text(payload.support_case_id) === id &&
    text(payload.outcome) === (decision === "approved" ? "applied" : "rejected") &&
    Boolean(snapshot && Object.keys(snapshot).length)
  );
}

export function reviewError(answer: unknown): Record<string, unknown> | null {
  return record(record(answer)?.error);
}
