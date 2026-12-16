import type { ReactNode } from "react";
import { Badge, type BadgeTone } from "./badge";
import { Button } from "./button";
import { createUiTranslator, joinUiFields } from "./i18n";
import { ShipmentStatusStepper } from "./shipment-status-stepper";

/**
 * A change the customer may request. With `blocked`, the role can use it but the shipment's current state stops it,
 * so it shows disabled with the reason and the next step. Changes the role can never use are not passed at all.
 */
export type ShipmentSummaryAction = {
  key: string;
  label: string;
  href?: string | null;
  blocked?: { reason: string; nextStep: string } | null;
};

export type ShipmentSummaryProps = {
  /** The shipment's display reference, usually its tracking number. */
  reference: string;
  references?: ReadonlyArray<{ label: string; value: string }>;
  /** The raw status drives the stepper; label, tone and icon come from the shipment status lookup. */
  status: { raw: string | null; label: string; tone: BadgeTone; icon?: ReactNode };
  lastUpdate?: { event: string; place?: string | null; time?: string | null } | null;
  /** The delivery date, or the delivery window already formatted as one range. */
  delivery: string | null;
  actions?: ReadonlyArray<ShipmentSummaryAction>;
  detailHref?: string | null;
  locale?: string;
  testIdPrefix: string;
};

/**
 * One shipment's answer first: status badge and stepper, last update, delivery date or window, the changes the
 * server allows, then View details. Shared by the Portal tracking result card and the shipment detail summary.
 */
export function ShipmentSummary({
  reference,
  references = [],
  status,
  lastUpdate,
  delivery,
  actions = [],
  detailHref,
  locale,
  testIdPrefix,
}: ShipmentSummaryProps) {
  const t = createUiTranslator("ui.shipmentSummary", { locale });
  const tList = createUiTranslator("ui.portalShipmentList", { locale });
  const headingId = `${testIdPrefix}-reference`;
  const lastUpdateDetail = lastUpdate
    ? joinUiFields([lastUpdate.place ?? "", lastUpdate.time ?? ""].filter(Boolean), " · ")
    : "";

  return (
    <article
      aria-labelledby={headingId}
      className="rounded-xl border border-ui-border/70 bg-ui-surface p-4 shadow-soft sm:p-6"
      data-testid={testIdPrefix}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 space-y-1">
          <div className="text-xs font-medium text-ui-muted">{tList("columns.shipment")}</div>
          <h2
            id={headingId}
            data-testid="resource-detail-primary-identifier"
            className="font-mono text-lg font-medium text-ui-ink break-all"
            aria-label={t("ariaLabel", { reference })}
            data-evidence-mask="record-id"
          >
            <bdi>{reference}</bdi>
          </h2>
          {references.length > 0 ? (
            <dl aria-label={t("references")} className="space-y-0.5 text-xs text-ui-muted" data-evidence-mask="record-id">
              {references.map((entry) => (
                <div key={entry.label} className="flex flex-wrap gap-1">
                  <dt>{entry.label}:</dt>
                  <dd>
                    <bdi className="break-all font-mono">{entry.value}</bdi>
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
        <dl data-field-key="status">
          <dt className="sr-only">{tList("columns.status")}</dt>
          <dd>
            <Badge tone={status.tone} icon={status.icon} data-testid={`${testIdPrefix}-status`}>
              {status.label}
            </Badge>
          </dd>
        </dl>
      </div>

      <ShipmentStatusStepper status={status.raw} testIdPrefix={testIdPrefix} className="mt-5" />

      <dl className="mt-5 grid gap-3 border-t border-ui-border/60 pt-4 sm:grid-cols-[repeat(2,minmax(0,20rem))] sm:gap-x-12 sm:gap-y-4">
        {lastUpdate ? (
          <div data-testid={`${testIdPrefix}-last-update`}>
            <dt className="text-xs font-medium text-ui-muted">{t("lastUpdate")}</dt>
            <dd className="text-sm text-ui-ink">
              {lastUpdate.event}
              {lastUpdateDetail ? (
                <span className="block text-xs text-ui-muted">
                  <bdi>{lastUpdateDetail}</bdi>
                </span>
              ) : null}
            </dd>
          </div>
        ) : null}
        <div data-testid={`${testIdPrefix}-delivery`}>
          <dt className="text-xs font-medium text-ui-muted">{tList("columns.deliveryDate")}</dt>
          <dd className="text-sm text-ui-ink">
            {delivery ? (
              <bdi>{delivery}</bdi>
            ) : (
              <span className="text-ui-muted">{tList("deliveryDateUnavailable")}</span>
            )}
          </dd>
        </div>
      </dl>

      {actions.length > 0 || detailHref ? (
        <div className="mt-5 flex flex-col gap-4 border-t border-ui-border/60 pt-4 sm:flex-row sm:items-end sm:justify-between">
          {actions.length > 0 ? (
            <div
              role="group"
              aria-labelledby={`${testIdPrefix}-changes-label`}
              className="space-y-2"
              data-testid={`${testIdPrefix}-changes`}
            >
              <span id={`${testIdPrefix}-changes-label`} className="block text-xs font-medium text-ui-muted">
                {t("requestChange")}
              </span>
              <ul className="flex flex-wrap gap-2">
                {actions.map((action) => {
                  const actionTestId = `${testIdPrefix}-change-${action.key}`;
                  if (action.blocked) {
                    const reasonId = `${actionTestId}-reason`;
                    return (
                      <li key={action.key} className="w-full space-y-1">
                        <Button
                          type="button"
                          variant="soft"
                          size="sm"
                          aria-disabled="true"
                          aria-describedby={reasonId}
                          className="min-h-11 cursor-not-allowed opacity-60 sm:min-h-9"
                          data-testid={actionTestId}
                        >
                          {action.label}
                        </Button>
                        <p id={reasonId} className="text-xs text-ui-muted" data-testid={reasonId}>
                          {action.blocked.reason} {action.blocked.nextStep}
                        </p>
                      </li>
                    );
                  }
                  if (!action.href) return null;
                  return (
                    <li key={action.key}>
                      <Button asChild variant="soft" size="sm" className="min-h-11 sm:min-h-9">
                        <a href={action.href} data-testid={actionTestId}>
                          {action.label}
                        </a>
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
          {detailHref ? (
            <Button asChild size="sm" className="min-h-11 w-full sm:min-h-9 sm:w-auto">
              <a
                href={detailHref}
                aria-label={tList("actions.openShipmentAria", { reference })}
                data-testid={`${testIdPrefix}-open`}
              >
                {tList("actions.openShipment")}
              </a>
            </Button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
