import { hasCapability } from "../../../../../packages/ui/src/capabilities";
import type { AppViewContextWithConfig } from "../../../../shared/app-layout";
import type { ScreenOptions } from "./resource-screen";

/** Lists that make up one subject, with the permission each needs. The server checks it again on every read. */
const ROUTES = { routes: "routes.read", route_plans: "route_plans.read", route_stops: "routes.read" };
const ROUTES_MORE = {
  zones: "zones.read", zone_districts: "zones.read", return_to_branch_shipments: "shipments.read", user_devices: "user_devices.read",
};
const TRANSFERS_MORE = {
  warehouse_transfer_items: "warehouse_transfers.read", handling_units: "handling_units.read", scan_events: "scan_events.read",
  baskets: "baskets.read", basket_items: "baskets.read", basket_transitions: "baskets.read",
};
const EXCEPTIONS = {
  dispatch_exception_review: "tasks.read", unassigned_exceptions: "tasks.read", dispatch_exception_review_mine: "tasks.read",
  sla_deadline_alerts: "tasks.read", mis_sort_exceptions: "baskets.read", wrong_zone_exceptions: "baskets.read",
};

function reader(context: AppViewContextWithConfig) {
  const capabilities = new Set(context.me?.capabilities ?? []);
  const base = context.safeBasePath ?? "";
  const word = (key: string) => context.t(`portal.operations.${key}`);
  return {
    can: (capability: string) => hasCapability(capabilities, capability),
    keys: (lists: Record<string, string>) => Object.keys(lists).filter((key) => hasCapability(capabilities, lists[key])),
    base,
    word,
    links: (lists: Record<string, string>) =>
      Object.keys(lists)
        .filter((key) => hasCapability(capabilities, lists[key]))
        .map((key) => ({ href: `${base}/resources/${key}`, label: word(`resources.${key}`) })),
  };
}

/** The list an older link asks for with `lane`, or the first one this person may open. */
export function firstExceptionList(context: AppViewContextWithConfig, lane?: string | string[]) {
  const lists = reader(context).keys(EXCEPTIONS);
  return lists.find((key) => key === [lane].flat()[0]) ?? lists[0] ?? "dispatch_exception_review";
}

export function exceptionOptions(context: AppViewContextWithConfig, key: string, path: string): ScreenOptions {
  const { keys, base, word } = reader(context);
  const lists = keys(EXCEPTIONS);
  return {
    path,
    title: key in EXCEPTIONS ? word("exceptions.title") : undefined,
    tabsLabel: word("exceptions.kinds"),
    tabs: key in EXCEPTIONS
      ? lists.map((list) => ({ href: `${base}/operations/exceptions/${list}`, label: word(`resources.${list}`), active: list === key, countOf: list }))
      : undefined,
    empty: key in EXCEPTIONS ? word("exceptions.none") : undefined,
    noImport: key in EXCEPTIONS,
  };
}

/** Tabs, related lists and the main action for the lists that belong to a subject; any other list stands alone. */
export function listOptions(context: AppViewContextWithConfig, key: string, path = `/resources/${key}`): ScreenOptions {
  const { can, keys, base, word, links } = reader(context);
  if (key in EXCEPTIONS) return exceptionOptions(context, key, path);
  if (key in ROUTES) {
    return {
      path,
      title: word("routes.title"),
      tabsLabel: word("routes.kinds"),
      tabs: keys(ROUTES).map((list) => ({ href: `${base}/operations/routes${list === "routes" ? "" : `/${list}`}`, label: word(`resources.${list}`), active: list === key })),
      more: links(ROUTES_MORE),
      extra: can("settings.request") ? [{ href: "/settings/request?category=route_planning_policy", label: word("routes.rules") }] : [],
      empty: key === "routes" ? word("routes.none") : undefined,
    };
  }
  if (key === "warehouse_transfers") {
    const create = can("warehouse_transfers.write") && Boolean(context.me?.org?.id);
    return {
      path,
      title: context.t("portal.transfers.title"),
      more: links(TRANSFERS_MORE),
      main: create
        ? { href: `${base}/resources/warehouse_transfers/new?return_to=${encodeURIComponent(`${base}/resources/warehouse_transfers`)}`, label: context.t("portal.transfers.new"), testId: "portal-resource-create-action" }
        : undefined,
      empty: context.t("portal.transfers.none"),
    };
  }
  return { path };
}
