import { createUiTranslator, formatUiNumber } from "./i18n";
import type { SenderHealth, SenderHealthCardKey } from "./portal-sender-health";
import { cn } from "./utils";

type PortalSenderHealthSummaryProps = {
  health: SenderHealth;
  locale: string;
  testId: string;
};

// Cards that need the sender's attention when above zero keep a status edge; the text stays ink on surface.
const ATTENTION_EDGE: Partial<Record<SenderHealthCardKey, string>> = {
  exceptions: "border-s-[rgb(var(--ui-danger))]",
  late: "border-s-[rgb(var(--ui-warning))]",
  openRequests: "border-s-ui-accent",
};

/** Compact shipment health band at the top of the Portal shipment list (#1668). */
export function PortalSenderHealthSummary({ health, locale, testId }: PortalSenderHealthSummaryProps) {
  const t = createUiTranslator("ui.portalShipmentList.health", { locale });
  const tList = createUiTranslator("ui.portalShipmentList", { locale });
  const headingId = `${testId}-title`;
  const count = (value: number | null) => (value === null ? t("unavailable") : formatUiNumber(value));
  const statuses = health.statuses.filter((status) => status.value !== 0);

  return (
    <section aria-labelledby={headingId} className="space-y-3" data-testid={testId}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id={headingId} className="text-base font-semibold text-ui-ink">{t("title")}</h2>
        {health.total !== null ? (
          <p className="text-sm text-ui-muted" data-testid={`${testId}-total`}>
            {t("total", { count: health.total })}
          </p>
        ) : null}
      </div>
      {health.partial ? (
        <p role="status" className="text-sm text-ui-muted" data-testid={`${testId}-partial`}>{t("partial")}</p>
      ) : null}
      <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {health.cards.map((card) => (
          <div
            key={card.key}
            className={cn(
              "min-w-0 rounded-lg border border-s-4 border-ui-border/60 bg-ui-surface p-3 shadow-sm",
              card.value ? ATTENTION_EDGE[card.key] ?? "border-s-ui-border" : "border-s-ui-border"
            )}
            data-testid={`${testId}-${card.key}`}
          >
            <dt className="text-sm font-medium text-ui-muted">{t(`cards.${card.key}`)}</dt>
            <dd className={cn("mt-1 font-semibold text-ui-ink", card.value === null ? "text-base" : "text-2xl")}>
              {count(card.value)}
            </dd>
            {t.has(`hints.${card.key}`) ? (
              <dd className="mt-1 text-xs text-ui-muted">{t(`hints.${card.key}`)}</dd>
            ) : null}
          </div>
        ))}
      </dl>
      {health.total === 0 ? (
        <p className="text-sm text-ui-muted" data-testid={`${testId}-empty`}>{t("empty")}</p>
      ) : statuses.length > 0 ? (
        <div className="space-y-2">
          <h3 className="text-sm font-medium text-ui-muted">{t("breakdown")}</h3>
          <dl className="flex flex-wrap gap-2" data-testid={`${testId}-statuses`}>
            {statuses.map((status) => (
              <div
                key={status.key}
                className="inline-flex items-baseline gap-2 rounded-full border border-ui-border/60 bg-ui-surface px-3 py-1 text-sm"
              >
                <dt className="text-ui-muted">
                  {tList.has(`statuses.${status.key}`) ? tList(`statuses.${status.key}`) : t("otherStatus")}
                </dt>
                <dd className="font-semibold text-ui-ink">{count(status.value)}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}
    </section>
  );
}
