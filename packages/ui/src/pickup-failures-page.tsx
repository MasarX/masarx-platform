import "server-only";

import { createUiServerClient } from "@masarx/api/server";
import { readCapabilities, requireCapabilityRead } from "./capabilities";
import { Badge } from "./badge";
import { resolveLookupOptionLabel } from "./lookup-friendly-label";
import { ContextNotice } from "./context-notice";
import { EmptyState } from "./empty-state";
import { PageContainer } from "./page-container";
import { PageHeader } from "./page-header";
import { Section } from "./section";
import {
  formatDateTime,
  normalizeObject,
  stringValue,
} from "./pickup-operations-utils";
import {
  PickupPageNavigation,
  formatStatusBadge,
  loadPickupFailureRows,
  pickupErrorMessage,
  recordValue,
  resolvePickupScopeFilters,
  renderDateText,
  renderFieldPairs,
} from "./pickup-page-shared";
import { buildTestId } from "./test-ids";
import { createUiTranslator, resolveUiTimeZone } from "./i18n";
import { pickupKindLabel } from "./pickup-text";
import { scrollRegionProps } from "./scroll-region";

type SearchParams = Record<string, string | string[] | undefined>;
type PickupFailureRow = Record<string, unknown>;
type PickupUserContext = {
  org?: { id?: string | null } | null;
  access_scope?: {
    scope_type?: string | null;
    scope_id?: string | null;
  } | null;
  locale?: string | null;
  timezone?: string | null;
};

export async function PickupFailuresPage({
  appBasePath,
  searchParams,
  testIdPrefix,
}: {
  appBasePath: string;
  searchParams: SearchParams;
  testIdPrefix: string;
}) {
  const t = createUiTranslator("ui.pickupFailures");
  const unknownStatus = createUiTranslator("ui.pickupOperations")("unknownStatus");
  const ui = createUiServerClient();
  // A failed ui_me read throws to the route error boundary (Try again re-reads it); only a loaded read can deny (#2158).
  const meResult = requireCapabilityRead(await readCapabilities(ui)).me;
  const me = normalizeObject(meResult) as PickupUserContext | null;
  const scopeFilters = resolvePickupScopeFilters(me);
  const failuresResult = await loadPickupFailureRows<PickupFailureRow>({
    clientId:
      scopeFilters.find(([key]) => key === "client_id")?.[1] ?? null,
    senderId:
      scopeFilters.find(([key]) => key === "sender_id")?.[1] ?? null,
    status: searchParams.status,
  });
  const activePath = `${appBasePath}/operations/pickups/failures`;

  if (failuresResult.error) {
    return (
      <PageContainer className="space-y-6" data-testid={`${testIdPrefix}-ready`}>
        <PageHeader
          eyebrow={t("eyebrow")}
          title={t("title")}
          description={t("unavailable.description")}
          actions={
            <div className="flex flex-wrap gap-2">
              <PickupPageNavigation appBasePath={appBasePath} activePath={activePath} />
            </div>
          }
        />
        <ContextNotice
          title={t("unavailable.title")}
          action={t("unavailable.action")}
          detail={pickupErrorMessage(failuresResult.error, t("unavailable.fallback"))}
          testId={buildTestId(testIdPrefix, "error")}
        />
      </PageContainer>
    );
  }

  return (
    <PageContainer className="space-y-6" data-testid={`${testIdPrefix}-ready`}>
      <PageHeader
        eyebrow={t("eyebrow")}
        title={t("title")}
        description={t("description")}
        actions={
          <div className="flex flex-wrap gap-2">
            <PickupPageNavigation appBasePath={appBasePath} activePath={activePath} />
          </div>
        }
      />

      <Section
        title={t("ledger.title")}
        description={t("ledger.description", { count: failuresResult.rows.length })}
        collapsible={false}
      >
        {failuresResult.rows.length === 0 ? (
          <EmptyState
            variant="card"
            title={t("ledger.emptyTitle")}
            description={t("ledger.emptyDescription")}
          />
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {failuresResult.rows.map((row) => {
              const shipmentId = stringValue(row.shipment_id) ?? "shipment";
              const rowLabel = stringValue(row.tracking_number) ?? shipmentId;
              const tasks = Array.isArray(row.followup_tasks) ? row.followup_tasks : [];
              const failureActionData = recordValue(row.failure_action_data);
              const pickupRequest = recordValue(row.pickup_request);
              return (
                <article
                  key={shipmentId}
                  className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4 shadow-sm"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    {formatStatusBadge(stringValue(row.status))}
                    {stringValue(row.failure_reason) || stringValue(row.failure_reason_label) ? (
                      <Badge tone="danger">{resolveLookupOptionLabel(row.failure_reason, row.failure_reason_label)}</Badge>
                    ) : null}
                    {tasks.length > 0 ? (
                      <Badge tone="warning">{t("ledger.followupTasks", { count: tasks.length })}</Badge>
                    ) : null}
                  </div>
                  <div className="mt-3 text-sm font-medium text-ui-ink">
                    {rowLabel}
                  </div>
                  <div className="mt-2 text-sm text-ui-muted">
                    {renderDateText(
                      formatDateTime(row.failed_at, me?.locale, resolveUiTimeZone(me)),
                      t("ledger.noTimestamp"),
                    )}
                  </div>
                  <div className="mt-3 space-y-3">
                    {renderFieldPairs([
                      [t("ledger.organization"), stringValue(row.organization_label) ?? stringValue(row.organization_id)],
                      [pickupKindLabel("client"), stringValue(row.client_label) ?? stringValue(row.client_id)],
                      [pickupKindLabel("sender"), stringValue(row.sender_label) ?? stringValue(row.sender_id)],
                    ])}
                    {tasks.length > 0 ? (
                      <div className="grid gap-2 md:grid-cols-2">
                        {tasks.map((task) => {
                          const taskRecord = recordValue(task);
                          const taskId = stringValue(taskRecord?.task_id) ?? "task";
                          return (
                            <div
                              key={taskId}
                              className="rounded-xl border border-ui-border bg-ui-surface/50 p-3 text-sm text-ui-muted"
                            >
                              <div className="font-medium text-ui-ink">
                                {stringValue(taskRecord?.task_type_key) ?? t("ledger.taskFallback")}
                              </div>
                              <div>{stringValue(taskRecord?.status) ?? unknownStatus}</div>
                              <div className="text-xs">{stringValue(taskRecord?.queue_key) ?? ""}</div>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                    {failureActionData ? (
                      <pre {...scrollRegionProps(createUiTranslator("ui.pickupOperations")("regions.failureAction"), "overflow-x-auto rounded-xl border border-ui-border bg-ui-surface/70 p-3 text-xs text-ui-muted", rowLabel)}>
                        {JSON.stringify(failureActionData, null, 2)}
                      </pre>
                    ) : null}
                    {pickupRequest ? (
                      <pre {...scrollRegionProps(createUiTranslator("ui.pickupOperations")("regions.pickupRequest"), "overflow-x-auto rounded-xl border border-ui-border bg-ui-surface/70 p-3 text-xs text-ui-muted", rowLabel)}>
                        {JSON.stringify(pickupRequest, null, 2)}
                      </pre>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </Section>
    </PageContainer>
  );
}
