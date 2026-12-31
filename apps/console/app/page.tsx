import { DashboardPage } from "./_components/dashboard-page";
import { OnboardingBanner } from "./_components/onboarding-banner";
import { CONSOLE_ONBOARDING_STEPS } from "./_components/onboarding-steps";
import { withConsoleConfig } from "./app-context";

export default withConsoleConfig<{ searchParams?: Record<string, string | string[]> }>(({ appName, appBasePath, appKey, locale, messages }, { searchParams }) => (
  <DashboardPage
    appLabel={appName}
    appKey={appKey}
    appBasePath={appBasePath}
    testIdPrefix="console-dashboard"
    locale={locale}
    messages={messages}
    searchParams={searchParams}
    onboarding={{
      steps: CONSOLE_ONBOARDING_STEPS,
      render: (steps, scope) => (
        <OnboardingBanner appBasePath={appBasePath} steps={steps} userId={scope.userId} organizationId={scope.organizationId} />
      ),
    }}
  />
));
