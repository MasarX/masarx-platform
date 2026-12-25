"use client";

import { useTranslations } from "next-intl";
import { ActionLink, Chip, Facts, type Tone } from "../../_kit";
import {
  useFormat,
  usePortal,
  Workbench,
  type Row,
  type WorkbenchColumn,
} from "../../_kit/client";
import { text } from "../../resources/_parts/resource-spec";
import { moneyViews } from "./access";
import { MoneyFrame, Totals } from "./money-frame";
import { useMoneyList } from "./use-money";

export const INVOICE_TONES: Record<string, Tone> = {
  due: "warning",
  overdue: "danger",
  paid: "success",
  refunded: "neutral",
  void: "neutral",
};

/** Invoices the delivery company sent to this client or sender. */
export function InvoiceList() {
  const t = useTranslations("portal.money");
  const words = useTranslations("portal.money.invoices");
  const format = useFormat();
  const { can, href, scopeType } = usePortal();
  const list = useMoneyList(
    "client_invoices_list_v1",
    moneyViews(scopeType, can).includes("invoices"),
  );
  const name = (row: Row) => text(row.invoice_number) || words("noNumber");
  const status = (row: Row) => ({
    label: words(`states.${text(row.state)}`),
    tone: INVOICE_TONES[text(row.state)] ?? "neutral",
  });
  const money = (key: string, label: string): WorkbenchColumn<Row> => ({
    key,
    label,
    mono: true,
    align: "end",
    sortable: true,
    value: (row) => format.money(row[key], row.currency),
    order: (row) => Number(row[key] ?? 0),
  });
  const day = (
    key: string,
    label: string,
    hidden = false,
  ): WorkbenchColumn<Row> => ({
    key,
    label,
    sortable: true,
    hidden,
    value: (row) => format.date(row[key]),
    order: (row) => text(row[key]),
  });
  const columns: WorkbenchColumn<Row>[] = [
    {
      key: "invoice_number",
      label: words("columns.number"),
      mono: true,
      sortable: true,
      value: name,
    },
    {
      key: "state",
      label: words("columns.status"),
      sortable: true,
      value: (row) => status(row).label,
      cell: (row) => <Chip tone={status(row).tone}>{status(row).label}</Chip>,
    },
    money("total", words("columns.total")),
    money("amount_due", words("columns.due")),
    day("issued_at", words("columns.issued")),
    day("due_at", words("columns.dueAt")),
    day("paid_at", words("columns.paidAt"), true),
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
  ];
  return (
    <MoneyFrame
      view="invoices"
      cut={list.data?.cut}
      totals={
        <Totals
          rows={list.data?.summary ?? []}
          items={[
            { key: "due", label: words("totals.due") },
            { key: "overdue", label: words("totals.overdue"), danger: true },
          ]}
        />
      }
    >
      <Workbench
        id="money.invoices"
        label={t("tabs.invoices")}
        source={{
          rows: list.data?.rows ?? [],
          loading: list.isPending,
          error: list.data ? null : list.error,
          onRetry: () => void list.refetch(),
        }}
        rowId={(row) => text(row.id)}
        title={name}
        status={status}
        sub={(row) => format.money(row.total, row.currency)}
        subEnd={(row) => format.date(row.due_at)}
        alert={(row) => row.state === "overdue"}
        views={[
          { key: "all", label: words("views.all") },
          {
            key: "open",
            label: words("views.open"),
            match: (row) => row.state === "due" || row.state === "overdue",
          },
          {
            key: "overdue",
            label: words("views.overdue"),
            match: (row) => row.state === "overdue",
          },
          {
            key: "paid",
            label: words("views.paid"),
            match: (row) => row.state === "paid",
          },
        ]}
        columns={columns}
        filters={
          scopeType === "client"
            ? [{ key: "sender_name", label: words("columns.sender") }]
            : []
        }
        groups={["state"]}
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
              href={href(`/money/invoices/${text(row.id)}`)}
            >
              {t("openInvoice")}
            </ActionLink>
          </>
        )}
        empty={words("empty")}
        testId="portal-money-invoices-list"
      />
    </MoneyFrame>
  );
}
