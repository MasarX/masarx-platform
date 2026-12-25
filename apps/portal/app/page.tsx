import { DashboardPage } from "./_components/dashboard-page";
import { withPortalConfig } from "./app-context";

export default withPortalConfig<{ searchParams?: Record<string, string | string[]> }>(({ appName, appBasePath, appKey, locale, messages }, { searchParams }) => (
    <DashboardPage
      appLabel={appName}
      appKey={appKey}
      appBasePath={appBasePath}
      testIdPrefix="portal-dashboard"
      locale={locale}
      messages={messages}
      searchParams={searchParams}
    />
));
