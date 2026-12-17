"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import {
  createUiClient,
  type UiScope,
  type UiScopeOption,
  type UiCreateShipmentResult,
} from "@masarx/api";
import { hasCapability, resolveCapabilitySet } from "./capabilities";
import { Button } from "./button";
import { Input } from "./input";
import { Select } from "./select";
import { useToast } from "./use-toast";
import {
  resolveCanonicalServiceType,
  resolveOrganizationDisplayLabel,
  resolveScopeDisplayLabel,
} from "./shipment-create-lookup-options";
import { formatResourceValue } from "./resource-utils";
import { formatUiError, UiMessageError } from "./utils";
import { createUiTranslator } from "./i18n";
import { resolveUiRpcTimeoutMs, withTimeout } from "./promise-timeout";
import { useUnsavedChangesGuard } from "./use-unsaved-changes";
import { resolveSafeAppBasePath, resolveSafeHref } from "./url-guard";
import { normalizeAppHref } from "./navigation-paths";
import { normalizeShipmentAddressCapture, assertShipmentAddressCapture } from "./shipment-address-capture";

type ShipmentManualCreateFormProps = {
  appBasePath: string;
  requirePersistedReadback?: boolean;
  returnTo?: string | null;
  organizationId?: string | null;
  organizationName?: string | null;
  scopeOptions?: UiScopeOption[] | null;
  accessScope?: UiScope | null;
  capabilities?: string[] | null;
  capabilityWrite?: string | null;
  testIdPrefix?: string | null;
  serviceOfferings?: ShipmentServiceOfferingOption[] | null;
};

export type ShipmentServiceOfferingOption = {
  id: string;
  displayName: string;
  serviceLevelKey: string;
};

function normalizeReturnTo(value: string | null | undefined, fallback: string, appBasePath: string) {
  const trimmed = value?.trim() ?? "";
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return fallback;
  const safeHref = resolveSafeHref("", trimmed);
  if (!safeHref) return fallback;
  try {
    const path = resolveSafeHref("", decodeURIComponent(safeHref.split(/[?#]/, 1)[0] ?? ""));
    if (!path) return fallback;
    const rootPath = normalizeAppHref(path, "");
    const base = resolveSafeAppBasePath(appBasePath) ?? "";
    if (path !== rootPath && path !== resolveSafeHref(base, rootPath)) return fallback;
  } catch {
    return fallback;
  }
  return safeHref;
}

function buildShipmentDetailHref(returnTo: string, shipmentId: string) {
  const url = new URL(returnTo, "https://ouikyoqziionthjyllvrvqmh.example.invalid");
  url.searchParams.set("id", shipmentId);
  url.searchParams.set("detail_open", "1");
  return `${url.pathname}${url.search}${url.hash}`;
}

function scopeLabel(scope: UiScope | null | undefined, t: ReturnType<typeof createUiTranslator>) {
  const scopeType = String(scope?.scope_type ?? "").trim().toLowerCase();
  if (scopeType === "client") return t("clientScope");
  if (scopeType === "sender") return t("senderScope");
  if (scopeType === "tenant") return t("tenantScope");
  if (scopeType === "platform") return t("platformScope");
  return t("scopedSession");
}

export function ShipmentManualCreateForm({
  appBasePath,
  requirePersistedReadback = false,
  returnTo,
  organizationId,
  organizationName,
  scopeOptions,
  accessScope,
  capabilities,
  capabilityWrite,
  testIdPrefix,
  serviceOfferings,
}: ShipmentManualCreateFormProps) {
  const router = useRouter();
  const { toast } = useToast();
  const t = React.useMemo(() => createUiTranslator("ui.shipmentCreate"), []);
  const scopeType = String(accessScope?.scope_type ?? "").trim().toLowerCase();
  const scopeId = String(accessScope?.scope_id ?? "").trim();
  const resolvedTestIdPrefix = testIdPrefix?.trim() || "shipment-manual-create";
  const fallbackReturnTo = resolveSafeHref(appBasePath, "/resources/shipments") ?? "/resources/shipments";
  const normalizedReturnTo = React.useMemo(
    () => normalizeReturnTo(returnTo, fallbackReturnTo, appBasePath),
    [appBasePath, fallbackReturnTo, returnTo]
  );
  const resolvedCapabilityWrite = capabilityWrite?.trim() ?? "";
  const capabilitySet = React.useMemo(
    () => resolveCapabilitySet(capabilities ?? []),
    [capabilities]
  );
  const canCreate =
    resolvedCapabilityWrite.length > 0 &&
    hasCapability(capabilitySet, resolvedCapabilityWrite);
  const canResolvePermissions = resolvedCapabilityWrite.length > 0;
  const permissionsId = React.useId();

  const initialClientId = scopeType === "client" ? scopeId : "";
  const initialSenderId = scopeType === "sender" ? scopeId : "";
  const initialStatus = "pending";
  const [clientId, setClientId] = React.useState(initialClientId);
  const [senderId, setSenderId] = React.useState(initialSenderId);
  const [serviceType, setServiceType] = React.useState("");
  const [serviceOfferingId, setServiceOfferingId] = React.useState("");
  const [trackingNumber, setTrackingNumber] = React.useState("");
  const [clientReferenceNumber, setClientReferenceNumber] = React.useState("");
  const [carrierReferenceNumber, setCarrierReferenceNumber] = React.useState("");
  const [status, setStatus] = React.useState(initialStatus);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);
  const [committedResult, setCommittedResult] = React.useState<UiCreateShipmentResult | null>(null);
  const [pending, setPending] = React.useState(false);
  const [addressLine1, setAddressLine1] = React.useState("");
  const [addressCity, setAddressCity] = React.useState("");
  const [shortCode, setShortCode] = React.useState("");
  const [latitude, setLatitude] = React.useState("");
  const [longitude, setLongitude] = React.useState("");
  const [acceptedMessage, setAcceptedMessage] = React.useState<string | null>(null);
  const [submissionUncertain, setSubmissionUncertain] = React.useState(false);
  const submitLocked = pending || Boolean(acceptedMessage) || submissionUncertain;
  // A committed create keeps the draft frozen while still allowing a readback re-check.
  const submissionLocked = submitLocked || Boolean(committedResult);

  const hasChanges = Boolean(
    clientId.trim() !== initialClientId ||
      senderId.trim() !== initialSenderId ||
      serviceType.trim() ||
      serviceOfferingId.trim() ||
      trackingNumber.trim() ||
      clientReferenceNumber.trim() ||
      carrierReferenceNumber.trim() ||
      addressLine1.trim() || addressCity.trim() ||
      shortCode.trim() || latitude.trim() || longitude.trim() ||
      status.trim() !== initialStatus
  );

  useUnsavedChangesGuard({
    enabled: true,
    isSubmitting: pending,
    hasChanges: hasChanges && !acceptedMessage,
    warningMessage: t("unsavedDraftWarning"),
  });

  const timeoutMs = React.useMemo(() => resolveUiRpcTimeoutMs(), []);
  const handleSubmit = React.useCallback(async () => {
    if (submitLocked) return;
    setErrorMessage(null);

    if (!organizationId?.trim()) {
      setErrorMessage(t("requiresOrgSession"));
      return;
    }
    if (!serviceType.trim()) {
      setErrorMessage(t("serviceTypeRequired"));
      return;
    }
    if (!serviceOfferingId.trim()) {
      setErrorMessage(t("serviceOfferingRequired"));
      return;
    }
    if (scopeType !== "client" && scopeType !== "sender" && !clientId.trim()) {
      setErrorMessage(t("clientIdRequired"));
      return;
    }
    if (!canCreate) {
      setErrorMessage(
        canResolvePermissions
          ? t("noCreatePermission")
          : t("permissionsUnavailable")
      );
      return;
    }

    let requestStarted = false;
    setPending(true);
    let result = committedResult;
    let createConfirmed = Boolean(committedResult);
    try {
      const capture = normalizeShipmentAddressCapture(shortCode, latitude, longitude);
      const hasAddress = Boolean(capture || addressLine1.trim() || addressCity.trim());
      if (hasAddress && (!addressLine1.trim() || !addressCity.trim())) {
        throw new UiMessageError(t("destinationAddressRequired"));
      }
      const destinationAddress = hasAddress ? {
        ...capture, line1: addressLine1.trim(), city: addressCity.trim(),
      } : undefined;
      const ui = createUiClient();
      const payload = {
        ...(destinationAddress ? { destinationAddress } : {}),
        clientId: clientId.trim() || null,
        senderId: senderId.trim() || null,
        serviceType: resolveCanonicalServiceType(serviceType),
        serviceOfferingId: serviceOfferingId.trim(),
        trackingNumber: trackingNumber.trim() || null,
        clientReferenceNumber: clientReferenceNumber.trim() || null,
        carrierReferenceNumber: carrierReferenceNumber.trim() || null,
        status: status.trim() || null,
        metadata: {
          source: "ui.manual_create",
          app_base_path: appBasePath,
          return_to: normalizedReturnTo,
        },
      };

      if (!result) {
        requestStarted = true;
        result = await withTimeout(ui.createShipment(payload), timeoutMs);
      }

      const shipmentId = String(result?.shipment_id ?? "").trim();
      const workflowStatus = String(result?.workflow_status ?? "").trim().toLowerCase();
      const resultStatus = String(result?.status ?? "").trim().toLowerCase();
      if ([workflowStatus, resultStatus].some((value) => ["failed", "error", "blocked", "cancelled", "canceled"].includes(value))) {
        throw new UiMessageError(t("creationNotCompleted"));
      }
      const completed = workflowStatus === "completed" ||
        (!workflowStatus && !result?.workflow_run_id && !destinationAddress && Boolean(shipmentId));
      if (!completed) {
        const runId = String(result?.workflow_run_id ?? "").trim();
        // Plain Error text is never shown: formatUiError replaces it with the fallback below.
        if (!runId) throw new Error("Shipment create returned no confirmed workflow outcome.");
        const message = t("requestAcceptedPending");
        setAcceptedMessage(message);
        if (shipmentId) router.push(buildShipmentDetailHref(normalizedReturnTo, shipmentId));
        return;
      }
      assertShipmentAddressCapture(destinationAddress, result?.destination_address_capture);
      if (!shipmentId) {
        throw new Error("Shipment create completed without returning shipment_id.");
      }

      if (requirePersistedReadback) {
        // Creation is confirmed from here on; only the persisted decision and audit check can be pending.
        setCommittedResult(result);
        requestStarted = false;
        createConfirmed = true;
        const readback = await withTimeout(ui.rpc<{ visible: boolean }>("ui_shipment_create_readback_v1", {
          p_shipment_id: shipmentId,
          p_workflow_run_id: result?.workflow_run_id ?? null,
          p_correlation_id: result?.correlation_id ?? null,
        }), timeoutMs);
        if (readback?.visible !== true) {
          throw new UiMessageError(t("savedUnconfirmed"));
        }
      }

      setAcceptedMessage(t("creationCompleted"));
      toast({
        tone: "success",
        title:
          String(result?.operation ?? "").trim() === "inserted"
            ? t("shipmentCreated")
            : t("existingShipmentReused"),
        description: String(result?.tracking_number ?? "").trim() || undefined,
      });
      router.push(buildShipmentDetailHref(normalizedReturnTo, shipmentId));
    } catch (error) {
      const uncertain = requestStarted;
      if (uncertain) setSubmissionUncertain(true);
      const detail = formatUiError(error, createConfirmed ? t("savedUnconfirmed") : t("createFailed"));
      const message = createConfirmed
        ? t("savedConfirmationPending", { detail })
        : uncertain
          ? t("outcomeUnverifiedDetail", { detail })
          : detail;
      setErrorMessage(message);
      toast({
        tone: "error",
        title: createConfirmed ? t("savedConfirmationPendingTitle")
          : uncertain ? t("outcomeUnverifiedTitle") : t("createFailed"),
        description: message,
      });
    } finally {
      setPending(false);
    }
  }, [
    submitLocked,
    addressLine1,
    addressCity,
    shortCode,
    latitude,
    longitude,
    appBasePath,
    committedResult,
    requirePersistedReadback,
    canCreate,
    canResolvePermissions,
    carrierReferenceNumber,
    clientId,
    clientReferenceNumber,
    normalizedReturnTo,
    organizationId,
    pending,
    router,
    scopeType,
    senderId,
    serviceType,
    serviceOfferingId,
    status,
    t,
    timeoutMs,
    toast,
    trackingNumber,
  ]);

  const displayOrganization = resolveOrganizationDisplayLabel({
    organizationId,
    organizationName,
    scopeOptions,
  });
  const displayScope = resolveScopeDisplayLabel(accessScope, scopeOptions);
  const clientScopeOption = React.useMemo(() => {
    if (scopeType !== "sender" || !Array.isArray(scopeOptions)) return null;
    const clientOptions = scopeOptions.filter(
      (option) => String(option?.scope_type ?? "").trim().toLowerCase() === "client"
    );
    return clientOptions.length === 1 ? clientOptions[0] : null;
  }, [scopeOptions, scopeType]);
  const displayClientScope =
    scopeType === "client"
      ? displayScope
      : clientScopeOption
        ? resolveScopeDisplayLabel(clientScopeOption, scopeOptions)
        : displayScope;
  const displaySenderScope = displayScope;
  const showClientField = scopeType !== "client" && scopeType !== "sender";
  const showSenderField = scopeType !== "sender";

  return (
    <div className="space-y-6" data-testid={`${resolvedTestIdPrefix}-form`}>
      <div className="grid gap-3 rounded-2xl border border-ui-border bg-ui-surface/60 p-4 text-sm text-ui-muted md:grid-cols-2">
        <div>
          <div className="text-xs uppercase tracking-wide text-ui-muted">{t("organization")}</div>
          <div data-testid={`${resolvedTestIdPrefix}-organization`}>
            {displayOrganization ? <bdi>{displayOrganization}</bdi> : t("unavailable")}
          </div>
        </div>
        <div>
          <div className="text-xs uppercase tracking-wide text-ui-muted">{t("sessionScope")}</div>
          <div data-testid={`${resolvedTestIdPrefix}-scope`}>
            {scopeLabel(accessScope, t)}
            {displayScope ? (
              <>
                {" - "}
                <bdi>{displayScope}</bdi>
              </>
            ) : null}
          </div>
        </div>
      </div>

      {!canCreate ? (
        <div
          id={permissionsId}
          className="rounded-2xl border border-ui-border bg-ui-surface/80 p-3 text-sm text-ui-muted"
          data-testid={`${resolvedTestIdPrefix}-permissions`}
        >
          {canResolvePermissions
            ? t("noCreatePermissionSurface")
            : t("permissionsUnavailableSession")}
        </div>
      ) : null}

      <div className="grid gap-4 md:grid-cols-2">
        {showClientField ? (
          <label className="space-y-2 text-sm text-ui-ink">
            <span className="text-xs uppercase tracking-wide text-ui-muted">{t("clientIdLabel")}</span>
            <Input
              value={clientId}
              onChange={(event) => setClientId(event.target.value)}
              placeholder={t("clientIdPlaceholder")}
              disabled={submissionLocked}
              data-testid={`${resolvedTestIdPrefix}-client-id`}
            />
          </label>
        ) : (
          <div className="space-y-2 text-sm text-ui-ink">
            <div className="text-xs uppercase tracking-wide text-ui-muted">{t("clientScope")}</div>
            <div
              className="rounded-xl border border-ui-border bg-ui-surface/70 px-3 py-2"
              data-testid={`${resolvedTestIdPrefix}-client-scope-id`}
            >
              {displayClientScope ? <bdi>{displayClientScope}</bdi> : t("unavailable")}
            </div>
          </div>
        )}

        {showSenderField ? (
          <label className="space-y-2 text-sm text-ui-ink">
            <span className="text-xs uppercase tracking-wide text-ui-muted">{t("senderIdLabel")}</span>
            <Input
              value={senderId}
              onChange={(event) => setSenderId(event.target.value)}
              placeholder={t("senderIdPlaceholder")}
              disabled={submissionLocked}
              data-testid={`${resolvedTestIdPrefix}-sender-id`}
            />
          </label>
        ) : (
          <div className="space-y-2 text-sm text-ui-ink">
            <div className="text-xs uppercase tracking-wide text-ui-muted">{t("senderScope")}</div>
            <div
              className="rounded-xl border border-ui-border bg-ui-surface/70 px-3 py-2"
              data-testid={`${resolvedTestIdPrefix}-sender-scope-id`}
            >
              {displaySenderScope ? <bdi>{displaySenderScope}</bdi> : t("unavailable")}
            </div>
          </div>
        )}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <label className="space-y-2 text-sm text-ui-ink">
          <span className="text-xs uppercase tracking-wide text-ui-muted">{t("fieldServiceType")}</span>
          <Input
            value={serviceType}
            onChange={(event) => setServiceType(event.target.value)}
            placeholder={t("serviceTypePlaceholder")}
            disabled={submissionLocked}
            data-testid={`${resolvedTestIdPrefix}-service-type`}
          />
        </label>

        <label className="space-y-2 text-sm text-ui-ink">
          <span className="text-xs uppercase tracking-wide text-ui-muted">
            {t("serviceOffering")}
          </span>
          <Select
            value={serviceOfferingId}
            onChange={(event) => setServiceOfferingId(event.target.value)}
            disabled={submissionLocked || !serviceOfferings?.length}
            data-testid={`${resolvedTestIdPrefix}-service-offering`}
          >
            <option value="">
              {serviceOfferings?.length
                ? t("selectActiveOffering")
                : t("noActiveOfferings")}
            </option>
            {(serviceOfferings ?? []).map((offering) => (
              <option key={offering.id} value={offering.id}>
                {offering.displayName} (
                {formatResourceValue(offering.serviceLevelKey, { fieldKey: "service_level" })})
              </option>
            ))}
          </Select>
        </label>

        <label className="space-y-2 text-sm text-ui-ink">
          <span className="text-xs uppercase tracking-wide text-ui-muted">{t("fieldStatus")}</span>
          <Select
            value={status}
            onChange={(event) => setStatus(event.target.value)}
            disabled={submissionLocked}
            data-testid={`${resolvedTestIdPrefix}-status`}
          >
            <option value="pending">{t("statusOptions.pending")}</option>
            <option value="created">{t("statusOptions.created")}</option>
          </Select>
        </label>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <label className="space-y-2 text-sm text-ui-ink">
          <span className="text-xs uppercase tracking-wide text-ui-muted">
            {t("fieldTrackingNumber")}
          </span>
          <Input
            value={trackingNumber}
            onChange={(event) => setTrackingNumber(event.target.value)}
            placeholder={t("trackingNumberPlaceholder")}
            disabled={submissionLocked}
            data-testid={`${resolvedTestIdPrefix}-tracking-number`}
          />
        </label>

        <label className="space-y-2 text-sm text-ui-ink">
          <span className="text-xs uppercase tracking-wide text-ui-muted">
            {t("fieldClientReference")}
          </span>
          <Input
            value={clientReferenceNumber}
            onChange={(event) => setClientReferenceNumber(event.target.value)}
            placeholder={t("clientReferencePlaceholder")}
            disabled={submissionLocked}
            data-testid={`${resolvedTestIdPrefix}-client-reference`}
          />
        </label>
      </div>

      <label className="space-y-2 text-sm text-ui-ink">
        <span className="text-xs uppercase tracking-wide text-ui-muted">
          {t("fieldCarrierReference")}
        </span>
        <Input
          value={carrierReferenceNumber}
          onChange={(event) => setCarrierReferenceNumber(event.target.value)}
          placeholder={t("carrierReferencePlaceholder")}
          disabled={submissionLocked}
          data-testid={`${resolvedTestIdPrefix}-carrier-reference`}
        />
      </label>

      <fieldset className="grid gap-4 md:grid-cols-3">
        <legend className="text-sm text-ui-ink">{t("destinationAddressCapture")}</legend>
        <label className="space-y-2 text-sm text-ui-ink">
          <span className="text-xs uppercase tracking-wide text-ui-muted">{t("destinationLine1")}</span>
          <Input name="destination_line1" value={addressLine1} autoComplete="address-line1"
            onChange={(event) => setAddressLine1(event.target.value)} disabled={submissionLocked}
            data-testid={`${resolvedTestIdPrefix}-address-line1`} />
        </label>
        <label className="space-y-2 text-sm text-ui-ink">
          <span className="text-xs uppercase tracking-wide text-ui-muted">{t("destinationCity")}</span>
          <Input name="destination_city" value={addressCity} autoComplete="address-level2"
            onChange={(event) => setAddressCity(event.target.value)} disabled={submissionLocked}
            data-testid={`${resolvedTestIdPrefix}-address-city`} />
        </label>
        <label className="space-y-2 text-sm text-ui-ink">
          <span className="text-xs uppercase tracking-wide text-ui-muted">{t("saShortAddressOptional")}</span>
          <Input name="short-code" value={shortCode}
            onChange={(event) => setShortCode(event.target.value)}
            disabled={submissionLocked}
            data-testid={`${resolvedTestIdPrefix}-short-code`} />
        </label>
        <label className="space-y-2 text-sm text-ui-ink">
          <span className="text-xs uppercase tracking-wide text-ui-muted">{t("latitudeOptional")}</span>
          <Input name="latitude" value={latitude} inputMode="decimal"
            onChange={(event) => setLatitude(event.target.value)}
            disabled={submissionLocked}
            data-testid={`${resolvedTestIdPrefix}-latitude`} />
        </label>
        <label className="space-y-2 text-sm text-ui-ink">
          <span className="text-xs uppercase tracking-wide text-ui-muted">{t("longitudeOptional")}</span>
          <Input name="longitude" value={longitude} inputMode="decimal"
            onChange={(event) => setLongitude(event.target.value)}
            disabled={submissionLocked}
            data-testid={`${resolvedTestIdPrefix}-longitude`} />
        </label>
      </fieldset>

      {acceptedMessage ? (
        <div role="status" data-testid={`${resolvedTestIdPrefix}-accepted`}>{acceptedMessage}</div>
      ) : null}

      {errorMessage ? (
        <div role="alert"
          className="rounded-2xl border border-ui-border bg-ui-surface/80 p-3 text-sm text-ui-muted"
          data-testid={`${resolvedTestIdPrefix}-error`}
        >
          {errorMessage}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button asChild type="button" variant="ghost">
          <a href={normalizedReturnTo} data-testid={`${resolvedTestIdPrefix}-cancel`}>
            {t("backToShipments")}
          </a>
        </Button>
        <Button
          type="button"
          onClick={() => void handleSubmit()}
          disabled={submitLocked || !canCreate || !organizationId?.trim()}
          aria-describedby={canCreate ? undefined : permissionsId}
          data-testid={`${resolvedTestIdPrefix}-submit`}
        >
          {pending
            ? (committedResult ? t("checking") : t("creating"))
            : committedResult ? t("checkPersistedShipment") : t("createShipment")}
        </Button>
      </div>
    </div>
  );
}
