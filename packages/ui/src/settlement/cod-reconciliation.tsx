"use client";

import * as React from "react";
import { Badge } from "../badge";
import { createUiTranslator, resolveUiLocale } from "../i18n";
import { getCachedNumberFormatter } from "../intl-cache";
import { cn } from "../utils";
import { scrollRegionProps } from "../scroll-region";

export type CodEntry = {
  id: string;
  orderId: string;
  trackingNumber?: string | null;
  expectedAmount: number;
  collectedAmount: number;
  remittedAmount?: number | null;
  currency: string;
  status: "pending" | "matched" | "short" | "excess" | "missing";
  driverName?: string | null;
  collectedAt?: string | null;
};

type CodReconciliationProps = {
  entries: CodEntry[];
  onEntryClick?: (entry: CodEntry) => void;
  className?: string;
  locale?: string;
};

const statusTones: Record<CodEntry["status"], "success" | "warning" | "danger" | "neutral" | "info"> = {
  matched: "success",
  pending: "neutral",
  short: "danger",
  excess: "warning",
  missing: "danger",
};

/**
 * COD reconciliation table showing Order -> Collected -> Remitted -> Variance.
 * Highlights discrepancies with color coding.
 */
export function CodReconciliation({
  entries,
  onEntryClick,
  className,
  locale,
}: CodReconciliationProps) {
  const resolvedLocale = resolveUiLocale(locale);
  const t = createUiTranslator("ui.codReconciliation", { locale: resolvedLocale });
  const numberFormatter = getCachedNumberFormatter(resolvedLocale);
  const fmtNumber = (value: number) => numberFormatter.format(value);
  const totalExpected = entries.reduce((s, e) => s + e.expectedAmount, 0);
  const totalCollected = entries.reduce((s, e) => s + e.collectedAmount, 0);
  const totalVariance = totalCollected - totalExpected;
  const currency = entries[0]?.currency ?? "\u2014";

  return (
    <div className={cn("space-y-4", className)}>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="rounded-lg border border-ui-border/40 bg-ui-surface p-3">
          <p className="text-xs tracking-wide text-ui-muted">{t("expected")}</p>
          <p className="mt-0.5 text-lg font-bold text-ui-ink">
            <bdi>{`${fmtNumber(totalExpected)} ${currency}`}</bdi>
          </p>
        </div>
        <div className="rounded-lg border border-ui-border/40 bg-ui-surface p-3">
          <p className="text-xs tracking-wide text-ui-muted">{t("collected")}</p>
          <p className="mt-0.5 text-lg font-bold text-ui-ink">
            <bdi>{`${fmtNumber(totalCollected)} ${currency}`}</bdi>
          </p>
        </div>
        <div className={cn("rounded-lg border border-ui-border/40 bg-ui-surface p-3", totalVariance < 0 && "border-s-4 border-s-[rgb(var(--ui-danger))]", totalVariance > 0 && "border-s-4 border-s-[rgb(var(--ui-warning))]")}>
          <p className="text-xs tracking-wide text-ui-muted">{t("variance")}</p>
          <p className={cn("mt-0.5 text-lg font-bold", totalVariance < 0 ? "text-[rgb(var(--ui-danger))]" : totalVariance > 0 ? "text-[rgb(var(--ui-warning))]" : "text-[rgb(var(--ui-success))]")}>
            <bdi>{`${totalVariance > 0 ? "+" : ""}${fmtNumber(totalVariance)} ${currency}`}</bdi>
          </p>
        </div>
      </div>

      <div {...scrollRegionProps(t("tableCaption"), "overflow-x-auto rounded-lg border border-ui-border/40")}>
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-ui-border/30 bg-ui-highlight/30">
              <th className="px-3 py-2 text-start text-xs font-medium tracking-wide text-ui-muted">{t("order")}</th>
              <th className="px-3 py-2 text-start text-xs font-medium tracking-wide text-ui-muted">{t("tracking")}</th>
              <th className="px-3 py-2 text-end text-xs font-medium tracking-wide text-ui-muted">{t("expected")}</th>
              <th className="px-3 py-2 text-end text-xs font-medium tracking-wide text-ui-muted">{t("collected")}</th>
              <th className="px-3 py-2 text-end text-xs font-medium tracking-wide text-ui-muted">{t("variance")}</th>
              <th className="px-3 py-2 text-center text-xs font-medium tracking-wide text-ui-muted">{t("status")}</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((entry) => {
              const variance = entry.collectedAmount - entry.expectedAmount;
              const statusLabel = Object.prototype.hasOwnProperty.call(statusTones, entry.status)
                ? t(`entryStatuses.${entry.status}`)
                : t("unknown");
              return (
                <tr key={entry.id} className="border-b border-ui-border/10 transition hover:bg-ui-highlight/20 cursor-pointer" onClick={() => onEntryClick?.(entry)}>
                  <td className="px-3 py-2 font-mono text-xs text-ui-ink"><bdi>{entry.orderId}</bdi></td>
                  <td className="px-3 py-2 text-xs text-ui-muted"><bdi>{entry.trackingNumber ?? "—"}</bdi></td>
                  <td className="px-3 py-2 text-end text-xs text-ui-ink"><bdi>{fmtNumber(entry.expectedAmount)}</bdi></td>
                  <td className="px-3 py-2 text-end text-xs text-ui-ink"><bdi>{fmtNumber(entry.collectedAmount)}</bdi></td>
                  <td className={cn("px-3 py-2 text-end text-xs font-medium", variance < 0 ? "text-[rgb(var(--ui-danger))]" : variance > 0 ? "text-[rgb(var(--ui-warning))]" : "text-[rgb(var(--ui-success))]")}>
                    <bdi>{`${variance > 0 ? "+" : ""}${fmtNumber(variance)}`}</bdi>
                  </td>
                  <td className="px-3 py-2 text-center">
                    <Badge tone={statusTones[entry.status] ?? "neutral"} size="sm" dot>{statusLabel}</Badge>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
