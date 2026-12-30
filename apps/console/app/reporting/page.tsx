import { redirect } from "next/navigation";
import { resolveSafeHref } from "../../../../packages/ui/src/url-guard";
import { withConsoleConfig } from "../app-context";

// Preserve the historical entry point without a second reporting implementation.
export default withConsoleConfig(({ appBasePath }) => {
  const href = resolveSafeHref(appBasePath, "/#shipment-reporting");
  if (!href) throw new Error("console_reporting_redirect_unavailable");
  redirect(href);
});
