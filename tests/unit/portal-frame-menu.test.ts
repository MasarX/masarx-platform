import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { activeItemId, hasGroups, splitMenu, type MenuItem } from "../../apps/portal/app/_frame/menu";
import { bestMatches, runnableActions } from "../../apps/portal/app/_frame/search-match";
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
  ["/resources/labels", "labels"],
  ["/imports/new", "shipments"],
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
  ["/releases", true, "releases"],
])("browser title of %s, signed in %s, is %s", (path, signedIn, expected) => {
  expect(titleKey(path, signedIn)).toBe(expected);
});

test("the Labels item opens the Portal's own Labels page, also where the menu setting names the record list", () => {
  const { menu } = splitMenu(sections, viewer(["*"], "tenant"), "");
  expect(menu[1]!.items.find((entry) => entry.id === "labels")!.href).toBe("/labels");
});

test("search needs every word, puts names that start with it first and forgives Arabic spelling", () => {
  const items = [{ label: "Change settings", note: "Settings" }, { label: "Setup", note: "Settings" }, { label: "Settlements" }, { label: "Routes" }];
  expect(bestMatches(items, "sett").map((item) => item.label)).toEqual(["Settlements", "Change settings", "Setup"]);
  expect(bestMatches(items, "change routes")).toEqual([]);
  expect(bestMatches([{ label: "الإعدادات" }], "الاعدادات")).toHaveLength(1);
});

test("search offers only actions that can be started from here, in the person's language", () => {
  const command = (key: string, extra: object) => ({ key, label: key, label_ar: null, capability: "x.write", route_targets: { portal: { path: `/do/${key}` } }, ...extra });
  const commands = [
    command("runs", { label_ar: "تشغيل" }),
    command("needs-rows", { selection: { mode: "single" } }),
    command("not-allowed", { capability: "y.write" }),
    command("nowhere", { route_targets: { console: { path: "/x" } } }),
    command("already-a-page", { route_targets: { portal: { path: "/tracking" } } }),
  ] as unknown as Parameters<typeof runnableActions>[0];
  const context = { capabilities: new Set(["x.write"]), registry: null, basePath: "", taken: new Set(["/tracking"]) };
  expect(runnableActions(commands, { ...context, locale: "en" }).map((action) => action.key)).toEqual(["runs"]);
  expect(runnableActions(commands, { ...context, locale: "ar" })).toEqual([{ key: "runs", label: "تشغيل", href: "/do/runs" }]);
  expect(runnableActions([commands[0]!, command("english-only", {}) as never], { ...context, locale: "ar" })).toHaveLength(1);
});

// The database test keeps this list equal to the stored menu; here each address has to be a page of the Portal, or a
// moved address the Portal forwards.
const menuTest = readFileSync(join(__dirname, "../../supabase/tests/pgtap/0zz_console_menu_reachability_v1.sql"), "utf8");
const stored = [...menuTest.slice(menuTest.indexOf("portal menu: start"), menuTest.indexOf("portal menu: end")).matchAll(/^ {2}\('([^']+)'/gm)]
  .map((match) => match[1]!);
const isPage = (folder: string, segments: string[]): boolean => {
  const [next, ...rest] = segments;
  if (next === undefined) return existsSync(join(folder, "page.tsx"));
  return readdirSync(folder, { withFileTypes: true })
    .some((entry) => entry.isDirectory() && (entry.name === next || entry.name.startsWith("[")) && isPage(join(folder, entry.name), rest));
};

test("every address in the stored Portal menu is a page", () => {
  expect(stored.length).toBeGreaterThan(40);
  const portal = join(__dirname, "../../apps/portal");
  const moved = readFileSync(join(portal, "next.config.js"), "utf8");
  const opens = (path: string) => isPage(join(portal, "app"), path.split("/").slice(1)) || moved.includes(`source: "${path}"`);
  expect(stored.map((href) => href.split("?")[0]!.slice("/portal".length)).filter((path) => !opens(path))).toEqual([]);
});
