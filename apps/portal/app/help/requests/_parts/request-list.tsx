"use client";

import { useTranslations } from "next-intl";
import { ActionLink, Blank, Card, Chip, PageHead, Screen } from "../../../_kit";
import { useFormat, usePortal, Workbench } from "../../../_kit/client";
import {
  canAskSupport,
  REQUESTS,
  text,
  trackingOf,
  useRequestWords,
} from "./requests";
import { Conversation } from "./request-view";

export function RequestList() {
  const t = useTranslations("portal.requests");
  const words = useRequestWords();
  const format = useFormat();
  const { can, href, scopeType } = usePortal();
  const back = { href: href("/help"), label: t("support") };
  const ask = canAskSupport(scopeType, can) ? (
    <ActionLink
      href={href(`${REQUESTS}/new`)}
      kind="main"
      icon="plus"
      data-testid="portal-support-request-new"
    >
      {t("new.open")}
    </ActionLink>
  ) : null;

  if (!can("support.read")) {
    return (
      <Screen data-testid="portal-support-requests-denied">
        <PageHead title={t("title")} back={back} actions={ask} />
        <Card>
          <Blank>{t("denied")}</Blank>
        </Card>
      </Screen>
    );
  }
  return (
    <Screen data-testid="portal-support-requests-ready">
      <PageHead title={t("title")} back={back} actions={ask} />
      <Workbench
        id="support-requests"
        label={t("title")}
        source={{
          resource: "support_cases",
          pageSearch: t("search"),
          sort: { key: "opened_at", direction: "desc" },
        }}
        rowId={(row) => text(row.id)}
        title={words.name}
        status={(row) => words.status(row.status)}
        sub={(row) => <bdi className="font-mono">{trackingOf(row)}</bdi>}
        subEnd={(row) => format.dateTime(row.opened_at)}
        views={[
          {
            key: "open",
            label: t("views.open"),
            filters: { status: ["open", "in_progress"] },
          },
          {
            key: "over",
            label: t("views.over"),
            filters: { status: ["resolved", "closed", "canceled"] },
          },
          { key: "all", label: t("views.all") },
        ]}
        columns={[
          { key: "subject", label: t("columns.subject"), value: words.name },
          {
            key: "status",
            label: t("columns.status"),
            value: (row) => words.status(row.status).label,
            cell: (row) => (
              <Chip tone={words.status(row.status).tone}>
                {words.status(row.status).label}
              </Chip>
            ),
          },
          {
            key: "tracking_number",
            label: t("columns.shipment"),
            mono: true,
            value: trackingOf,
          },
          {
            key: "opened_at",
            label: t("columns.opened"),
            sortable: true,
            value: (row) => format.dateTime(row.opened_at),
          },
          {
            key: "closed_at",
            label: t("columns.closed"),
            hidden: true,
            value: (row) => format.dateTime(row.closed_at),
          },
        ]}
        groups={["status"]}
        panel={(row) => (
          <>
            <Conversation key={text(row.id)} row={row} />
            <ActionLink
              size="sm"
              href={href(`${REQUESTS}?id=${encodeURIComponent(text(row.id))}`)}
            >
              {t("openPage")}
            </ActionLink>
          </>
        )}
        empty={t("empty")}
        emptyAction={ask}
        testId="portal-support-requests-table"
      />
    </Screen>
  );
}
