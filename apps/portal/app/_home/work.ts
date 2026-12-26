import type { ListRule } from "../_kit/workbench-state";
import { lateRules } from "../resources/shipments/_parts/shipment-source";

/** Work that waits for a person. The count and the list it opens use the same filter. */
export type Work = {
  key: string;
  resource: string;
  capability: string;
  filters?: Record<string, string[]>;
  /** Conditions a filter value cannot say, such as "before today". */
  rules?: (today: string) => ListRule[];
  path: string;
  /** True: only for people who see the whole organization. False: only for senders and clients. */
  staff?: boolean;
};

export const WORK: Work[] = [
  {
    key: "late",
    resource: "shipment_directory",
    capability: "shipments.read",
    rules: lateRules,
    path: "/resources/shipments?view=late",
  },
  {
    key: "requests",
    resource: "customer_shipment_changes",
    capability: "shipments.read",
    filters: { request_source: ["public_tracking"], status: ["open"] },
    path: "/help",
    staff: false,
  },
  {
    key: "unassigned",
    resource: "unassigned_exceptions",
    capability: "tasks.read",
    path: "/operations/exceptions/unassigned_exceptions",
    staff: true,
  },
  {
    key: "mine",
    resource: "dispatch_exception_review_mine",
    capability: "tasks.read",
    path: "/operations/exceptions/dispatch_exception_review_mine",
    staff: true,
  },
  {
    key: "review",
    resource: "dispatch_exception_review",
    capability: "tasks.read",
    path: "/operations/exceptions/dispatch_exception_review",
    staff: true,
  },
  {
    key: "deadline",
    resource: "sla_deadline_alerts",
    capability: "tasks.read",
    path: "/operations/exceptions/sla_deadline_alerts",
    staff: true,
  },
  {
    key: "missort",
    resource: "mis_sort_exceptions",
    capability: "baskets.read",
    path: "/operations/exceptions/mis_sort_exceptions",
    staff: true,
  },
  {
    key: "wrongZone",
    resource: "wrong_zone_exceptions",
    capability: "baskets.read",
    path: "/operations/exceptions/wrong_zone_exceptions",
    staff: true,
  },
  {
    key: "changes",
    resource: "customer_shipment_changes",
    capability: "shipments.read",
    filters: { status: ["open"] },
    path: "/operations/customer-shipment-changes",
    staff: true,
  },
  {
    key: "approvals",
    resource: "manual_review_tasks",
    capability: "manual_review.read",
    filters: { status: ["pending", "assigned"] },
    path: "/workflows/queue",
  },
  {
    key: "routes",
    resource: "routes",
    capability: "routes.read",
    filters: { status: ["planned"] },
    path: "/operations/routes",
    staff: true,
  },
  {
    key: "cash",
    resource: "cod_entries",
    capability: "cod.read",
    filters: { needs_reconciliation: ["true"] },
    path: "/resources/cod_entries",
    staff: true,
  },
  {
    key: "settlements",
    resource: "settlement_batches",
    capability: "settlements.read",
    filters: { status: ["open", "approved"] },
    path: "/resources/settlement_batches",
    staff: true,
  },
  {
    key: "offers",
    resource: "marketplace_offers",
    capability: "marketplace_offers.read",
    filters: { status: ["submitted"] },
    path: "/marketplace/requests",
    staff: true,
  },
  {
    key: "contracts",
    resource: "marketplace_contracts",
    capability: "marketplace_contracts.read",
    filters: { status: ["pending_acceptance"] },
    path: "/marketplace/contracts",
    staff: true,
  },
  {
    key: "packages",
    resource: "marketplace_work_packages",
    capability: "marketplace_work_packages.read",
    filters: { status: ["executing"] },
    path: "/marketplace/work-packages",
    staff: true,
  },
];

export const isStaff = (scopeType: string | null) =>
  scopeType !== "sender" && scopeType !== "client";

export function workFor(
  scopeType: string | null,
  can: (capability: string) => boolean,
): Work[] {
  return WORK.filter(
    (work) => can(work.capability) && (work.staff === undefined || work.staff === isStaff(scopeType)),
  );
}

/** One value goes as text, several as a list: what ui_resource_metrics_v1 expects. */
export function countFilters(
  work: Work,
  today: string,
): Record<string, unknown> {
  if (work.rules) return { type: "group", op: "and", rules: work.rules(today) };
  return Object.fromEntries(
    Object.entries(work.filters ?? {}).map(([key, values]) => [
      key,
      values.length === 1 ? values[0]! : values,
    ]),
  );
}

/** Opens the list on the rows that were counted, using the list address every Portal list reads. */
export function workPath(work: Work): string {
  if (work.key === "cash") return `${work.path}?view=check`;
  if (work.rules || work.key === "offers" || work.key === "requests")
    return work.path;
  const query = Object.entries(work.filters ?? {})
    .map(
      ([key, values]) => `f.${key}=${values.map(encodeURIComponent).join(",")}`,
    )
    .join("&");
  return query ? `${work.path}?${query}` : work.path;
}

export type DayPart = "morning" | "afternoon" | "evening";

export function dayPart(now: Date, timeZone: string): DayPart {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      hourCycle: "h23",
      timeZone,
    }).format(now),
  );
  return hour >= 4 && hour < 12
    ? "morning"
    : hour >= 12 && hour < 17
      ? "afternoon"
      : "evening";
}
