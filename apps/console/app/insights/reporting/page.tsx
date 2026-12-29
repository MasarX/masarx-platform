import { redirect } from "next/navigation";
import { resolveSafeHref } from "../../../../../packages/ui/src/url-guard";
import { withConsoleConfig } from "../../app-context";

// The database menu is shared with Console V2, which owns /insights/reporting.
// Keep the legacy Console entry point on its existing reporting surface.
export default withConsoleConfig(({ appBasePath }) => {
  const href = resolveSafeHref(appBasePath, "/reporting");
  if (!href) throw new Error("console_reporting_redirect_unavailable");
  redirect(href);
});
