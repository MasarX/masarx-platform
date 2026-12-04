import { Button, PageHeader, Section, createUiTranslator } from "@masarx/ui";

type PageProps = {
  searchParams: Record<string, string | string[] | undefined>;
};

const STUDIO_QUERY_KEYS = [
  "artifact",
  "resource",
  "webhook_source_id",
  "operation_template_id",
  "api_route_id",
  "plugin_id",
  "workflow_template_id",
];

const firstValue = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;

function buildStudioHref(
  appBasePath: string,
  searchParams: PageProps["searchParams"],
) {
  const params = new URLSearchParams();

  for (const key of STUDIO_QUERY_KEYS) {
    const value = firstValue(searchParams[key]);
    if (value) {
      params.set(key, value);
    }
  }

  const query = params.toString();
  return query
    ? `${appBasePath}/integrations/mappings/new?${query}`
    : `${appBasePath}/integrations/mappings/new`;
}

export function PortalMappingsPage({
  appBasePath,
  searchParams,
}: {
  appBasePath: string;
  searchParams: PageProps["searchParams"];
}) {
  const studioHref = buildStudioHref(appBasePath, searchParams);
  const reportIndexHref = `${appBasePath}/resources/mapping_operation_reports`;
  const t = createUiTranslator("ui");

  return (
    <div className="space-y-6" data-testid="portal-mappings-ready">
      <PageHeader
        title={t("mappingStudio.page.title")}
        description={t("mappingStudio.portalEntry.description")}
      />

      <div className="grid gap-4 lg:grid-cols-2">
        <Section
          title={t("mappingStudio.portalEntry.start.title")}
          description={t("mappingStudio.portalEntry.start.description")}
        >
          <div className="space-y-3">
            <p className="text-sm text-ui-muted">
              {t("mappingStudio.portalEntry.start.body")}
            </p>
            <Button asChild size="sm" variant="ghost">
              <a href={`${appBasePath}/onboarding/readiness`}>{t("onboardingReadiness.page.title")}</a>
            </Button>
            <Button asChild size="sm">
              <a href={studioHref}>{t("mappingStudio.portalEntry.start.action")}</a>
            </Button>
          </div>
        </Section>

        <Section
          title={t("mappingStudio.portalEntry.reports.title")}
          description={t("mappingStudio.portalEntry.reports.description")}
        >
          <div className="space-y-3">
            <p className="text-sm text-ui-muted">
              {t("mappingStudio.portalEntry.reports.body")}
            </p>
            <Button asChild size="sm" variant="ghost">
              <a href={reportIndexHref}>{t("mappingStudio.portalEntry.reports.action")}</a>
            </Button>
          </div>
        </Section>
      </div>
    </div>
  );
}
