import type {
  UiDashboardConfig,
  UiNavigation,
  UiNavigationItem,
} from "@masarx/api";
import { normalizeAppHref, stripBasePath } from "./navigation-paths";
import { resolveSafeAppBasePath, resolveSafeHref } from "./url-guard";

/** An in-app path: one leading slash, then path segments only; no scheme, host, query, `..` or `//`. */
const LANDING_PATH = /^\/[A-Za-z0-9_-][A-Za-z0-9_.\-/]*$/;

/**
 * First path segments that are never a landing page: sign-in sends a signed-in user home again (a redirect loop), auth
 * routes run session flows such as sign-out, and API routes are not pages.
 */
const NON_LANDING_SEGMENTS = new Set(["signin", "auth", "api"]);

function isLandingPath(path: string) {
  return (
    LANDING_PATH.test(path) &&
    !path.includes("//") &&
    !path.split("/").some((segment) => segment === "." || segment === "..")
  );
}

/** The app-relative route a path opens, lower-cased without trailing slashes, with any base path or legacy app prefix removed. */
function appRouteKey(path: string, appBasePath: string) {
  const base = resolveSafeAppBasePath(appBasePath) || undefined;
  const route = stripBasePath(normalizeAppHref(path, base) || path, base);
  return `/${route.split("/").filter(Boolean).join("/").toLowerCase()}`;
}

/** A landing that would send the user home again or out of the app's pages keeps the dashboard instead. */
function isReservedLanding(
  path: string,
  appBasePath: string,
  dashboardPath: string | undefined,
) {
  const route = appRouteKey(path, appBasePath);
  const firstSegment = route.split("/")[1] ?? "";
  if (route === "/" || NON_LANDING_SEGMENTS.has(firstSegment)) return true;
  return Boolean(
    dashboardPath && route === appRouteKey(dashboardPath, appBasePath),
  );
}

/**
 * Where a signed-in user starts in one app, from the scope-resolved `ui_dashboard_config.landing` rows: the first rule
 * for `appKey` whose `user_types` lists the user's role. Null keeps the app's dashboard, including for anonymous
 * users, unknown roles, absent or malformed configuration, any path that is not a plain in-app path, and any path
 * that opens the home or dashboard again, sign-in, an auth flow or an API route (checked case-insensitively, without
 * trailing slashes or the base path). Roles are matched from configuration only; this chooses a page, and every read
 * on that page stays scoped on the server.
 */
export function resolveAppLandingHref(
  config: UiDashboardConfig | null | undefined,
  params: {
    appKey: string;
    appBasePath: string;
    userType: string | null | undefined;
    /** The app's own dashboard route, which is never a landing either. */
    dashboardPath?: string;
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
    return isLandingPath(path) &&
      !isReservedLanding(path, params.appBasePath, params.dashboardPath)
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
