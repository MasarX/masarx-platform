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
const TEXT_KEY = /(^|_)(name|title|label|code|number|barcode|slug|email|phone|reference|value|key|notes|description|city)$/;
const OBJECT_KEY =
  /(^|_)(metadata|payload|config|configuration|settings|params|inputs?|outputs?|constraints|solution|coordinates|snapshot|schema|definition|rules|context|assignment|evidence|json|pk|row_new|row_old|operating_hours|condition|operations|headers|body)$/;

/** The field that names a record; "" when only its number can. */
export function titleKey(columns: { key: string }[]): string {
  const keys = new Set(columns.map((column) => column.key));
  return TITLE_KEYS.find((key) => keys.has(key)) ?? "";
}

export const isStatusKey = (key: string) => /(^|_)(status|state)$/.test(key);
export const isObjectKey = (key: string) => OBJECT_KEY.test(key);

/** Fields the server search looks in: words and codes, never ids, dates or raw data. */
export function searchKeys(columns: { key: string }[]): string[] {
  return columns.map((column) => column.key).filter((key) => TEXT_KEY.test(key) && !isObjectKey(key)).slice(0, 8);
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

/** Reading order for a list: the name, then status, then the rest. The organization is the page itself. */
export function orderColumns<C extends { key: string }>(columns: C[]): C[] {
  const first = titleKey(columns);
  const rank = (key: string) => (key === first ? 0 : isStatusKey(key) ? 1 : /_at$|_date$/.test(key) ? 3 : 2);
  return columns
    .filter((column) => column.key !== "id" && column.key !== "organization_id" && !isObjectKey(column.key))
    .map((column, index) => ({ column, index }))
    .sort((a, b) => rank(a.column.key) - rank(b.column.key) || a.index - b.index)
    .map(({ column }) => column);
}

export const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Only what changed, so another person's edit of the other fields is kept. */
export function changedFields(before: Record<string, unknown>, after: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(after).filter(([key, value]) => JSON.stringify(value ?? null) !== JSON.stringify(before[key] ?? null))
  );
}
