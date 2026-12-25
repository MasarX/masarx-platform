/** Set by proxy.ts: the page address without the base path, so the root layout can name the browser tab. */
export const PATH_HEADER = "x-portal-path";

/** The most exact address wins; `/*` is anything below it. */
const TITLES: Record<string, string> = {
  "/": "home",
  "/resources/*": "records",
  "/resources/shipments": "shipments",
  "/resources/shipments/new": "createShipment",
  "/resources/shipments/change": "changeDelivery",
  "/operations/shipment-amend-cancel": "changeDelivery",
  "/imports/new": "import",
  "/tracking": "track",
  "/labels": "labels",
  "/resources/labels": "labels",
  "/resources/label_jobs": "labels",
  "/labels/designer": "labelDesigner",
  "/help": "support",
  "/help/requests": "supportRequests",
  "/help/requests/new": "newSupportRequest",
  "/resources/cod_entries": "cash",
  "/money": "money",
  "/money/*": "money",
  "/money/payouts/*": "payout",
  "/money/invoices/*": "invoice",
  "/operations/routes": "routes",
  "/operations/routes/*": "routes",
  "/resources/routes": "routes",
  "/operations/exceptions": "exceptions",
  "/operations/exceptions/*": "exceptions",
  "/operations/pickups/*": "pickups",
  "/operations/customer-shipment-changes": "deliveryChanges",
  "/resources/warehouse_transfers": "transfers",
  "/resources/warehouse_transfers/new": "newTransfer",
  "/marketplace/requests": "requests",
  "/marketplace/requests/new": "newRequest",
  "/marketplace/requests/*": "request",
  "/marketplace/provider": "providerWork",
  "/marketplace/contracts": "contracts",
  "/marketplace/contracts/*": "contract",
  "/marketplace/settlements": "settlements",
  "/marketplace/work-packages": "workPackages",
  "/marketplace/private-pools": "privatePools",
  "/marketplace/network": "network",
  "/workflows/queue": "reviews",
  "/workflows/queue/*": "reviews",
  "/resources/manual_review_tasks": "reviews",
  "/workflows/runs": "runs",
  "/workflows/runs/*": "run",
  "/resources/workflow_runs": "runs",
  "/workflows/templates": "templates",
  "/workflows/templates/new": "newTemplate",
  "/workflows/templates/*": "template",
  "/workflows/bindings": "templates",
  "/workflows/overlaps": "templates",
  "/access": "access",
  "/access-policy": "access",
  "/access-policy/request": "access",
  "/settings/readiness": "setup",
  "/settings/request": "changeSettings",
  "/integrations/mappings": "mapping",
  "/integrations/mappings/new": "newConnection",
  "/observability/trace/*": "activity",
  "/commands": "actions",
};

const OPEN_TO_ALL = new Set(["/help"]);

export function titleKey(address: string, signedIn: boolean): string {
  const path = address.replace(/\/+$/, "") || "/";
  if (!signedIn && !OPEN_TO_ALL.has(path)) return "signIn";
  return TITLES[path] ?? TITLES[`${path.slice(0, path.lastIndexOf("/"))}/*`] ?? "notFound";
}
