import type { UiNavigationItem, UiNavigationSection, UiReadRegistry } from "@masarx/api";
import { hasCapability, isResourceReadScopeAllowed } from "../../../../packages/ui/src/capabilities";
import { normalizePath } from "../../../../packages/ui/src/navigation-paths";
import { normalizeNavigationSections } from "../../../../packages/ui/src/navigation-utils";

/** `icon` and `menu_scopes` come from the ui_navigation setting; see migration 20261225030000. */
export type MenuItem = UiNavigationItem & { icon?: string | null; menu_scopes?: string[] | null };
export type MenuSection = Omit<UiNavigationSection, "items"> & { items: MenuItem[] };

export type MenuViewer = {
  capabilities: Set<string>;
  scopeType: string | null;
  scopeId: string | null;
  organizationId: string | null;
  /** Undefined until it has loaded; the server's own answer on each item already applies before that. */
  registry?: UiReadRegistry;
};

/** Menu settings may still name the plain record list of a subject that has a page of its own. */
const OWN_PAGE: Record<string, string> = { "/resources/labels": "/labels" };
/** Pages that belong to a menu item with another address. */
const BELONGS_TO: Record<string, string> = { ...OWN_PAGE, "/imports/new": "/resources/shipments" };

const flatten = (items: MenuItem[]): MenuItem[] =>
  items.flatMap((item) => [item, ...flatten((item.items as MenuItem[] | null | undefined) ?? [])]);

function canOpen(item: MenuItem, viewer: MenuViewer) {
  if (!item.href || item.disabled_reason) return false;
  if (!hasCapability(viewer.capabilities, item.capability)) return false;
  if (!item.resource || !viewer.registry) return true;
  const resource = viewer.registry.resources?.find((entry) => entry.key === item.resource);
  return isResourceReadScopeAllowed(resource, viewer.scopeType, viewer.scopeId, viewer.organizationId);
}

function inMenu(item: MenuItem, scopeType: string | null) {
  if (!Array.isArray(item.menu_scopes)) return true;
  const scope = scopeType === "global" ? "platform" : scopeType;
  return scope !== null && item.menu_scopes.includes(scope);
}

/** Pages this person can open: the menu itself, and the rest, which only search lists. */
export function splitMenu(sections: UiNavigationSection[], viewer: MenuViewer, basePath: string) {
  const menu: MenuSection[] = [];
  const searchOnly: MenuSection[] = [];
  for (const section of normalizeNavigationSections(sections, basePath) as MenuSection[]) {
    const open = flatten(section.items)
      .filter((item) => canOpen(item, viewer))
      .map((item) => ({ ...item, href: OWN_PAGE[item.href ?? ""] ?? item.href }));
    const shown = open.filter((item) => inMenu(item, viewer.scopeType));
    const rest = open.filter((item) => !shown.includes(item));
    if (shown.length) menu.push({ ...section, items: shown });
    if (rest.length) searchOnly.push({ ...section, id: `${section.id}-more`, items: rest });
  }
  return { menu, searchOnly };
}

/** A short menu reads better as one list; group names help once two groups have several pages. */
export const hasGroups = (menu: MenuSection[]) => menu.filter((section) => section.items.length > 1).length > 1;

/** The item a page belongs to: the item itself, a page above it, or a sibling page such as Pickup waves under Pickups. */
export function activeItemId(menu: MenuSection[], pathname: string, basePath: string): string | null {
  const address = normalizePath(pathname, basePath);
  const path = (BELONGS_TO[address] ?? address).split("/").filter(Boolean);
  let best: { id: string; score: number } | null = null;
  for (const item of menu.flatMap((section) => section.items)) {
    const target = normalizePath(item.href ?? "", basePath).split("/").filter(Boolean);
    if (!target.length) {
      if (!path.length) return item.id;
      continue;
    }
    const mismatch = target.findIndex((segment, index) => segment !== path[index]);
    const shared = mismatch === -1 ? target.length : mismatch;
    if (mismatch !== -1 && shared < 2) continue;
    // Being above the page beats sharing a folder with it.
    const score = shared * 2 + (mismatch === -1 ? 1 : 0);
    if (!best || score > best.score) best = { id: item.id, score };
  }
  return best?.id ?? null;
}
