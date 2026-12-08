import "server-only";

import type { ReactNode } from "react";
import { createUiServerClient } from "@masarx/api/server";
import type {
  UiMe,
  UiReadRegistry,
  UiReadResource,
  UiResourceList,
  UiShipmentPodAsset,
  UiShipmentTimeline,
} from "@masarx/api";
import { getPublicConfig } from "@masarx/config";
import { Badge, type BadgeTone } from "./badge";
import { Button } from "./button";
import {
  canCreateResource,
  hasCapability,
  isResourceReadScopeAllowed,
  resolveCapabilitySet,
  settleCapabilityRead,
} from "./capabilities";
import { ContextNotice } from "./context-notice";
import { resolveDisplayIdentifier } from "./display-identifiers";
import { EmptyState } from "./empty-state";
import { focusRingClasses } from "./form-classes";
import { createUiTranslator, resolveRowDisplayText } from "./i18n";
import { Input } from "./input";
import { LoadingState } from "./loading-state";
import { PageHeader } from "./page-header";
import {
  DEFAULT_LIMIT,
  resolvePaginationDisplay,
  resolvePaginationSettings,
} from "./pagination-utils";
import { formatDateTimeRange } from "./pickup-operations-utils";
import { ResourceDetail } from "./resource-detail";
import { ResourceDetailClient } from "./resource-detail-client";
import { ResourceDetailSkeleton } from "./resource-detail-skeleton";
import { resolveColumns, type ResourceColumn } from "./resource-page-utils";
import {
  buildFilterTreeFromFlat,
  flattenSearchParams,
  type SearchParams,
} from "./resource-query";
import {
  extractLookupLabelMaps,
  formatDisplayIdentifierValue,
  formatIdValue,
  formatReferenceValue,
  formatResourceValue,
  resolveRecordDescriptor,
  resolveRecordLabel,
} from "./resource-utils";
import {
  renderShipmentPodAssetSection,
  renderShipmentTimelineSection,
} from "./shipment-resource-page";
import { ShipmentStatusStepper } from "./shipment-status-stepper";
import { resolveStatusIcon } from "./status-icon";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./tabs";
import { buildTestId } from "./test-ids";
import { buildHref } from "./url";
import { isTrustedUrl, resolveSafeAppBasePath, resolveSafeHref } from "./url-guard";
import {
  cn,
  formatUiError,
  getCapabilityDenial,
  isAuthorizationUiError,
  isStatementTimeoutUiError,
} from "./utils";

type PortalShipmentListPageProps = {
  appBasePath: string;
  searchParams: SearchParams;
  testIdPrefix?: string;
};

type PortalShipmentListLoadingProps = {
  testId?: string;
  locale?: string;
};

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function firstValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function stringValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

/** A shipment status as badge text, tone and icon, from the shipment_status lookup labels. */
export function resolveShipmentStatusDisplay(params: {
  rawStatus: string | null;
  locale: string;
  lookupLabels: Record<string, string>;
  lookupLabelsAr: Record<string, string>;
  t: ReturnType<typeof createUiTranslator>;
}): { label: string; tone: BadgeTone; icon: ReactNode } {
  const { rawStatus, locale, lookupLabels, lookupLabelsAr, t } = params;
  if (!rawStatus) {
    return {
      label: t("statusUnavailable"),
      tone: "neutral",
      icon: null,
    };
  }
  const iconMatch = resolveStatusIcon(rawStatus);
  const label = formatResourceValue(rawStatus, {
    renderType: "lookup",
    fieldKey: "status",
    locale,
    formatOptions: {
      lookup_category: "shipment_status",
      lookup_labels: lookupLabels,
      lookup_labels_ar: lookupLabelsAr,
    },
  });

  return {
    label,
    tone: iconMatch?.tone ?? "neutral",
    icon: iconMatch?.icon ?? null,
  };
}

function formatCalendarDate(
  rawValue: unknown,
  locale: string,
  timeZone?: string | null
): string | null {
  const raw = stringValue(rawValue);
  if (!raw) return null;

  const dateOnlyMatch = DATE_ONLY_PATTERN.exec(raw);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const utcDate = new Date(Date.UTC(year, month - 1, day));
    if (Number.isNaN(utcDate.getTime())) return null;
    try {
      return new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        calendar: "gregory",
        timeZone: "UTC",
      }).format(utcDate);
    } catch {
      return null;
    }
  }

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      calendar: "gregory",
      timeZone: timeZone ?? undefined,
    }).format(parsed);
  } catch {
    return null;
  }
}

function formatDeliveryDateTime(
  rawValue: unknown,
  locale: string,
  timeZone?: string | null
): string | null {
  const raw = stringValue(rawValue);
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      calendar: "gregory",
      hour12: true,
      timeZone: timeZone ?? undefined,
    }).format(parsed);
  } catch {
    return null;
  }
}

/** The promised window as one formatted range, else the promised date, else the delivery time. */
export function resolveShipmentDeliveryTiming(
  item: Record<string, unknown>,
  locale: string,
  timeZone?: string | null
): string | null {
  const windowStart = stringValue(item.promised_window_start_at);
  const windowEnd = stringValue(item.promised_window_end_at);
  if (windowStart || windowEnd) {
    const formattedWindow = formatDateTimeRange(
      windowStart,
      windowEnd,
      locale,
      timeZone
    );
    if (formattedWindow) return formattedWindow;
  }

  const promisedDate = formatCalendarDate(
    item.promised_delivery_date,
    locale,
    timeZone
  );
  if (promisedDate) return promisedDate;

  const deliveredAt = formatDeliveryDateTime(item.delivered_at, locale, timeZone);
  if (deliveredAt) return deliveredAt;

  return null;
}

function resolveSearchFilterKey(resource: UiReadResource | undefined): string | null {
  const filters = Array.isArray(resource?.filters) ? resource.filters : [];
  if (filters.some((entry) => entry.key === "identifier")) return "identifier";
  if (filters.some((entry) => entry.key === "tracking_number")) return "tracking_number";
  return null;
}

function resolveRowTrackingReference(
  item: Record<string, unknown>,
  idColumn: string
): { primary: string; secondaryOrderRef: string | null } {
  const tracking = stringValue(item.tracking_number);
  const clientRef = stringValue(item.client_reference_number);
  const rawId = item[idColumn];
  const fallbackId =
    rawId !== null && rawId !== undefined
      ? formatReferenceValue(String(rawId))
      : "";

  const primary = tracking ?? clientRef ?? fallbackId;
  const secondaryOrderRef =
    tracking && clientRef && clientRef.toLowerCase() !== tracking.toLowerCase()
      ? clientRef
      : null;

  return { primary, secondaryOrderRef };
}

export function PortalShipmentListLoading({
  testId = "route-loading-page",
  locale,
}: PortalShipmentListLoadingProps) {
  const t = locale
    ? createUiTranslator("ui.portalShipmentList", { locale })
    : createUiTranslator("ui.portalShipmentList");

  return (
    <div className="space-y-4">
      <p className="sr-only">{t("loading")}</p>
      <LoadingState variant="page" testId={testId} />
    </div>
  );
}

/**
 * Dedicated customer-facing shipment list for Portal.
 * Renders shipment reference, localized status, delivery timing (with localized
 * missing-date fallback), and shipment detail access without operator toolbar controls.
 */
export async function PortalShipmentListPage({
  appBasePath,
  searchParams,
  testIdPrefix = "portal-resource",
}: PortalShipmentListPageProps) {
  const ui = createUiServerClient();
  const locale = getPublicConfig().locale || "en";
  const t = createUiTranslator("ui.portalShipmentList", { locale });
  const tResourcePage = createUiTranslator("ui.resourcePage", { locale });
  const tShipment = createUiTranslator("ui.shipmentPresentation", { locale });
  const tShipmentResource = createUiTranslator("ui.shipmentResource", { locale });

  const safeAppBasePath = resolveSafeAppBasePath(appBasePath);
  const rawBaseHref = safeAppBasePath
    ? `${safeAppBasePath}/resources/shipments`
    : "/resources/shipments";
  const safeBaseHref = isTrustedUrl(rawBaseHref)
    ? rawBaseHref
    : "/resources/shipments";
  const homeHref = safeAppBasePath || "/";
  const signInHref = resolveSafeHref(appBasePath, "/signin") ?? "/signin";

  const detailId = firstValue(searchParams.id)?.trim() || null;
  const detailOpen = Boolean(
    detailId && firstValue(searchParams.detail_open) !== "0"
  );
  const detailLayoutMode =
    firstValue(searchParams.detail_layout)?.trim() === "full"
      ? ("full" as const)
      : ("peek" as const);
  const page = parsePositiveInt(firstValue(searchParams.page), 1);

  const toPromise = <T,>(runner: () => Promise<T>) =>
    Promise.resolve().then(runner);

  const [registryResult, meResult] = await Promise.allSettled([
    toPromise(() => ui.readRegistry()),
    toPromise(() => ui.me()),
  ]);

  let registry: UiReadRegistry | null = null;
  let resource: UiReadResource | undefined;
  let me: UiMe | null = null;
  let list: UiResourceList | null = null;
  let detail: Record<string, unknown> | null = null;
  let detailError: string | null = null;
  let timeline: UiShipmentTimeline | null = null;
  let timelineError: string | null = null;
  let podAssets: UiShipmentPodAsset[] = [];
  let podAssetsError: string | null = null;
  let lookupLabels: Record<string, string> = {};
  let lookupLabelsAr: Record<string, string> = {};
  let errorMessage: string | null = null;
  let deniedMessage: string | null = null;
  let isTimeoutError = false;
  let isAuthorizationError = false;
  let capabilityDenial: ReturnType<typeof getCapabilityDenial> = null;
  let limit = DEFAULT_LIMIT;
  let offset = 0;

  if (registryResult.status === "fulfilled") {
    registry = registryResult.value;
    resource = registry?.resources?.find((entry) => entry.key === "shipments");
    if (!resource) {
      errorMessage = t("error.title");
    }
  } else {
    isTimeoutError = isStatementTimeoutUiError(registryResult.reason);
    isAuthorizationError = isAuthorizationUiError(registryResult.reason);
    capabilityDenial = getCapabilityDenial(registryResult.reason);
    errorMessage = formatUiError(registryResult.reason, t("error.title"));
  }

  // A failed ui_me read shows the retryable error state; only a loaded read can deny (#2158).
  const capabilityRead = settleCapabilityRead(meResult);
  if (capabilityRead.status === "loaded") {
    me = capabilityRead.me;
  } else if (!errorMessage) {
    isTimeoutError = isStatementTimeoutUiError(capabilityRead.error);
    errorMessage = formatUiError(capabilityRead.error, t("error.title"));
  }

  if (
    resource &&
    capabilityRead.status === "loaded" &&
    !isResourceReadScopeAllowed(
      resource,
      me?.access_scope?.scope_type,
      me?.access_scope?.scope_id,
      me?.org?.id
    )
  ) {
    deniedMessage = t("denied.action");
  }

  const searchFilterKey = resolveSearchFilterKey(resource);
  const searchQuery =
    (searchFilterKey ? stringValue(firstValue(searchParams[searchFilterKey])) : null) ??
    stringValue(firstValue(searchParams.identifier)) ??
    stringValue(firstValue(searchParams.tracking_number)) ??
    null;

  if (!errorMessage && !deniedMessage && resource) {
    const scopeType = me?.access_scope?.scope_type ?? null;
    const scopeId = me?.access_scope?.scope_id ?? null;

    const [previewResult, lookupResult] = await Promise.allSettled([
      toPromise(() =>
        ui.settingsPreview({
          category: "ui_pagination",
          scopeType,
          scopeId,
        })
      ),
      ui.listLookupValues
        ? toPromise(() => ui.listLookupValues("shipment_status"))
        : Promise.resolve([]),
    ]);

    const paginationSettings = resolvePaginationSettings(
      previewResult.status === "fulfilled" ? previewResult.value?.value : null
    );
    limit = Math.min(
      paginationSettings.defaultPageSize,
      paginationSettings.maxPageSize
    );
    offset = parsePositiveInt(firstValue(searchParams.offset), (page - 1) * limit);

    if (lookupResult.status === "fulfilled" && Array.isArray(lookupResult.value)) {
      const maps = extractLookupLabelMaps(lookupResult.value);
      lookupLabels = maps.lookupLabels;
      lookupLabelsAr = maps.lookupLabelsAr;
    }

    const filterPayload =
      searchFilterKey && searchQuery
        ? buildFilterTreeFromFlat(
            { [searchFilterKey]: searchQuery },
            resource.filters
          )
        : {};
    const defaultSort = resource.default_sort?.column
      ? {
          key: resource.default_sort.column,
          direction:
            resource.default_sort.direction === "asc"
              ? ("asc" as const)
              : ("desc" as const),
        }
      : null;

    try {
      list = await ui.listResource(
        "shipments",
        filterPayload,
        limit,
        offset,
        defaultSort
      );

      if (detailId && detailOpen) {
        const [detailResult, timelineResult, podResult] =
          await Promise.allSettled([
            toPromise(() => ui.getResource("shipments", detailId)),
            toPromise(() => ui.getShipmentTimeline(detailId)),
            toPromise(() => ui.getShipmentPodAssets(detailId)),
          ]);

        if (detailResult.status === "fulfilled") {
          detail = detailResult.value;
          if (!detail) {
            detailError = tResourcePage("detail.notFound");
          }
        } else {
          detailError = formatUiError(
            detailResult.reason,
            tResourcePage("errors.loadRecord")
          );
        }

        if (timelineResult.status === "fulfilled") {
          timeline = timelineResult.value;
        } else {
          timelineError = formatUiError(
            timelineResult.reason,
            tShipment("timelineUnavailable")
          );
        }

        if (podResult.status === "fulfilled") {
          podAssets = Array.isArray(podResult.value) ? podResult.value : [];
        } else {
          podAssetsError = formatUiError(
            podResult.reason,
            tShipmentResource("pod.loadFailed")
          );
        }
      }
    } catch (error) {
      isTimeoutError = isStatementTimeoutUiError(error);
      isAuthorizationError = isAuthorizationUiError(error);
      capabilityDenial = getCapabilityDenial(error);
      errorMessage = formatUiError(error, t("error.title"));
    }
  }

  if (errorMessage && capabilityDenial) {
    deniedMessage = t("denied.action");
    errorMessage = null;
  }

  const capabilitySet = resolveCapabilitySet(me?.capabilities ?? []);
  const canCreate = canCreateResource(
    capabilitySet,
    me?.org?.id,
    resource?.capability_write
  );
  const canViewTrace = hasCapability(capabilitySet, "audit_log.read");

  const title = resolveRowDisplayText(
    resource?.label ?? t("title"),
    resource?.label_ar,
    locale
  );

  const readyTestId = buildTestId(testIdPrefix, "ready");
  const blockedTestId = buildTestId(testIdPrefix, "blocked");
  const errorTestId = buildTestId(testIdPrefix, "error");
  const emptyTestId = testIdPrefix ? `${testIdPrefix}-empty` : undefined;

  const headerActions =
    !deniedMessage && !errorMessage && canCreate ? (
      <Button asChild size="sm">
        <a
          href={`${safeBaseHref}/new?return_to=${encodeURIComponent(safeBaseHref)}`}
          data-testid={`${testIdPrefix}-create-action`}
        >
          {tShipment("create")}
        </a>
      </Button>
    ) : null;

  const retryHref = buildHref(
    safeBaseHref,
    new URLSearchParams(flattenSearchParams(searchParams))
  );

  if (deniedMessage) {
    return (
      <div className="space-y-4">
        <PageHeader title={title} description={t("subtitle")} />
        <ContextNotice
          testId={blockedTestId}
          title={t("denied.title")}
          action={t("denied.action")}
          links={[{ href: homeHref, label: t("actions.goHome") }]}
        />
      </div>
    );
  }

  if (errorMessage && isAuthorizationError) {
    return (
      <div className="space-y-4">
        <PageHeader title={title} description={t("subtitle")} />
        <ContextNotice
          testId={errorTestId}
          title={tResourcePage("authRequired.title")}
          action={tResourcePage("authRequired.action")}
          links={[{ href: signInHref, label: tResourcePage("authRequired.signIn") }]}
        />
      </div>
    );
  }

  if (errorMessage) {
    return (
      <div className="space-y-4">
        <PageHeader title={title} description={t("subtitle")} />
        <ContextNotice
          testId={errorTestId}
          title={isTimeoutError ? t("error.timeoutTitle") : t("error.title")}
          action={isTimeoutError ? t("error.timeoutAction") : t("error.action")}
          links={[
            {
              href: retryHref,
              label: t("error.retry"),
              testId: `${errorTestId}-retry`,
            },
          ]}
        />
      </div>
    );
  }

  const items = Array.isArray(list?.items) ? list.items : [];
  const idColumn = resource?.id_column ?? "id";
  const listOffset = list?.offset ?? offset;
  const listTotal = typeof list?.total === "number" ? list.total : null;
  const listTotalIsEstimate = Boolean(list?.total_is_estimate);
  const { start, end, total: displayTotal } = resolvePaginationDisplay({
    total: listTotal,
    totalIsEstimate: listTotalIsEstimate,
    offset: listOffset,
    itemsCount: items.length,
  });

  const summaryLabel = (() => {
    if (displayTotal !== null && displayTotal > 0) {
      return listTotalIsEstimate
        ? t("summary.rangeEstimated", { start, end, total: displayTotal })
        : t("summary.range", { start, end, total: displayTotal });
    }
    return t("summary.count", { count: items.length });
  })();

  const buildRowHref = (rowId: string) => {
    const params = new URLSearchParams();
    flattenSearchParams(searchParams).forEach(([key, value]) => {
      if (key === "id" || key === "detail_open") return;
      params.append(key, value);
    });
    params.set("id", rowId);
    return buildHref(safeBaseHref, params);
  };

  const listHref = (() => {
    const params = new URLSearchParams();
    flattenSearchParams(searchParams).forEach(([key, value]) => {
      if (key === "id" || key === "detail_open" || key === "detail_layout") return;
      params.append(key, value);
    });
    return buildHref(safeBaseHref, params);
  })();

  const buildPageHref = (targetPage: number) => {
    const params = new URLSearchParams();
    if (searchFilterKey && searchQuery) {
      params.set(searchFilterKey, searchQuery);
    }
    if (targetPage > 1) {
      params.set("page", String(targetPage));
    }
    return buildHref(safeBaseHref, params);
  };

  const hasExactTotal = !listTotalIsEstimate && displayTotal !== null;
  const totalPages = hasExactTotal
    ? Math.max(1, Math.ceil(displayTotal / Math.max(1, limit)))
    : null;
  const currentPage = Math.max(1, Math.floor(listOffset / Math.max(1, limit)) + 1);
  const prevPage = currentPage > 1 ? currentPage - 1 : null;
  const nextPage =
    totalPages !== null
      ? currentPage < totalPages
        ? currentPage + 1
        : null
      : items.length >= limit
        ? currentPage + 1
        : null;
  const showPagination = Boolean(prevPage || nextPage);

  const hasStatusLookups =
    Object.keys(lookupLabels).length > 0 ||
    Object.keys(lookupLabelsAr).length > 0;
  const resolvedDetailColumns = detailId ? resolveColumns(resource, list, locale) : [];
  const detailColumns: ResourceColumn[] = detailId
    ? resolvedDetailColumns.map((column): ResourceColumn => {
        if (column.key === "status" || column.key === "shipment_status") {
          const existingOptions = column.formatOptions ?? {};
          return {
            ...column,
            formatOptions: {
              lookup_category: "shipment_status",
              ...existingOptions,
              ...(!existingOptions.lookup_labels && Object.keys(lookupLabels).length > 0
                ? { lookup_labels: lookupLabels }
                : {}),
              ...(!existingOptions.lookup_labels_ar && Object.keys(lookupLabelsAr).length > 0
                ? { lookup_labels_ar: lookupLabelsAr }
                : {}),
            },
          };
        }
        if (column.key === "service_type" || column.key === "shipment_type") {
          const existingOptions = column.formatOptions ?? {};
          return {
            ...column,
            formatOptions: {
              lookup_category: "service_type",
              ...existingOptions,
            },
          };
        }
        return column;
      })
    : [];
  if (
    detailId &&
    detail &&
    hasStatusLookups &&
    "status" in detail &&
    !detailColumns.some(
      (column) => column.key === "status" || column.key === "shipment_status"
    )
  ) {
    detailColumns.push({
      key: "status",
      formatOptions: {
        lookup_category: "shipment_status",
        ...(Object.keys(lookupLabels).length > 0
          ? { lookup_labels: lookupLabels }
          : {}),
        ...(Object.keys(lookupLabelsAr).length > 0
          ? { lookup_labels_ar: lookupLabelsAr }
          : {}),
      },
    });
  }
  const detailLabel = detail
    ? resolveRecordLabel(detail) ?? resolveRecordDescriptor(detail)
    : null;
  const detailDisplayIdentifier =
    detail && detailId
      ? resolveDisplayIdentifier(detail, { fallback: detailId })?.value ?? null
      : null;
  const detailReadableId = detailId
    ? detailDisplayIdentifier
      ? formatDisplayIdentifierValue(detailDisplayIdentifier)
      : formatReferenceValue(detailId)
    : null;
  const detailTitle = detailId
    ? detailLabel
      ? tResourcePage("detail.titleWithLabel", {
          label: detailLabel,
          id: detailReadableId ?? formatIdValue(detailId),
        })
      : tResourcePage("detail.titleWithId", {
          id: detailReadableId ?? formatIdValue(detailId),
        })
    : tResourcePage("detail.titleDefault");

  const detailNavigation = (() => {
    if (!detailId || items.length === 0) {
      return {
        prevHref: null,
        nextHref: null,
        currentIndex: null,
        totalCount: null,
      };
    }
    const currentIndex = items.findIndex((item) => {
      const rawId = item[idColumn];
      return rawId !== null && rawId !== undefined && String(rawId) === detailId;
    });
    if (currentIndex < 0) {
      return {
        prevHref: null,
        nextHref: null,
        currentIndex: null,
        totalCount: items.length,
      };
    }
    const prevItem = currentIndex > 0 ? items[currentIndex - 1] : null;
    const nextItem =
      currentIndex < items.length - 1 ? items[currentIndex + 1] : null;
    const prevId = prevItem ? String(prevItem[idColumn] ?? "") : null;
    const nextId = nextItem ? String(nextItem[idColumn] ?? "") : null;
    return {
      prevHref: prevId ? buildRowHref(prevId) : null,
      nextHref: nextId ? buildRowHref(nextId) : null,
      currentIndex,
      totalCount: items.length,
    };
  })();

  const detailBodyContent = detailId ? (
    <div className="space-y-4">
      <Tabs defaultValue="details">
        <TabsList>
          <TabsTrigger value="details">
            {tResourcePage("detail.tabs.details")}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="details">
          {!detail && !detailError ? (
            <ResourceDetailSkeleton />
          ) : (
            <ResourceDetail
              appBasePath={appBasePath}
              locale={locale}
              title={detailTitle}
              data={detail}
              emptyMessage={detailError ?? tResourcePage("detail.notFound")}
              columns={detailColumns}
              testIdPrefix={testIdPrefix}
            />
          )}
          {detail && !detailError && detailOpen ? (
            <div className="mt-4 space-y-4">
              <ShipmentStatusStepper
                status={stringValue(detail.status)}
                testIdPrefix={testIdPrefix}
              />
              {renderShipmentTimelineSection({
                appBasePath: safeAppBasePath ?? "",
                canViewTrace,
                locale: me?.locale ?? locale,
                timeline,
                timelineError,
                timeZone: me?.timezone ?? null,
                testIdPrefix,
              })}
              {renderShipmentPodAssetSection({
                appBasePath: safeAppBasePath ?? "",
                assets: podAssets,
                assetsError: podAssetsError,
                locale: me?.locale ?? locale,
                timeZone: me?.timezone ?? null,
                testIdPrefix,
              })}
            </div>
          ) : null}
        </TabsContent>
      </Tabs>
    </div>
  ) : null;

  const shipmentListContent = (
    <div className="space-y-4">
      {searchFilterKey ? (
        <form
          method="get"
          action={safeBaseHref}
          className="flex flex-col gap-2 sm:flex-row sm:items-end"
          data-testid={`${testIdPrefix}-search-form`}
        >
          <div className="min-w-0 flex-1 space-y-1">
            <label
              htmlFor={`${testIdPrefix}-search-input`}
              className="block text-xs font-medium text-ui-muted"
            >
              {t("search.label")}
            </label>
            <Input
              id={`${testIdPrefix}-search-input`}
              name={searchFilterKey}
              type="search"
              defaultValue={searchQuery ?? ""}
              placeholder={t("search.placeholder")}
              className="w-full"
              data-testid={`${testIdPrefix}-search-input`}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              className="min-h-[44px] sm:min-h-[44px]"
              data-testid={`${testIdPrefix}-search-submit`}
            >
              {t("search.submit")}
            </Button>
            {searchQuery ? (
              <Button
                asChild
                variant="ghost"
                size="sm"
                className="min-h-[44px] sm:min-h-[44px]"
              >
                <a
                  href={safeBaseHref}
                  data-testid={`${testIdPrefix}-search-clear`}
                >
                  {t("search.clear")}
                </a>
              </Button>
            ) : null}
          </div>
        </form>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ui-muted">
        <span data-testid={`${testIdPrefix}-summary`}>{summaryLabel}</span>
      </div>

      {items.length === 0 ? (
        <EmptyState
          variant="page"
          testId={emptyTestId}
          title={
            searchQuery
              ? t("empty.searchTitle")
              : tResourcePage("table.empty")
          }
          description={
            searchQuery ? t("empty.searchDescription") : t("empty.description")
          }
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              {searchQuery ? (
                <Button asChild variant="soft" size="sm">
                  <a href={safeBaseHref}>{t("actions.clearSearch")}</a>
                </Button>
              ) : (
                <Button asChild variant="ghost" size="sm">
                  <a href={safeBaseHref}>{t("actions.refresh")}</a>
                </Button>
              )}
              {canCreate ? (
                <Button asChild variant="solid" size="sm">
                  <a
                    href={`${safeBaseHref}/new?return_to=${encodeURIComponent(safeBaseHref)}`}
                  >
                    {tShipment("create")}
                  </a>
                </Button>
              ) : null}
            </div>
          }
        />
      ) : (
        <div
          className="overflow-hidden rounded-xl border border-ui-border/70 bg-ui-surface shadow-soft"
          data-testid={`${testIdPrefix}-list`}
        >
          <div
            aria-hidden="true"
            className="hidden border-b border-ui-border/60 bg-ui-highlight/40 px-4 py-2.5 text-xs font-medium text-ui-muted md:grid md:grid-cols-[minmax(0,2fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_auto] md:items-center md:gap-4"
          >
            <div className="text-start">{t("columns.shipment")}</div>
            <div className="text-start">{t("columns.status")}</div>
            <div className="text-start">{t("columns.deliveryDate")}</div>
            <div className="text-end">{t("columns.action")}</div>
          </div>

          <ul
            aria-label={t("listAria")}
            className="divide-y divide-ui-border/40"
          >
            {items.map((item, index) => {
              const rawId = item[idColumn];
              const rowId =
                rawId !== null && rawId !== undefined ? String(rawId) : null;
              const rowHref = rowId ? buildRowHref(rowId) : null;
              const { primary, secondaryOrderRef } =
                resolveRowTrackingReference(item, idColumn);
              const statusDisplay = resolveShipmentStatusDisplay({
                rawStatus: stringValue(item.status),
                locale,
                lookupLabels,
                lookupLabelsAr,
                t,
              });
              const deliveryTiming = resolveShipmentDeliveryTiming(
                item,
                locale,
                me?.timezone ?? null
              );
              const isSelected = Boolean(detailId && rowId === detailId);

              return (
                <li
                  key={rowId ?? `shipment-row-${index}`}
                  data-testid={`${testIdPrefix}-row-${index}`}
                  className={cn(
                    "flex flex-col gap-3 px-4 py-3.5 transition-colors hover:bg-ui-highlight/20 md:grid md:grid-cols-[minmax(0,2fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_auto] md:items-center md:gap-4",
                    isSelected && "bg-ui-accent-soft/20"
                  )}
                >
                  <div
                    className="min-w-0 space-y-1"
                    data-column-key="tracking_number"
                  >
                    {rowHref ? (
                      <a
                        href={rowHref}
                        className={cn(
                          "inline-flex min-h-[44px] max-w-full items-center rounded-md font-mono text-sm font-semibold text-ui-ink underline-offset-4 hover:underline md:min-h-0",
                          focusRingClasses
                        )}
                      >
                        <bdi className="break-all">{primary}</bdi>
                      </a>
                    ) : (
                      <span className="font-mono text-sm font-semibold text-ui-ink">
                        <bdi className="break-all">{primary}</bdi>
                      </span>
                    )}
                    {secondaryOrderRef ? (
                      <div className="text-xs text-ui-muted">
                        <span>{t("referenceLabel")}: </span>
                        <bdi className="break-all font-mono">
                          {secondaryOrderRef}
                        </bdi>
                      </div>
                    ) : null}
                  </div>

                  <div
                    className="flex flex-wrap items-center justify-between gap-2 md:block"
                    data-column-key="status"
                  >
                    <span className="text-xs font-medium text-ui-muted md:hidden">
                      {t("columns.status")}
                    </span>
                    <Badge
                      tone={statusDisplay.tone}
                      icon={statusDisplay.icon}
                      size="sm"
                    >
                      {statusDisplay.label}
                    </Badge>
                  </div>

                  <div
                    className="flex flex-wrap items-center justify-between gap-2 text-sm md:block"
                    data-column-key="promised_delivery_date"
                  >
                    <span className="text-xs font-medium text-ui-muted md:hidden">
                      {t("columns.deliveryDate")}
                    </span>
                    {deliveryTiming ? (
                      <span className="text-ui-ink">
                        <bdi>{deliveryTiming}</bdi>
                      </span>
                    ) : (
                      <span className="text-ui-muted">
                        {t("deliveryDateUnavailable")}
                      </span>
                    )}
                  </div>

                  <div className="flex justify-end">
                    {rowHref ? (
                      <Button
                        asChild
                        variant="ghost"
                        size="sm"
                        className="min-h-[44px] w-full justify-center md:min-h-[36px] md:w-auto"
                      >
                        <a
                          href={rowHref}
                          aria-label={t("actions.openShipmentAria", {
                            reference: primary,
                          })}
                          data-testid={`${testIdPrefix}-open-${index}`}
                        >
                          {t("actions.openShipment")}
                        </a>
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {showPagination ? (
        <nav
          aria-label={t("listAria")}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-ui-border/60 bg-ui-surface/70 px-4 py-3 text-xs text-ui-muted"
          data-testid={`${testIdPrefix}-pagination`}
        >
          <span>
            {totalPages !== null
              ? t("actions.pageStatus", {
                  current: currentPage,
                  total: totalPages,
                })
              : t("actions.pageOnly", { current: currentPage })}
          </span>
          <div className="flex items-center gap-2">
            {prevPage ? (
              <Button
                asChild
                variant="ghost"
                size="sm"
                className="min-h-[44px] md:min-h-[36px]"
              >
                <a href={buildPageHref(prevPage)}>{t("actions.previousPage")}</a>
              </Button>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled
                className="min-h-[44px] md:min-h-[36px]"
              >
                {t("actions.previousPage")}
              </Button>
            )}
            {nextPage ? (
              <Button
                asChild
                variant="ghost"
                size="sm"
                className="min-h-[44px] md:min-h-[36px]"
              >
                <a href={buildPageHref(nextPage)}>{t("actions.nextPage")}</a>
              </Button>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled
                className="min-h-[44px] md:min-h-[36px]"
              >
                {t("actions.nextPage")}
              </Button>
            )}
          </div>
        </nav>
      ) : null}
    </div>
  );

  return (
    <div className="space-y-4">
      <PageHeader
        title={title}
        description={t("subtitle")}
        actions={headerActions}
      />
      <div className="space-y-4" data-testid={readyTestId}>
        <ResourceDetailClient
          detailId={detailId}
          initialOpen={detailOpen}
          initialLayout={detailLayoutMode}
          detailTitle={detailTitle}
          detailBody={detailBodyContent}
          navigation={detailNavigation}
          listHref={listHref}
          splitLayoutStorageKey={`masarx:portal-shipment-detail:v1:${appBasePath}:${me?.user?.id ?? "anonymous"}`}
          appBasePath={appBasePath}
          detailPreferenceResourceKey="shipments"
          testIdPrefix={testIdPrefix}
          table={shipmentListContent}
        />
      </div>
    </div>
  );
}
