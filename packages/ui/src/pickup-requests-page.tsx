import "server-only";

import { revalidatePath } from "next/cache";
import { createUiServerClient } from "@masarx/api/server";
import { Badge } from "./badge";
import { ContextNotice } from "./context-notice";
import { EmptyState } from "./empty-state";
import { PageContainer } from "./page-container";
import { PageHeader } from "./page-header";
import { Section } from "./section";
import { loadPickupLookups } from "./pickup-lookups";
import { PickupMutationForm } from "./pickup-operations-form";
import type { PickupMutationFormState } from "./pickup-operations-form";
import {
  formatDateTime,
  formatDateTimeRange,
  formatPickupAddress,
  normalizeObject,
  parseJsonValue,
  stringValue,
} from "./pickup-operations-utils";
import {
  PickupPageNavigation,
  formatStatusBadge,
  loadPickupRequestRows,
  pickupErrorMessage,
  resolvePickupScopeFilters,
  renderDateText,
  renderFieldPairs,
} from "./pickup-page-shared";
import { buildTestId } from "./test-ids";
import { formatCapabilityDenied, formatUiError } from "./utils";
import { hasCapability, readCapabilities, requireCapabilityRead, resolveCapabilitySet } from "./capabilities";
import { buildLookupFriendlyLabel, resolveLookupOptionLabel } from "./lookup-friendly-label";
import { createUiTranslator, resolveUiTimeZone } from "./i18n";
import { pickupErrorText, pickupKindLabel } from "./pickup-text";
import { scrollRegionProps } from "./scroll-region";

type SearchParams = Record<string, string | string[] | undefined>;
type PickupRow = Record<string, unknown>;
type PickupUserContext = {
  org?: { id?: string | null } | null;
  access_scope?: {
    scope_type?: string | null;
    scope_id?: string | null;
  } | null;
  capabilities?: string[] | null;
  locale?: string | null;
  timezone?: string | null;
};

// Server actions cannot close over a translator function, so each one creates its own.
const requestsTranslator = () => createUiTranslator("ui.pickupRequests");

export async function PickupRequestsPage({
  appKey,
  appBasePath,
  searchParams,
  testIdPrefix,
}: {
  appKey: "console" | "portal";
  appBasePath: string;
  searchParams: SearchParams;
  testIdPrefix: string;
}) {
  const t = requestsTranslator();
  const ui = createUiServerClient();
  // A failed ui_me read throws to the route error boundary (Try again re-reads it); only a loaded read can deny (#2158).
  const meResult = requireCapabilityRead(await readCapabilities(ui)).me;
  const me = normalizeObject(meResult) as PickupUserContext | null;
  const pickupScopeFilters = resolvePickupScopeFilters(me);
  const requestsResult = await loadPickupRequestRows<PickupRow>({
    clientId:
      pickupScopeFilters.find(([key]) => key === "client_id")?.[1] ?? null,
    senderId:
      pickupScopeFilters.find(([key]) => key === "sender_id")?.[1] ?? null,
    status: searchParams.status,
  });
  const capabilities = Array.isArray(me?.capabilities) ? me.capabilities : [];
  const canWrite = hasCapability(resolveCapabilitySet(capabilities), "shipments.write");
  let scopeClientId = pickupScopeFilters.find(([key]) => key === "client_id")?.[1];
  const scopeSenderId = pickupScopeFilters.find(([key]) => key === "sender_id")?.[1];
  let senderScopeError: string | null = null;
  if (canWrite && scopeSenderId) {
    try {
      const sender = await ui.getResource("senders", scopeSenderId);
      scopeClientId = stringValue(sender?.client_id) ?? undefined;
      if (!scopeClientId) senderScopeError = t("errors.senderNoClient");
    } catch (error) {
      senderScopeError = formatUiError(error, t("errors.senderLoadFailed"));
    }
  }
  const lookups = canWrite ? await loadPickupLookups(me, "request") : null;
  const clientChoices = { options: lookups?.options.clients ?? [], error: lookups?.error ?? null };
  const senderChoices = { options: lookups?.options.senders ?? [], error: lookups?.error ?? null };
  const branchChoices = { options: lookups?.options.branches ?? [], error: lookups?.error ?? null };
  const activePath = `${appBasePath}/operations/pickups/requests`;

  async function submitPickupRequest(
    _prevState: PickupMutationFormState,
    formData: FormData,
  ): Promise<PickupMutationFormState> {
    "use server";
    const t = requestsTranslator();
    const ui = createUiServerClient();
    const originAddressResult = parseJsonValue(
      String(formData.get("origin_address_json") ?? "{}"),
      {},
    );
    if (!originAddressResult.ok) {
      return { status: "error", message: originAddressResult.message };
    }
    const metadataResult = parseJsonValue(String(formData.get("metadata_json") ?? "{}"), {});
    if (!metadataResult.ok) {
      return { status: "error", message: metadataResult.message };
    }
    const parsedBoxCount = Number.parseInt(
      String(formData.get("box_count") ?? "1").trim() || "1",
      10,
    );

    const payload = {
      organization_id: String(formData.get("organization_id") ?? "").trim(),
      client_id: String(formData.get("client_id") ?? "").trim(),
      sender_id: String(formData.get("sender_id") ?? "").trim() || null,
      branch_id: String(formData.get("branch_id") ?? "").trim() || null,
      requested_window_start_at: String(formData.get("requested_window_start_at") ?? "").trim(),
      requested_window_end_at: String(formData.get("requested_window_end_at") ?? "").trim(),
      box_count: Number.isFinite(parsedBoxCount) && parsedBoxCount > 0 ? parsedBoxCount : 1,
      tracking_number: String(formData.get("tracking_number") ?? "").trim() || null,
      client_reference_number: String(formData.get("client_reference_number") ?? "").trim() || null,
      carrier_reference_number: String(formData.get("carrier_reference_number") ?? "").trim() || null,
      origin_address: normalizeObject(originAddressResult.value) ?? {},
      metadata: {
        source: `${appKey}.operations.pickups.requests.create`,
        ...(normalizeObject(metadataResult.value) ?? {}),
      },
    };

    try {
      const result = await ui.rpc("create_pickup_request_v1", {
        p_input: payload,
      });
      revalidatePath(activePath);
      revalidatePath(`${appBasePath}/operations/pickups/waves`);
      const trackingNumber = stringValue((result as PickupRow)?.tracking_number);
      return {
        status: "success",
        message: trackingNumber ? t("messages.created", { trackingNumber }) : t("messages.createdFallback"),
      };
    } catch (error) {
      return {
        status: "error",
        message: formatUiError(error, t("messages.createFailed")),
      };
    }
  }

  if (requestsResult.error) {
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
          detail={pickupErrorMessage(requestsResult.error, t("unavailable.fallback"))}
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

      <Section title={t("create.title")} collapsible={false}>
        {senderScopeError || clientChoices.error || senderChoices.error || branchChoices.error ? (
          <ContextNotice title={t("choicesUnavailable.title")} action={t("choicesUnavailable.action")}
            detail={senderScopeError || clientChoices.error || senderChoices.error || branchChoices.error || ""}
            testId={`${testIdPrefix}-lookup-error`} />
        ) : null}
        {!canWrite ? (
          <ContextNotice
            title={t("blocked.title")}
            action={t("blocked.action")}
            detail={me ? formatCapabilityDenied("shipments.write", t("blocked.title")) : pickupErrorText("session")}
            testId={`${testIdPrefix}-blocked`}
          />
        ) : (
          <PickupMutationForm
            action={submitPickupRequest}
            submitLabel={t("create.submit")}
            pendingLabel={t("create.pending")}
            testIdPrefix={`${testIdPrefix}-create`}
            helperText={t("create.helper")}
            fields={[
              {
                name: "organization_id",
                label: t("fields.organizationId"),
                kind: "text",
                defaultValue: stringValue(me?.org?.id) ?? "",
                required: true,
              },
              ...(scopeClientId ? [{ name: "client_id", kind: "hidden" as const, defaultValue: scopeClientId }]
                : [{ name: "client_id", label: pickupKindLabel("client"), kind: "relation" as const, required: true,
                    options: clientChoices.options.filter((option) => option.groupValue === stringValue(me?.org?.id)) }]),
              ...(scopeSenderId ? [{ name: "sender_id", kind: "hidden" as const, defaultValue: scopeSenderId }]
                : [{ name: "sender_id", label: pickupKindLabel("sender"), kind: "relation" as const, options: senderChoices.options,
                  ...(scopeClientId ? {} : { dependsOn: "client_id" }) }]),
              { name: "branch_id", label: pickupKindLabel("branch"), kind: "relation", options: branchChoices.options },
              {
                name: "requested_window_start_at",
                label: t("fields.requestedWindowStart"),
                kind: "datetime-local",
                required: true,
              },
              {
                name: "requested_window_end_at",
                label: t("fields.requestedWindowEnd"),
                kind: "datetime-local",
                required: true,
              },
              {
                name: "box_count",
                label: t("fields.boxCount"),
                kind: "number",
                defaultValue: 1,
                min: 1,
              },
              {
                name: "tracking_number",
                label: t("fields.trackingNumber"),
                kind: "text",
                placeholder: t("fields.trackingNumberPlaceholder"),
              },
              {
                name: "client_reference_number",
                label: t("fields.clientReferenceNumber"),
                kind: "text",
              },
              {
                name: "carrier_reference_number",
                label: t("fields.carrierReferenceNumber"),
                kind: "text",
              },
              {
                name: "origin_address_json",
                label: t("fields.originAddressJson"),
                kind: "textarea",
                layout: "full",
                rows: 8,
                required: true,
                defaultValue: JSON.stringify(
                  {
                    raw_input: "",
                    line1: "",
                    line2: "",
                    district: "",
                    city: "",
                    province: "",
                    postal_code: "",
                    country: "",
                    building_number: "",
                    additional_directions: "",
                  },
                  null,
                  2,
                ),
                helpText: t("fields.originAddressHelp"),
              },
              {
                name: "metadata_json",
                label: t("fields.metadataJson"),
                kind: "textarea",
                layout: "full",
                rows: 4,
                defaultValue: "{\n  \"source\": \"console.operations.pickups.requests.create\"\n}",
              },
            ]}
          />
        )}
      </Section>

      <Section
        title={t("ledger.title")}
        description={t("ledger.description", { count: requestsResult.rows.length })}
        collapsible={false}
      >
        {requestsResult.rows.length === 0 ? (
          <EmptyState
            variant="card"
            title={t("ledger.emptyTitle")}
            description={t(canWrite ? "ledger.emptyDescription" : "ledger.emptyDescriptionReadOnly")}
          />
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {requestsResult.rows.map((row) => {
              const shipmentId = stringValue(row.shipment_id) ?? "shipment";
              const rowLabel =
                stringValue(row.client_reference_number) ??
                stringValue(row.carrier_reference_number) ??
                stringValue(row.tracking_number) ??
                buildLookupFriendlyLabel(pickupKindLabel("shipment"), shipmentId);
              const pickupRequest = normalizeObject(row.pickup_request);
              const originAddress = normalizeObject(row.origin_address) ?? {
                line1: row.origin_line1,
                line2: row.origin_line2,
                city: row.origin_city,
                province: row.origin_province,
                country: row.origin_country,
                additional_directions: row.origin_additional_directions,
              };
              return (
                <article
                  key={shipmentId}
                  className="rounded-2xl border border-ui-border bg-ui-surface/60 p-4 shadow-sm"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    {formatStatusBadge(stringValue(row.status))}
                    {stringValue(row.tracking_number) ? (
                      <Badge data-evidence-mask="record-id">
                        {stringValue(row.tracking_number) ?? ""}
                      </Badge>
                    ) : null}
                    {stringValue(row.route_run_status) ? (
                      <Badge tone="info">{stringValue(row.route_run_status) ?? ""}</Badge>
                    ) : null}
                  </div>
                  <div data-evidence-mask="record-id" className="mt-3 text-sm font-medium text-ui-ink">
                    {rowLabel}
                  </div>
                  <div data-evidence-mask="record-id" className="mt-2 text-sm text-ui-muted">
                    {formatPickupAddress(originAddress) ?? t("ledger.noOrigin")}
                  </div>
                  <div className="mt-3 text-xs text-ui-muted">
                    {renderDateText(
                      formatDateTimeRange(
                        row.requested_window_start_at,
                        row.requested_window_end_at,
                        me?.locale,
                        resolveUiTimeZone(me),
                      ),
                      t("ledger.noWindow"),
                    )}
                  </div>
                  <div data-evidence-mask="record-id" className="mt-3">
                    {renderFieldPairs([
                      [pickupKindLabel("client"), stringValue(row.client_label) ?? stringValue(row.client_id)],
                      [pickupKindLabel("sender"), stringValue(row.sender_label) ?? stringValue(row.sender_id)],
                      [pickupKindLabel("branch"), stringValue(row.branch_label)],
                      [t("fields.boxCount"), row.box_count],
                      [t("ledger.routeRun"), stringValue(row.route_run_id)],
                      [t("ledger.plannedDate"), formatDateTime(row.planned_date, me?.locale, resolveUiTimeZone(me)), true],
                      [pickupKindLabel("driver"), stringValue(row.driver_label) ?? stringValue(row.driver_user_id)],
                      [pickupKindLabel("vehicle"), stringValue(row.vehicle_label) ?? stringValue(row.vehicle_id)],
                      [t("ledger.failedAt"), formatDateTime(row.failed_at, me?.locale, resolveUiTimeZone(me)), true],
                      [t("ledger.failureReason"), resolveLookupOptionLabel(row.failure_reason, row.failure_reason_label)],
                    ])}
                  </div>
                  {pickupRequest ? (
                    <div data-evidence-mask="record-id" className="mt-3">
                      <pre {...scrollRegionProps(createUiTranslator("ui.pickupOperations")("regions.pickupRequest"), "overflow-x-auto rounded-xl border border-ui-border bg-ui-surface/70 p-3 text-xs text-ui-muted", rowLabel)}>
                        {JSON.stringify(pickupRequest, null, 2)}
                      </pre>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        )}
      </Section>
    </PageContainer>
  );
}
