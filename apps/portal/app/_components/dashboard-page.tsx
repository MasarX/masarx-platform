import { Suspense } from "react";
import { LoadingState, DashboardPage as UiDashboardPage } from "@masarx/ui";
import type { AppContextWithConfig } from "../../../shared/app-layout";

type DashboardPageProps = Parameters<typeof UiDashboardPage>[0];
const DashboardPageInner = UiDashboardPage as unknown as (
  props: DashboardPageProps
) => React.JSX.Element;

export function DashboardPage(props: DashboardPageProps) {
  return (
    <Suspense
      fallback={
        <LoadingState variant="page" testId="portal-dashboard-loading" />
      }
    >
      <DashboardPageInner {...props} />
    </Suspense>
  );
}

/** The Portal dashboard, served at `/` for roles without a configured landing and at `/overview` for every role. */
export function renderPortalDashboard({ appName, appBasePath, appKey, locale, messages }: AppContextWithConfig) {
  return (
    <DashboardPage
      appLabel={appName}
      appKey={appKey}
      appBasePath={appBasePath}
      testIdPrefix="portal-dashboard"
      locale={locale}
      messages={messages}
    />
  );
}
