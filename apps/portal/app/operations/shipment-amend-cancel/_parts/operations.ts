import type { ShipmentAmendCancelOptions } from "../../../../../../packages/ui/src/shipment-amend-cancel-form";
import { isShipmentOperation, SHIPMENT_OPERATIONS, type ShipmentOperation } from "../../../../../../packages/ui/src/shipment-amend-cancel-policy";

export { isShipmentOperation, SHIPMENT_OPERATIONS };
export type { ShipmentAmendCancelOptions, ShipmentOperation };

/** Why the server will not take a change now, as a message key with its values; null when it will. */
export type Blocked =
  | { key: "unknown" }
  | { key: "routeFrozen" }
  | { key: "window"; hours: number | null }
  | { key: "status"; allowed: string[] }
  | { key: "other" };

export function blockedReason(operation: ShipmentOperation, options: ShipmentAmendCancelOptions): Blocked | null {
  const state = options.operations?.[operation];
  if (!state) return { key: "unknown" };
  if (state.allowed === true) return null;
  if (state.reason === "shipment_route_frozen") return { key: "routeFrozen" };
  if (state.reason === "shipment_route_snapshot_unavailable") return { key: "unknown" };
  if (state.reason === "shipment_delete_window_expired") {
    return { key: "window", hours: state.window_hours ?? options.policy?.delete_window_hours ?? null };
  }
  if (state.reason === "shipment_status_not_allowed") {
    return { key: "status", allowed: [...new Set((state.allowed_statuses ?? []).filter(Boolean))] };
  }
  return { key: "other" };
}

/** Editable details, in screen order: [form field, server field]. */
export const EDIT_FIELDS = [
  ["service_type", "service_type"],
  ["service_level", "service_level"],
  ["client_reference_number", "client_reference_number"],
  ["carrier_reference_number", "carrier_reference_number"],
  ["cod_amount", "cod_amount"],
  ["special_instructions", "special_instructions"],
  ["metadata_json", "metadata"],
  ["references_json", "references"],
] as const;

export const ADDRESS_FIELDS = [
  "line1",
  "line2",
  "district",
  "building_number",
  "city",
  "province",
  "postal_code",
  "country",
  "raw_input",
  "additional_directions",
] as const;

export type ChangeState = {
  status: "idle" | "success" | "error";
  /** Message key under portal.changes.edit.results. */
  code?: string;
  /** Text already in the person's language, from the shared error formatter. */
  message?: string;
  operation?: ShipmentOperation;
  fields?: string[];
  runId?: string;
  /** The outcome is not known or still running: sending again could do it twice. */
  locked?: boolean;
};

const trimmed = (formData: FormData, name: string) => String(formData.get(name) ?? "").trim();

/** Only what the person filled in; an empty box never clears a value. Throws on broken JSON. */
export function readChanges(formData: FormData) {
  const changes: Record<string, unknown> = {};
  for (const [name, field] of EDIT_FIELDS) {
    const value = trimmed(formData, name);
    if (value) changes[field] = name.endsWith("_json") ? (JSON.parse(value) as unknown) : value;
  }
  return changes;
}

export function readAddress(formData: FormData) {
  const address: Record<string, unknown> = {};
  for (const name of ADDRESS_FIELDS) {
    const value = trimmed(formData, name);
    if (value) address[name] = value;
  }
  return address;
}
