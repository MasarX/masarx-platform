"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createUiClient } from "@masarx/api";
import {
  ActionButton,
  ActionLink,
  Blank,
  Card,
  Chip,
  Facts,
  Notice,
  PageHead,
  Screen,
} from "../../_kit";
import { useFormat, usePortal, Workbench, type Row } from "../../_kit/client";
import { ActionDialog } from "./dialog";
import {
  accepted,
  amountOf,
  ENDED,
  isUuid,
  lowestOfferId,
  OPEN,
  rec,
  recs,
  str,
  WON,
} from "./records";
import { joinFacts } from "../_partner/records";
import { useCatalog, useNames, useWords, useWorkspace } from "./words";

const STATUSES = ["draft", ...OPEN, ...WON, ...ENDED];

/** How many offers each request on the page has. Left blank if the server cut the answer short. */
function useOfferCounts(enabled: boolean) {
  const [counts, setCounts] = React.useState<Record<string, number>>({});
  const load = (rows: Row[]) => {
    const ids = rows.map((row) => str(row.id)).filter(Boolean);
    if (!enabled || !ids.length) return;
    createUiClient()
      .listResource(
        "marketplace_offers",
        {
          type: "group",
          op: "and",
          rules: [{ type: "rule", key: "request_id", op: "eq", value: ids }],
        },
        1000,
        0,
        null,
      )
      .then(({ items = [], total }) => {
        if (typeof total === "number" && total > items.length) return;
        const next: Record<string, number> = Object.fromEntries(
          ids.map((id) => [id, 0]),
        );
        for (const offer of items) {
          const id = str(offer.request_id);
          if (str(offer.status) !== "withdrawn" && id in next)
            next[id] = next[id]! + 1;
        }
        setCounts((current) => ({ ...current, ...next }));
      })
      .catch(() => undefined);
  };
  return { counts, load };
}

export function RequestList() {
  const t = useTranslations("portal.marketplace");
  const { can, href, organization } = usePortal();
  const format = useFormat();
  const words = useWords();
  const { kinds } = useCatalog();
  const partners = useNames("marketplace_participants");
  const offers = useOfferCounts(can("marketplace_offers.read"));
  const [requesters, setRequesters] = React.useState<string[]>([]);
  const [bulk, setBulk] = React.useState<{
    action: "share" | "close";
    rows: Row[];
  } | null>(null);
  const [done, setDone] = React.useState("");
  const own = (row: Row) =>
    str(row.requester_organization_id) === organization?.id;
  // An organization outside the network has no name to show here.
  const others = requesters.some(
    (id) => id !== organization?.id && partners.name(id),
  );
  const asker = requesters.includes(organization?.id ?? "");
  const canWrite = can("marketplace_requests.write");
  const detail = (row: Row) => href(`/marketplace/requests/${str(row.id)}`);
  const kind = (key: unknown) =>
    words.kind(key, kinds.find((entry) => entry.key === key)?.label);
  const status = (row: Row) => words.status("request", row.status);
  const seenBy = (row: Row) =>
    str(row.release_state)
      ? t(`audience.${str(row.release_state) as "public"}`)
      : "";
  const closes = (row: Row) => {
    if (row.status === "draft") return t("requests.notPosted");
    return (
      (OPEN.includes(str(row.status)) && words.timeLeft(row.expires_at)) ||
      t("requests.closed")
    );
  };

  if (!can("marketplace_requests.read")) {
    return (
      <Screen>
        <PageHead title={t("requests.title")} />
        <Card>
          <Blank>{t("notAllowed")}</Blank>
        </Card>
      </Screen>
    );
  }
  return (
    <Screen data-testid="portal-marketplace-requests-ready">
      <PageHead
        title={t("requests.title")}
        actions={
          canWrite ? (
            <ActionLink
              href={href("/marketplace/requests/new")}
              kind="main"
              icon="plus"
            >
              {t("requests.new")}
            </ActionLink>
          ) : null
        }
      />
      <div aria-live="polite" className="empty:hidden">
        {done ? (
          <Notice tone="success" icon="check">
            {done}
          </Notice>
        ) : null}
      </div>
      <Workbench
        id="marketplace-requests"
        label={t("requests.title")}
        testId="portal-marketplace-requests-table"
        source={{
          resource: "marketplace_requests",
          searchKeys: ["title", "summary"],
          sort: { key: "created_at", direction: "desc" },
        }}
        onRows={(rows) => {
          setRequesters(rows.map((row) => str(row.requester_organization_id)));
          partners.load(rows.map((row) => row.requester_organization_id));
          offers.load(rows.filter(own));
        }}
        rowId={(row) => str(row.id)}
        title={(row) => str(row.title)}
        status={status}
        sub={(row) =>
          joinFacts(
            kind(row.request_kind_key),
            others ? partners.name(row.requester_organization_id) : seenBy(row),
          )
        }
        subEnd={closes}
        alert={(row) => row.status === "expired" || row.status === "disputed"}
        views={[
          { key: "all", label: t("requests.views.all") },
          {
            key: "offers",
            label: t("requests.views.offers"),
            filters: { status: "negotiation" },
          },
          {
            key: "open",
            label: t("requests.views.open"),
            filters: { status: "published" },
          },
          {
            key: "awarded",
            label: t("requests.views.awarded"),
            filters: { status: WON },
          },
          ...(canWrite
            ? [
                {
                  key: "drafts",
                  label: t("requests.views.drafts"),
                  filters: { status: "draft" },
                },
              ]
            : []),
        ]}
        filters={[
          {
            key: "status",
            label: t("columns.status"),
            options: STATUSES.map((value) => ({
              value,
              label: words.status("request", value).label,
            })),
          },
          ...(kinds.length
            ? [
                {
                  key: "request_kind_key",
                  label: t("columns.work"),
                  options: kinds.map(({ key }) => ({
                    value: key,
                    label: kind(key),
                  })),
                },
              ]
            : []),
          {
            key: "release_state",
            label: t("columns.seenBy"),
            options: (
              ["private_pool", "curated_network", "public"] as const
            ).map((value) => ({ value, label: t(`audience.${value}`) })),
          },
        ]}
        groups={["status", "request_kind_key", "release_state"]}
        columns={[
          {
            key: "title",
            label: t("columns.request"),
            sortable: true,
            cell: (row) => (
              <span className="block min-w-44 max-w-80 truncate">
                {str(row.title)}
              </span>
            ),
          },
          {
            key: "request_kind_key",
            label: t("columns.work"),
            sortable: true,
            value: (row) => kind(row.request_kind_key),
          },
          ...(others
            ? [
                {
                  key: "requester_organization_id",
                  label: t("columns.from"),
                  value: (row: Row) =>
                    partners.name(row.requester_organization_id),
                },
              ]
            : []),
          {
            key: "status",
            label: t("columns.status"),
            sortable: true,
            value: (row) => status(row).label,
            cell: (row) => (
              <Chip tone={status(row).tone}>{status(row).label}</Chip>
            ),
          },
          // Only the company that asked sees how many offers came in.
          ...(asker
            ? [
                {
                  key: "offers",
                  label: t("columns.offers"),
                  mono: true,
                  align: "end" as const,
                  value: (row: Row) =>
                    own(row) && str(row.id) in offers.counts
                      ? format.number(offers.counts[str(row.id)])
                      : "",
                },
              ]
            : []),
          ...(!requesters.length || asker
            ? [
                {
                  key: "release_state",
                  label: t("columns.seenBy"),
                  sortable: true,
                  value: seenBy,
                },
              ]
            : []),
          {
            key: "expires_at",
            label: t("columns.closes"),
            sortable: true,
            value: closes,
          },
          {
            key: "published_at",
            label: t("columns.posted"),
            sortable: true,
            hidden: true,
            value: (row) => format.dateTime(row.published_at),
          },
          {
            key: "created_at",
            label: t("columns.created"),
            sortable: true,
            hidden: true,
            value: (row) => format.dateTime(row.created_at),
          },
        ]}
        href={detail}
        panel={(row) => (
          <RequestPeek
            row={row}
            href={detail(row)}
            kind={kind(row.request_kind_key)}
            seenBy={seenBy(row)}
            closes={closes(row)}
            from={partners.name(row.requester_organization_id)}
          />
        )}
        bulk={
          canWrite
            ? [
                {
                  label: t("bulk.share"),
                  icon: "users",
                  run: (rows) => setBulk({ action: "share", rows }),
                },
                {
                  label: t("bulk.close"),
                  icon: "x",
                  run: (rows) => setBulk({ action: "close", rows }),
                },
              ]
            : []
        }
        empty={t("requests.empty")}
        emptyAction={
          canWrite ? (
            <ActionLink href={href("/marketplace/requests/new")} icon="plus">
              {t("requests.new")}
            </ActionLink>
          ) : null
        }
      />
      {bulk ? (
        <BulkDialog
          {...bulk}
          onClose={() => setBulk(null)}
          onDone={(message) => {
            setDone(message);
            setBulk(null);
          }}
        />
      ) : null}
    </Screen>
  );
}

/** Side panel: the request, its own fields and the best offer, without leaving the list. */
function RequestPeek({
  row,
  href,
  kind,
  seenBy,
  closes,
  from,
}: {
  row: Row;
  href: string;
  kind: string;
  seenBy: string;
  closes: string;
  from: string;
}) {
  const t = useTranslations("portal.marketplace");
  const words = useWords();
  const { fieldTitle } = useCatalog();
  const { organization } = usePortal();
  const own = str(row.requester_organization_id) === organization?.id;
  const workspace = useWorkspace(str(row.id));
  const offers = recs(workspace.data?.offers);
  const live = offers.filter((offer) => str(offer.status) !== "withdrawn");
  const lowest =
    live.length === 1 && amountOf(live[0]!) !== null
      ? live[0]
      : offers.find((offer) => offer.id === lowestOfferId(offers));
  const details = Object.entries(
    rec(rec(workspace.data?.request).request_details),
  ).map(([key, value]) => ({
    label: words.field(key, fieldTitle(row.request_kind_key, key)),
    value: words.value(value),
  }));
  return (
    <>
      {str(row.summary) ? (
        <p className="break-words text-ui-muted">
          <bdi>{str(row.summary)}</bdi>
        </p>
      ) : null}
      <div>
        <ActionLink href={href}>
          {OPEN.includes(str(row.status)) && live.length > 1
            ? t("requests.compare")
            : t("requests.open")}
        </ActionLink>
      </div>
      <Facts
        items={[
          { label: t("columns.work"), value: kind },
          { label: t("columns.from"), value: own ? "" : from },
          ...details,
          { label: t("columns.seenBy"), value: seenBy },
          { label: t("columns.closes"), value: closes },
          {
            label: t("columns.offers"),
            value: workspace.isSuccess && own ? words.value(live.length) : "",
          },
          {
            label: t("requests.lowest"),
            value:
              own && lowest
                ? [words.price(lowest), words.per(lowest)]
                    .filter(Boolean)
                    .join(" ")
                : "",
          },
        ].filter((item) => item.value)}
      />
      {workspace.isPending ? (
        <p role="status" className="text-ui-subtle">
          {t("loading")}
        </p>
      ) : null}
      {workspace.isError ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-2 text-ui-muted"
        >
          {t("requests.peekFailed")}
          <ActionButton
            size="sm"
            icon="refresh"
            onClick={() => void workspace.refetch()}
          >
            {t("retry")}
          </ActionButton>
        </div>
      ) : null}
    </>
  );
}

function BulkDialog({
  action,
  rows,
  onClose,
  onDone,
}: {
  action: "share" | "close";
  rows: Row[];
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const t = useTranslations("portal.marketplace");
  const { organization } = usePortal();
  const queries = useQueryClient();
  const [failed, setFailed] = React.useState<Row[]>([]);
  const fits = (row: Row) => {
    if (
      !isUuid(str(row.id)) ||
      str(row.requester_organization_id) !== organization?.id
    )
      return false;
    return action === "share"
      ? OPEN.includes(str(row.status)) && row.release_state === "private_pool"
      : ["draft", ...OPEN].includes(str(row.status));
  };
  const targets = failed.length ? failed : rows.filter(fits);
  const run = useMutation({
    mutationFn: async () => {
      const ui = createUiClient();
      const missed: Row[] = [];
      for (const row of targets) {
        const requestId = str(row.id);
        try {
          accepted(
            action === "share"
              ? await ui.marketplaceRequestRelease({
                  requestId,
                  releaseState: "curated_network",
                  metadata: { source: "portal.marketplace.requests.bulk" },
                })
              : await ui.marketplaceCancelRequest({ requestId }),
          );
        } catch {
          missed.push(row);
        }
      }
      return missed;
    },
    onSuccess: (missed) => {
      void queries.invalidateQueries({
        queryKey: ["portal-list", "marketplace_requests"],
      });
      void queries.invalidateQueries({ queryKey: ["marketplace-request"] });
      if (missed.length) setFailed(missed);
      else onDone(t(`bulk.${action}Done`, { count: targets.length }));
    },
  });
  return (
    <ActionDialog
      testId="portal-marketplace-requests-bulk"
      title={t(`bulk.${action}Title`, { count: targets.length })}
      note={targets.length ? t(`bulk.${action}Note`) : t(`bulk.${action}None`)}
      action={failed.length ? t("retry") : t(`bulk.${action}`)}
      kind={action === "close" ? "danger" : "main"}
      busy={run.isPending}
      disabled={!targets.length}
      error={
        failed.length && !run.isPending
          ? t("bulk.failed", { count: failed.length })
          : null
      }
      onClose={onClose}
      onConfirm={() => run.mutate()}
    >
      {!failed.length && targets.length && targets.length < rows.length ? (
        <p className="text-ui-muted">
          {t("bulk.skipped", { count: rows.length - targets.length })}
        </p>
      ) : null}
      {targets.length ? (
        <ul className="max-h-40 list-disc overflow-y-auto ps-5">
          {targets.map((row) => (
            <li key={str(row.id)}>
              <bdi>{str(row.title)}</bdi>
            </li>
          ))}
        </ul>
      ) : null}
    </ActionDialog>
  );
}
