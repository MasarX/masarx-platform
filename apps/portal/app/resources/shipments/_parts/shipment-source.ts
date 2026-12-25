import type { UiSort } from "@masarx/api";
import { buildListFilters, readUrlState, type ListRule } from "../../../_kit/workbench-state";

/** The shipment groups every Portal screen counts and opens by. */
export const SHIPMENT_VIEWS = {
  waiting: [
    "created",
    "confirmed",
    "scheduled",
    "pending",
    "pickup_requested",
    "pickup_scheduled",
    "pending_dispatch",
    "ready_for_dispatch",
  ],
  moving: [
    "assigned",
    "picked_up",
    "dispatched",
    "in_warehouse",
    "in_transit",
    "at_hub",
    "out_for_delivery",
  ],
  trouble: [
    "delivery_failed",
    "failed",
    "pickup_failed",
    "delivery_attempted",
    "on_hold",
    "hold_at_branch",
    "return_to_origin",
  ],
  delivered: ["delivered"],
} as const satisfies Record<string, readonly string[]>;

export type ShipmentView = keyof typeof SHIPMENT_VIEWS;
export const SHIPMENT_VIEW_KEYS = Object.keys(SHIPMENT_VIEWS) as ShipmentView[];

const CLOSED = new Set([
  "delivered",
  "cancelled",
  "returned",
  "returned_to_sender",
  "return_to_origin",
  "lost",
]);

export const shipmentList = {
  resource: "shipment_directory",
  searchKeys: ["tracking_number", "client_reference_number", "recipient_label"],
  sort: { key: "created_at", direction: "desc" } as UiSort,
  pageSize: 50,
};

export const viewFilters = (view: ShipmentView): Record<string, string[]> => ({
  status: [...SHIPMENT_VIEWS[view]],
});

/** The last day it was promised for has passed and it is still open. `today` is YYYY-MM-DD. */
export function isLate(row: Record<string, unknown>, today: string): boolean {
  const due = String(row.promised_delivery_date ?? "").slice(0, 10);
  return !CLOSED.has(String(row.status ?? "")) && due !== "" && due < today;
}

/** The same test as a read, for counting and listing late shipments. */
export const lateRules = (today: string): ListRule[] => [
  { type: "rule", key: "promised_delivery_date", op: "lt", value: today },
  {
    type: "rule",
    key: "status",
    op: "eq",
    value: Object.values(SHIPMENT_VIEWS)
      .flat()
      .filter((status) => !CLOSED.has(status)),
  },
];

const DETAIL_KEYS = ["id", "detail_open", "detail_layout"];

/** The list address without the open shipment: "back" lands on the same view, filters, sort and page. */
export function listSearch(search: string, page?: number): string {
  const params = new URLSearchParams(search);
  DETAIL_KEYS.forEach((key) => params.delete(key));
  if (page && page > 1) params.set("page", String(page));
  else if (page) params.delete("page");
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** One shipment opened from the list keeps the list's address, so next, previous and back follow it. */
export function detailSearch(
  search: string,
  id: string,
  page?: number,
): string {
  const rest = listSearch(search, page).slice(1);
  return `?id=${encodeURIComponent(id)}${rest ? `&${rest}` : ""}`;
}

/** The exact read the list makes for an address, so both share one cached answer. */
export function listRead(search: string, today: string) {
  const state = readUrlState(search);
  const view = SHIPMENT_VIEW_KEYS.find((key) => key === state.view);
  return {
    page: state.page,
    sort: state.sort ?? shipmentList.sort,
    filters: buildListFilters({
      view: view ? viewFilters(view) : undefined,
      picked: state.filters,
      q: state.q,
      searchKeys: shipmentList.searchKeys,
      extra: state.view === "late" ? lateRules(today) : [],
    }),
  };
}

/** Created, picked up, on the way, delivered. Null when the shipment has left that path (cancelled, lost) or is unknown. */
export function progressStep(status: unknown): number | null {
  const key = String(status ?? "").toLowerCase();
  if (key === "delivered") return 3;
  if (
    (SHIPMENT_VIEWS.waiting as readonly string[]).includes(key) ||
    key === "pickup_failed"
  )
    return 0;
  if (["picked_up", "dispatched", "in_warehouse"].includes(key)) return 1;
  if (
    (SHIPMENT_VIEWS.moving as readonly string[]).includes(key) ||
    (SHIPMENT_VIEWS.trouble as readonly string[]).includes(key)
  )
    return 2;
  return null;
}
