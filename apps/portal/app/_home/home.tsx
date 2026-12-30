"use client";

import * as React from "react";
import Link from "next/link";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import { cn } from "@masarx/ui/client";
import {
  ActionButton,
  ActionLink,
  Blank,
  Card,
  Chip,
  Icon,
  Notice,
  Joined,
  PageHead,
  Pulse,
  Screen,
  type IconName,
} from "../_kit";
import {
  useFormat,
  usePortal,
  useShipmentStatus,
  type Row,
} from "../_kit/client";
import { useShipmentCounts } from "../resources/shipments/_parts/shipment-list";
import {
  detailSearch,
  SHIPMENT_VIEW_KEYS,
  shipmentList,
  viewFilters,
} from "../resources/shipments/_parts/shipment-source";
import { moneyViews } from "../money/_parts/access";
import { countFilters, isStaff, workFor, workPath } from "./work";

const text = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";
const ring =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ui-accent";
const rowLink = cn(
  "flex min-h-[52px] items-center gap-3 rounded-lg px-2 py-2 text-ui-ink no-underline hover:bg-ui-highlight",
  ring,
);

export function Home({
  greeting,
  actions,
  widgets,
  account,
  activation,
}: {
  greeting: string;
  actions: React.ReactNode;
  widgets: React.ReactNode;
  account: React.ReactNode;
  activation?: React.ReactNode;
}) {
  const t = useTranslations("portal.home");
  const { can, href, scopeType } = usePortal();
  const shipments = can("shipments.read");
  const create = can("shipments.create") || can("shipments.write");
  const work = workFor(scopeType, can);

  return (
    <Screen data-testid="portal-dashboard-ready">
      <PageHead
        title={greeting}
        actions={
          create ? (
            <>
              <ActionLink href={href("/imports/new")} icon="upload">
                {t("upload")}
              </ActionLink>
              <ActionLink
                href={href("/resources/shipments/new")}
                kind="main"
                icon="plus"
              >
                {t("new")}
              </ActionLink>
            </>
          ) : null
        }
      />
      {activation}
      {shipments ? <Counts /> : null}
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="flex min-w-0 flex-col gap-4">
          {work.length && isStaff(scopeType) ? <Waiting /> : null}
          {shipments ? (
            <>
              <Shipments kind="trouble" />
              <Shipments kind="recent" />
            </>
          ) : null}
          {!shipments && !work.length ? (
            <Card>
              <Blank>{t("noAccess")}</Blank>
            </Card>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          {work.length && !isStaff(scopeType) ? <Waiting /> : null}
          <Card title={t("quick")}>
            <nav aria-label={t("quick")} className="-mx-2 flex flex-col">
              {can("shipments.read") ? (
                <Go href={href("/tracking")} icon="pin">
                  {t("track")}
                </Go>
              ) : null}
              {can("labels.read") || can("labels.download") ? (
                <Go href={href("/labels")} icon="tag">
                  {t("labels")}
                </Go>
              ) : null}
              {can("recipients.read") ? (
                <Go href={href("/resources/recipients")} icon="users">
                  {t("recipients")}
                </Go>
              ) : null}
              {can("cod.read") &&
              !isStaff(scopeType) &&
              !can("client_statements.read") ? (
                <Go href={href("/resources/cod_entries")} icon="cash">
                  {t("cashList")}
                </Go>
              ) : null}
              {moneyViews(scopeType, can).length ? (
                <Go href={href("/money")} icon="cash">
                  {t("money")}
                </Go>
              ) : null}
              {actions}
              <Go href={href("/help")} icon="message">
                {t("help")}
              </Go>
            </nav>
          </Card>
          {widgets}
        </div>
      </div>
      {account}
    </Screen>
  );
}

export function Go({
  href,
  icon,
  children,
  end,
}: {
  href: string;
  icon?: IconName;
  children: React.ReactNode;
  end?: React.ReactNode;
}) {
  return (
    <Link href={href} className={cn(rowLink, "min-h-[44px]")}>
      {icon ? <Icon name={icon} className="text-ui-subtle" /> : null}
      <span className="min-w-0 flex-1">{children}</span>
      {end}
      <Icon name="chevronEnd" size={14} className="text-ui-subtle" />
    </Link>
  );
}

/** Four numbers, each opening the Shipments view it counts. */
function Counts() {
  const t = useTranslations("portal.home");
  const views = useTranslations("portal.shipments.views");
  const kit = useTranslations("portal.kit.list");
  const format = useFormat();
  const { href, scopeType } = usePortal();
  const counts = useShipmentCounts();
  // Staff without shipments of their own, such as a marketplace provider, start with their work instead.
  if (
    isStaff(scopeType) &&
    SHIPMENT_VIEW_KEYS.every((view) => counts[view] === 0)
  )
    return null;
  return (
    <>
      <ul
        aria-label={t("counts")}
        aria-busy={counts.loading || undefined}
        className="grid grid-cols-2 gap-px overflow-hidden rounded-2xl border border-ui-border bg-ui-border md:grid-cols-4"
      >
        {SHIPMENT_VIEW_KEYS.map((view) => {
          const count = counts[view];
          return (
            <li key={view} className="bg-ui-surface">
              <Link
                href={href(`/resources/shipments?view=${view}`)}
                data-testid="portal-dashboard-work-count"
                className={cn(
                  "block p-4 text-ui-ink no-underline hover:bg-ui-highlight",
                  ring,
                )}
              >
                <span className="block text-[13px] text-ui-muted">
                  {views(view)}
                </span>
                <span
                  className={cn(
                    "mt-1 block min-h-[32px] font-mono text-2xl font-semibold tabular-nums",
                    view === "trouble" && count ? "text-ui-danger" : undefined,
                  )}
                >
                  {count !== undefined ? (
                    <bdi>{format.number(count)}</bdi>
                  ) : counts.loading ? (
                    <Pulse className="mt-1 h-6 w-10" />
                  ) : (
                    <>
                      <span aria-hidden>–</span>
                      <span className="sr-only">{t("noCount")}</span>
                    </>
                  )}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
      {counts.failed ? (
        <Notice
          role="alert"
          tone="warning"
          actions={
            <ActionButton size="sm" icon="refresh" onClick={counts.retry}>
              {kit("retry")}
            </ActionButton>
          }
        >
          {t("countsFailed")}
        </Notice>
      ) : null}
    </>
  );
}

/** Queues with something in them. Each count is its own small read, so one slow or failed queue holds up nothing. */
function Waiting() {
  const t = useTranslations("portal.home");
  const kit = useTranslations("portal.kit.list");
  const format = useFormat();
  const { can, href, scopeType, timeZone } = usePortal();
  const today = new Date().toLocaleDateString("en-CA", { timeZone });
  const work = workFor(scopeType, can);
  const results = useQueries({
    queries: work.map((entry) => ({
      queryKey: ["portal-home-count", entry.key],
      queryFn: async () =>
        (
          await createUiClient().resourceMetrics(
            entry.resource,
            countFilters(entry, today),
            ["id"],
          )
        ).total,
    })),
  });
  const rows = work
    .map((entry, index) => ({ entry, count: results[index]?.data ?? 0 }))
    .filter((row) => row.count > 0);
  const failed = results.filter((result) => result.isError);
  const loading = results.some((result) => result.isPending);
  if (!isStaff(scopeType) && !rows.length && !failed.length) return null;
  return (
    <Card
      title={t("waiting")}
      aria-busy={loading || undefined}
      data-testid="portal-dashboard-command-center"
    >
      {rows.length ? (
        <ul
          className={cn(
            "-mx-2 grid gap-x-4",
            isStaff(scopeType) && "sm:grid-cols-2",
          )}
        >
          {rows.map(({ entry, count }) => (
            <li key={entry.key}>
              <Go
                href={href(workPath(entry))}
                end={
                  <bdi className="font-mono text-base font-semibold tabular-nums">
                    {format.number(count)}
                  </bdi>
                }
              >
                {t(`work.${entry.key}`)}
              </Go>
            </li>
          ))}
        </ul>
      ) : null}
      {loading && !rows.length ? (
        <div
          role="status"
          aria-label={kit("loading")}
          className="space-y-4 py-2"
        >
          <Pulse className="h-3 w-2/3" />
          <Pulse className="h-3 w-1/2" />
        </div>
      ) : null}
      {!loading && !rows.length && !failed.length ? (
        <p className="py-2 text-ui-muted">{t("nothingWaiting")}</p>
      ) : null}
      {!loading && failed.length ? (
        <div
          role="alert"
          className="mt-2 flex flex-wrap items-center gap-3 text-ui-muted"
        >
          <span className="flex-1">
            {t("workFailed", { count: failed.length })}
          </span>
          <ActionButton
            size="sm"
            icon="refresh"
            onClick={() => failed.forEach((result) => void result.refetch())}
          >
            {kit("retry")}
          </ActionButton>
        </div>
      ) : null}
    </Card>
  );
}

const LIMIT = 5;

function Shipments({ kind }: { kind: "trouble" | "recent" }) {
  const t = useTranslations("portal.home");
  const kit = useTranslations("portal.kit.list");
  const format = useFormat();
  const status = useShipmentStatus();
  const { can, href } = usePortal();
  const query = useQuery({
    queryKey: ["portal-home-shipments", kind],
    queryFn: () =>
      createUiClient().listResource(
        shipmentList.resource,
        kind === "trouble" ? viewFilters("trouble") : {},
        LIMIT,
        0,
        shipmentList.sort,
      ),
  });
  const view = kind === "trouble" ? "?view=trouble" : "";
  const rows = (query.data?.items ?? []) as Row[];
  // With nothing wrong there is nothing to say; the count above already reads zero.
  if (kind === "trouble" && query.isSuccess && !rows.length) return null;
  return (
    <Card
      title={t(kind)}
      actions={
        <Link
          href={href(`/resources/shipments${view}`)}
          className="-my-2.5 inline-flex min-h-[44px] items-center rounded px-1 text-ui-accent underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent md:-my-0.5 md:min-h-[28px]"
        >
          {t("seeAll")}
          <span className="sr-only">: {t(kind)}</span>
        </Link>
      }
      data-testid={`portal-dashboard-${kind}`}
    >
      {query.isError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 text-ui-muted"
        >
          <span className="flex-1">{t("shipmentsFailed")}</span>
          <ActionButton
            size="sm"
            icon="refresh"
            onClick={() => void query.refetch()}
          >
            {kit("retry")}
          </ActionButton>
        </div>
      ) : query.isPending ? (
        <div
          role="status"
          aria-label={kit("loading")}
          className="space-y-6 py-3"
        >
          {[70, 55, 62].map((width) => (
            <Pulse key={width} className="h-3" style={{ width: `${width}%` }} />
          ))}
        </div>
      ) : rows.length ? (
        <ul
          className="-mx-2 divide-y divide-ui-border/60"
          data-evidence-mask="record-id"
        >
          {rows.map((row) => {
            const chip = status(row.status);
            const tracking = text(row.tracking_number);
            const recipient = text(row.recipient_label);
            const line = [
              recipient ? tracking : text(row.client_reference_number),
              text(row.destination_city),
            ].filter(Boolean);
            return (
              <li key={text(row.id)}>
                <Link
                  href={href(
                    `/resources/shipments${detailSearch(view, text(row.id))}`,
                  )}
                  className={rowLink}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">
                      <bdi>{recipient || tracking}</bdi>
                    </span>
                    <span className="block truncate text-[13px] text-ui-subtle">
                      <Joined parts={line} />
                    </span>
                  </span>
                  <span className="text-[13px] text-ui-subtle max-sm:hidden">
                    <bdi>{format.day(row.promised_delivery_date)}</bdi>
                  </span>
                  <Chip tone={chip.tone}>{chip.label}</Chip>
                </Link>
              </li>
            );
          })}
        </ul>
      ) : (
        <Blank
          action={
            can("shipments.create") || can("shipments.write") ? (
              <ActionLink href={href("/resources/shipments/new")} icon="plus">
                {t("new")}
              </ActionLink>
            ) : null
          }
        >
          {t("noShipments")}
        </Blank>
      )}
    </Card>
  );
}
