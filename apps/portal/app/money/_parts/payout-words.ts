"use client";

import { useTranslations } from "next-intl";
import type { Tone } from "../../_kit";
import { useFormat, type Row } from "../../_kit/client";
import { record, text } from "../../resources/_parts/resource-spec";

/** The words a payout statement is shown with, the same in the list and on its own page. */
export function usePayoutWords() {
  const t = useTranslations("portal.money");
  const words = useTranslations("portal.money.payouts");
  const format = useFormat();
  return {
    name: (row: Row) =>
      row.period_start_at || row.period_end_at
        ? [format.date(row.period_start_at), format.date(row.period_end_at)]
            .filter(Boolean)
            .join(t("dash"))
        : words("untitled", { date: format.date(row.created_at) }),
    /** A posted cash batch without a payout is closed, not paid. */
    status: (row: Row): { label: string; tone: Tone } =>
      row.status === "posted" && row.paid_out === false
        ? { label: words("states.closed"), tone: "neutral" }
        : {
            label: words(`states.${text(row.status)}`),
            tone: row.status === "posted" ? "success" : "info",
          },
    /** One amount per currency. An amount nobody recorded says so; it is never shown as zero. */
    amounts: (row: Row, key: string) =>
      (Array.isArray(row.amounts) ? row.amounts : [])
        .map(record)
        .map((entry) => format.money(entry[key], entry.currency))
        .filter(Boolean)
        .join(" · ") || words("notRecorded"),
  };
}
