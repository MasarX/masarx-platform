import "server-only";

import type { createUiServerClient } from "@masarx/api/server";
import { isResourceReadScopeAllowed } from "./capabilities";
import { createUiTranslator, resolveUiLocale, resolveUiTimeZone } from "./i18n";
import { readCustomerChangeOptions, resolvePortalShipmentSummary, shipmentText } from "./portal-shipment-summary";
import { buildFilterTreeFromFlat } from "./resource-query";
import { extractLookupLabelMaps } from "./resource-utils";
import { ShipmentSummary } from "./shipment-summary";
import { findRegistryResource } from "./ui-registry-utils";
import { resolveSafeHref } from "./url-guard";

type UiServerClient = ReturnType<typeof createUiServerClient>;

/** The lookup's filter key: the same one the results table applies for `/tracking`. */
const LOOKUP_FILTER_KEY = "identifier";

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
    readCustomerChangeOptions(shipmentId),
  ]);

  const tList = createUiTranslator("ui.portalShipmentList", { locale });
  const timeZone = resolveUiTimeZone(me);
  const labels =
    lookupResult.status === "fulfilled" && Array.isArray(lookupResult.value)
      ? extractLookupLabelMaps(lookupResult.value)
      : { lookupLabels: {}, lookupLabelsAr: {} };
  const detailHref = resolveSafeHref(
    appBasePath,
    `/resources/shipments?${new URLSearchParams({ id: shipmentId })}`
  );

  const reference = shipmentText(row.tracking_number) ?? shipmentText(row.client_reference_number) ?? identifier;
  const orderReference = shipmentText(row.client_reference_number);

  return (
    <ShipmentSummary
      reference={reference}
      references={
        orderReference && orderReference !== reference
          ? [{ label: tList("referenceLabel"), value: orderReference }]
          : []
      }
      {...resolvePortalShipmentSummary({
        surface: "tracking",
        row,
        shipmentId,
        appBasePath,
        locale,
        timeZone,
        ...labels,
        events: timelineResult.status === "fulfilled" ? timelineResult.value?.timeline_events : undefined,
        options: optionsResult.status === "fulfilled" ? optionsResult.value : null,
      })}
      detailHref={detailHref}
      locale={locale}
      testIdPrefix={testIdPrefix}
    />
  );
}
