import { activeItemId, hasGroups, splitMenu, type MenuItem } from "../../apps/portal/app/_frame/menu";
import { titleKey } from "../../apps/portal/app/_frame/titles";

const item = (id: string, href: string, extra: Partial<MenuItem> = {}): MenuItem => ({ id, href: `/portal${href}`, label: id, ...extra });
const sections = [
  { id: "home", label: "Home", items: [item("home", "")] },
  { id: "shipments", label: "Shipments", items: [
    item("shipments", "/resources/shipments", { capability: "shipments.read", resource: "shipments" }),
    item("labels", "/resources/labels", { capability: "labels.read" }),
    item("label-jobs", "/resources/label_jobs", { capability: "labels.read", menu_scopes: [] }),
  ] },
  { id: "operations", label: "Operations", items: [
    item("routes", "/operations/routes", { capability: "routes.read" }),
    item("pickups", "/operations/pickups/requests", { capability: "shipments.read", menu_scopes: ["tenant", "client", "platform"] }),
    item("transfers", "/resources/warehouse_transfers", { disabled_reason: "missing_capability" }),
  ] },
] as Parameters<typeof splitMenu>[0];
const viewer = (capabilities: string[], scopeType: string) => ({ capabilities: new Set(capabilities), scopeType, scopeId: "s", organizationId: "o" });
const ids = (list: { items: MenuItem[] }[]) => list.flatMap((section) => section.items.map((entry) => entry.id));

test("the menu lists only pages the person can open; search also gets the ones that are not in the menu", () => {
  const sender = splitMenu(sections, viewer(["shipments.read", "labels.read"], "sender"), "");
  expect(ids(sender.menu)).toEqual(["home", "shipments", "labels"]);
  expect(ids(sender.searchOnly)).toEqual(["label-jobs", "pickups"]);
  expect(hasGroups(sender.menu)).toBe(false);

  const staff = splitMenu(sections, viewer(["*"], "global"), "");
  expect(ids(staff.menu)).toEqual(["home", "shipments", "labels", "routes", "pickups"]);
  expect(hasGroups(staff.menu)).toBe(true);
});

test("once the registry says a page is closed to this scope, it leaves the menu", () => {
  const registry = { resources: [{ key: "shipments", read_scope_types: ["tenant"], scope_columns: { tenant: "organization_id" } }] };
  const { menu } = splitMenu(sections, { ...viewer(["shipments.read"], "sender"), registry: registry as never }, "");
  expect(ids(menu)).toEqual(["home"]);
});

test("addresses keep working when the Portal is mounted under a base path", () => {
  const { menu } = splitMenu(sections, viewer(["*"], "tenant"), "/portal");
  expect(menu[1]!.items[0]!.href).toBe("/resources/shipments");
  expect(activeItemId(menu, "/resources/shipments", "/portal")).toBe("shipments");
});

test.each([
  ["/", "home"],
  ["/resources/shipments/new", "shipments"],
  ["/operations/pickups/waves", "pickups"],
  ["/operations/routes/route_plans", "routes"],
  ["/resources/label_jobs", null],
  ["/help", null],
])("%s marks %s in the menu", (path, expected) => {
  expect(activeItemId(splitMenu(sections, viewer(["*"], "tenant"), "").menu, path, "")).toBe(expected);
});

test.each([
  ["/", true, "home"],
  ["/marketplace/contracts/123", true, "contract"],
  ["/marketplace/requests/new", true, "newRequest"],
  ["/resources/zones/", true, "records"],
  ["/nowhere", true, "notFound"],
  ["/resources/shipments", false, "signIn"],
  ["/help", false, "support"],
])("browser title of %s, signed in %s, is %s", (path, signedIn, expected) => {
  expect(titleKey(path, signedIn)).toBe(expected);
});
