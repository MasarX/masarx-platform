import "server-only";

import { revalidatePath } from "next/cache";
import { createServerClient } from "@masarx/auth/server";
import { ContextNotice } from "./context-notice";
import { PageContainer } from "./page-container";
import { PageHeader } from "./page-header";
import { Section } from "./section";
import {
  ShipmentAmendCancelForm,
  ShipmentAmendCancelOptions,
  ShipmentAmendCancelState,
  ShipmentCurrentValues,
} from "./shipment-amend-cancel-form";
import { Button } from "./button";
import { createUiTranslator } from "./i18n";
import { buildLookupFriendlyLabel } from "./lookup-friendly-label";
import { formatUiError } from "./utils";
import {
  formatShipmentModifyFields,
  getShipmentModifyAllowedFields,
  isShipmentOperation,
  shipmentOperationBlockedMessage,
} from "./shipment-amend-cancel-policy";
import { resolveSafeHref } from "./url-guard";
import { normalizeShipmentAddressCapture, assertShipmentAddressCapture } from "./shipment-address-capture";

type SearchParams = Record<string, string | string[] | undefined>;

type ShipmentAmendCancelPageProps = {
  appKey: "console" | "portal";
  appBasePath: string;
  baseHref: string;
  searchParams: SearchParams;
  testIdPrefix: string;
};

const uuidRegex =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function firstValue(value: string | string[] | undefined) {
  if (Array.isArray(value)) return value[0];
  return value;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : null;
}

function normalizeOptions(value: Record<string, unknown> | null): ShipmentAmendCancelOptions {
  return (value ?? {}) as unknown as ShipmentAmendCancelOptions;
}

function normalizeCurrentValues(value: Record<string, unknown> | null): ShipmentCurrentValues {
  return {
    trackingNumber: stringValue(value?.tracking_number),
    status: stringValue(value?.status),
    promisedDeliveryDate: stringValue(value?.promised_delivery_date),
    serviceType: stringValue(value?.service_type),
    serviceLevel: stringValue(value?.service_level),
    specialInstructions: stringValue(value?.special_instructions),
    clientReferenceNumber: stringValue(value?.client_reference_number),
    carrierReferenceNumber: stringValue(value?.carrier_reference_number),
    codAmount:
      typeof value?.cod_amount === "number" || typeof value?.cod_amount === "string"
        ? String(value.cod_amount)
        : null,
    addressLine1: stringValue(value?.address_line1),
    addressLine2: stringValue(value?.address_line2),
    addressCity: stringValue(value?.address_city),
    addressProvince: stringValue(value?.address_province),
    addressCountry: stringValue(value?.address_country),
    addressPostalCode: stringValue(value?.address_postal_code),
    addressDistrict: stringValue(value?.address_district),
    addressBuildingNumber: stringValue(value?.address_building_number),
    addressAdditionalDirections: stringValue(value?.address_additional_directions),
  };
}

function trimOrNull(value: FormDataEntryValue | null) {
  const text = String(value ?? "").trim();
  return text ? text : null;
}

function parseOptionalJson(value: string | null) {
  if (!value) return null;
  return JSON.parse(value) as Record<string, unknown>;
}

function buildChanges(formData: FormData) {
  const changes: Record<string, unknown> = {};
  const serviceType = trimOrNull(formData.get("service_type"));
  const serviceLevel = trimOrNull(formData.get("service_level"));
  const clientReferenceNumber = trimOrNull(formData.get("client_reference_number"));
  const carrierReferenceNumber = trimOrNull(formData.get("carrier_reference_number"));
  const specialInstructions = trimOrNull(formData.get("special_instructions"));
  const codAmount = trimOrNull(formData.get("cod_amount"));
  const metadataJson = trimOrNull(formData.get("metadata_json"));
  const referencesJson = trimOrNull(formData.get("references_json"));

  if (serviceType) changes.service_type = serviceType;
  if (serviceLevel) changes.service_level = serviceLevel;
  if (clientReferenceNumber) changes.client_reference_number = clientReferenceNumber;
  if (carrierReferenceNumber) changes.carrier_reference_number = carrierReferenceNumber;
  if (specialInstructions) changes.special_instructions = specialInstructions;
  if (codAmount) changes.cod_amount = codAmount;
  if (metadataJson) changes.metadata = parseOptionalJson(metadataJson);
  if (referencesJson) changes.references = parseOptionalJson(referencesJson);

  return changes;
}

function buildAddress(formData: FormData) {
  const address: Record<string, unknown> = {
    ...normalizeShipmentAddressCapture(
      String(formData.get("sa_short_code") ?? ""),
      String(formData.get("latitude") ?? ""),
      String(formData.get("longitude") ?? ""),
    ),
  };
  const line1 = trimOrNull(formData.get("line1"));
  const line2 = trimOrNull(formData.get("line2"));
  const city = trimOrNull(formData.get("city"));
  const province = trimOrNull(formData.get("province"));
  const country = trimOrNull(formData.get("country"));
  const postalCode = trimOrNull(formData.get("postal_code"));
  const district = trimOrNull(formData.get("district"));
  const buildingNumber = trimOrNull(formData.get("building_number"));
  const rawInput = trimOrNull(formData.get("raw_input"));
  const additionalDirections = trimOrNull(formData.get("additional_directions"));

  if (line1) address.line1 = line1;
  if (line2) address.line2 = line2;
  if (city) address.city = city;
  if (province) address.province = province;
  if (country) address.country = country;
  if (postalCode) address.postal_code = postalCode;
  if (district) address.district = district;
  if (buildingNumber) address.building_number = buildingNumber;
  if (rawInput) address.raw_input = rawInput;
  if (additionalDirections) address.additional_directions = additionalDirections;

  return address;
}

function createShipmentAmendCancelClient() {
  return createServerClient({ allowCookieSet: false }).schema("api");
}

/** The server's amend and cancel options for one shipment. The RPC decides access; an error grants nothing. */
export function readShipmentAmendCancelOptions(
  shipmentId: string,
  client: ReturnType<typeof createShipmentAmendCancelClient> = createShipmentAmendCancelClient(),
) {
  return client.rpc("shipment_amend_cancel_options_v1", {
    p_shipment_id: shipmentId,
  });
}

type Translator = ReturnType<typeof createUiTranslator>;


function messageForOperation(operation: string, payload: Record<string, unknown> | null, t: Translator) {
  const workflowStatus = stringValue(payload?.workflow_status);
  if (payload?.already_processed === true && workflowStatus === "completed") return t("changeAlreadyProcessed");
  const workflowRunId = stringValue(payload?.workflow_run_id);
  if (workflowStatus === "completed" && isShipmentOperation(operation)) {
    return t(`operationCompleted.${operation}`);
  }
  if (workflowRunId) {
    return t("changeQueued", { runId: workflowRunId });
  }
  return t("changeSubmitted");
}

export async function ShipmentAmendCancelPage({
  appKey,
  appBasePath,
  baseHref,
  searchParams,
  testIdPrefix,
}: ShipmentAmendCancelPageProps) {
  const shipmentId = firstValue(searchParams.shipment_id)?.trim() ?? "";
  const shipmentsHref = resolveSafeHref(appBasePath, "/resources/shipments");
  const t = createUiTranslator("ui.shipmentAmendCancel");
  // Shared shipment wording lives in its existing keys.
  const ui = createUiTranslator("ui");

  async function submitShipmentChange(
    _prevState: ShipmentAmendCancelState,
    formData: FormData,
  ): Promise<ShipmentAmendCancelState> {
    "use server";
    // Server actions cannot capture the render-time translator, so they build their own.
    const t = createUiTranslator("ui.shipmentAmendCancel");

    const actionShipmentId = String(formData.get("shipment_id") ?? "").trim();
    const operation = String(formData.get("operation") ?? "").trim().toLowerCase();

    if (!uuidRegex.test(actionShipmentId)) {
      return { status: "error", message: t("chooseValidShipment") };
    }

    let requestStarted = false;
    try {
      const client = createShipmentAmendCancelClient();
      const { data: optionsData, error: optionsError } = await readShipmentAmendCancelOptions(actionShipmentId, client);
      if (optionsError) return { status: "error", message: formatUiError(optionsError, t("policyUnavailable")) };
      const actionOptions = normalizeOptions(recordValue(optionsData));
      const operationState = actionOptions.operations?.[operation as keyof NonNullable<ShipmentAmendCancelOptions["operations"]>];
      if (operationState?.allowed !== true) {
        if (operationState?.reason === "shipment_route_frozen") revalidatePath(baseHref);
        return {
          status: "error",
          message: isShipmentOperation(operation)
            ? (shipmentOperationBlockedMessage(operation, operationState ?? null, actionOptions, t)
              ?? t("chooseValidOperation"))
            : t("chooseValidOperation"),
        };
      }
      const input: Record<string, unknown> = {
        shipment_id: actionShipmentId,
        operation,
        surface: appKey,
      };

      if (operation === "modify") {
        const changes = buildChanges(formData);
        if (Object.keys(changes).length === 0) {
          return { status: "error", message: t("enterFieldToModify") };
        }
        const allowedFields = getShipmentModifyAllowedFields(actionOptions);
        const forbidden = Object.keys(changes).filter((field) => !allowedFields.has(field));
        if (forbidden.length) {
          return { status: "error", message: t("modifyFieldsNotAllowed", { fields: formatShipmentModifyFields(forbidden, t) }) };
        }
        input.changes = changes;
      } else if (operation === "reschedule") {
        const slotDate = trimOrNull(formData.get("slot_date"));
        if (!slotDate) {
          return { status: "error", message: t("choosePromisedDeliveryDate") };
        }
        input.slot_date = slotDate;
      } else if (operation === "address") {
        const address = buildAddress(formData);
        if (!stringValue(address.line1) || !stringValue(address.city) || !stringValue(address.country)) {
          return {
            status: "error",
            message: t("addressRequired"),
          };
        }
        input.address = address;
      } else if (operation === "cancel") {
        input.reason = trimOrNull(formData.get("cancel_reason"));
      } else if (operation === "return") {
        input.reason = trimOrNull(formData.get("return_reason"));
      } else {
        return { status: "error", message: t("chooseValidOperation") };
      }

      requestStarted = true;
      const rpcName = operation === "return" ? "shipment_return_request_v1" : "shipment_amend_cancel_v1";
      const { data, error } = await client.rpc(rpcName, {
        p_input: input,
      });

      if (error) {
        return {
          status: "error",
          message: formatUiError(error, t("amendCancelFailedMessage")),
          locked: true,
        };
      }

      const payload = recordValue(data);
      const responseError = recordValue(payload?.error);
      if (payload?.ok === false || responseError) {
        if (responseError?.code === "shipment_route_frozen") {
          revalidatePath(baseHref);
          return { status: "error", message: t("blockedRouteFrozen") };
        }
        return {
          status: "error",
          message: formatUiError(responseError, t("amendCancelFailedMessage")),
        };
      }

      const workflowStatus = stringValue(payload?.workflow_status)?.toLowerCase() ?? "";
      const resultStatus = stringValue(payload?.status)?.toLowerCase() ?? "";
      if ([workflowStatus, resultStatus].some((status) => ["failed", "error", "blocked", "cancelled", "canceled"].includes(status))) {
        return { status: "error", message: t("changeNotCompleted"), locked: true };
      }
      if (operation === "address" && workflowStatus === "completed") {
        assertShipmentAddressCapture(
          normalizeShipmentAddressCapture(
            String(formData.get("sa_short_code") ?? ""),
            String(formData.get("latitude") ?? ""),
            String(formData.get("longitude") ?? ""),
          ),
          payload?.destination_address_capture,
        );
      }
      const completed = workflowStatus === "completed";
      if (!completed && !stringValue(payload?.workflow_run_id)) {
        return { status: "error", locked: true, message: t("outcomeUnknown") };
      }
      revalidatePath(baseHref);
      return {
        status: "success",
        message: messageForOperation(operation, payload, t),
        ...(!completed ? { locked: true } : {}),
      };
    } catch (error) {
      return {
        status: "error",
        message: requestStarted
          ? t("failedDoNotResubmit", { error: formatUiError(error, t("amendCancelFailedMessage")) })
          : formatUiError(error, t("amendCancelFailedMessage")),
        ...(requestStarted ? { locked: true } : {}),
      };
    }
  }

  if (!uuidRegex.test(shipmentId)) {
    return (
      <PageContainer
        className="space-y-6"
        data-testid={`${testIdPrefix}-blocked`}
      >
        <PageHeader
          title={t("pageTitle")}
          description={t("pageDescriptionMissingShipment")}
        />
        <ContextNotice
          title={t("shipmentIdRequired")}
          action={t("shipmentIdRequiredAction")}
          detail={t("shipmentIdRequiredDetail")}
          links={
            shipmentsHref
              ? [{ href: shipmentsHref, label: t("openShipments") }]
              : null
          }
          testId={`${testIdPrefix}-missing-shipment`}
        />
      </PageContainer>
    );
  }

  const { data, error } = await readShipmentAmendCancelOptions(shipmentId);

  if (error) {
    return (
      <PageContainer className="space-y-6">
        <PageHeader
          title={t("pageTitle")}
          description={t("pageDescriptionLoadError")}
        />
        <ContextNotice
          title={t("loadOptionsFailed")}
          action={t("loadOptionsAction")}
          detail={formatUiError(error, t("optionsUnavailable"))}
          links={
            shipmentsHref
              ? [{ href: shipmentsHref, label: ui("shipmentCreate.backToShipments") }]
              : null
          }
          testId={`${testIdPrefix}-load-error`}
        />
      </PageContainer>
    );
  }

  const payload = recordValue(data);
  const options = normalizeOptions(payload);
  const currentValues = normalizeCurrentValues(recordValue(payload?.current_values));
  const trackingNumber = String(currentValues.trackingNumber ?? "").trim();
  const shipmentIdentifier = trackingNumber || buildLookupFriendlyLabel(ui("pickupOperations.kinds.shipment"), shipmentId);

  return (
    <PageContainer className="space-y-6">
      <PageHeader
        title={t("pageTitle")}
        description={t("pageDescription")}
        eyebrow={shipmentIdentifier}
        actions={
          shipmentsHref ? (
            <Button asChild variant="soft" size="sm">
              <a href={shipmentsHref}>{ui("shipmentCreate.backToShipments")}</a>
            </Button>
          ) : null
        }
      />
      <Section
        title={t("executionTitle")}
        description={t("executionDescription")}
        collapsible
        collapseKey="shipment-amend-cancel.execution"
      >
        <ShipmentAmendCancelForm
          action={submitShipmentChange}
          shipmentId={shipmentId}
          options={options}
          currentValues={currentValues}
          testIdPrefix={testIdPrefix}
        />
      </Section>
    </PageContainer>
  );
}
