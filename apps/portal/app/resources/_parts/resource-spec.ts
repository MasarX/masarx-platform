import type { UiCommandDefinition, UiReadReorder, UiReadResource, UiSort } from "@masarx/api";
import type { ListRule } from "../../_kit/workbench-state";
import type { Tone } from "../../_kit/parts";
import type { ResourceColumn } from "../../../../../packages/ui/src/resource-page-utils";

export type SearchParams = Record<string, string | string[] | undefined>;

export type RelatedList = {
  resource: string;
  label: string;
  /** Filter on the related list, and the field of this record it reads. */
  keys: { filter: string; from: string }[];
  columns: ResourceColumn[];
  filterKeys: { key: string; op: string }[];
  idKey: string;
  reorder: UiReadReorder | null;
  capabilityWrite: string | null;
};

/** Everything a list or record page needs to know about one registry resource; made on the server. */
export type ResourceSpec = {
  key: string;
  label: string;
  resource: UiReadResource;
  idKey: string;
  columns: ResourceColumn[];
  filterKeys: { key: string; op: string }[];
  sort: UiSort | null;
  commands: UiCommandDefinition[];
  /** The actions could not be read; the list still works. */
  commandsFailed: boolean;
  /** Taking ownership is its own list in the registry; offered on exception lists for rows nobody owns. */
  claim: UiCommandDefinition | null;
  /** Views an administrator shared for this list. */
  views: { key: string; label: string; rules: ListRule[]; sort: UiSort | null }[];
  /** Conditions carried by the address, for links that open a narrowed list. */
  addressRules: ListRule[];
  importHref: string | null;
};

const TITLE_KEYS = [
  "name", "full_name", "display_name", "title", "label", "transfer_code", "tracking_number", "barcode", "code",
  "device_label", "event_type", "key", "slug", "reference_value", "email", "shipment_id", "operation_name", "category",
];
const TEXT_KEY = /(^|_)(name|title|label|code|number|barcode|slug|email|phone|reference|value|notes|description|city)$|^key$/;
const OBJECT_KEY =
  /(^|_)(metadata|payload|config|configuration|settings|params|inputs?|outputs?|constraints|solution|coordinates|snapshot|schema|definition|rules|context|assignment|evidence|json|pk|row_new|row_old|operating_hours|condition|operations|headers|body)$/;

/** The field that names a record; "" when only its number can. */
export function titleKey(columns: { key: string }[]): string {
  const keys = new Set(columns.map((column) => column.key));
  return TITLE_KEYS.find((key) => keys.has(key)) ?? "";
}

export const isStatusKey = (key: string) => /(^|_)(status|state)$/.test(key);
export const isObjectKey = (key: string) => OBJECT_KEY.test(key);

/** Fields the server search looks in: only those the registry lets a list be narrowed by, and of those only words and codes. */
export function searchKeys(filters: { key: string }[]): string[] {
  return filters.map((filter) => filter.key).filter((key) => TEXT_KEY.test(key) && !isObjectKey(key));
}

/** A count that found something missing waits for a supervisor, and the transfer stays "received" until then. */
export const isCounted = (row: Record<string, unknown>) =>
  row.status === "reconciled" || ["received", "damaged", "missing", "unmanifested"].some((kind) => Number(row[`${kind}_shipment_count`]) > 0);

/** The states in which an action can work, so a record offers only what is possible now. Actions not listed are always offered. */
const POSSIBLE: Record<string, (row: Record<string, unknown>) => boolean> = {
  "warehouse_transfers.dispatch": (row) => row.status === "draft",
  "warehouse_transfers.scan_departure": (row) => row.status === "draft",
  "warehouse_transfers.scan_arrival": (row) => row.status === "in_transit",
  "warehouse_transfers.reconcile_destination": (row) => row.status === "received" && !isCounted(row),
  "route_plans.solve_sequence": (row) => ["created", "submitted", "solved"].includes(String(row.status)),
  "route_plans.publish": (row) => ["frozen", "published"].includes(String(row.status)),
  "route_runs.acknowledge_assignment": (row) => record(row.route_assignment).assignment_status === "assigned",
  "route_runs.accept_assignment": (row) => record(row.route_assignment).assignment_status === "acknowledged",
  "route_runs.refuse_assignment": (row) => ["assigned", "acknowledged"].includes(String(record(row.route_assignment).assignment_status)),
  "routes.scan_load": (row) => row.status === "planned" || row.status === "in_progress",
  "routes.confirm_departure": (row) => row.status === "planned" || row.status === "in_progress",
  "user_devices.revoke": (row) => !row.revoked_at,
};

/** True when an action does not depend on how far a record has come. */
export const alwaysPossible = (key: string) => !(key in POSSIBLE);

export function possibleCommands<C extends { key: string }>(commands: C[], rows: Record<string, unknown>[]): C[] {
  return commands.filter((command) => rows.every((row) => POSSIBLE[command.key]?.(row) ?? true));
}

const TONES: Record<Exclude<Tone, "neutral">, string[]> = {
  success: ["completed", "complete", "delivered", "received", "active", "published", "applied", "accepted", "reconciled", "approved", "resolved", "valid", "succeeded", "success", "healthy", "ready", "paid", "enabled", "verified"],
  info: ["in_progress", "in_transit", "assigned", "executing", "running", "solved", "submitted", "processing", "acknowledged", "dispatched", "scheduled", "sent", "picked_up", "at_hub", "out_for_delivery"],
  warning: ["on_hold", "pending_review", "paused", "blocked", "suspended", "expiring", "retrying", "waiting", "manual_review", "return_to_origin"],
  danger: ["failed", "error", "rejected", "refused", "overdue", "missing", "damaged", "delivery_failed", "invalid", "expired", "dead_letter", "revoked"],
};

/** Colour for any status word in the product; anything unknown stays grey. */
export function statusTone(value: unknown): Tone {
  const key = String(value ?? "").toLowerCase();
  for (const [tone, values] of Object.entries(TONES)) if (values.includes(key)) return tone as Tone;
  return "neutral";
}

export type NameKind =
  | "branch" | "user" | "client" | "sender" | "zone" | "shipment" | "route" | "transfer" | "recipient" | "unit"
  | "vehicle" | "run_driver" | "run_vehicle" | "run_branch";

const NAME_KINDS: [RegExp, NameKind][] = [
  [/(^|_)branch_id$/, "branch"],
  [/(^|_)client_id$/, "client"],
  [/(^|_)sender_id$/, "sender"],
  [/(^|_)zone_id$/, "zone"],
  [/(^|_)shipment_id$/, "shipment"],
  [/(^|_)route_run_id$/, "route"],
  [/(^|_)transfer_id$/, "transfer"],
  [/(^|_)recipient_id$/, "recipient"],
  [/(^|_)handling_unit_id$/, "unit"],
  [/(^|_)vehicle_id$/, "vehicle"],
  [/((^|_)user_id|_by|(^|_)assigned_to|(^|_)manager_id)$/, "user"],
];

/** What an id field points at, so the page can show its name. */
export function nameKind(key: string, row: Record<string, unknown> = {}): NameKind | null {
  if (key === "resource_id") return row.resource_type === "shipment" ? "shipment" : null;
  return NAME_KINDS.find(([pattern]) => pattern.test(key))?.[1] ?? null;
}

const COLUMN_ORDER: Record<string, string[]> = {
  zones: ["name", "is_active", "updated_at"],
  scan_events: ["barcode", "scan_type", "actor_user_id", "shipment_id", "branch_id", "route_run_id", "captured_at"],
  return_to_branch_shipments: ["tracking_number", "shipment_status", "dispatch_exception_reason", "next_action", "branch_id", "review_status", "intake_captured_at"],
  user_devices: ["device_label", "user_id", "device_platform", "app_version", "last_seen_at", "revoked_at"],
  warehouse_transfer_items: ["shipment_id", "transfer_id", "client_id", "added_by_user_id", "created_at"],
  shipment_actions: ["shipment_id", "canonical_status", "action_type", "performed_by_user_id", "timestamp"],
};

/** Lists with an order of their own start with those fields; the rest are under Columns. */
export const startsHidden = (key: string, resource: string) => Boolean(COLUMN_ORDER[resource]) && !COLUMN_ORDER[resource]!.includes(key);

/** Reading order for a list: the name, then status, then the rest. The organization is the page itself. */
export function orderColumns<C extends { key: string }>(columns: C[], resource = ""): C[] {
  const first = titleKey(columns);
  const wanted = COLUMN_ORDER[resource];
  const rank = (key: string) => wanted ? (wanted.indexOf(key) + 1 || 99) : (key === first ? 0 : isStatusKey(key) ? 1 : /_at$|_date$/.test(key) ? 3 : 2);
  return columns
    .filter((column) => column.key !== "id" && column.key !== "organization_id" && !isObjectKey(column.key))
    .map((column, index) => ({ column, index }))
    .sort((a, b) => rank(a.column.key) - rank(b.column.key) || a.index - b.index)
    .map(({ column }) => column);
}

/** Names, numbers and dates put in one line keep their own direction, so an English name does not reorder an Arabic line. */
export const isolate = (value: string) => (value ? `\u2068${value}\u2069` : "");
export const joinFacts = (...parts: string[]) => parts.filter(Boolean).map(isolate).join(" · ");

export const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Only what changed, so another person's edit of the other fields is kept. */
export function changedFields(before: Record<string, unknown>, after: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(after).filter(([key, value]) => JSON.stringify(value ?? null) !== JSON.stringify(before[key] ?? null))
  );
}
