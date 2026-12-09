import { DashboardPage } from "./_components/dashboard-page";
import { OnboardingBanner } from "./_components/onboarding-banner";
import { CONSOLE_ONBOARDING_STEPS } from "./_components/onboarding-steps";
import { withConsoleConfig } from "./app-context";

export default withConsoleConfig(({ appName, appBasePath, appKey, locale, messages }) => (
  <DashboardPage
    appLabel={appName}
    appKey={appKey}
    appBasePath={appBasePath}
    testIdPrefix="console-dashboard"
    locale={locale}
    messages={messages}
    onboarding={{
      steps: CONSOLE_ONBOARDING_STEPS,
      render: (steps) => (
        <OnboardingBanner appBasePath={appBasePath} steps={steps} />
      ),
    }}
  />
));
