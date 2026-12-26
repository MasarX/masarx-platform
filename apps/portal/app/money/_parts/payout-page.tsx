"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Blank, Card, Chip, Facts } from "../../_kit";
import { useFormat, usePortal, type Row } from "../../_kit/client";
import { record, text } from "../../resources/_parts/resource-spec";
import { moneyViews } from "./access";
import { MoneyRecord } from "./money-frame";
import { usePayoutWords } from "./payout-words";
import { useMoneyRecord } from "./use-money";

const cell = "px-4 py-2 text-start align-top";
const number =
  "px-4 py-2 text-end align-top font-mono text-[13px] tabular-nums";

export function PayoutPage({ id }: { id: string }) {
  const t = useTranslations("portal.money");
  const words = useTranslations("portal.money.payouts");
  const format = useFormat();
  const { can, href, scopeType } = usePortal();
  const { name, status, amounts } = usePayoutWords();
  const query = useMoneyRecord(
    "client_statement_get_v1",
    "p_statement_id",
    id,
    "statement",
    moneyViews(scopeType, can).includes("payouts"),
  );
  return (
    <MoneyRecord
      view="payouts"
      query={query}
      title={(row) => ({
        name:
          row.period_start_at || row.period_end_at
            ? `${words("one")} ${name(row)}`
            : name(row),
        status: <Chip tone={status(row).tone}>{status(row).label}</Chip>,
      })}
    >
      {(row) => {
        const lines = (Array.isArray(row.lines) ? row.lines : []).map(record);
        const total = Number(row.line_total ?? lines.length);
        return (
          <>
            <Card>
              <Facts
                items={[
                  { label: t("from"), value: text(row.issuer_name) },
                  {
                    label: t("to"),
                    value: text(row.sender_name) || text(row.client_name),
                  },
                  {
                    label: words("columns.at"),
                    value: format.date(row.created_at),
                  },
                  ...[
                    "collected",
                    "fees",
                    "adjustments",
                    "refunds",
                    "paid",
                  ].map((key) => ({
                    label: words(`columns.${key}`),
                    value: amounts(row, key),
                    mono: true,
                  })),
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
                          {words("line.kind")}
                        </th>
                        <th scope="col" className={`${cell} font-medium`}>
                          {words("line.shipment")}
                        </th>
                        <th scope="col" className={`${cell} font-medium`}>
                          {words("line.at")}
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
                      {lines.map((line: Row, index) => (
                        <tr key={index}>
                          <td className={cell}>
                            {words.has(`kinds.${text(line.kind)}`)
                              ? line.is_reversal
                                ? words("reversal", {
                                    kind: words(`kinds.${text(line.kind)}`),
                                  })
                                : words(`kinds.${text(line.kind)}`)
                              : ""}
                          </td>
                          <td className={cell}>
                            {text(line.tracking_number) ? (
                              can("shipments.read") ? (
                                <Link
                                  className="font-mono text-[13px] text-ui-accent underline underline-offset-2"
                                  href={href(
                                    `/resources/shipments?id=${encodeURIComponent(text(line.shipment_id))}`,
                                  )}
                                >
                                  <bdi>{text(line.tracking_number)}</bdi>
                                </Link>
                              ) : (
                                <bdi className="font-mono text-[13px]">
                                  {text(line.tracking_number)}
                                </bdi>
                              )
                            ) : null}
                          </td>
                          <td className={cell}>
                            <bdi>{format.date(line.occurred_at)}</bdi>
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
                  {total > lines.length ? (
                    <p className="border-t border-ui-border/60 px-4 py-3 text-ui-muted">
                      {words("cutLines", { count: lines.length })}
                    </p>
                  ) : null}
                </div>
              ) : (
                <Blank>{words("noLines")}</Blank>
              )}
            </Card>
          </>
        );
      }}
    </MoneyRecord>
  );
}
