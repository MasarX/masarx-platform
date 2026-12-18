import { redirect } from "next/navigation";
import type { AppViewContextWithConfig } from "../../shared/app-layout";
import { renderPortalDashboard } from "./_components/dashboard-page";
import { withPortalConfig } from "./app-context";

// Anonymous visitors never reach this render: the required-auth guard shows sign-in first.
// A signed-in role with a configured landing starts there; every other role keeps the dashboard, also at /overview.
export default withPortalConfig((context) => {
  const landingHref = (context as Partial<AppViewContextWithConfig>).landingHref;
  if (landingHref) redirect(landingHref);
  return renderPortalDashboard(context);
});
