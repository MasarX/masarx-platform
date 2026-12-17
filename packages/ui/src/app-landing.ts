import type {
  UiDashboardConfig,
  UiNavigation,
  UiNavigationItem,
} from "@masarx/api";
import { normalizeAppHref, stripBasePath } from "./navigation-paths";
import { resolveSafeAppBasePath, resolveSafeHref } from "./url-guard";

/** An in-app path: one leading slash, then path segments only; no scheme, host, query, `..` or `//`. */
const LANDING_PATH = /^\/[A-Za-z0-9_-][A-Za-z0-9_.\-/]*$/;

function isLandingPath(path: string) {
  return (
    LANDING_PATH.test(path) &&
    !path.includes("//") &&
    !path.split("/").includes("..")
  );
}

/**
 * Where a signed-in user starts in one app, from the scope-resolved `ui_dashboard_config.landing` rows: the first rule
 * for `appKey` whose `user_types` lists the user's role. Null keeps the app's dashboard, including for anonymous
 * users, unknown roles, absent or malformed configuration and any path that is not a plain in-app path. Roles are
 * matched from configuration only; this chooses a page, and every read on that page stays scoped on the server.
 */
export function resolveAppLandingHref(
  config: UiDashboardConfig | null | undefined,
  params: {
    appKey: string;
    appBasePath: string;
    userType: string | null | undefined;
  },
): string | null {
  const role = params.userType?.trim();
  if (!role) return null;
  const rules = config?.landing?.[params.appKey];
  if (!Array.isArray(rules)) return null;
  for (const rule of rules) {
    const userTypes: unknown = rule?.user_types;
    if (
      !Array.isArray(userTypes) ||
      !userTypes.some(
        (value) => typeof value === "string" && value.trim() === role,
      )
    ) {
      continue;
    }
    const path = typeof rule.path === "string" ? rule.path.trim() : "";
    return isLandingPath(path)
      ? resolveSafeHref(params.appBasePath, path)
      : null;
  }
  return null;
}

/**
 * Re-points every navigation item that opens the app's home (`/`, or the configured `/portal` style app href) at the
 * app's own dashboard route. Used only when the signed-in role lands elsewhere, so its Overview item opens the
 * dashboard instead of bouncing back to the landing page. The stored navigation is untouched, so a release without the
 * dashboard route keeps working on the same data.
 */
export function pointAppHomeNavigationAt(
  navigation: UiNavigation,
  params: { appBasePath: string; dashboardPath: string },
): UiNavigation {
  const base = resolveSafeAppBasePath(params.appBasePath);
  const dashboardHref = isLandingPath(params.dashboardPath)
    ? resolveSafeHref(params.appBasePath, params.dashboardPath)
    : null;
  if (base === null || !dashboardHref) return navigation;
  const opensHome = (href: string | null | undefined) => {
    if (!href) return false;
    const normalized = normalizeAppHref(href, base || undefined);
    return (
      Boolean(normalized) &&
      stripBasePath(normalized, base || undefined) === "/"
    );
  };
  const pointItems = (items: UiNavigationItem[]): UiNavigationItem[] =>
    items.map((item) => ({
      ...item,
      ...(opensHome(item.href) ? { href: dashboardHref } : {}),
      ...(Array.isArray(item.items) ? { items: pointItems(item.items) } : {}),
    }));
  return {
    ...navigation,
    sections: navigation.sections.map((section) => ({
      ...section,
      items: pointItems(section.items),
    })),
  };
}
