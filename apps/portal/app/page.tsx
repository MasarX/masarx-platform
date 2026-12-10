import { redirect } from "next/navigation";
import { createUiServerClient } from "@masarx/api/server";
import { resolveAppLandingHref } from "@masarx/ui";
import type { AppViewContextWithConfig } from "../../shared/app-layout";
import { renderPortalDashboard } from "./_components/dashboard-page";
import { withPortalConfig } from "./app-context";

// Anonymous visitors never reach this render: the required-auth guard shows sign-in first.
// A signed-in role with a configured landing starts there; every other role keeps the dashboard, also at /overview.
export default withPortalConfig(async (context) => {
  const userType =
    (context as Partial<AppViewContextWithConfig>).me?.user?.user_type ?? null;
  const config = userType
    ? await createUiServerClient()
        .dashboardConfig()
        .catch(() => null)
    : null;
  const landingHref = resolveAppLandingHref(config, {
    appKey: context.appKey,
    appBasePath: context.appBasePath,
    userType,
  });
  if (landingHref) redirect(landingHref);
  return renderPortalDashboard(context);
});
