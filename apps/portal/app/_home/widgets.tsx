import { cache } from "react";
import { createUiServerClient } from "@masarx/api/server";
import {
  normalizeNavigation,
  type UiDashboardConfig,
  type UiMe,
  type UiNavigation,
} from "@masarx/api";
import { getUiDefaults } from "@masarx/config";
import {
  createUiTranslator,
  hasCapability,
  localizeNavigation,
  resolveCapabilitySet,
  Section,
} from "@masarx/ui";
import { CopyFieldButton } from "@masarx/ui/client";
import { fetchCommandRegistry } from "../../../../packages/ui/src/command-registry";
import { resolveCommandHref } from "../../../../packages/ui/src/command-utils";
import { normalizeAppHref } from "../../../../packages/ui/src/navigation-paths";
import { buildContextHealthChecks } from "../../../../packages/ui/src/context-health";
import { resolveShipmentReporting } from "../../../../packages/ui/src/dashboard-shipment-reporting";
import {
  buildDashboardSections,
  commandResourceReadAllowed,
  normalizeDashboardCommands,
  resolveDashboardResourceReadState,
  selectDashboardSections,
} from "../../../../packages/ui/src/dashboard-utils";
import { fetchResourceMetrics } from "../../../../packages/ui/src/metrics-fetch";
import { resolveUiRoleLabel } from "../../../../packages/ui/src/role-label";
import { resolveSafeHref } from "../../../../packages/ui/src/url-guard";
import { Card, Chip, Facts, Notice } from "../_kit";
import { Go } from "./home";
import { isStaff } from "./work";

type Context = {
  me: UiMe | null;
  navigation: UiNavigation;
  basePath: string;
  locale: string;
  t: (key: string, values?: Record<string, string | number>) => string;
};

const limit = (value: unknown, fallback: number, max: number) => {
  const parsed = Number(value ?? fallback);
  return Number.isFinite(parsed)
    ? Math.min(Math.max(Math.floor(parsed), 1), max)
    : fallback;
};

/** What the organization set up for this page. Read once per request; every part copes with a part that failed. */
const readSetup = cache(async () => {
  const ui = createUiServerClient();
  const [config, registry, commands] = await Promise.all([
    ui.dashboardConfig().catch(() => null),
    ui.readRegistry().catch(() => null),
    fetchCommandRegistry(ui),
  ]);
  const raw = (
    config && typeof config === "object" ? config : {}
  ) as UiDashboardConfig;
  const defaults = getUiDefaults().dashboard;
  return {
    registry,
    commands: normalizeDashboardCommands(commands.commands),
    failed: !registry || Boolean(commands.error) || !config,
    maxSections: limit(raw.max_sections, defaults.maxSections, 20),
    maxItems: limit(raw.max_items_per_section, defaults.maxItemsPerSection, 50),
    maxActions: limit(raw.max_actions, defaults.maxActions, 20),
    maxMetrics: limit(raw.max_metrics, defaults.maxMetrics, 50),
    reporting: raw.shipment_reporting,
  };
});

/** Commands the organization offers in the Portal that this person may start. */
export async function ConfiguredActions({ me, basePath }: Context) {
  const { commands, registry, maxActions } = await readSetup();
  const capabilities = resolveCapabilitySet(me?.capabilities ?? []);
  const rows = commands
    .flatMap((command) => {
      const href = resolveCommandHref(command, basePath, "portal");
      const allowed =
        hasCapability(capabilities, command.capability ?? null) &&
        commandResourceReadAllowed(command, registry, capabilities);
      // The page already opens the list itself; a command that only leads there would promise more than it does.
      return href && allowed && !href.endsWith("/resources/shipments")
        ? [{ key: command.key, label: command.label ?? command.key, href }]
        : [];
    })
    .slice(0, maxActions);
  return rows.map((row) => (
    <Go key={row.key} href={row.href} icon="edit">
      {row.label}
    </Go>
  ));
}

/** Menu settings may still carry the "/portal" prefix from when both apps shared one host. */
function menuHref(href: string | null | undefined, basePath: string) {
  const safe = resolveSafeHref("", href ?? "");
  return safe ? normalizeAppHref(safe, basePath) : basePath || "/";
}

const ON_PAGE = new Set(["shipments", "labels"]);

/** The organization's own report and the lists its menu puts first, with their totals. */
export async function ConfiguredWidgets({
  me,
  navigation,
  basePath,
  locale,
  t,
}: Context) {
  const setup = await readSetup();
  const ui = createUiServerClient();
  const capabilities = resolveCapabilitySet(me?.capabilities ?? []);
  // Senders and clients have a short menu of their own; repeating it here would only add noise.
  const lists = !isStaff(me?.access_scope?.scope_type ?? null)
    ? []
    : selectDashboardSections(
        buildDashboardSections(
          localizeNavigation(normalizeNavigation(navigation), locale).sections,
          {
            capabilities,
            maxItemsPerSection: Number.POSITIVE_INFINITY,
            maxSections: Number.POSITIVE_INFINITY,
          },
        ),
        {
          includeItem: (item) =>
            Boolean(item.resourceKey) &&
            !ON_PAGE.has(item.resourceKey ?? "") &&
            !item.disabledReason &&
            Boolean(item.href && resolveSafeHref("", item.href)) &&
            resolveDashboardResourceReadState(
              item.resourceKey,
              setup.registry,
              capabilities,
            ).readAllowed,
          maxItemsPerSection: setup.maxItems,
          maxSections: setup.maxSections,
        },
      )
        .flatMap((section) => section.items)
        .slice(0, setup.maxMetrics);
  const [counts, report] = await Promise.all([
    fetchResourceMetrics(
      ui,
      lists.map((item) => item.resourceKey ?? ""),
    ),
    resolveShipmentReporting(
      setup.reporting,
      "portal",
      setup.registry,
      capabilities,
      ui.resourceMetrics,
    ),
  ]);
  const number = new Intl.NumberFormat(
    locale.startsWith("ar") ? "ar-SA-u-nu-latn" : locale,
  );
  const shared = createUiTranslator("ui.dashboard.reporting", { locale });
  return (
    <>
      {setup.failed ? (
        <Notice role="alert" tone="warning">
          {t("setupFailed")}
        </Notice>
      ) : null}
      {report ? (
        <Card
          title={t("report")}
          id="shipment-reporting"
          data-testid="portal-dashboard-shipment-reporting"
        >
          {report.unavailable ? (
            <p role="status" className="mb-2 text-[13px] text-ui-subtle">
              {t("reportPartial")}
            </p>
          ) : null}
          <Facts
            items={[
              ...report.cards.map((card) => ({
                label: shared(card.key),
                value:
                  card.value === null
                    ? shared("unavailable")
                    : card.percent
                      ? `${number.format(card.value)}%`
                      : number.format(card.value),
              })),
              ...report.statuses.map((status) => ({
                label: shared.has(`statuses.${status.labelKey}`)
                  ? shared(`statuses.${status.labelKey}`)
                  : status.key.replace(/[_-]+/g, " "),
                value:
                  status.value === null
                    ? shared("unavailable")
                    : number.format(status.value),
              })),
            ]}
          />
        </Card>
      ) : null}
      {lists.length ? (
        <Card title={t("lists")} data-testid="portal-dashboard-lists">
          <nav aria-label={t("lists")} className="-mx-2 flex flex-col">
            {lists.map((item) => {
              const count = counts.get(item.resourceKey ?? "");
              return (
                <Go
                  key={item.id}
                  href={menuHref(item.href, basePath)}
                  end={
                    typeof count === "number" ? (
                      <bdi className="font-mono text-ui-muted">
                        {number.format(count)}
                      </bdi>
                    ) : null
                  }
                >
                  {item.label}
                </Go>
              );
            })}
          </nav>
        </Card>
      ) : null}
    </>
  );
}

/** Who is signed in, what they see, and whether the setup behind it is sound. Closed until someone needs it. */
export async function AccountDetails({ me, navigation, locale, t }: Context) {
  const setup = await readSetup();
  const shared = createUiTranslator("ui.dashboard", { locale });
  const checks = buildContextHealthChecks(
    {
      me,
      navigationCount: normalizeNavigation(navigation).sections.length,
      commandCount: setup.commands.length,
      resourceCount: setup.registry?.resources?.length ?? 0,
    },
    shared,
  );
  const copy = (value: string | null | undefined, label: string) =>
    value ? (
      <CopyFieldButton
        value={value}
        label={shared(`details.${label}`)}
        locale={locale}
        className="shrink-0 opacity-100 max-md:h-11 max-md:w-11"
      />
    ) : null;
  const line = (value: string, button: React.ReactNode) => (
    <span className="inline-flex max-w-full items-center gap-1">
      <span className="min-w-0 break-words">{value}</span>
      {button}
    </span>
  );
  return (
    <div data-evidence-mask="dashboard-identity">
      <Section
        title={t("account")}
        variant="plain"
        collapsible
        defaultOpen={false}
        collapseKey="dashboard.details"
        testId="portal-dashboard-account-details"
      >
        <div className="grid gap-x-8 text-sm md:grid-cols-2">
          <Facts
            items={[
              {
                label: t("signedIn"),
                value: line(
                  me?.user?.email ?? "",
                  copy(me?.user?.id, "userIdLabel"),
                ),
              },
              {
                label: t("role"),
                value: resolveUiRoleLabel(me?.user?.user_type, { locale }),
              },
              {
                label: t("organization"),
                value: line(
                  me?.org?.name ?? "",
                  copy(me?.org?.id, "orgIdLabel"),
                ),
              },
              {
                label: t("access"),
                value: line(
                  me?.access_scope?.scope_label ?? "",
                  copy(me?.access_scope?.scope_id, "scopeIdLabel"),
                ),
              },
              {
                label: t("setup"),
                value: line(
                  shared(
                    me?.settings_resolution_id
                      ? "settingsWorkspace"
                      : "settingsDefault",
                  ),
                  copy(me?.settings_resolution_id, "settingsIdLabel"),
                ),
              },
            ].filter((item) => item.value)}
          />
          <ul
            className="divide-y divide-ui-border/60"
            data-testid="portal-dashboard-health"
          >
            {checks.map((check) => (
              <li
                key={check.id}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2"
              >
                <span className="min-w-0 flex-1">
                  <span className="block">{check.label}</span>
                  <span className="block break-words text-[13px] text-ui-subtle">
                    {check.detail}
                  </span>
                </span>
                <Chip
                  tone={
                    check.status === "ok"
                      ? "success"
                      : check.status === "warn"
                        ? "warning"
                        : "danger"
                  }
                >
                  {shared(
                    check.status === "ok"
                      ? "health.ok"
                      : check.status === "error"
                        ? "health.blocked"
                        : "health.review",
                  )}
                </Chip>
              </li>
            ))}
          </ul>
        </div>
      </Section>
    </div>
  );
}
