"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { ActionButton, ActionLink, Chip, Facts, PageHead, Screen, type Tone } from "../../../_kit";
import { useFormat, usePortal, Workbench, type Row } from "../../../_kit/client";
import { NoAccess, useStatus } from "../../_partner/shared";
import { useContractDirectory, useSettlementEvents } from "../../_partner/queries";
import { record, settlementAmount, settlementKind, text, type Json } from "../../_partner/records";

const TONES: Record<NonNullable<ReturnType<typeof settlementKind>>, Tone> = {
  pay: "neutral",
  receive: "success",
  payReversed: "danger",
  receiveReversed: "danger",
};

const contractOf = (row: Row) => text(record(row.metadata).marketplace_contract_id) || text(row.subject_id);

export function SettlementList() {
  const t = useTranslations("portal.contracts");
  const { can, href } = usePortal();
  const format = useFormat();
  const statusOf = useStatus();
  const cache = useQueryClient();
  const allowed = can("marketplace_contracts.read");
  const contracts = useContractDirectory(allowed);
  const byId = React.useMemo(() => new Map((contracts.data?.rows ?? []).map((row) => [text(row.id), row])), [contracts.data]);

  const name = (row: Row) => byId.get(contractOf(row))?.name || (contracts.isPending ? "…" : t("payments.untitled", { date: format.date(row.created_at) }));
  const company = (row: Row) => byId.get(contractOf(row))?.company ?? "";
  const kind = (row: Row) => {
    const key = settlementKind(row);
    return key ? { label: t(`payments.kinds.${key}`), tone: TONES[key] } : statusOf(row.kind);
  };
  const detail = (row: Row) => href(`/marketplace/contracts/${contractOf(row)}?tab=payments`);
  const loadedAmount = (row: Row) => {
    const found = settlementAmount(row, cache.getQueryData<Json[]>(["marketplace-settlement", contractOf(row)]) ?? []);
    return found ? format.money(found.amount, found.currency) : "";
  };

  return (
    <Screen data-testid="portal-marketplace-settlements-ready">
      <PageHead title={t("payments.title")} />
      {!allowed ? (
        <NoAccess>{t("payments.noAccess")}</NoAccess>
      ) : (
        <Workbench
          id="marketplace-settlements"
          label={t("payments.title")}
          source={{
            resource: "marketplace_settlement_batches",
            filters: { scope_type: "marketplace_contract" },
            sort: { key: "created_at", direction: "desc" },
            pageSize: 25,
          }}
          rowId={(row) => text(row.id)}
          title={name}
          status={kind}
          sub={company}
          subEnd={(row) => <Amount row={row} />}
          alert={(row) => kind(row).tone === "danger"}
          views={[
            { key: "all", label: t("views.all") },
            { key: "pay", label: t("payments.views.pay"), filters: { kind: "billing" } },
            { key: "receive", label: t("payments.views.receive"), filters: { kind: "payout" } },
          ]}
          columns={[
            { key: "name", label: t("columns.contract"), value: name },
            { key: "company", label: t("columns.company"), value: company },
            { key: "kind", label: t("payments.type"), value: (row) => kind(row).label, cell: (row) => <Chip tone={kind(row).tone}>{kind(row).label}</Chip> },
            { key: "status", label: t("columns.status"), sortable: true, value: (row) => statusOf(row.status).label },
            { key: "created_at", label: t("payments.date"), sortable: true, value: (row) => format.date(row.created_at), cell: (row) => <span className="whitespace-nowrap">{format.date(row.created_at)}</span> },
            { key: "amount", label: t("payments.amount"), align: "end", value: loadedAmount, cell: (row) => <Amount row={row} /> },
          ]}
          panel={(row) => (
            <>
              <Facts
                items={[
                  { label: t("payments.amount"), value: <Amount row={row} /> },
                  { label: t("columns.company"), value: company(row) },
                  { label: t("columns.status"), value: statusOf(row.status).label },
                  { label: t("payments.date"), value: format.dateTime(row.created_at) },
                  { label: t("reverse.reason"), value: text(record(row.metadata).reason) },
                ].filter((item) => item.value)}
              />
              <ActionLink href={detail(row)}>{t("open")}</ActionLink>
            </>
          )}
          empty={t("payments.empty")}
          testId="portal-marketplace-settlements-table"
        />
      )}
    </Screen>
  );
}

function Amount({ row }: { row: Row }) {
  const t = useTranslations("portal.contracts");
  const format = useFormat();
  const events = useSettlementEvents(contractOf(row));
  if (events.isPending) return <span role="status" aria-label={t("loading")} className="inline-block h-4 w-16 rounded bg-ui-highlight align-middle motion-safe:animate-pulse" />;
  if (events.isError) {
    return <ActionButton kind="quiet" size="sm" icon="refresh" onClick={() => void events.refetch()}>{t("payments.amountFailed")}</ActionButton>;
  }
  const found = settlementAmount(row, events.data);
  return <bdi className="tabular-nums">{found ? format.money(found.amount, found.currency) : t("payments.amountMissing")}</bdi>;
}
