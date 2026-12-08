import "server-only";
import { createUiServerClient } from "@masarx/api/server";
import { ContextNotice } from "./context-notice";
import { EmptyState } from "./empty-state";
import { PageContainer } from "./page-container";
import { PageHeader } from "./page-header";
import { ResourcePage } from "./resource-page";
import { Section } from "./section";
import { ShipmentResourcePage } from "./shipment-resource-page";
import { createUiTranslator } from "./i18n";
import { resolveTrackingConfig, resolveTrackingOperatorHandoff } from "./tracking-config";
import { loadTrackingOneMatch } from "./tracking-one-match";
import { TrackingSearchForm } from "./tracking-search-form";
import { formatUiError } from "./utils";
import { resolveSafeAppBasePath, resolveSafeHref } from "./url-guard";

type SearchParams = Record<string, string | string[] | undefined>;

type TrackingPageProps = {
  searchParams: SearchParams;
  appKey: "console" | "portal";
  appBasePath: string;
  testIdPrefix?: string;
  locale?: string;
};

function firstValue(value: string | string[] | undefined) {
  if (Array.isArray(value)) return value[0];
  return value;
}

/**
 * Tracking page for portal shipment lookups.
 */
export async function TrackingPage({
  searchParams,
  appKey,
  appBasePath,
  testIdPrefix,
  locale,
}: TrackingPageProps) {
  const t = createUiTranslator("ui.tracking", { locale });
  const tShipmentSearch = createUiTranslator("ui.shipmentResource.search", { locale });
  const ui = createUiServerClient();
  let trackingConfig = null;
  let configError: string | null = null;

  try {
    trackingConfig = await ui.publicTrackingConfig();
  } catch (error) {
    configError = formatUiError(error, t("errors.loadConfig"));
  }

  const { config, error } = resolveTrackingConfig(trackingConfig, locale);
  const configErrorMessage = configError ?? error;
  const errorTestId = testIdPrefix ? `${testIdPrefix}-error` : undefined;
  if (!config || configErrorMessage) {
    return (
      <PageContainer className="space-y-6">
        <PageHeader title={t("title")} description={t("description")} />
        <ContextNotice
          testId={errorTestId}
          title={t("errors.title")}
          action={t("errors.action")}
          detail={configErrorMessage}
        />
      </PageContainer>
    );
  }

  const unifiedShipmentsLookup = config.resourceKey === "shipments";
  const lookupParamKey = unifiedShipmentsLookup ? "tracking" : config.paramKey;
  const lookupFilterKey = unifiedShipmentsLookup ? "identifier" : config.filterKey;
  const rawTrackingNumber =
    firstValue(searchParams[lookupParamKey]) ??
    firstValue(searchParams[config.paramKey]) ??
    firstValue(searchParams[config.filterKey]) ??
    (unifiedShipmentsLookup ? firstValue(searchParams.identifier) : undefined);
  const trackingNumber = rawTrackingNumber?.trim() ?? "";
  let operatorHandoff = null;
  if (appKey === "portal" && trackingNumber && unifiedShipmentsLookup) {
    try {
      const me = await ui.me();
      if (me?.user?.id) {
        const scoped = await ui.trackingRegistry();
        if (scoped.resource_key === "shipments") operatorHandoff = resolveTrackingOperatorHandoff(scoped.operator_handoff);
      }
    } catch { /* Public lookup remains available without an authenticated handoff. */ }
  }
  const resourceSearchParams: SearchParams = { ...searchParams };

  if (lookupParamKey !== lookupFilterKey) {
    delete resourceSearchParams[lookupParamKey];
  }
  if (config.paramKey !== lookupFilterKey) {
    delete resourceSearchParams[config.paramKey];
  }
  if (config.filterKey !== lookupFilterKey) {
    delete resourceSearchParams[config.filterKey];
  }
  if (trackingNumber) {
    resourceSearchParams[lookupFilterKey] = trackingNumber;
  } else {
    delete resourceSearchParams[lookupFilterKey];
  }
  // One match the sender may see gets the result card instead of the operator table; zero or many keep the table.
  const oneMatch =
    appKey === "portal" && trackingNumber && unifiedShipmentsLookup
      ? await loadTrackingOneMatch({
          ui,
          identifier: trackingNumber,
          appBasePath,
          locale,
          testIdPrefix: testIdPrefix ? `${testIdPrefix}-one-match` : "tracking-one-match",
        })
      : null;
  const readyTestId = testIdPrefix ? `${testIdPrefix}-ready` : undefined;
  const emptyTestId = testIdPrefix ? `${testIdPrefix}-empty` : undefined;
  const safeBasePath = resolveSafeAppBasePath(appBasePath);
  const actionHref =
    safeBasePath !== null
      ? resolveSafeHref(safeBasePath, "/tracking") ?? "/tracking"
      : "/tracking";

  return (
    <div className="space-y-6" data-testid={readyTestId}>
      <PageContainer className="space-y-4">
        <PageHeader
          title={config.title}
          description={
            unifiedShipmentsLookup ? tShipmentSearch("description") : config.description
          }
        />
        <div className="space-y-3">
          <TrackingSearchForm
            actionHref={actionHref}
            defaultValue={trackingNumber || undefined}
            paramKey={lookupParamKey}
            label={unifiedShipmentsLookup ? tShipmentSearch("identifier") : config.form.label}
            placeholder={
              unifiedShipmentsLookup ? tShipmentSearch("placeholder") : config.form.placeholder
            }
            searchLabel={config.form.searchLabel}
            clearLabel={config.form.clearLabel}
            emptySearchMessage={
              unifiedShipmentsLookup ? tShipmentSearch("empty") : undefined
            }
            resourceKey={config.resourceKey}
            filterKey={lookupFilterKey}
            testIdPrefix={testIdPrefix}
          />
          {trackingNumber ? (
            <p role="status" className="text-xs text-ui-muted"
              data-testid={testIdPrefix ? `${testIdPrefix}-query-readback` : undefined}>
              {t("queryReadback", { trackingNumber })}
            </p>
          ) : null}
        </div>
      </PageContainer>
      {trackingNumber ? (
        oneMatch ? (
          <PageContainer>
            <div className="max-w-[65rem]">{oneMatch}</div>
          </PageContainer>
        ) : unifiedShipmentsLookup ? (
          <ShipmentResourcePage
            appKey={appKey}
            appBasePath={appBasePath}
            searchParams={resourceSearchParams}
            operatorHandoff={operatorHandoff}
            testIdPrefix={testIdPrefix ? `${testIdPrefix}-results` : "tracking-results"}
            hideSearchCard
          />
        ) : (
          <ResourcePage
            appKey={appKey}
            resourceKey={config.resourceKey}
            searchParams={resourceSearchParams}
            appBasePath={appBasePath}
            description={config.resultsDescription}
            testIdPrefix={testIdPrefix ? `${testIdPrefix}-results` : undefined}
          />
        )
      ) : (
        <PageContainer data-testid={emptyTestId}>
          <Section
            title={t("sections.resultsTitle")}
            description={t("sections.resultsDescription")}
            collapsible
            collapseKey="tracking.results"
          >
            <EmptyState variant="inline" title={config.empty} />
          </Section>
        </PageContainer>
      )}
    </div>
  );
}
