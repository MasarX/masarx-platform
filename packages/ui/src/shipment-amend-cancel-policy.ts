import { resolveUiMessages } from "@masarx/config";
import { createUiTranslator, formatUiList, resolveUiLocale } from "./i18n";
import { labelFromKey } from "./resource-query";
import type { ShipmentAmendCancelOptions } from "./shipment-amend-cancel-form";

type Translator = ReturnType<typeof createUiTranslator>;
type OperationState = NonNullable<NonNullable<ShipmentAmendCancelOptions["operations"]>["modify"]>;

export const SHIPMENT_OPERATIONS = ["modify", "reschedule", "address", "cancel", "return"] as const;
export type ShipmentOperation = (typeof SHIPMENT_OPERATIONS)[number];

export function isShipmentOperation(value: string): value is ShipmentOperation {
  return (SHIPMENT_OPERATIONS as readonly string[]).includes(value);
}

// Match the backend's exact field membership. Missing or malformed policy grants nothing.
export function getShipmentModifyAllowedFields(
  options: ShipmentAmendCancelOptions,
): ReadonlySet<string> {
  const fields: unknown = options.policy?.modify_allowed_fields;
  return new Set(Array.isArray(fields) ? fields.filter((field): field is string => typeof field === "string") : []);
}

// Policy, status, field and reason keys are server tokens; the screen shows only their catalog labels (#2140).
const DEFAULT_LOCK_SOURCE = "shipment_operation_policy";
const MODIFY_FIELD_LABELS: Record<string, string> = {
  service_type: "serviceType",
  service_level: "serviceLevel",
  client_reference_number: "clientReference",
  carrier_reference_number: "carrierReference",
  special_instructions: "specialInstructions",
  cod_amount: "codAmount",
  metadata: "metadataJson",
  references: "referencesJson",
};

// The label one catalog map holds for a server key in the UI locale, or null when it has none.
function catalogLabel(mapPath: readonly string[], key: string): string | null {
  const localeKey = resolveUiLocale().toLowerCase().split("-")[0] || "en";
  let node: unknown = resolveUiMessages(localeKey);
  for (const part of mapPath) {
    node = node && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined;
  }
  const label = node && typeof node === "object" && Object.prototype.hasOwnProperty.call(node, key)
    ? (node as Record<string, unknown>)[key]
    : null;
  return typeof label === "string" && label.trim() ? label : null;
}

/** A shipment status in the shared status catalog, or the status words when the catalog has no label. */
export function shipmentStatusLabel(status: string) {
  return catalogLabel(["ui", "portalShipmentList", "statuses"], status) ?? labelFromKey(status);
}

export function formatShipmentStatuses(value: string[] | null | undefined, t: Translator) {
  const items = Array.isArray(value) ? value.filter(Boolean) : [];
  return items.length
    ? formatUiList(Array.from(new Set(items.map(shipmentStatusLabel))))
    : t("noStatusesConfigured");
}

export function formatShipmentModifyFields(fields: readonly string[], t: Translator) {
  return formatUiList(fields.map((field) =>
    MODIFY_FIELD_LABELS[field] ? t(MODIFY_FIELD_LABELS[field]) : labelFromKey(field)));
}

export function shipmentLockSourceLabel(source: string | null | undefined, t: Translator) {
  return catalogLabel(["ui", "shipmentAmendCancel", "lockSources"], source ?? DEFAULT_LOCK_SOURCE) ?? t("unknown");
}

/** Why one operation is blocked, in catalog copy; null when the policy allows it. */
export function shipmentOperationBlockedMessage(
  operation: ShipmentOperation,
  state: OperationState | null | undefined,
  options: ShipmentAmendCancelOptions,
  t: Translator,
) {
  const operationName = t(`operationNames.${operation}`);
  if (!state) return t("blockedNotReturned", { operation: operationName });
  if (state.allowed === true) return null;
  if (state.reason === "shipment_delete_window_expired") {
    const hours = state.window_hours ?? options.policy?.delete_window_hours ?? null;
    return hours
      ? t("blockedCancelWindowHours", { hours })
      : t("blockedCancelWindowExpired");
  }
  if (state.reason === "shipment_status_not_allowed") {
    return t("blockedStatuses", {
      operation: operationName,
      statuses: formatShipmentStatuses(state.allowed_statuses, t),
    });
  }
  return t("blockedReason", { operation: operationName });
}
