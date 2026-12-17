import "server-only";
import type { ReactNode } from "react";
import { createUiServerClient } from "@masarx/api/server";
import { createServerClient, getVerifiedUser } from "@masarx/auth";
import {
  normalizeNavigation,
  normalizeUiScopeType,
  UiCommandDefinition,
  UiDashboardConfig,
  UiMe,
  UiReadRegistry,
} from "@masarx/api";
import { getUiDefaults } from "@masarx/config";
import { Badge } from "./badge";
import { Button } from "./button";
import { CopyFieldButton } from "./detail/copy-field-button";
import { fetchCommandRegistry } from "./command-registry";
import { resolveCommandHref } from "./command-utils";
import { buildContextHealthChecks } from "./context-health";
import {
  buildDashboardCommandCenterLanes,
  buildDashboardCommandCenterSummary,
  buildDashboardSections,
  collectDashboardCommandAuthorityConflicts,
  collectDashboardNavigationAuthorityConflicts,
  collectResourceKeys,
  collectDashboardResourceAuthorityConflicts,
  commandResourceReadAllowed,
  normalizeDashboardCommands,
  resolveDashboardResourceReadState,
  selectDashboardSections,
} from "./dashboard-utils";
import { resolveShipmentReporting } from "./dashboard-shipment-reporting";
import { ContextNotice } from "./context-notice";
import { createUiTranslator, localizeNavigation, resolveUiLocale } from "./i18n";
import type { AbstractIntlMessages } from "next-intl";
import { buildTestId } from "./test-ids";
import { normalizeAppHref } from "./navigation-paths";
import { PageHeader } from "./page-header";
import { PageContainer } from "./page-container";
import { Section } from "./section";
import { formatAppDateTime, formatReferenceValue } from "./resource-utils";
import { fetchResourceMetrics } from "./metrics-fetch";
import {
  loadDashboardMetricsPolicy,
  resolveDeliveryRateTone,
} from "./dashboard-metrics-builder";
import { DashboardMetricsPanel } from "./dashboard-metrics-panel";
import { visibleWorkQueues, loadDashboardWork } from "./dashboard-work";
import { DashboardWorkList } from "./dashboard-work-list";
import { selectWorkCountTiles } from "./work-count-tiles";
import { ROLE_LOOKUP_CATEGORY, resolveUiRoleLabel } from "./role-label";
import { formatUiError, cn } from "./utils";
import { hasCapability, isResourceReadScopeAllowed, resolveCapabilitySet } from "./capabilities";
import { resolveSafeAppBasePath, resolveSafeHref } from "./url-guard";
import { focusRingClasses } from "./form-classes";
import {
  buildOnboardingCompletionQueries,
  resolveOnboardingSteps,
  selectOnboardingSteps,
  type OnboardingStepDefinition,
  type ResolvedOnboardingStep,
} from "./onboarding/onboarding-steps";

type DashboardPageProps = {
  appLabel: string;
  appKey: string;
  appBasePath: string;
  testIdPrefix: string;
  maxSections?: number;
  maxItemsPerSection?: number;
  locale?: string;
  messages?: AbstractIntlMessages;
  searchParams?: Record<string, unknown>;
  /** Getting started steps; the page offers only those the role can act on (#2259). */
  onboarding?: {
    steps: OnboardingStepDefinition[];
    render: (steps: ResolvedOnboardingStep[]) => ReactNode;
  };
};

type ActionCard = {
  key: string;
  label: string;
  description: string | null;
  href: string;
  capability: string | null;
  allowed: boolean;
};

const uiDefaults = getUiDefaults();
const DEFAULT_DASHBOARD = uiDefaults.dashboard;

const clampNumber = (value: unknown, min: number, max: number) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(Math.max(parsed, min), max);
};

function resolveDashboardConfig(value?: UiDashboardConfig | null) {
  const raw =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const maxSections =
    clampNumber(raw.max_sections ?? DEFAULT_DASHBOARD.maxSections, 1, 20) ??
    DEFAULT_DASHBOARD.maxSections;
  const maxItemsPerSection =
    clampNumber(
      raw.max_items_per_section ?? DEFAULT_DASHBOARD.maxItemsPerSection,
      1,
      50,
    ) ?? DEFAULT_DASHBOARD.maxItemsPerSection;
  const maxActions =
    clampNumber(raw.max_actions ?? DEFAULT_DASHBOARD.maxActions, 1, 20) ??
    DEFAULT_DASHBOARD.maxActions;
  const maxMetrics =
    clampNumber(raw.max_metrics ?? DEFAULT_DASHBOARD.maxMetrics, 1, 50) ??
    DEFAULT_DASHBOARD.maxMetrics;
  return {
    maxSections,
    maxItemsPerSection,
    maxActions,
    maxMetrics,
    shipmentReporting: raw.shipment_reporting,
  };
}

const formatValue = (
  value: string | null | undefined,
  t: (key: string) => string,
) => {
  if (!value) return t("unknown");
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : t("unknown");
};

const stringValue = (value: unknown) => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const formatCount = (value: number | null | undefined, locale?: string) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return new Intl.NumberFormat(resolveUiLocale(locale)).format(value);
};

const DASHBOARD_APP_ROOTS = ["/console", "/portal"];
// Command-center issues an administrator fixes in the page setup; the others are failed loads.
const SETUP_ISSUE_KEYS = new Set(["authority", "metrics"]);

function hasUnsafeDashboardPathSegment(pathValue: string) {
  if (/[\u0000-\u001f\u007f]/.test(pathValue)) return true;
  if (pathValue.includes("\\")) return true;
  const path = pathValue.split(/[?#]/, 1)[0] ?? "";
  return path.split("/").some((segment) => {
    let decoded = segment;
    let stabilized = false;
    for (let depth = 0; depth <= segment.length; depth += 1) {
      let next: string;
      try {
        next = decodeURIComponent(decoded);
      } catch {
        return true;
      }
      if (next === decoded) {
        stabilized = true;
        break;
      }
      decoded = next;
    }
    if (!stabilized) return true;
    return (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\")
    );
  });
}

function isPathWithinBase(pathValue: string, basePath: string) {
  if (!basePath) return pathValue.startsWith("/");
  return pathValue === basePath || pathValue.startsWith(`${basePath}/`);
}

const resolveDashboardNavigationHref = (
  appBasePath: string,
  href: string | null | undefined,
) => {
  const trimmed = href?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return null;
  }
  const normalizedBase = resolveSafeAppBasePath(appBasePath);
  if (normalizedBase === null || hasUnsafeDashboardPathSegment(normalizedBase)) return null;
  if (hasUnsafeDashboardPathSegment(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, "https://dashboard.invalid");
  } catch {
    return null;
  }
  if (
    normalizedBase &&
    parsed.pathname.startsWith(normalizedBase) &&
    parsed.pathname !== normalizedBase &&
    !parsed.pathname.startsWith(`${normalizedBase}/`)
  ) {
    return null;
  }
  const explicitAppRoot = DASHBOARD_APP_ROOTS.find(
    (root) =>
      parsed.pathname === root || parsed.pathname.startsWith(`${root}/`),
  );
  if (explicitAppRoot && normalizedBase && explicitAppRoot !== normalizedBase) {
    return null;
  }
  const normalizedPath = normalizeAppHref(
    `${parsed.pathname}${parsed.search}${parsed.hash}`,
    normalizedBase || undefined,
  );
  if (!normalizedPath) return null;
  if (
    isPathWithinBase(normalizedPath.split(/[?#]/, 1)[0] ?? "", normalizedBase)
  ) {
    return normalizedPath;
  }
  const resolved = resolveSafeHref(normalizedBase, normalizedPath);
  if (!resolved) return null;
  const resolvedPath = resolved.split(/[?#]/, 1)[0] ?? "";
  return isPathWithinBase(resolvedPath, normalizedBase) ? resolved : null;
};

function resolveScopeLabel(
  me: UiMe | null,
  t: (key: string, values?: Record<string, string>) => string,
) {
  const scope = me?.access_scope;
  const scopeType = normalizeUiScopeType(scope?.scope_type ?? null);
  if (!scopeType) return t("unknown");
  const scopeId = stringValue(scope?.scope_id);
  const label =
    stringValue(scope?.scope_label) ??
    (scopeId ? formatReferenceValue(scopeId) : null);
  if (scopeType === "global" && !label) return scopeType;
  return t("scopeLabel", { scopeType, scopeLabel: formatValue(label, t) });
}

function buildActionCards(
  commands: UiCommandDefinition[],
  appBasePath: string,
  appKey: string,
  capabilities: Set<string>,
  readRegistry: UiReadRegistry | null,
): ActionCard[] {
  return commands
    .map((command) => {
      const href = resolveDashboardCommandHref(command, appBasePath, appKey);
      if (!href) return null;
      const capability = command.capability ?? null;
      const allowed =
        hasCapability(capabilities, capability) &&
        commandResourceReadAllowed(command, readRegistry, capabilities);
      return {
        key: command.key,
        label: command.label ?? command.key,
        description: command.description ?? null,
        href,
        capability,
        allowed,
      };
    })
    .filter((command): command is ActionCard => Boolean(command))
    .sort(
      (a, b) =>
        Number(b.allowed) - Number(a.allowed) ||
        a.label.localeCompare(b.label),
    );
}

function resolveDashboardCommandHref(
  command: UiCommandDefinition,
  appBasePath: string,
  appKey: string,
) {
  const normalizedAppKey = appKey.trim().toLowerCase();
  const routeTargets = (
    command as {
      route_targets?: Record<string, { path?: unknown } | null> | null;
    }
  ).route_targets;
  const routePath =
    normalizedAppKey && routeTargets && typeof routeTargets === "object"
      ? routeTargets[normalizedAppKey]?.path
      : null;
  const fallbackHref = (command as { href?: unknown }).href;
  const rawHref =
    typeof routePath === "string"
      ? routePath
      : typeof fallbackHref === "string"
        ? fallbackHref
        : null;
  if (!resolveDashboardNavigationHref(appBasePath, rawHref)) return null;
  return resolveDashboardNavigationHref(
    appBasePath,
    resolveCommandHref(command, appBasePath, appKey),
  );
}

function normalizeDashboardResourceKey(resourceKey?: string | null) {
  const normalized =
    typeof resourceKey === "string"
      ? resourceKey.trim().toLowerCase()
      : "";
  return normalized || null;
}

/**
 * Dashboard landing page with workflow-first summary blocks.
 */
export async function DashboardPage({
  appLabel,
  appKey,
  appBasePath,
  testIdPrefix,
  maxItemsPerSection,
  maxSections,
  locale,
  messages,
  searchParams = {},
  onboarding,
}: DashboardPageProps) {
  const t = createUiTranslator("ui.dashboard", { locale, messages });
  let hasSession = false;
  try {
    const { user } = await getVerifiedUser({ allowCookieSet: false });
    hasSession = Boolean(user);
  } catch {
    hasSession = false;
  }

  if (!hasSession) {
    return null;
  }

  const ui = createUiServerClient();
  // Role labels are independent of the registry. Use the shared catalog if the lookup is denied.
  const roleLookups = typeof ui.listLookupValues === "function"
    ? Promise.resolve().then(() => ui.listLookupValues(ROLE_LOOKUP_CATEGORY)).catch(() => null)
    : Promise.resolve(null);
  const [[contextResult, configResult, readRegistryResult], registryResult] =
    await Promise.all([
      Promise.allSettled([
        Promise.resolve().then(() => ui.context(appKey)),
        Promise.resolve().then(async () => resolveDashboardConfig(await ui.dashboardConfig())),
        Promise.resolve().then(() => ui.readRegistry()),
      ]),
      fetchCommandRegistry(ui),
    ]);
  const context = contextResult.status === "fulfilled" ? contextResult.value : null;
  const errorMessage = contextResult.status === "rejected"
    ? formatUiError(contextResult.reason, t("errors.loadContext"))
    : null;
  const dashboardConfig = configResult.status === "fulfilled"
    ? configResult.value
    : resolveDashboardConfig(null);
  const commandRegistry = registryResult.commands;
  const commandRegistryError = registryResult.error
    ? formatUiError(registryResult.error, t("errors.loadCommands"))
    : null;
  const readRegistry = readRegistryResult.status === "fulfilled" ? readRegistryResult.value : null;
  const readRegistryError = readRegistryResult.status === "rejected"
    ? formatUiError(readRegistryResult.reason, t("errors.loadRegistry"))
    : null;

  if (!context || errorMessage) {
    return (
      <PageContainer className="space-y-6">
        <PageHeader
          title={t("title", { appLabel })}
          description={t("subtitle")}
        />
        <ContextNotice
          testId={buildTestId(testIdPrefix, "error")}
          title={t("unavailableTitle")}
          action={t("unavailableAction")}
          detail={errorMessage}
        />
      </PageContainer>
    );
  }

  const navigation = localizeNavigation(normalizeNavigation(context.navigation), locale);
  const resolvedMaxSections =
    typeof maxSections === "number" ? maxSections : dashboardConfig.maxSections;
  const resolvedMaxItems =
    typeof maxItemsPerSection === "number"
      ? maxItemsPerSection
      : dashboardConfig.maxItemsPerSection;
  const me = context.me;
  const capabilities = resolveCapabilitySet(me.capabilities);
  const canonicalCommands = normalizeDashboardCommands(commandRegistry);
  const authorityConflictCount =
    collectDashboardNavigationAuthorityConflicts(navigation.sections).length +
    collectDashboardResourceAuthorityConflicts(readRegistry).length +
    collectDashboardCommandAuthorityConflicts(commandRegistry).length;
  const dashboardCandidates = buildDashboardSections(navigation.sections, {
    capabilities,
    includeResourceOnly: true,
    maxItemsPerSection: Number.POSITIVE_INFINITY,
    maxSections: Number.POSITIVE_INFINITY,
  });
  const scopeType = me.access_scope?.scope_type;
  const scopeId = me.access_scope?.scope_id;
  const workScope = { type: scopeType ?? "", id: scopeId, timeZone: me.timezone };
  const readable = (key: string) => {
    const { readAllowed, resource } = resolveDashboardResourceReadState(key, readRegistry, capabilities);
    return readAllowed && isResourceReadScopeAllowed(resource, scopeType, scopeId, me.org?.id)
      ? resource : null;
  };
  const visibleSections = dashboardCandidates.map(section => ({
    ...section,
    items: section.items.filter(item => !item.resourceKey || readable(item.resourceKey)),
  }));
  const queues = visibleWorkQueues(
    visibleSections.flatMap(({ items }) => items.flatMap(item => {
      const path = resolveDashboardNavigationHref(appBasePath, item.href);
      return path ? [{ path, resourceKey: item.resourceKey }] : [];
    })),
    readable,
    workScope,
  );
  const dashboardSections = selectDashboardSections(visibleSections, {
    includeItem: (item) =>
      Boolean(resolveDashboardNavigationHref(appBasePath, item.href)),
    maxItemsPerSection: resolvedMaxItems,
    maxSections: resolvedMaxSections,
  });
  const actions = buildActionCards(
    canonicalCommands,
    appBasePath,
    appKey,
    capabilities,
    readRegistry,
  ).slice(0, dashboardConfig.maxActions);
  const registryCount = Array.isArray(readRegistry?.resources)
    ? readRegistry!.resources.length
    : 0;
  const healthChecks = buildContextHealthChecks(
    {
      me,
      navigationCount: navigation.sections.length,
      commandCount: canonicalCommands.length,
      resourceCount: registryCount,
    },
    t,
  );
  const commandsHref = resolveSafeHref(appBasePath, "/commands");
  const metricResourceKeys = collectResourceKeys(visibleSections)
    .slice(0, dashboardConfig.maxMetrics);
  const userId = me.user?.id;
  const onboardingAccess = {
    capabilities,
    readRegistry,
    commands: canonicalCommands,
  };
  const onboardingSteps = onboarding
    ? selectOnboardingSteps(onboarding.steps, onboardingAccess)
    : [];
  const onboardingQueries = buildOnboardingCompletionQueries(
    onboardingSteps,
    onboardingAccess,
  );
  const readAssignedReviews =
    Boolean(userId) && metricResourceKeys.includes("manual_review_tasks");
  const [
    resourceCounts,
    shipmentReporting,
    dashboardMetricsPolicy,
    assignedReviewCount,
    onboardingCounts,
    roleLookupRows,
    work,
  ] = await Promise.all([
    fetchResourceMetrics(ui, metricResourceKeys),
    resolveShipmentReporting(dashboardConfig.shipmentReporting, appKey, readRegistry, capabilities, ui.resourceMetrics),
    loadDashboardMetricsPolicy(ui, {
      scopeType: me.access_scope?.scope_type ?? null,
      scopeId: me.access_scope?.scope_id ?? null,
    }),
    readAssignedReviews
      ? ui
          .listResource("manual_review_tasks", { assigned_to: userId }, 1, 0, null)
          .then((list) =>
            typeof list.total === "number" && Number.isFinite(list.total)
              ? list.total
              : list.items.length,
          )
          .catch(() => null)
      : Promise.resolve(null),
    fetchResourceMetrics(ui, Object.keys(onboardingQueries), {
      syntheticMetrics: onboardingQueries,
    }),
    roleLookups,
    queues.length
      ? loadDashboardWork(createServerClient({ allowCookieSet: false }), queues, workScope, searchParams)
      : null,
  ]);
  if (readAssignedReviews) {
    resourceCounts.set("manual_review_tasks.assigned", assignedReviewCount);
  }
  const commandCenterLanes = buildDashboardCommandCenterLanes({
    sections: visibleSections,
    readRegistry,
    commands: canonicalCommands,
    capabilities,
    resourceCounts,
    maxLanes: dashboardConfig.maxMetrics,
  });
  const commandCenterSummary = buildDashboardCommandCenterSummary({
    lanes: commandCenterLanes,
  });
  const missingMetricCount = Math.max(
    commandCenterSummary.metricLaneCount -
      commandCenterSummary.metricReadyCount,
    0,
  );
  const commandCenterIssues = [
    commandRegistryError
      ? {
          key: "commands",
          label: t("commandCenter.degraded.commands"),
          detail: commandRegistryError,
        }
      : null,
    readRegistryError
      ? {
          key: "resources",
          label: t("commandCenter.degraded.resources"),
          detail: readRegistryError,
        }
      : null,
    authorityConflictCount > 0
      ? {
          key: "authority",
          label: t("commandCenter.degraded.authority"),
          detail: t("commandCenter.degraded.authorityDetail", {
            count: String(authorityConflictCount),
          }),
        }
      : null,
    missingMetricCount > 0
      ? {
          key: "metrics",
          label: t("commandCenter.degraded.metrics"),
          detail: t("commandCenter.degraded.metricsDetail", {
            ready: String(commandCenterSummary.metricReadyCount),
            total: String(commandCenterSummary.metricLaneCount),
          }),
        }
      : null,
    readAssignedReviews && assignedReviewCount === null
      ? {
          key: "my-day",
          label: t("commandCenter.myDay.title"),
          detail: t("commandCenter.myDay.unavailable"),
        }
      : null,
  ].filter((issue): issue is { key: string; label: string; detail: string } =>
    Boolean(issue),
  );
  // A failed load can succeed on retry; conflicting definitions and missing lane counts are page setup
  // that only an administrator can fix, so the status says so without retry advice.
  const setupIssueCount = commandCenterIssues.filter((issue) =>
    SETUP_ISSUE_KEYS.has(issue.key),
  ).length;
  const loadIssueCount = commandCenterIssues.length - setupIssueCount;
  const workLabel = (key: string) => t(`commandCenter.work.${key}`);
  // Keep the generic summary for pages without a work queue, never as a
  // substitute for a failed filtered read.
  const workTiles = selectWorkCountTiles(
    work ? work.counts.map(row => ({ ...row, label: workLabel(row.key) })) : commandCenterLanes.map((lane) => ({
      key: lane.resourceKey,
      label: lane.resourceLabel,
      href:
        lane.readAllowed && !lane.disabledReason
          ? resolveDashboardNavigationHref(appBasePath, lane.href)
          : null,
      count: lane.metricTotal,
      detail:
        typeof lane.assignedMetricTotal === "number"
          ? t("commandCenter.myDay.assigned", {
              count:
                formatCount(lane.assignedMetricTotal, locale) ??
                String(lane.assignedMetricTotal),
            })
          : null,
    })),
  );
  // The details section names the account; its ids stay off screen and are offered only through copy actions.
  const copyIds = {
    user: stringValue(me.user?.id),
    org: stringValue(me.org?.id),
    scope: stringValue(me.access_scope?.scope_id),
    settings: stringValue(me.settings_resolution_id),
  };
  const orgName = stringValue(me.org?.name);
  // With no action the role may start, or no count to show, the command center says what the role can
  // view, from the same capability-filtered pages the modules list shows.
  const hasAllowedAction =
    actions.some((action) => action.allowed) ||
    commandCenterLanes.some(
      (lane) => lane.readAllowed && lane.allowedCommandCount > 0,
    );
  const showViewLine = !work && (!hasAllowedAction || workTiles.length === 0);
  const firstViewablePage = !showViewLine
    ? null
    : (dashboardSections
        .flatMap((section) => section.items)
        .map((item) => ({
          label: item.label,
          href: item.disabledReason
            ? null
            : resolveDashboardNavigationHref(appBasePath, item.href),
        }))
        .find((item) => item.href) ?? null);

  return (
    <PageContainer
      className="space-y-6"
      data-testid={buildTestId(testIdPrefix, "ready")}
    >
      <PageHeader
        title={t("title", { appLabel })}
        description={t("subtitle")}
      />
      {onboarding && onboardingSteps.length > 0
        ? onboarding.render(
            resolveOnboardingSteps(onboardingSteps, onboardingCounts),
          )
        : null}
      <Section
        title={t("commandCenter.title")}
        description={t("commandCenter.description")}
        variant="plain"
        collapsible
        collapseKey="dashboard.command-center"
      >
        {work ? (
          <DashboardWorkList work={work} label={workLabel} home="?"
            formatTime={iso => formatAppDateTime(iso, locale, me.timezone) ?? ""} />
        ) : null}
        {showViewLine ? (
          <p
            className="mb-4 text-sm text-ui-ink"
            data-testid={`${testIdPrefix}-view-only`}
          >
            {hasAllowedAction
              ? t("commandCenter.noWorkCounts")
              : t("commandCenter.viewOnly")}
            {firstViewablePage?.href ? (
              <>
                {" "}
                <a
                  className={`font-semibold text-ui-accent underline-offset-4 hover:underline ${focusRingClasses}`}
                  href={firstViewablePage.href}
                >
                  {t("commandCenter.viewOnlyOpen", {
                    page: firstViewablePage.label,
                  })}
                </a>
              </>
            ) : null}
          </p>
        ) : null}
        <div
          className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
          data-testid={`${testIdPrefix}-command-center`}
        >
          {workTiles.map((tile) => (
            <a
              key={tile.key}
              href={tile.href}
              className={`rounded-lg border border-ui-border/60 bg-ui-surface p-4 transition hover:bg-ui-highlight/60 ${focusRingClasses}`}
              data-testid={`${testIdPrefix}-work-count`}
            >
              <div className="text-xs font-medium text-ui-muted">
                {tile.label}
              </div>
              <div className="mt-2 text-lg font-semibold text-ui-ink">
                <bdi>{formatCount(tile.count, locale)}</bdi>
              </div>
              {tile.detail ? (
                <div className="mt-1 text-xs text-ui-muted">{tile.detail}</div>
              ) : null}
            </a>
          ))}
          {/* Data status appears only when something needs attention (#2318). */}
          {commandCenterIssues.length > 0 ? (
            <div
              className="rounded-lg border border-ui-border/60 bg-[rgb(var(--ui-warning)/0.10)] p-4"
              data-testid={`${testIdPrefix}-command-center-status`}
            >
              <div className="text-xs font-medium text-ui-muted">
                {t("commandCenter.summary.registryReadback")}
              </div>
              <div className="mt-2 text-lg font-semibold text-ui-ink">
                {t("commandCenter.summary.registryReadbackReview")}
              </div>
              {loadIssueCount > 0 ? (
                <div className="mt-1 text-xs text-ui-muted">
                  {t("commandCenter.summary.registryReadbackIssues", {
                    count: loadIssueCount,
                  })}
                </div>
              ) : null}
              {setupIssueCount > 0 ? (
                <div className="mt-1 text-xs text-ui-muted">
                  {t("commandCenter.summary.setupIssues", {
                    count: setupIssueCount,
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        {commandCenterIssues.length > 0 ? (
          <div
            className="mt-4 space-y-2 rounded-lg border border-ui-border/60 bg-[rgb(var(--ui-warning)/0.08)] p-4"
            data-testid={`${testIdPrefix}-command-center-degraded`}
          >
            {commandCenterIssues.map((issue) => (
              <div key={issue.key} className="text-sm text-ui-ink">
                <span className="font-semibold">{issue.label}</span>
                <span className="text-ui-muted"> {issue.detail}</span>
              </div>
            ))}
          </div>
        ) : null}
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          {commandCenterLanes.length === 0 ? (
            <div className="rounded-lg border border-ui-border/60 bg-ui-surface p-4 text-sm text-ui-muted shadow-sm">
              {t("commandCenter.lanes.empty")}
            </div>
          ) : (
            commandCenterLanes.map((lane) => {
              const laneCommandHref = resolveSafeHref(
                appBasePath,
                `/commands?category=${encodeURIComponent(
                  lane.commandCategory,
                )}&access=allowed`,
              );
              const laneHref = resolveDashboardNavigationHref(
                appBasePath,
                lane.href,
              );
              const disabled =
                !laneHref || Boolean(lane.disabledReason) || !lane.readAllowed;
              const disabledReason =
                lane.disabledReason ??
                (!lane.registryBacked
                  ? t("moduleUnavailable")
                  : !lane.readAllowed
                    ? t("commandCenter.lanes.permissionRequired")
                    : t("moduleUnavailable"));
              return (
                <div
                  key={lane.resourceKey}
                  className="rounded-lg border border-ui-border/60 bg-ui-surface p-5 shadow-sm"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="text-sm font-semibold text-ui-ink">
                        {lane.resourceLabel}
                      </div>
                      <div className="mt-1 text-xs text-ui-muted">
                        {lane.metricTotal === null
                          ? t("commandCenter.lanes.recordsPending")
                          : t("commandCenter.lanes.records", {
                              count: lane.metricTotal,
                            })}
                      </div>
                    </div>
                    <Badge
                      tone={
                        !commandRegistryError && lane.allowedCommandCount > 0
                          ? "accent"
                          : "neutral"
                      }
                    >
                      {commandRegistryError
                        ? t("commandCenter.summary.unavailableValue")
                        : t("commandCenter.lanes.commands", {
                            count: lane.allowedCommandCount,
                            total: lane.commandCount,
                          })}
                    </Badge>
                  </div>
                  {lane.assignedMetricTotal !== undefined ? (
                    <div className="mt-3 text-sm text-ui-ink">
                      <span className="font-semibold">
                        {t("commandCenter.myDay.title")}
                      </span>{" "}
                      {t("commandCenter.myDay.assigned", {
                        count:
                          formatCount(lane.assignedMetricTotal, locale) ??
                          t("commandCenter.lanes.metricUnavailable"),
                      })}
                    </div>
                  ) : null}
                  {lane.capability ? (
                    <div className="mt-3 text-xs text-ui-muted">
                      {t("commandCenter.lanes.capability")}{" "}
                      <span className="font-mono text-ui-ink">
                        {lane.capability}
                      </span>
                    </div>
                  ) : null}
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    {laneHref && !disabled ? (
                      <Button asChild variant="ghost">
                        <a
                          aria-label={`${t("commandCenter.lanes.openLane")}: ${lane.resourceLabel}`}
                          href={laneHref}
                        >
                          {t("commandCenter.lanes.openLane")}
                        </a>
                      </Button>
                    ) : null}
                    {lane.readAllowed &&
                    lane.allowedCommandCount > 0 &&
                    laneCommandHref ? (
                      <Button asChild>
                        <a
                          aria-label={`${t("commandCenter.lanes.openCommands")}: ${lane.resourceLabel}`}
                          href={laneCommandHref}
                        >
                          {t("commandCenter.lanes.openCommands")}
                        </a>
                      </Button>
                    ) : null}
                    {disabled ? (
                      <span className="text-xs text-ui-muted">
                        {disabledReason}
                      </span>
                    ) : null}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </Section>
      <Section
        title={t("quickActionsTitle")}
        description={t("quickActionsSubtitle")}
        variant="plain"
        collapsible
        collapseKey="dashboard.quick-actions"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          {commandsHref ? (
            <Button asChild variant="ghost">
              <a href={commandsHref}>{t("quickActionsLink")}</a>
            </Button>
          ) : (
            <span className="text-sm text-ui-muted">
              {t("quickActionsLink")}
            </span>
          )}
        </div>
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          {actions.length === 0 ? (
            <div className="rounded-lg border border-ui-border/60 bg-ui-surface p-4 text-sm text-ui-muted shadow-sm">
              {t("quickActionsEmpty")}
            </div>
          ) : (
            actions.map((action) => (
              <div
                key={action.key}
                className={cn(
                  "rounded-lg border border-ui-border/60 bg-ui-surface p-5 shadow-sm",
                  action.allowed &&
                    "border-s-2 border-s-[rgb(var(--ui-success)/0.5)]",
                )}
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="text-sm font-semibold text-ui-ink">
                      {action.label}
                    </div>
                    {action.description ? (
                      <p className="mt-2 text-xs text-ui-muted">
                        {action.description}
                      </p>
                    ) : null}
                  </div>
                  <Badge tone={action.allowed ? "accent" : "neutral"}>
                    {action.allowed
                      ? t("actionAllowed")
                      : t("actionRestricted")}
                  </Badge>
                </div>
                {action.capability ? (
                  <div className="mt-3 text-xs text-ui-muted">
                    {t("actionCapabilityLabel")}{" "}
                    <span className="font-mono text-ui-ink">
                      {action.capability}
                    </span>
                  </div>
                ) : null}
                {action.allowed ? (
                  <div className="mt-4">
                    <Button asChild>
                      <a href={action.href}>{t("actionStart")}</a>
                    </Button>
                  </div>
                ) : null}
              </div>
            ))
          )}
        </div>
      </Section>
      {shipmentReporting ? (
        <div id="shipment-reporting" data-testid={`${testIdPrefix}-shipment-reporting`}>
          <Section title={t("reporting.title")} variant="plain">
            <p className="text-sm text-ui-muted">{t("reporting.allTime")}</p>
            {shipmentReporting.unavailable ? (
              <p role="status" className="text-sm text-ui-muted">{t("reporting.partial")}</p>
            ) : null}
            <DashboardMetricsPanel
              kpis={shipmentReporting.cards.map((card) => ({
                title: t(`reporting.${card.key}`),
                value: card.value === null ? t("reporting.unavailable")
                  : card.percent ? `${card.value}%` : card.value.toLocaleString(locale),
                tone:
                  card.key === "rate" && card.value !== null
                    ? resolveDeliveryRateTone(
                        card.value,
                        dashboardMetricsPolicy.deliveryRateThresholds,
                      )
                    : undefined,
              }))}
              donutData={[]}
            />
            {shipmentReporting.statuses.length > 0 ? (
              <>
                <h3 className="mt-4 font-semibold">{t("reporting.breakdown")}</h3>
                <dl className="grid gap-2 sm:grid-cols-2">
                  {shipmentReporting.statuses.map((status) => (
                    <div key={status.key} className="flex justify-between gap-4">
                      <dt>{t.has(`reporting.statuses.${status.labelKey}`)
                        ? t(`reporting.statuses.${status.labelKey}`)
                        : status.key.replace(/[_-]+/g, " ").trim() || status.key}</dt>
                      <dd>{status.value === null ? t("reporting.unavailable")
                        : status.value.toLocaleString(locale)}</dd>
                    </div>
                  ))}
                </dl>
              </>
            ) : null}
          </Section>
        </div>
      ) : null}
      <Section
        title={t("modulesTitle")}
        variant="plain"
        collapsible
        collapseKey="dashboard.modules"
      >
        <div className="grid gap-4 lg:grid-cols-2">
          {dashboardSections.length === 0 ? (
            <div className="rounded-lg border border-ui-border/60 bg-ui-surface p-4 text-sm text-ui-muted shadow-sm">
              {t("modulesEmpty")}
            </div>
          ) : (
            dashboardSections.map((section) => (
              <div
                key={section.id}
                className="rounded-lg border border-ui-border/60 bg-ui-surface p-5 shadow-sm"
              >
                <div className="text-sm font-semibold text-ui-ink">
                  {section.label}
                </div>
                <div className="mt-4 overflow-hidden rounded-lg border border-ui-border/60 bg-ui-surface/60">
                  <div className="divide-y divide-ui-border/60">
                    {section.items.map((item) => {
                      const itemHref = resolveDashboardNavigationHref(
                        appBasePath,
                        item.href,
                      );
                      const itemReadState = resolveDashboardResourceReadState(
                        item.resourceKey,
                        readRegistry,
                        capabilities,
                      );
                      const disabled =
                        !itemHref ||
                        Boolean(item.disabledReason) ||
                        !itemReadState.readAllowed;
                      const readDisabledReason = !itemReadState.registryBacked
                        ? t("moduleUnavailable")
                        : !itemReadState.readAllowed
                          ? t("commandCenter.lanes.permissionRequired")
                          : t("moduleUnavailable");
                      const count = item.resourceKey ? resourceCounts.get(item.resourceKey) : null;
                      const countLabel = formatCount(count);
                      const meta = disabled
                        ? (item.disabledReason ?? readDisabledReason)
                        : countLabel
                          ? t("moduleRecords", { count: count ?? 0 })
                          : t("moduleOpen");
                      const content = (
                        <div className="flex items-center justify-between gap-3">
                          <div className="text-sm text-ui-ink">
                            {item.label}
                          </div>
                          <div className="text-xs text-ui-muted">{meta}</div>
                        </div>
                      );
                      if (itemHref && !disabled) {
                        return (
                          <a
                            key={item.id}
                            className={`block px-4 py-3 text-sm text-ui-ink transition hover:bg-ui-highlight/60 ${focusRingClasses}`}
                            href={itemHref}
                            data-testid={`${testIdPrefix}-module-${item.id}`}
                          >
                            {content}
                          </a>
                        );
                      }
                      return (
                        <div
                          key={item.id}
                          className="block px-4 py-3 text-sm text-ui-muted"
                        >
                          {content}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      </Section>
      {/* The closed details still give their hidden children a box below the page. Mask the
          section itself so the mask follows the visible summary or open details. */}
      <div data-evidence-mask="dashboard-identity">
        <Section
          title={t("details.title")}
          variant="plain"
          collapsible
          defaultOpen={false}
          collapseKey="dashboard.details"
          testId={`${testIdPrefix}-account-details`}
        >
          <h3 className="text-xs font-semibold text-ui-muted">
            {t("sections.overviewTitle")}
          </h3>
          <div className="mt-2 grid gap-4 lg:grid-cols-3">
            <div
              className="min-w-0 rounded-lg border border-ui-border/60 border-s-[3px] border-s-ui-accent bg-ui-accent-soft/20 p-5"
            >
              <div className="text-xs font-medium text-ui-muted">
                {t("identityTitle")}
              </div>
              <div className="mt-2 flex min-w-0 items-center gap-1">
                <div
                  className="min-w-0 break-all text-sm font-semibold text-ui-ink"
                >
                  <bdi>{formatValue(me.user?.email, t)}</bdi>
                </div>
                {copyIds.user ? (
                  <CopyFieldButton
                    value={copyIds.user}
                    label={t("details.userIdLabel")}
                    locale={locale}
                    className="opacity-100"
                  />
                ) : null}
              </div>
              <div className="mt-2 text-xs text-ui-muted">
                {t("identityRole", {
                  role: resolveUiRoleLabel(me.user?.user_type, { locale, messages, lookupRows: roleLookupRows }),
                })}
              </div>
            </div>
            <div
              className="min-w-0 rounded-lg border border-ui-border/60 border-s-[3px] border-s-[rgb(var(--ui-success))] bg-[rgb(var(--ui-success)/0.08)] p-5"
            >
              <div className="text-xs font-medium text-ui-muted">
                {t("scopeTitle")}
              </div>
              <div className="mt-2 flex min-w-0 items-center gap-1">
                <div
                  className="min-w-0 break-words text-sm font-semibold text-ui-ink"
                >
                  {resolveScopeLabel(me, t)}
                </div>
                {copyIds.scope ? (
                  <CopyFieldButton
                    value={copyIds.scope}
                    label={t("details.scopeIdLabel")}
                    locale={locale}
                    className="opacity-100"
                  />
                ) : null}
              </div>
              {orgName || copyIds.org ? (
                <div className="mt-2 flex min-w-0 items-center gap-1">
                  {orgName ? (
                    <div
                      className="min-w-0 break-words text-xs text-ui-muted"
                    >
                      {t("scopeOrg", { org: orgName })}
                    </div>
                  ) : null}
                  {copyIds.org ? (
                    <CopyFieldButton
                      value={copyIds.org}
                      label={t("details.orgIdLabel")}
                      locale={locale}
                      className="opacity-100"
                    />
                  ) : null}
                </div>
              ) : null}
            </div>
            <div className="min-w-0 rounded-lg border border-ui-border/60 border-s-[3px] border-s-[rgb(var(--ui-info))] bg-[rgb(var(--ui-info)/0.08)] p-5">
              <div className="text-xs font-medium text-ui-muted">
                {t("capabilitiesTitle")}
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Badge tone="accent">
                  {t("capabilitiesActive", { count: String(capabilities.size) })}
                </Badge>
                <Badge>
                  {t("capabilitiesResources", { count: registryCount })}
                </Badge>
              </div>
              <div className="mt-3 flex min-w-0 items-center gap-1">
                <div
                  data-testid={`${testIdPrefix}-settings-resolution`}
                  className="text-xs text-ui-muted"
                >
                  {copyIds.settings ? t("settingsWorkspace") : t("settingsDefault")}
                </div>
                {copyIds.settings ? (
                  <CopyFieldButton
                    value={copyIds.settings}
                    label={t("details.settingsIdLabel")}
                    locale={locale}
                    className="opacity-100"
                  />
                ) : null}
              </div>
            </div>
          </div>
          <h3 className="mt-6 text-xs font-semibold text-ui-muted">
            {t("contextHealthTitle")}
          </h3>
          <div
            className="mt-2 grid gap-3 sm:grid-cols-2"
            data-testid={`${testIdPrefix}-health`}
          >
            {healthChecks.map((check) => (
              <div
                key={check.id}
                className={cn(
                  "rounded-lg border border-ui-border/60 p-4",
                  check.status === "ok"
                    ? "bg-[rgb(var(--ui-success)/0.10)]"
                    : check.status === "warn"
                      ? "bg-[rgb(var(--ui-warning)/0.10)]"
                      : check.status === "error"
                        ? "bg-[rgb(var(--ui-danger)/0.10)]"
                        : "bg-ui-highlight/40",
                )}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="text-sm font-semibold text-ui-ink">
                    {check.label}
                  </div>
                  <Badge
                    tone={
                      check.status === "ok"
                        ? "success"
                        : check.status === "warn"
                          ? "warning"
                          : check.status === "error"
                            ? "danger"
                            : "neutral"
                    }
                  >
                    {check.status === "ok"
                      ? t("health.ok")
                      : check.status === "error"
                        ? t("health.blocked")
                        : t("health.review")}
                  </Badge>
                </div>
                <div className="mt-2 text-xs text-ui-muted">{check.detail}</div>
              </div>
            ))}
          </div>
        </Section>
      </div>
    </PageContainer>
  );
}
