import { Button, createUiTranslator } from "@masarx/ui";
import { ResourcePage } from "../../_components/resource-page";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

export function ConsoleIntegrationPluginsPage({
  appKey,
  appBasePath,
  searchParams,
}: {
  appKey: "console";
  appBasePath: string;
  searchParams: PageProps["searchParams"];
}) {
  const t = createUiTranslator("ui");
  return (
    <ResourcePage
      appKey={appKey}
      resourceKey="integration_plugins"
      searchParams={searchParams}
      appBasePath={appBasePath}
      baseHref={`${appBasePath}/integrations/plugins`}
      testIdPrefix="console-integration-plugins"
      headerActionsCapability="integration_plugins.write"
      headerActions={
        <div className="flex items-center gap-2">
          <Button asChild size="sm" variant="ghost">
            <a href={`${appBasePath}/organizations/readiness`}>{t("onboardingReadiness.page.title")}</a>
          </Button>
          <Button asChild size="sm">
            <a href={`${appBasePath}/integrations/plugins/new`}>{t("integrationPlugins.actions.newPlugin")}</a>
          </Button>
          <Button asChild size="sm" variant="ghost">
            <a href={`${appBasePath}/resources/provider_health_latest`}>{t("integrationPlugins.actions.providerHealth")}</a>
          </Button>
          <Button asChild size="sm" variant="ghost">
            <a href={`${appBasePath}/resources/circuit_breaker_dashboard`}>{t("integrationPlugins.actions.circuitBreakers")}</a>
          </Button>
        </div>
      }
      renderDetailFooter={({ detailId, detailError }) => {
        if (!detailId || detailError) return null;
        return (
          <div className="pt-3">
            <a
              className="text-sm text-ui-ink underline underline-offset-4"
              href={`${appBasePath}/integrations/plugins/${encodeURIComponent(detailId)}`}
              data-testid="console-integration-plugins-open-detail"
            >
              {t("integrationPlugins.actions.openWorkspace")}
            </a>
          </div>
        );
      }}
    />
  );
}
