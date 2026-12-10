import "server-only";

import type { UiShipmentTimelineEvent } from "@masarx/api";
import type { createUiServerClient } from "@masarx/api/server";
import { isResourceReadScopeAllowed } from "./capabilities";
import { createUiTranslator, resolveUiLocale, resolveUiTimeZone } from "./i18n";
import { formatDateTimeRange } from "./pickup-operations-utils";
import {
  resolveShipmentDeliveryTiming,
  resolveShipmentStatusDisplay,
} from "./portal-shipment-list-page";
import { buildFilterTreeFromFlat } from "./resource-query";
import { extractLookupLabelMaps } from "./resource-utils";
import type { ShipmentAmendCancelOptions } from "./shipment-amend-cancel-form";
import { readShipmentAmendCancelOptions } from "./shipment-amend-cancel-page";
import { ShipmentSummary, type ShipmentSummaryAction } from "./shipment-summary";
import { findRegistryResource } from "./ui-registry-utils";
import { resolveSafeHref } from "./url-guard";

type UiServerClient = ReturnType<typeof createUiServerClient>;
type Translator = ReturnType<typeof createUiTranslator>;

/** The lookup's filter key: the same one the results table applies for `/tracking`. */
const LOOKUP_FILTER_KEY = "identifier";
/** Customer changes, in display order. Operator-only changes (modify) stay in the console. */
const CUSTOMER_CHANGE_OPERATIONS = ["reschedule", "address", "cancel", "return"] as const;

function stringValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The newest shipment action: the customer-facing event. Operator events (decisions, workflow) are skipped. */
function latestShipmentAction(events: unknown): UiShipmentTimelineEvent | null {
  const actions = (Array.isArray(events) ? events : []).filter(
    (event): event is UiShipmentTimelineEvent =>
      Boolean(recordValue(event)) &&
      event.event_source === "shipment_action" &&
      Number.isFinite(new Date(event.event_time).getTime())
  );
  actions.sort((a, b) => new Date(b.event_time).getTime() - new Date(a.event_time).getTime());
  return actions[0] ?? null;
}

/**
 * Hide a change the role or policy can never allow; show one the shipment's current state blocks as disabled, with
 * the reason and the next step. Reason codes map to catalog copy; server text never reaches the customer.
 */
function buildCustomerActions(
  options: ShipmentAmendCancelOptions | null,
  statusLabel: string,
  href: string | null,
  t: Translator
): ShipmentSummaryAction[] {
  const actions: ShipmentSummaryAction[] = [];
  for (const operation of CUSTOMER_CHANGE_OPERATIONS) {
    const state = options?.operations?.[operation];
    if (!state || typeof state !== "object") continue;
    const label = t(`actions.${operation}`);
    if (state.allowed === true) {
      if (href) actions.push({ key: operation, label, href });
    } else if (
      state.reason === "shipment_status_not_allowed" &&
      Array.isArray(state.allowed_statuses) &&
      state.allowed_statuses.length > 0
    ) {
      actions.push({
        key: operation,
        label,
        blocked: { reason: t("blocked.status", { status: statusLabel }), nextStep: t("blocked.statusNext") },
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

/**
 * The one shipment the signed-in sender may see for this lookup, or null for zero or several matches or when a read
 * fails. Row access stays on the server; two rows are enough to tell one match from many, and the server's total
 * decides, not the page of rows.
 */
async function readOneMatch(ui: UiServerClient, identifier: string) {
  try {
    const [registry, me] = await Promise.all([ui.readRegistry(), ui.me()]);
    const resource = findRegistryResource(registry, "shipments");
    if (
      !me?.user?.id ||
      !resource?.filters?.some((filter) => filter.key === LOOKUP_FILTER_KEY) ||
      !isResourceReadScopeAllowed(resource, me.access_scope?.scope_type, me.access_scope?.scope_id, me.org?.id)
    ) {
      return null;
    }
    const list = await ui.listResource(
      "shipments",
      buildFilterTreeFromFlat({ [LOOKUP_FILTER_KEY]: identifier }, resource.filters),
      2
    );
    const items = Array.isArray(list?.items) ? list.items : [];
    const [row] = items;
    if (!row || items.length !== 1 || list.total_is_estimate || (typeof list.total === "number" && list.total !== 1)) {
      return null;
    }
    const rawId = row[resource.id_column ?? "id"];
    const shipmentId = typeof rawId === "string" || typeof rawId === "number" ? String(rawId).trim() : "";
    return shipmentId ? { row, shipmentId, me } : null;
  } catch {
    return null;
  }
}

/**
 * The Portal `/tracking` result card when the lookup returns exactly one shipment the signed-in sender may see; null
 * keeps the page's results table. The server keeps enforcing row access and every change; this only chooses what
 * to draw.
 */
export async function loadTrackingOneMatch(params: {
  ui: UiServerClient;
  identifier: string;
  appBasePath: string;
  locale?: string;
  testIdPrefix: string;
}) {
  const { ui, identifier, appBasePath, testIdPrefix } = params;
  const match = await readOneMatch(ui, identifier);
  if (!match) return null;
  const { row, shipmentId, me } = match;
  const locale = resolveUiLocale(params.locale);

  const [lookupResult, timelineResult, optionsResult] = await Promise.allSettled([
    Promise.resolve().then(() => ui.listLookupValues("shipment_status")),
    Promise.resolve().then(() => ui.getShipmentTimeline(shipmentId)),
    Promise.resolve().then(() => readShipmentAmendCancelOptions(shipmentId)),
  ]);

  const t = createUiTranslator("ui.shipmentSummary", { locale });
  const tList = createUiTranslator("ui.portalShipmentList", { locale });
  const timeZone = resolveUiTimeZone(me);
  const labels =
    lookupResult.status === "fulfilled" && Array.isArray(lookupResult.value)
      ? extractLookupLabelMaps(lookupResult.value)
      : { lookupLabels: {}, lookupLabelsAr: {} };
  const statusFor = (rawStatus: string | null) =>
    resolveShipmentStatusDisplay({ rawStatus, locale, ...labels, t: tList });
  const rawStatus = stringValue(row.status);
  const status = statusFor(rawStatus);

  const lastAction =
    timelineResult.status === "fulfilled" ? latestShipmentAction(timelineResult.value?.timeline_events) : null;
  const lastStatus = lastAction
    ? stringValue(recordValue(lastAction.metadata)?.canonical_status) ?? stringValue(lastAction.status)
    : null;
  const lastUpdate =
    lastAction && lastStatus
      ? {
          event: statusFor(lastStatus).label,
          time: formatDateTimeRange(lastAction.event_time, null, locale, timeZone),
        }
      : null;

  const optionsResponse = optionsResult.status === "fulfilled" ? optionsResult.value : null;
  const options =
    optionsResponse && !optionsResponse.error
      ? (recordValue(optionsResponse.data) as ShipmentAmendCancelOptions | null)
      : null;
  const query = new URLSearchParams({ shipment_id: shipmentId });
  const changeHref = resolveSafeHref(appBasePath, `/operations/shipment-amend-cancel?${query}`);
  const detailHref = resolveSafeHref(
    appBasePath,
    `/resources/shipments?${new URLSearchParams({ id: shipmentId })}`
  );

  const reference = stringValue(row.tracking_number) ?? stringValue(row.client_reference_number) ?? identifier;
  const orderReference = stringValue(row.client_reference_number);

  return (
    <ShipmentSummary
      reference={reference}
      references={
        orderReference && orderReference !== reference
          ? [{ label: tList("referenceLabel"), value: orderReference }]
          : []
      }
      status={{ raw: rawStatus, ...status }}
      lastUpdate={lastUpdate}
      delivery={resolveShipmentDeliveryTiming(row, locale, timeZone)}
      actions={buildCustomerActions(options, status.label, changeHref, t)}
      detailHref={detailHref}
      locale={locale}
      testIdPrefix={testIdPrefix}
    />
  );
}
