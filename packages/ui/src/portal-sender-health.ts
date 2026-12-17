import type { UiReadRegistry, UiReadResource, UiResourceMetrics } from "@masarx/api";
import {
  parseShipmentReportingConfig,
  resolveShipmentReporting,
  type ShipmentReporting,
} from "./dashboard-shipment-reporting";
import { resolveDashboardResourceReadState } from "./dashboard-utils";

type MetricsReader = (
  resource: string, filters?: Record<string, unknown>, columns?: string[] | null
) => Promise<UiResourceMetrics>;

/** Registry filter that compares the computed promise window end with the server clock. */
export const LATE_FILTER_KEY = "promised_window_end_at";
/** Customer change requests share the support case record; an open one awaits an operator review. */
export const OPEN_REQUESTS_RESOURCE = "customer_shipment_changes";
const OPEN_REQUEST_FILTER_KEY = "request_outcome";
const OPEN_REQUEST_OUTCOME = "pending_review";

export type SenderHealthCardKey = "active" | "exceptions" | "late" | "openRequests";

export type SenderHealth = {
  /** True when any shown count could not be read; shown counts are never replaced by zero. */
  partial: boolean;
  total: number | null;
  cards: Array<{ key: SenderHealthCardKey; value: number | null }>;
  statuses: ShipmentReporting["statuses"];
};

// The server ignores a filter key the registry does not declare, so a count is read only when it is declared.
function hasFilter(resource: UiReadResource, key: string) {
  return (resource.filters ?? []).filter((filter) => filter.key === key).length === 1;
}

async function countOf(readMetrics: MetricsReader, resource: UiReadResource, filters: Record<string, unknown>) {
  try {
    const result = await readMetrics(resource.key, filters, [resource.id_column ?? "id"]);
    return result?.resource === resource.key && Number.isSafeInteger(result.total) && result.total >= 0
      ? result.total : null;
  } catch {
    return null;
  }
}

/**
 * The signed-in user's shipment health for the Portal shipment list. Every count is a scoped server read, so a
 * sender sees only its own shipments and requests. Returns null when reporting is off for this app. A card the
 * caller cannot read is left out rather than shown as unavailable.
 */
export async function resolveSenderHealth(
  value: unknown,
  appKey: string,
  registry: UiReadRegistry | null,
  capabilities: Set<string>,
  readMetrics: MetricsReader,
): Promise<SenderHealth | null> {
  const config = parseShipmentReportingConfig(value);
  if (config && !config.app_keys.includes(appKey)) return null;
  const shipments = config ? resolveDashboardResourceReadState(config.resource, registry, capabilities) : null;
  const requests = config ? resolveDashboardResourceReadState(OPEN_REQUESTS_RESOURCE, registry, capabilities) : null;

  // A shipment is late once its promise window has ended while it is still open, that is, not in a reporting
  // status that closes it: every configured status that is not active, pending or an exception.
  const closedStatuses = config ? config.statuses.map((status) => status.key).filter((key) =>
    !config.active_status_keys.includes(key) && key !== config.pending_status_key
    && key !== config.exception_status_key) : [];
  const lateRead = config && shipments?.readAllowed && shipments.resource && closedStatuses.length > 0
    && hasFilter(shipments.resource, LATE_FILTER_KEY) && hasFilter(shipments.resource, config.status_filter)
    ? countOf(readMetrics, shipments.resource, { op: "and", rules: [
      { key: LATE_FILTER_KEY, op: "lt", value: "$now" },
      { key: config.status_filter, op: "ne", value: closedStatuses },
    ] })
    : Promise.resolve(null);
  const requestsRead = requests?.readAllowed && requests.resource
    ? (hasFilter(requests.resource, OPEN_REQUEST_FILTER_KEY)
      ? countOf(readMetrics, requests.resource, { [OPEN_REQUEST_FILTER_KEY]: OPEN_REQUEST_OUTCOME })
      : Promise.resolve(null))
    : undefined;

  const [reporting, late, openRequests] = await Promise.all([
    resolveShipmentReporting(value, appKey, registry, capabilities, readMetrics), lateRead, requestsRead,
  ]);
  if (!reporting) return null;

  const card = (key: string) => reporting.cards.find((entry) => entry.key === key)?.value ?? null;
  const cards: SenderHealth["cards"] = [
    { key: "active", value: card("active") },
    { key: "exceptions", value: card("exceptions") },
    { key: "late", value: late },
  ];
  if (openRequests !== undefined) cards.push({ key: "openRequests", value: openRequests });
  const total = card("total");
  return {
    partial: reporting.unavailable || total === null || cards.some((entry) => entry.value === null),
    total,
    cards,
    statuses: reporting.statuses,
  };
}
