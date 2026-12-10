import type { UiDashboardConfig } from "@masarx/api";
import { resolveSafeHref } from "./url-guard";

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
