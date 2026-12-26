"use client";

import { useTranslations } from "next-intl";
import { Blank, Card, Chip, Facts } from "../../_kit";
import { useFormat, usePortal } from "../../_kit/client";
import { record, text } from "../../resources/_parts/resource-spec";
import { moneyViews } from "./access";
import { INVOICE_TONES } from "./invoice-list";
import { MoneyRecord } from "./money-frame";
import { useMoneyRecord } from "./use-money";

const cell = "px-4 py-2 text-start align-top";
const number =
  "px-4 py-2 text-end align-top font-mono text-[13px] tabular-nums";

export function InvoicePage({ id }: { id: string }) {
  const t = useTranslations("portal.money");
  const words = useTranslations("portal.money.invoices");
  const format = useFormat();
  const { can, scopeType } = usePortal();
  const query = useMoneyRecord(
    "client_invoice_get_v1",
    "p_invoice_id",
    id,
    "invoice",
    moneyViews(scopeType, can).includes("invoices"),
  );
  return (
    <MoneyRecord
      view="invoices"
      query={query}
      title={(row) => ({
        name: [words("one"), text(row.invoice_number)]
          .filter(Boolean)
          .join(" "),
        status: (
          <Chip tone={INVOICE_TONES[text(row.state)] ?? "neutral"}>
            {words(`states.${text(row.state)}`)}
          </Chip>
        ),
      })}
    >
      {(row) => {
        const lines = (Array.isArray(row.lines) ? row.lines : []).map(record);
        // Zero tax may only mean that nobody entered it, so nothing is claimed about it.
        const taxed = Number(row.tax_total) > 0;
        const sums = [
          ...(taxed
            ? ([
                ["subtotal", row.subtotal],
                ["tax", row.tax_total],
              ] as const)
            : []),
          ["total", row.total],
          ["paid", row.amount_paid],
          ["due", row.amount_due],
        ] as const;
        return (
          <>
            <Card>
              <Facts
                items={[
                  { label: t("from"), value: text(row.issuer_name) },
                  {
                    label: words("sellerVat"),
                    value: text(row.seller_tax_number),
                  },
                  { label: t("to"), value: text(row.client_name) },
                  {
                    label: words("buyerVat"),
                    value: text(row.buyer_tax_number),
                  },
                  {
                    label: words("columns.sender"),
                    value: text(row.sender_name),
                  },
                  {
                    label: words("columns.issued"),
                    value: format.date(row.issued_at),
                  },
                  {
                    label: words("columns.dueAt"),
                    value: format.date(row.due_at),
                  },
                  {
                    label: words("columns.paidAt"),
                    value: format.date(row.paid_at),
                  },
                  {
                    label: t("period"),
                    value: [
                      format.date(row.period_start_at),
                      format.date(row.period_end_at),
                    ]
                      .filter(Boolean)
                      .join(t("dash")),
                  },
                ].filter((item) => item.value)}
              />
            </Card>
            <Card title={words("lines")} flush>
              {lines.length ? (
                <div className="overflow-x-auto border-t border-ui-border/60 print:overflow-visible">
                  <table className="w-full min-w-[480px]">
                    <thead className="text-[13px] text-ui-subtle">
                      <tr>
                        <th scope="col" className={`${cell} font-medium`}>
                          {words("line.what")}
                        </th>
                        <th
                          scope="col"
                          className="px-4 py-2 text-end font-medium"
                        >
                          {words("line.quantity")}
                        </th>
                        <th
                          scope="col"
                          className="px-4 py-2 text-end font-medium"
                        >
                          {words("line.price")}
                        </th>
                        <th
                          scope="col"
                          className="px-4 py-2 text-end font-medium"
                        >
                          {words("line.amount")}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-ui-border/60 border-t border-ui-border/60">
                      {lines.map((line, index) => (
                        <tr key={index}>
                          <td className={cell}>
                            <bdi>
                              {text(line.description) ||
                                (words.has(`types.${text(line.line_type)}`)
                                  ? words(`types.${text(line.line_type)}`)
                                  : "")}
                            </bdi>
                          </td>
                          <td className={number}>
                            <bdi>{format.number(line.quantity)}</bdi>
                          </td>
                          <td className={number}>
                            <bdi>
                              {format.money(line.unit_price, line.currency)}
                            </bdi>
                          </td>
                          <td className={number}>
                            <bdi>
                              {format.money(line.amount, line.currency)}
                            </bdi>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Blank>{words("noLines")}</Blank>
              )}
              <dl className="ms-auto w-full max-w-xs border-t border-ui-border/60 px-4 py-3">
                {sums.map(([key, value]) => (
                  <div
                    key={key}
                    className={`flex justify-between gap-4 py-1 ${key === "due" ? "font-semibold" : ""}`}
                  >
                    <dt>{words(`sums.${key}`)}</dt>
                    <dd className="font-mono text-[13px] tabular-nums">
                      <bdi>{format.money(value, row.currency)}</bdi>
                    </dd>
                  </div>
                ))}
              </dl>
            </Card>
          </>
        );
      }}
    </MoneyRecord>
  );
}
