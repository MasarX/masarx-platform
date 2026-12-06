"use client";

import * as React from "react";
import { Button } from "./button";
import { createUiTranslator, formatUiList } from "./i18n";
import { Input } from "./input";
import { Section } from "./section";
import { Textarea } from "./textarea";
import { getShipmentModifyAllowedFields } from "./shipment-amend-cancel-policy";

export type ShipmentAmendCancelState = {
  status: "idle" | "error" | "success";
  message?: string;
  locked?: boolean;
};

type OperationState = {
  allowed: boolean;
  reason?: string | null;
  allowed_statuses?: string[] | null;
  window_hours?: number | null;
};

export type ShipmentAmendCancelOptions = {
  lock_source?: string | null;
  operations?: {
    modify?: OperationState | null;
    reschedule?: OperationState | null;
    address?: OperationState | null;
    cancel?: OperationState | null;
    return?: OperationState | null;
  } | null;
  policy?: {
    delete_window_hours?: number | null;
    modify_allowed_fields?: string[] | null;
    address_default_country_code?: string | null;
  } | null;
};

export type ShipmentCurrentValues = {
  trackingNumber?: string | null;
  status?: string | null;
  promisedDeliveryDate?: string | null;
  serviceType?: string | null;
  serviceLevel?: string | null;
  specialInstructions?: string | null;
  clientReferenceNumber?: string | null;
  carrierReferenceNumber?: string | null;
  codAmount?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  addressCity?: string | null;
  addressProvince?: string | null;
  addressCountry?: string | null;
  addressPostalCode?: string | null;
  addressDistrict?: string | null;
  addressBuildingNumber?: string | null;
  addressAdditionalDirections?: string | null;
};

type ShipmentAmendCancelFormProps = {
  action: (
    prevState: ShipmentAmendCancelState,
    formData: FormData,
  ) => Promise<ShipmentAmendCancelState>;
  shipmentId: string;
  options: ShipmentAmendCancelOptions;
  currentValues: ShipmentCurrentValues;
  testIdPrefix: string;
};

const initialState: ShipmentAmendCancelState = { status: "idle" };

type Translator = ReturnType<typeof createUiTranslator>;
type ShipmentOperation = "modify" | "reschedule" | "address" | "cancel" | "return";

// Data examples and the policy name are technical tokens, not translated copy.
const DEFAULT_LOCK_SOURCE = "shipment_operation_policy";
const METADATA_JSON_EXAMPLE = '{"priority":"vip"}';
const REFERENCES_JSON_EXAMPLE = '{"logistics_reference_number":["REF-001"]}';

function formatStatuses(value: string[] | null | undefined, t: Translator) {
  const items = Array.isArray(value) ? value.filter(Boolean) : [];
  return items.length ? formatUiList(items) : t("noStatusesConfigured");
}

function blockedMessage(
  operation: ShipmentOperation,
  state: OperationState | null | undefined,
  options: ShipmentAmendCancelOptions,
  t: Translator,
) {
  const operationName = t(`operationNames.${operation}`);
  if (!state) return t("blockedNotReturned", { operation: operationName });
  if (state.allowed === true) return null;
  if (state.reason === "shipment_delete_window_expired") {
    const hours = state.window_hours ?? options.policy?.delete_window_hours ?? null;
    return hours
      ? t("blockedCancelWindowHours", { hours })
      : t("blockedCancelWindowExpired");
  }
  if (state.reason === "shipment_status_not_allowed") {
    return t("blockedStatuses", {
      operation: operationName,
      statuses: formatStatuses(state.allowed_statuses, t),
    });
  }
  return t("blockedReason", { reason: state.reason ?? t("operationUnavailable") });
}

export function ShipmentAmendCancelForm({
  action,
  shipmentId,
  options,
  currentValues,
  testIdPrefix,
}: ShipmentAmendCancelFormProps) {
  const [state, formAction, isPending] = React.useActionState(action, initialState);
  const submissionLocked = isPending || state.locked === true;
  const modifyState = options.operations?.modify ?? null;
  const modifyAllowedFields = getShipmentModifyAllowedFields(options);
  const rescheduleState = options.operations?.reschedule ?? null;
  const addressState = options.operations?.address ?? null;
  const cancelState = options.operations?.cancel ?? null;
  const returnState = options.operations?.return ?? null;
  const t = createUiTranslator("ui.shipmentAmendCancel");
  const returnBlocked = returnState && blockedMessage("return", returnState, options, t);

  return (
    <div className="space-y-4" data-testid={`${testIdPrefix}-panel`}>
      <Section
        title={t("sectionTitle")}
        description={t("sectionDescription")}
        testId={`${testIdPrefix}-section`}
      >
        <div className="space-y-4">
          <div className="rounded-xl border border-ui-border bg-ui-surface/80 p-3 text-sm text-ui-muted">
            <div>
              {t("tracking")}: <span className="font-medium text-ui-ink">{currentValues.trackingNumber ?? shipmentId}</span>
            </div>
            <div>{t("currentStatus")}: {currentValues.status ?? t("unknown")}</div>
            <div>{t("lockSource")}: {options.lock_source ?? DEFAULT_LOCK_SOURCE}</div>
          </div>

          <form action={formAction} className="space-y-3" data-testid={`${testIdPrefix}-modify-form`}>
            <input type="hidden" name="shipment_id" value={shipmentId} />
            <input type="hidden" name="operation" value="modify" />
            <div className="text-sm font-semibold text-ui-ink">{t("modifyShipment")}</div>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("serviceType")}</span>
                <Input
                  name="service_type"
                  defaultValue={currentValues.serviceType ?? ""}
                  disabled={submissionLocked || modifyState?.allowed !== true || !modifyAllowedFields.has("service_type")}
                  data-testid={`${testIdPrefix}-modify-service-type`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("serviceLevel")}</span>
                <Input
                  name="service_level"
                  defaultValue={currentValues.serviceLevel ?? ""}
                  disabled={submissionLocked || modifyState?.allowed !== true || !modifyAllowedFields.has("service_level")}
                  data-testid={`${testIdPrefix}-modify-service-level`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("clientReference")}</span>
                <Input
                  name="client_reference_number"
                  defaultValue={currentValues.clientReferenceNumber ?? ""}
                  disabled={submissionLocked || modifyState?.allowed !== true || !modifyAllowedFields.has("client_reference_number")}
                  data-testid={`${testIdPrefix}-modify-client-reference`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("carrierReference")}</span>
                <Input
                  name="carrier_reference_number"
                  defaultValue={currentValues.carrierReferenceNumber ?? ""}
                  disabled={submissionLocked || modifyState?.allowed !== true || !modifyAllowedFields.has("carrier_reference_number")}
                  data-testid={`${testIdPrefix}-modify-carrier-reference`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink md:col-span-2">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("specialInstructions")}</span>
                <Textarea
                  name="special_instructions"
                  rows={3}
                  defaultValue={currentValues.specialInstructions ?? ""}
                  disabled={submissionLocked || modifyState?.allowed !== true || !modifyAllowedFields.has("special_instructions")}
                  data-testid={`${testIdPrefix}-modify-special-instructions`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("codAmount")}</span>
                <Input
                  name="cod_amount"
                  defaultValue={currentValues.codAmount ?? ""}
                  disabled={submissionLocked || modifyState?.allowed !== true || !modifyAllowedFields.has("cod_amount")}
                  data-testid={`${testIdPrefix}-modify-cod-amount`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink md:col-span-2">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("metadataJson")}</span>
                <Textarea
                  name="metadata_json"
                  rows={4}
                  placeholder={METADATA_JSON_EXAMPLE}
                  disabled={submissionLocked || modifyState?.allowed !== true || !modifyAllowedFields.has("metadata")}
                  data-testid={`${testIdPrefix}-modify-metadata`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink md:col-span-2">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("referencesJson")}</span>
                <Textarea
                  name="references_json"
                  rows={4}
                  placeholder={REFERENCES_JSON_EXAMPLE}
                  disabled={submissionLocked || modifyState?.allowed !== true || !modifyAllowedFields.has("references")}
                  data-testid={`${testIdPrefix}-modify-references`}
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="submit"
                disabled={submissionLocked || modifyState?.allowed !== true || modifyAllowedFields.size === 0}
                data-testid={`${testIdPrefix}-modify-submit`}
              >
                {isPending ? t("saving") : t("applyModify")}
              </Button>
              <span className="text-xs text-ui-muted">
                {t("allowedStatuses")}: {formatStatuses(modifyState?.allowed_statuses, t)}
              </span>
            </div>
            {blockedMessage("modify", modifyState, options, t) ? (
              <div className="rounded-xl border border-ui-border bg-ui-surface/80 p-3 text-sm text-ui-muted">
                {blockedMessage("modify", modifyState, options, t)}
              </div>
            ) : null}
          </form>

          <form action={formAction} className="space-y-3" data-testid={`${testIdPrefix}-reschedule-form`}>
            <input type="hidden" name="shipment_id" value={shipmentId} />
            <input type="hidden" name="operation" value="reschedule" />
            <div className="text-sm font-semibold text-ui-ink">{t("reschedule")}</div>
            <label className="space-y-1 text-sm text-ui-ink">
              <span className="text-xs uppercase tracking-wide text-ui-muted">{t("promisedDeliveryDate")}</span>
              <Input
                type="date"
                name="slot_date"
                defaultValue={currentValues.promisedDeliveryDate ?? ""}
                disabled={submissionLocked || rescheduleState?.allowed !== true}
                data-testid={`${testIdPrefix}-reschedule-slot-date`}
              />
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="submit"
                disabled={submissionLocked || rescheduleState?.allowed !== true}
                data-testid={`${testIdPrefix}-reschedule-submit`}
              >
                {isPending ? t("saving") : t("reserveSlot")}
              </Button>
              <span className="text-xs text-ui-muted">
                {t("allowedStatuses")}: {formatStatuses(rescheduleState?.allowed_statuses, t)}
              </span>
            </div>
            {blockedMessage("reschedule", rescheduleState, options, t) ? (
              <div className="rounded-xl border border-ui-border bg-ui-surface/80 p-3 text-sm text-ui-muted">
                {blockedMessage("reschedule", rescheduleState, options, t)}
              </div>
            ) : null}
          </form>

          <form action={formAction} className="space-y-3" data-testid={`${testIdPrefix}-address-form`}>
            <input type="hidden" name="shipment_id" value={shipmentId} />
            <input type="hidden" name="operation" value="address" />
            <div className="text-sm font-semibold text-ui-ink">{t("updateAddress")}</div>
            <div className="grid gap-3 md:grid-cols-2">
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("saShortAddressOptional")}</span>
                <Input name="sa_short_code"
                  disabled={submissionLocked || addressState?.allowed !== true}
                  data-testid={`${testIdPrefix}-address-short-code`} />
              </label>
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("latitudeOptional")}</span>
                <Input name="latitude" inputMode="decimal"
                  disabled={submissionLocked || addressState?.allowed !== true}
                  data-testid={`${testIdPrefix}-address-latitude`} />
              </label>
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("longitudeOptional")}</span>
                <Input name="longitude" inputMode="decimal"
                  disabled={submissionLocked || addressState?.allowed !== true}
                  data-testid={`${testIdPrefix}-address-longitude`} />
              </label>
              <label className="space-y-1 text-sm text-ui-ink md:col-span-2">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("addressLine1")}</span>
                <Textarea
                  name="line1"
                  rows={2}
                  defaultValue={currentValues.addressLine1 ?? ""}
                  disabled={submissionLocked || addressState?.allowed !== true}
                  data-testid={`${testIdPrefix}-address-line1`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("addressLine2")}</span>
                <Input
                  name="line2"
                  defaultValue={currentValues.addressLine2 ?? ""}
                  disabled={submissionLocked || addressState?.allowed !== true}
                  data-testid={`${testIdPrefix}-address-line2`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("city")}</span>
                <Input
                  name="city"
                  defaultValue={currentValues.addressCity ?? ""}
                  disabled={submissionLocked || addressState?.allowed !== true}
                  data-testid={`${testIdPrefix}-address-city`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("provinceRegion")}</span>
                <Input
                  name="province"
                  defaultValue={currentValues.addressProvince ?? ""}
                  disabled={submissionLocked || addressState?.allowed !== true}
                  data-testid={`${testIdPrefix}-address-province`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("country")}</span>
                <Input
                  name="country"
                  defaultValue={
                    currentValues.addressCountry ?? options.policy?.address_default_country_code ?? ""
                  }
                  disabled={submissionLocked || addressState?.allowed !== true}
                  data-testid={`${testIdPrefix}-address-country`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("postalCode")}</span>
                <Input
                  name="postal_code"
                  defaultValue={currentValues.addressPostalCode ?? ""}
                  disabled={submissionLocked || addressState?.allowed !== true}
                  data-testid={`${testIdPrefix}-address-postal-code`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("district")}</span>
                <Input
                  name="district"
                  defaultValue={currentValues.addressDistrict ?? ""}
                  disabled={submissionLocked || addressState?.allowed !== true}
                  data-testid={`${testIdPrefix}-address-district`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("buildingNumber")}</span>
                <Input
                  name="building_number"
                  defaultValue={currentValues.addressBuildingNumber ?? ""}
                  disabled={submissionLocked || addressState?.allowed !== true}
                  data-testid={`${testIdPrefix}-address-building-number`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink md:col-span-2">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("rawInputNotes")}</span>
                <Textarea
                  name="raw_input"
                  rows={3}
                  disabled={submissionLocked || addressState?.allowed !== true}
                  data-testid={`${testIdPrefix}-address-raw-input`}
                />
              </label>
              <label className="space-y-1 text-sm text-ui-ink md:col-span-2">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("additionalDirections")}</span>
                <Textarea
                  name="additional_directions"
                  rows={3}
                  defaultValue={currentValues.addressAdditionalDirections ?? ""}
                  disabled={submissionLocked || addressState?.allowed !== true}
                  data-testid={`${testIdPrefix}-address-directions`}
                />
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="submit"
                disabled={submissionLocked || addressState?.allowed !== true}
                data-testid={`${testIdPrefix}-address-submit`}
              >
                {isPending ? t("saving") : t("applyAddressChange")}
              </Button>
              <span className="text-xs text-ui-muted">
                {t("allowedStatuses")}: {formatStatuses(addressState?.allowed_statuses, t)}
              </span>
            </div>
            {blockedMessage("address", addressState, options, t) ? (
              <div className="rounded-xl border border-ui-border bg-ui-surface/80 p-3 text-sm text-ui-muted">
                {blockedMessage("address", addressState, options, t)}
              </div>
            ) : null}
          </form>

          <form action={formAction} className="space-y-3" data-testid={`${testIdPrefix}-cancel-form`}>
            <input type="hidden" name="shipment_id" value={shipmentId} />
            <input type="hidden" name="operation" value="cancel" />
            <div className="text-sm font-semibold text-ui-ink">{t("softCancelShipment")}</div>
            <label className="space-y-1 text-sm text-ui-ink">
              <span className="text-xs uppercase tracking-wide text-ui-muted">{t("reason")}</span>
              <Textarea
                name="cancel_reason"
                rows={3}
                disabled={submissionLocked || cancelState?.allowed !== true}
                data-testid={`${testIdPrefix}-cancel-reason`}
              />
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="submit"
                variant="soft"
                disabled={submissionLocked || cancelState?.allowed !== true}
                data-testid={`${testIdPrefix}-cancel-submit`}
              >
                {isPending ? t("saving") : t("softCancel")}
              </Button>
              <span className="text-xs text-ui-muted">
                {t("allowedStatuses")}: {formatStatuses(cancelState?.allowed_statuses, t)}
              </span>
            </div>
            {blockedMessage("cancel", cancelState, options, t) ? (
              <div className="rounded-xl border border-ui-border bg-ui-surface/80 p-3 text-sm text-ui-muted">
                {blockedMessage("cancel", cancelState, options, t)}
              </div>
            ) : null}
          </form>

          {returnState ? (
            <form action={formAction} className="space-y-3" data-testid={`${testIdPrefix}-return-form`}>
              <input type="hidden" name="shipment_id" value={shipmentId} />
              <input type="hidden" name="operation" value="return" />
              <div className="text-sm font-semibold text-ui-ink">{t("returnToOriginShipment")}</div>
              <label className="space-y-1 text-sm text-ui-ink">
                <span className="text-xs uppercase tracking-wide text-ui-muted">{t("returnReason")}</span>
                <Textarea
                  name="return_reason"
                  rows={3}
                  disabled={submissionLocked || returnState?.allowed !== true}
                  data-testid={`${testIdPrefix}-return-reason`}
                />
              </label>
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="submit"
                  variant="soft"
                  disabled={submissionLocked || returnState?.allowed !== true}
                  data-testid={`${testIdPrefix}-return-submit`}
                >
                  {isPending ? t("saving") : t("returnToOrigin")}
                </Button>
                <span className="text-xs text-ui-muted">
                  {t("allowedStatuses")}: {formatStatuses(returnState?.allowed_statuses, t)}
                </span>
              </div>
              {returnBlocked ? (
                <div role="status" className="rounded-xl border border-ui-border bg-ui-surface/80 p-3 text-sm text-ui-muted">
                  {returnBlocked}
                </div>
              ) : null}
            </form>
          ) : null}

          {state.status === "error" ? (
            <div
              className="rounded-xl border border-ui-border bg-ui-surface/80 p-3 text-sm text-ui-muted"
              data-testid={`${testIdPrefix}-error`}
            >
              {state.message ?? t("amendCancelFailedMessage")}
            </div>
          ) : null}

          {state.status === "success" ? (
            <div
              className="rounded-xl border border-ui-border bg-ui-surface/80 p-3 text-sm"
              data-testid={`${testIdPrefix}-success`}
            >
              {state.message ?? t("shipmentUpdated")}
            </div>
          ) : null}
        </div>
      </Section>
    </div>
  );
}
