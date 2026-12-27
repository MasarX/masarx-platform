"use client";

import { useTranslations } from "next-intl";
import { ActionLink, Chip, Facts, Notice, type Tone } from "../../_kit";
import {
  useFormat,
  usePortal,
  useShipmentStatus,
  Workbench,
  type Row,
  type WorkbenchColumn,
} from "../../_kit/client";
import { text } from "../../resources/_parts/resource-spec";
import { moneyViews } from "./access";
import { MoneyFrame, Totals } from "./money-frame";
import { useMoneyList } from "./use-money";

const TONES: Record<string, Tone> = {
  awaiting: "neutral",
  collected: "info",
  difference: "danger",
  paid_out: "success",
};
const amount = (key: string) => (row: Row) => Number(row[key] ?? 0);

/** Cash collected for this client or sender: what was due, what came in after corrections, and what was paid out. */
export function CashList() {
  const t = useTranslations("portal.money");
  const words = useTranslations("portal.money.cash");
  const format = useFormat();
  const shipmentStatus = useShipmentStatus();
  const { can, href, scopeType } = usePortal();
  const list = useMoneyList(
    "client_cash_list_v1",
    moneyViews(scopeType, can).includes("cash"),
  );
  const name = (row: Row) => text(row.tracking_number) || words("noNumber");
  const status = (row: Row) => ({
    label: words(`states.${text(row.state)}`),
    tone: TONES[text(row.state)] ?? "neutral",
  });
  const money = (key: string, hidden = false): WorkbenchColumn<Row> => ({
    key,
    label: words(`columns.${key}`),
    mono: true,
    align: "end",
    sortable: true,
    hidden,
    value: (row) => format.money(row[key], row.currency),
    order: amount(key),
  });
  const method = (row: Row) => {
    const key = text(row.method);
    return key && words.has(`methods.${key}`) ? words(`methods.${key}`) : "";
  };
  const columns: WorkbenchColumn<Row>[] = [
    {
      key: "tracking_number",
      label: words("columns.tracking"),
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
    money("expected"),
    money("collected"),
    {
      key: "collected_at",
      label: words("columns.collectedAt"),
      sortable: true,
      value: (row) => format.dateTime(row.collected_at),
      order: (row) => text(row.collected_at),
    },
    {
      key: "client_reference_number",
      label: words("columns.reference"),
      mono: true,
      value: (row) => text(row.client_reference_number),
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
    {
      key: "shipment_status",
      label: words("columns.shipment"),
      hidden: true,
      value: (row) => shipmentStatus(row.shipment_status).label,
    },
    {
      key: "method",
      label: words("columns.method"),
      hidden: true,
      value: method,
    },
    money("adjustment", true),
    money("difference", true),
  ];
  return (
    <MoneyFrame
      view="cash"
      cut={list.data?.cut}
      totals={
        <Totals
          rows={list.data?.summary ?? []}
          items={[
            { key: "not_paid_out", label: words("totals.notPaid") },
            { key: "collected", label: words("totals.collected") },
            { key: "awaiting", label: words("totals.awaiting") },
          ]}
        />
      }
    >
      <Workbench
        id="money.cash"
        label={t("tabs.cash")}
        source={{
          rows: list.data?.rows ?? [],
          loading: list.isPending,
          error: list.data ? null : list.error,
          onRetry: () => void list.refetch(),
        }}
        rowId={(row) => `${text(row.shipment_id)}:${text(row.currency)}`}
        title={name}
        status={status}
        sub={(row) => format.money(row.collected ?? row.expected, row.currency)}
        subEnd={(row) => format.dateTime(row.collected_at)}
        alert={(row) => row.state === "difference"}
        views={[
          { key: "all", label: words("views.all") },
          {
            key: "awaiting",
            label: words("views.awaiting"),
            match: (row) => row.state === "awaiting",
          },
          {
            key: "open",
            label: words("views.open"),
            match: (row) =>
              row.state === "collected" || row.state === "difference",
          },
          {
            key: "difference",
            label: words("views.difference"),
            match: (row) => row.state === "difference",
          },
          {
            key: "paid_out",
            label: words("views.paid_out"),
            match: (row) => row.state === "paid_out",
          },
        ]}
        columns={columns}
        filters={
          scopeType === "client"
            ? [{ key: "sender_name", label: words("columns.sender") }]
            : []
        }
        groups={scopeType === "client" ? ["sender_name", "state"] : ["state"]}
        bulk={[]}
        panel={(row) => (
          <>
            {Number(row.adjustment) ? (
              <Notice>
                {words("corrected", {
                  amount: format.money(row.adjustment, row.currency),
                })}
              </Notice>
            ) : null}
            <Facts
              items={columns
                .slice(2)
                .flatMap(({ key, label, value, mono }) =>
                  value?.(row) &&
                  !(
                    ["adjustment", "difference"].includes(key) &&
                    !Number(row[key])
                  )
                    ? [{ label, value: value(row), mono }]
                    : [],
                )}
            />
            <div className="flex flex-wrap gap-2 max-md:[&>*]:flex-1">
              {can("shipments.read") ? (
                <ActionLink
                  size="sm"
                  icon="package"
                  href={href(
                    `/resources/shipments?id=${encodeURIComponent(text(row.shipment_id))}`,
                  )}
                >
                  {t("openShipment")}
                </ActionLink>
              ) : null}
              {text(row.statement_id) ? (
                <ActionLink
                  size="sm"
                  icon="cash"
                  href={href(`/money/payouts/${text(row.statement_id)}`)}
                >
                  {t("openPayout")}
                </ActionLink>
              ) : null}
            </div>
          </>
        )}
        empty={words("empty")}
        testId="portal-money-cash-list"
      />
    </MoneyFrame>
  );
}
