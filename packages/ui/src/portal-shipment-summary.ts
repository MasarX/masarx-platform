import "server-only";

import type { ReactNode } from "react";
import type { UiShipmentTimelineEvent } from "@masarx/api";
import type { BadgeTone } from "./badge";
import { createUiTranslator } from "./i18n";
import { formatDateTime, formatDateTimeRange, normalizeObject } from "./pickup-operations-utils";
import { formatAppDateTime, formatResourceValue } from "./resource-utils";
import type { ShipmentAmendCancelOptions } from "./shipment-amend-cancel-form";
import { readShipmentAmendCancelOptions } from "./shipment-amend-cancel-page";
import type { ShipmentSummaryAction } from "./shipment-summary";
import { resolveStatusIcon } from "./status-icon";
import { resolveSafeHref } from "./url-guard";

type Translator = ReturnType<typeof createUiTranslator>;

/** Customer changes, in display order. Operator-only changes (modify) stay in the console. */
const CUSTOMER_CHANGE_OPERATIONS = ["reschedule", "address", "cancel", "return"] as const;

export function shipmentText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** The newest shipment action: the customer-facing event. Operator events (decisions, workflow) are skipped. */
function latestShipmentAction(events: UiShipmentTimelineEvent[] | null | undefined) {
  let latest: UiShipmentTimelineEvent | null = null;
  let latestTime = -Infinity;
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.event_source !== "shipment_action" || typeof event.event_time !== "string") continue;
    const time = Date.parse(event.event_time);
    if (time > latestTime) {
      latest = event;
      latestTime = time;
    }
  }
  return latest;
}

/**
 * Hide a change the role or policy can never allow; show one the shipment's current state blocks as disabled, with
 * the reason and the next step. Reason codes map to catalog copy; server text never reaches the customer.
 */
function buildCustomerActions(
  options: ShipmentAmendCancelOptions | null,
  statusLabel: string,
  href: string | null,
  t: Translator,
  surface: "tracking" | "detail"
): ShipmentSummaryAction[] {
  const actions: ShipmentSummaryAction[] = [];
  for (const operation of CUSTOMER_CHANGE_OPERATIONS) {
    const state = options?.operations?.[operation];
    if (!state || typeof state !== "object") continue;
    const label = t(`actions.${operation}`);
    if (state.allowed === true) {
      if (href) actions.push({ key: operation, label, href });
    } else if (
      state.reason === "shipment_route_frozen" ||
      (state.reason === "shipment_status_not_allowed" &&
        Array.isArray(state.allowed_statuses) &&
        state.allowed_statuses.length > 0)
    ) {
      actions.push({
        key: operation,
        label,
        blocked: {
          reason: state.reason === "shipment_route_frozen" ? t("blocked.routeFrozen") : t("blocked.status", { status: statusLabel }),
          nextStep: t(surface === "detail" ? "blocked.detailNext" : "blocked.statusNext"),
        },
      });
    } else if (state.reason === "shipment_delete_window_expired") {
      actions.push({
        key: operation,
        label,
        blocked: { reason: t("blocked.cancelWindow"), nextStep: t("blocked.cancelWindowNext") },
      });
    }
  }
  return actions;
}

/** A shipment status as badge text, tone and icon, from the shipment_status lookup labels. */
export function resolveShipmentStatusDisplay(params: {
  rawStatus: string | null;
  locale: string;
  lookupLabels: Record<string, string>;
  lookupLabelsAr: Record<string, string>;
  t: ReturnType<typeof createUiTranslator>;
}): { label: string; tone: BadgeTone; icon: ReactNode } {
  const { rawStatus, locale, lookupLabels, lookupLabelsAr, t } = params;
  if (!rawStatus) {
    return {
      label: t("statusUnavailable"),
      tone: "neutral",
      icon: null,
    };
  }
  const iconMatch = resolveStatusIcon(rawStatus);
  const label = formatResourceValue(rawStatus, {
    renderType: "lookup",
    fieldKey: "status",
    locale,
    formatOptions: {
      lookup_category: "shipment_status",
      lookup_labels: lookupLabels,
      lookup_labels_ar: lookupLabelsAr,
    },
  });

  return {
    label,
    tone: iconMatch?.tone ?? "neutral",
    icon: iconMatch?.icon ?? null,
  };
}

/** Use a promised window or date first, then the estimate, then the delivery time. */
export function resolveShipmentDeliveryTiming(
  item: Record<string, unknown>,
  locale: string,
  timeZone?: string | null
): string | null {
  return (
    formatDateTimeRange(item.promised_window_start_at, item.promised_window_end_at, locale, timeZone) ??
    formatAppDateTime(item.promised_delivery_date, locale, timeZone, false) ??
    formatDateTimeRange(item.estimated_window_start_at, item.estimated_window_end_at, locale, timeZone) ??
    formatAppDateTime(item.estimated_delivery_date, locale, timeZone) ??
    formatAppDateTime(item.delivered_at, locale, timeZone)
  );
}

/** Failed or denied reads never grant actions. Both Portal views use the same server decision. */
export async function readCustomerChangeOptions(shipmentId: string) {
  const { data, error } = await readShipmentAmendCancelOptions(shipmentId);
  return error ? null : (normalizeObject(data) as ShipmentAmendCancelOptions | null);
}

export function resolvePortalShipmentSummary(params: {
  surface: "tracking" | "detail";
  row: Record<string, unknown>;
  shipmentId: string;
  appBasePath: string;
  locale: string;
  timeZone: string;
  lookupLabels: Record<string, string>;
  lookupLabelsAr: Record<string, string>;
  events: UiShipmentTimelineEvent[] | null | undefined;
  options: ShipmentAmendCancelOptions | null;
}) {
  const { row, shipmentId, appBasePath, locale, timeZone, lookupLabels, lookupLabelsAr } = params;
  const t = createUiTranslator("ui.shipmentSummary", { locale });
  const tList = createUiTranslator("ui.portalShipmentList", { locale });
  const statusFor = (rawStatus: string | null) =>
    resolveShipmentStatusDisplay({ rawStatus, locale, lookupLabels, lookupLabelsAr, t: tList });
  const raw = shipmentText(row.status) ?? shipmentText(row.shipment_status);
  const status = statusFor(raw);
  const lastAction = latestShipmentAction(params.events);
  const canonical = shipmentText(normalizeObject(lastAction?.metadata)?.canonical_status);
  const eventType = shipmentText(lastAction?.event_type);
  const tEvent = createUiTranslator("ui.shipmentResource.timelineEventType", { locale });
  const event = canonical
    ? statusFor(canonical).label
    : eventType && tEvent.has(eventType)
      ? tEvent(eventType)
      : statusFor(shipmentText(lastAction?.status)).label;

  const query = new URLSearchParams({ shipment_id: shipmentId });
  const changeHref = resolveSafeHref(appBasePath, `/operations/shipment-amend-cancel?${query}`);
  return {
    status: { raw, ...status },
    delivery: resolveShipmentDeliveryTiming(row, locale, timeZone),
    lastUpdate: lastAction ? { event, time: formatDateTime(lastAction.event_time, locale, timeZone) } : null,
    actions: buildCustomerActions(params.options, status.label, changeHref, t, params.surface),
  };
}
