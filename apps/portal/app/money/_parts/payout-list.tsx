"use client";

import { useTranslations } from "next-intl";
import { ActionLink, Chip, Facts } from "../../_kit";
import {
  useFormat,
  usePortal,
  Workbench,
  type Row,
  type WorkbenchColumn,
} from "../../_kit/client";
import { record, text } from "../../resources/_parts/resource-spec";
import { moneyViews } from "./access";
import { MoneyFrame } from "./money-frame";
import { useMoneyList } from "./use-money";
import { usePayoutWords } from "./payout-words";

const amountsOf = (row: Row) =>
  (Array.isArray(row.amounts) ? row.amounts : []).map(record);

/** Statements of what was paid to this client or sender. */
export function PayoutList() {
  const t = useTranslations("portal.money");
  const words = useTranslations("portal.money.payouts");
  const format = useFormat();
  const { can, href, scopeType } = usePortal();
  const { name, status, amounts } = usePayoutWords();
  const list = useMoneyList(
    "client_statements_list_v1",
    moneyViews(scopeType, can).includes("payouts"),
  );
  const money = (key: string): WorkbenchColumn<Row> => ({
    key,
    label: words(`columns.${key}`),
    mono: true,
    align: "end",
    sortable: true,
    value: (row) => amounts(row, key),
    order: (row) => Number(amountsOf(row)[0]?.[key] ?? 0),
  });
  const columns: WorkbenchColumn<Row>[] = [
    {
      key: "period_end_at",
      label: words("columns.period"),
      sortable: true,
      value: name,
      order: (row) => text(row.period_end_at) || text(row.created_at),
    },
    {
      key: "status",
      label: words("columns.status"),
      sortable: true,
      value: (row) => status(row).label,
      cell: (row) => <Chip tone={status(row).tone}>{status(row).label}</Chip>,
    },
    ...(scopeType === "client"
      ? [
          {
            key: "sender_name",
            label: words("columns.sender"),
            sortable: true,
            value: (row: Row) => text(row.sender_name),
          },
        ]
      : []),
    money("collected"),
    money("fees"),
    money("adjustments"),
    money("refunds"),
    money("paid"),
    {
      key: "created_at",
      label: words("columns.at"),
      sortable: true,
      hidden: true,
      value: (row) => format.date(row.created_at),
      order: (row) => text(row.created_at),
    },
  ];
  return (
    <MoneyFrame view="payouts" cut={list.data?.cut}>
      <Workbench
        id="money.payouts"
        label={t("tabs.payouts")}
        source={{
          rows: list.data?.rows ?? [],
          loading: list.isPending,
          error: list.data ? null : list.error,
          onRetry: () => void list.refetch(),
        }}
        rowId={(row) => text(row.id)}
        title={name}
        status={status}
        sub={(row) => amounts(row, "paid")}
        subEnd={(row) => format.date(row.created_at)}
        views={[
          { key: "all", label: words("views.all") },
          {
            key: "approved",
            label: words("views.approved"),
            match: (row) => row.status === "approved",
          },
          {
            key: "posted",
            label: words("views.posted"),
            match: (row) => row.status === "posted" && row.paid_out !== false,
          },
        ]}
        columns={columns}
        bulk={[]}
        panel={(row) => (
          <>
            <Facts
              items={columns
                .slice(2)
                .map(({ label, value, mono }) => ({
                  label,
                  value: value?.(row),
                  mono,
                }))
                .filter((item) => item.value)}
            />
            <ActionLink
              kind="main"
              href={href(`/money/payouts/${text(row.id)}`)}
            >
              {t("openPayout")}
            </ActionLink>
          </>
        )}
        empty={words("empty")}
        testId="portal-money-payouts-list"
      />
    </MoneyFrame>
  );
}
