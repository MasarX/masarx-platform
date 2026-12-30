import type { SupabaseClient } from "@supabase/supabase-js";
import {
  createRpc,
  listUiLookupValues,
  readUiSettingValue,
  type RpcRequestOptions,
} from "./rpc";
import { normalizeUiScopeType } from "./scope-normalize";
import {
  buildListResourceArgs,
  type UiListResourceOptions,
} from "./pagination";
import { attachMarketplaceClient } from "./marketplace-client";
import {
  assertEntitlementOperationAllowed,
  type EntitlementSummary,
} from "./entitlements";
import {
  requestAccessPolicyChangeWithCompat,
  requestSettingsChangeWithCompat,
} from "./settings-change-compat";
import type {
  UiAccessPolicy,
  UiCommandRegistry,
  UiDashboardConfig,
  UiDashboardMetrics,
  UiFilterOperators,
  UiManualReviewTask,
  UiMe,
  UiOnboardingReadiness,
  UiNavigation,
  UiReadRegistry,
  UiRelatedResources,
  UiReleaseList,
  UiExecuteRouteRunScanoutResult,
  UiResourceDetail,
  UiResourceList,
  UiResourceMetrics,
  UiResourceReorderResult,
  UiSettingsPreview,
  UiShipmentChangeRequestInput,
  UiShipmentChangeRequestResult,
  UiShipmentChangeRequestStatus,
  UiShipmentPodAsset,
  UiShipmentTimeline,
  UiSort,
  UiSavedView,
  UiSavedViewChange,
  UiSavedViews,
  UiTableViews,
  MappingStudioResponse,
  UiTrackingRegistry,
  UiAutomationMarketplaceListingResult,
  UiAutomationMarketplaceInstallResult,
  UiAutomationMarketplaceUpgradePreview,
  UiIntegrationConnectionResult,
  UiIntegrationConnectionBindingResult,
  UiTrace,
  UiWorkflowRunProgress,
  UiWorkflowRunOutputStatus,
  UiStartWorkflowRunResult,
  UiCreateShipmentResult,
  UiCreateServiceLevelResult,
  UiCreateServiceOfferingResult,
  UiCreateWarehouseTransferManifestResult,
  UiExecuteWarehouseTransferCheckpointResult,
  UiExecuteWarehouseTransferDispatchResult,
  UiCreateWorkflowTemplateResult,
  UiCreateWorkflowTemplateStepResult,
  UiCreateWorkflowScheduleTriggerResult,
  UiCreateWorkflowRunTriggerResult,
  UiUpdateWorkflowRunTriggerResult,
  UiDeleteWorkflowRunTriggerResult,
  UiRunWorkflowScheduleTriggerResult,
  ResourceImportPrepareResponse,
  ResourceImportRun,
  ResourceImportStartResponse,
  ResourceImportCancelResponse,
  OrganizationProfileResult,
  OrganizationProfilePatch,
} from "./index";
import { getPublicConfig } from "@masarx/config";

export type UiRequestOptions = Pick<RpcRequestOptions, "signal" | "timeoutMs">;

export const RESOURCE_IMPORT_REQUEST_TIMEOUT_MS = 120_000;

type RequestSignal = { signal?: AbortSignal; cleanup: () => void };

function createRequestSignal(
  options: UiRequestOptions | undefined,
  defaultTimeoutMs?: number,
): RequestSignal {
  const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs;
  if (!options?.signal && timeoutMs == null) return { cleanup: () => {} };

  // Some server-side test and embedded runtimes omit the DOM AbortController.
  // Forward an existing caller signal there, while retaining timeout composition
  // whenever the runtime supports creating a controller.
  const AbortControllerCtor =
    typeof AbortController === "function" ? AbortController : undefined;
  if (!AbortControllerCtor) {
    return { signal: options?.signal, cleanup: () => {} };
  }

  const controller = new AbortControllerCtor();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => controller.abort(options?.signal?.reason);
  if (options?.signal) {
    if (options.signal.aborted) abort();
    else options.signal.addEventListener("abort", abort, { once: true });
  }
  if (timeoutMs != null) {
    timer = setTimeout(() => {
      const error = new Error("Request timed out");
      error.name = "TimeoutError";
      controller.abort(error);
    }, timeoutMs);
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      options?.signal?.removeEventListener("abort", abort);
    },
  };
}

const normalizeRequiredRouteScanoutText = (value: string, field: string) => {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`${field}_required`);
  }
  return normalized;
};

const normalizeOptionalRouteScanoutText = (value: string | null | undefined) => {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || null;
};

export function createUiClientFromSupabase(
  client: SupabaseClient<any, any, any, any, any>
) {
  const rpc = createRpc(client);
  const readEntitlementSummary = () =>
    rpc<EntitlementSummary>("ui_entitlement_summary_v1", undefined, {
      retries: 0,
      reportUnconfirmed: true,
    });
  const mutationRpc = async <T,>(fn: string, args?: Record<string, unknown>) => {
    // The UI check gives fast feedback and closes the gap while a server
    // request is in flight. Database guards remain authoritative for callers
    // that bypass this client.
    const summary = await readEntitlementSummary();
    assertEntitlementOperationAllowed(summary?.state, "write");
    return rpc<T>(fn, args, { retries: 0, reportUnconfirmed: true });
  };
  const marketplace = attachMarketplaceClient(rpc);
  const invokeEdgeJson = async <T = Record<string, unknown>>(params: {
    functionName: string;
    action: string;
    payload?: Record<string, unknown>;
    body?: BodyInit;
    headers?: Record<string, string>;
    requestOptions?: UiRequestOptions;
  }) => {
    const { data: sessionData, error: sessionError } = await client.auth.getSession();
    if (sessionError || !sessionData?.session?.access_token) {
      throw sessionError ?? new Error("Authenticated session is required.");
    }
    const { supabaseUrl, supabaseAnonKey, supabaseFunctionsUrl } = getPublicConfig();
    const functionsBaseUrl =
      supabaseFunctionsUrl?.trim() ||
      `${supabaseUrl.replace(/\/+$/g, "")}/functions/v1`;
    const requestSignal = createRequestSignal(params.requestOptions);
    try {
      const response = await fetch(
        `${functionsBaseUrl.replace(/\/+$/g, "")}/${params.functionName}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${sessionData.session.access_token}`,
            apikey: supabaseAnonKey,
            ...(params.body instanceof FormData
              ? {}
              : { "content-type": "application/json" }),
            ...(params.headers ?? {}),
          },
          body:
            params.body ??
            JSON.stringify({
              ...(params.payload ?? {}),
              action: params.action,
            }),
          ...(requestSignal.signal ? { signal: requestSignal.signal } : {}),
        }
      );
      const data: unknown = await response.json().catch(() => null);
      const record =
        data && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : null;
    // Blocked mapping saves include a review/report that the studio displays.
    // Transport failures and standard error envelopes must reject the request.
    const blockedSave =
      params.functionName === "integration-plugin-studio" &&
      params.action === "save" &&
      (response.status === 400 || response.status === 403) &&
      record?.ok === false &&
      record.review &&
      typeof record.review === "object" &&
      !Array.isArray(record.review) &&
      "report" in record;
    if (!response.ok && !blockedSave) {
      const error = record?.error;
      const message =
        typeof error === "string"
          ? error
          : error && typeof error === "object" &&
              typeof (error as { message?: unknown }).message === "string"
            ? (error as { message: string }).message
            : `${params.functionName} ${params.action} failed with status ${response.status}`;
      // Keep the envelope's reference fields so formatUiError can show the opaque ID (#723).
      throw Object.assign(new Error(message), {
        correlation_id: record?.correlation_id,
        request_id: record?.request_id,
        trace_id: record?.trace_id,
      });
    }
    if (!record) {
      throw new Error(`${params.functionName} ${params.action} returned an invalid JSON response.`);
    }
      return record as T;
    } finally {
      requestSignal.cleanup();
    }
  };
  const invokeMappingStudio = async (
    action: "parse" | "infer" | "preview" | "save",
    payload: Record<string, unknown>
  ) =>
    invokeEdgeJson<MappingStudioResponse>({
      functionName: "integration-plugin-studio",
      action,
      payload,
    });
  const invokeBrowserResourceImport = async <T = Record<string, unknown>>(params: {
    action: string;
    payload?: Record<string, unknown>;
    body?: BodyInit;
    requestOptions?: UiRequestOptions;
  }) => {
    const requestSignal = createRequestSignal(
      params.requestOptions,
      RESOURCE_IMPORT_REQUEST_TIMEOUT_MS,
    );
    try {
      const response = await fetch("/api/resource-import", {
        method: "POST",
        headers:
          params.body instanceof FormData
            ? undefined
            : { "content-type": "application/json" },
        body:
          params.body ??
          JSON.stringify({
            ...(params.payload ?? {}),
            action: params.action,
          }),
        ...(requestSignal.signal ? { signal: requestSignal.signal } : {}),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message =
          data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string"
            ? (data as { error: string }).error
            : `resource import ${params.action} failed with status ${response.status}`;
        throw new Error(message);
      }
      return (data ?? {}) as T;
    } finally {
      requestSignal.cleanup();
    }
  };
  const invokeResourceImport = async <T = Record<string, unknown>>(params: {
    action: string;
    payload?: Record<string, unknown>;
    body?: BodyInit;
    requestOptions?: UiRequestOptions;
  }) => {
    if (typeof window !== "undefined") {
      return invokeBrowserResourceImport<T>(params);
    }
    return invokeEdgeJson<T>({
      functionName: "resource-import-studio",
      action: params.action,
      payload: params.payload,
      body: params.body,
      requestOptions: {
        ...params.requestOptions,
        timeoutMs:
          params.requestOptions?.timeoutMs ?? RESOURCE_IMPORT_REQUEST_TIMEOUT_MS,
      },
    });
  };

  return {
    rpc,
    listLookupValues: (category: string) => listUiLookupValues(rpc, category),
    settingValue: (category: string) => readUiSettingValue(rpc, category),
    mappingStudio: {
      parse: (payload: Record<string, unknown>) => invokeMappingStudio("parse", payload),
      infer: (payload: Record<string, unknown>) => invokeMappingStudio("infer", payload),
      preview: (payload: Record<string, unknown>) => invokeMappingStudio("preview", payload),
      save: (payload: Record<string, unknown>) => invokeMappingStudio("save", payload),
      testRequest: (payload: Record<string, unknown>) => invokeEdgeJson<import("./index").StudioTestSubmission>({ functionName: "integration-plugin-studio", action: "test_request", payload }),
      testStatus: (payload: Record<string, unknown>) => invokeEdgeJson<import("./index").StudioTestStatus>({ functionName: "integration-plugin-studio", action: "test_status", payload }),
    },
    /** Sends one file to a support case as a message. A refusal rejects with its code as the message. */
    sendSupportCaseFile: (input: { caseId: string; file: File; body?: string; internal?: boolean; idempotencyKey: string }) => {
      const form = new FormData();
      form.set("support_case_id", input.caseId);
      form.set("idempotency_key", input.idempotencyKey);
      form.set("body", input.body ?? "");
      form.set("internal", input.internal ? "true" : "false");
      form.set("file", input.file, input.file.name);
      return invokeEdgeJson<{ ok: true; replayed: boolean; support_message_id: string }>({
        functionName: "support-case-files", action: "send", body: form,
      });
    },
    organizationProfile: {
      read: (organizationId: string) => invokeEdgeJson<OrganizationProfileResult>({
        functionName: "organization-profile", action: "read", payload: { organization_id: organizationId },
      }),
      save: (payload: OrganizationProfilePatch) => invokeEdgeJson<OrganizationProfileResult>({
        functionName: "organization-profile", action: "save", payload,
      }),
      signedUrl: (organizationId: string) => invokeEdgeJson<{ ok: true; signed_url: string }>({
        functionName: "organization-profile", action: "signed_url", payload: { organization_id: organizationId },
      }),
    },
    resourceImports: {
      prepare: (payload: Record<string, unknown> | FormData, requestOptions?: UiRequestOptions) =>
        invokeResourceImport<ResourceImportPrepareResponse>({
          action: "prepare",
          ...(payload instanceof FormData
            ? {
                body: (() => {
                  payload.set("action", "prepare");
                  return payload;
                })(),
              }
            : { payload }),
          requestOptions,
        }),
      start: (payload: Record<string, unknown>, requestOptions?: UiRequestOptions) =>
        invokeResourceImport<ResourceImportStartResponse>({
          action: "start",
          payload,
          requestOptions,
        }),
      getRun: (payload: { runId: string }, requestOptions?: UiRequestOptions) =>
        invokeResourceImport<ResourceImportRun>({
          action: "get_run",
          payload: {
            run_id: payload.runId,
          },
          requestOptions,
        }),
      cancel: (payload: { runId: string; reason: string }, requestOptions?: UiRequestOptions) =>
        invokeResourceImport<ResourceImportCancelResponse>({
          action: "cancel",
          payload: {
            run_id: payload.runId,
            reason: payload.reason.trim(),
          },
          requestOptions,
        }),
    },
    me: () => rpc<UiMe>("ui_me_v1"),
    entitlementSummary: () => rpc<EntitlementSummary>("ui_entitlement_summary_v1"),
    onboardingReadiness: (scopeType?: string | null, scopeId?: string | null) =>
      rpc<UiOnboardingReadiness>("ui_get_onboarding_readiness_v1", {
        p_scope_type: normalizeUiScopeType(scopeType),
        p_scope_id: scopeId ?? null,
      }),
    navigation: (app: string) =>
      rpc<UiNavigation>("ui_navigation_v1", { p_app: app }),
    accessPolicy: (scopeType?: string | null, scopeId?: string | null) =>
      rpc<UiAccessPolicy>("ui_access_policy_v1", {
        p_scope_type: normalizeUiScopeType(scopeType),
        p_scope_id: scopeId ?? null,
      }),
    settingsPreview: (params: {
      category: string;
      scopeType?: string | null;
      scopeId?: string | null;
    }) =>
      rpc<UiSettingsPreview>("ui_settings_preview_v1", {
        p_category: params.category,
        p_scope_type: normalizeUiScopeType(params.scopeType),
        p_scope_id: params.scopeId ?? null,
      }),
    requestAccessPolicyChange: (params: {
      scopeType?: string | null;
      scopeId?: string | null;
      value: unknown;
      changeReason?: string | null;
      effectiveFrom?: string | null;
    }) =>
      requestAccessPolicyChangeWithCompat(rpc, params),
    requestSettingsChange: (params: {
      category: string;
      scopeType?: string | null;
      scopeId?: string | null;
      value: unknown;
      changeReason?: string | null;
      effectiveFrom?: string | null;
    }) =>
      requestSettingsChangeWithCompat(rpc, params),
    readRegistry: () => rpc<UiReadRegistry>("ui_read_registry_v1"),
    commandRegistry: () => rpc<UiCommandRegistry>("ui_command_registry_v1"),
    trackingRegistry: () => rpc<UiTrackingRegistry>("ui_tracking_registry_v1"),
    dashboardConfig: () => rpc<UiDashboardConfig>("ui_dashboard_config_v1"),
    dashboardMetrics: (resources: string[]) =>
      rpc<UiDashboardMetrics>("ui_dashboard_metrics_v1", {
        p_resources: [...new Set(resources.map((resource) => resource.trim()).filter(Boolean))],
      }),
    filterOperators: () => rpc<UiFilterOperators>("ui_filter_operators_v1"),
    filterDistinctValues: (params: {
      resource: string;
      filterKey: string;
      query?: string | null;
      limit?: number | null;
    }) =>
      rpc<string[]>("ui_filter_distinct_values_v1", {
        p_resource: params.resource,
        p_filter_key: params.filterKey,
        p_query: params.query ?? null,
        p_limit: params.limit ?? 25,
      }),
    relatedResources: (resource: string, limit?: number | null) =>
      rpc<UiRelatedResources>("ui_related_resources_v1", {
        p_resource: resource,
        p_limit: limit ?? null,
      }),
    tableViews: (
      resource: string,
      scopeType?: string | null,
      scopeId?: string | null
    ) =>
      rpc<UiTableViews>("ui_table_views_v1", {
        p_resource: resource,
        p_scope_type: normalizeUiScopeType(scopeType),
        p_scope_id: scopeId ?? null,
      }),
    savedViews: (listKey: string, requestOptions?: UiRequestOptions) =>
      rpc<UiSavedViews>(
        "ui_saved_views_v1",
        { p_list_key: listKey },
        requestOptions,
      ),
    saveView: (
      listKey: string,
      change: UiSavedViewChange,
      requestOptions?: UiRequestOptions,
    ) =>
      rpc<UiSavedView>(
        "ui_save_view_v1",
        { p_args: { list_key: listKey, ...change } },
        requestOptions,
      ),
    deleteView: (viewId: string, requestOptions?: UiRequestOptions) =>
      rpc<{ deleted: boolean }>(
        "ui_delete_view_v1",
        { p_view_id: viewId },
        requestOptions,
      ),
    setDefaultView: (
      listKey: string,
      viewId: string | null,
      requestOptions?: UiRequestOptions,
    ) =>
      rpc<{ ok: boolean }>(
        "ui_set_default_view_v1",
        { p_list_key: listKey, p_view_id: viewId },
        requestOptions,
      ),
    listResource: (
      resource: string,
      filters?: Record<string, unknown>,
      limit: number = 50,
      offset: number = 0,
      sort?: UiSort | null,
      options?: UiListResourceOptions | null
    ) =>
      rpc<UiResourceList>(
        "ui_list_resource_v1",
        buildListResourceArgs(resource, filters, limit, offset, sort, options)
      ),
    resourceMetrics: (
      resource: string,
      filters?: Record<string, unknown>,
      columns?: string[] | null
    ) =>
      rpc<UiResourceMetrics>("ui_resource_metrics_v1", {
        p_resource: resource,
        p_filters: filters ?? {},
        p_columns: columns ?? null,
      }),
    updateResource: (params: {
      resource: string;
      id: string;
      patch: Record<string, unknown>;
    }) =>
      rpc<UiResourceDetail>("ui_update_resource_v1", {
        p_resource: params.resource,
        p_id: params.id,
        p_patch: params.patch,
      }),
    reorderResource: (params: { resource: string; ids: string[] }) =>
      rpc<UiResourceReorderResult>("ui_reorder_resource_v1", {
        p_resource: params.resource,
        p_ids: params.ids,
      }),
    startWorkflowRun: (params: {
      workflowTemplateId: string;
      payload?: unknown;
      requireActive?: boolean | null;
    }) =>
      rpc<UiStartWorkflowRunResult>("ui_start_workflow_run_v1", {
        p_workflow_template_id: params.workflowTemplateId,
        p_payload: params.payload ?? {},
        p_require_active: params.requireActive ?? true,
      }),
    setWorkflowTemplateStatus: (params: {
      workflowTemplateId: string;
      status: "draft" | "active" | "archived";
      reason: string;
    }) =>
      rpc<UiResourceDetail>("ui_set_workflow_template_status_v1", {
        p_workflow_template_id: params.workflowTemplateId,
        p_status: params.status,
        p_reason: params.reason,
      }),
    createWorkflowTemplate: (params: {
      name: string;
      description?: string | null;
      cloneFrom?: string | null;
    }) =>
      rpc<UiCreateWorkflowTemplateResult>("ui_create_workflow_template_v1", {
        p_name: params.name,
        p_description: params.description ?? null,
        p_clone_from: params.cloneFrom ?? null,
      }),
    shipmentCreateOptions: () =>
      rpc<import("./index").UiShipmentCreateOptions>("shipment_create_options_v1"),
    createShipment: (params: {
      clientId?: string | null;
      senderId?: string | null;
      serviceType?: string | null;
      trackingNumber?: string | null;
      clientReferenceNumber?: string | null;
      carrierReferenceNumber?: string | null;
      status?: string | null;
      metadata?: Record<string, unknown> | null;
      serviceOfferingId?: string | null;
      destinationAddress?: import("./index").UiShipmentDestinationAddress;
      recipient?: import("./index").UiShipmentRecipient;
      cod?: import("./index").UiShipmentCod;
    }) => {
      if (params.destinationAddress !== undefined &&
        Object.prototype.hasOwnProperty.call(params.metadata ?? {}, "destination_address")) {
        throw new Error("Pass destinationAddress only once, outside metadata.");
      }
      return rpc<UiCreateShipmentResult>("ui_create_shipment_v1", {
        p_client_id: params.clientId ?? null,
        p_sender_id: params.senderId ?? null,
        p_service_type: params.serviceType ?? null,
        p_tracking_number: params.trackingNumber ?? null,
        p_client_reference_number: params.clientReferenceNumber ?? null,
        p_carrier_reference_number: params.carrierReferenceNumber ?? null,
        p_status: params.status ?? null,
        p_metadata: {
          ...(params.metadata ?? {}),
          ...(params.destinationAddress === undefined
            ? {} : { destination_address: params.destinationAddress }),
          ...(params.recipient ? { recipient: params.recipient } : {}),
          ...(params.cod ? { cod: params.cod } : {}),
          ...(params.serviceOfferingId
            ? { service_offering_id: params.serviceOfferingId }
            : {}),
        },
      }, { retries: 0 });
    },
    createServiceLevel: (params: {
      organizationId?: string | null;
      key: string;
      name: string;
      description?: string | null;
      metadata?: Record<string, unknown> | null;
    }) =>
      rpc<UiCreateServiceLevelResult>("service_level_create_v1", {
        p_args: {
          organization_id: params.organizationId ?? null,
          key: params.key,
          name: params.name,
          description: params.description ?? null,
          metadata: params.metadata ?? {},
        },
      }),
    createServiceOffering: (params: {
      organizationId?: string | null;
      serviceLevelId: string;
      branchId: string;
      zoneId?: string | null;
      priority?: number | null;
      effectiveFrom?: string | null;
      effectiveTo?: string | null;
      metadata?: Record<string, unknown> | null;
    }) =>
      rpc<UiCreateServiceOfferingResult>("service_offering_create_v1", {
        p_args: {
          organization_id: params.organizationId ?? null,
          service_level_id: params.serviceLevelId,
          branch_id: params.branchId,
          zone_id: params.zoneId ?? null,
          priority: params.priority ?? 0,
          effective_from: params.effectiveFrom ?? null,
          effective_to: params.effectiveTo ?? null,
          metadata: params.metadata ?? {},
        },
      }),
    createWarehouseTransferManifest: (params: {
      organizationId?: string | null;
      transferCode: string;
      fromBranchId: string;
      toBranchId: string;
      shipmentIds: string[];
      plannedDispatchAt?: string | null;
      plannedReceiveAt?: string | null;
      metadata?: Record<string, unknown> | null;
    }) =>
      rpc<UiCreateWarehouseTransferManifestResult>(
        "create_warehouse_transfer_manifest_v1",
        {
          p_input: {
            organization_id: params.organizationId ?? null,
            transfer_code: params.transferCode,
            from_branch_id: params.fromBranchId,
            to_branch_id: params.toBranchId,
            shipment_ids: params.shipmentIds,
            planned_dispatch_at: params.plannedDispatchAt ?? null,
            planned_receive_at: params.plannedReceiveAt ?? null,
            metadata: params.metadata ?? {},
          },
        }
      ),
    dispatchWarehouseTransfer: (params: {
      transferId: string;
      actionKey?: string | null;
      resourceKey?: string | null;
      metadata?: Record<string, unknown> | null;
    }) =>
      rpc<UiExecuteWarehouseTransferDispatchResult>(
        "ui_execute_warehouse_transfer_dispatch_v1",
        {
          p_action_key: params.actionKey ?? "warehouse_transfers.dispatch",
          p_resource_key: params.resourceKey ?? "warehouse_transfers",
          p_selection_ids: [params.transferId],
          p_selection_id: params.transferId,
          p_selection_count: 1,
          p_params: params.metadata ?? {},
        }
      ),
    scanWarehouseTransferDeparture: (params: {
      transferId: string;
      barcode: string;
      handlingUnitCode?: string | null;
      deviceId?: string | null;
      opsSessionId?: string | null;
      notes?: string | null;
      actionKey?: string | null;
      resourceKey?: string | null;
      metadata?: Record<string, unknown> | null;
    }) =>
      rpc<UiExecuteWarehouseTransferCheckpointResult>(
        "ui_execute_warehouse_transfer_checkpoint_v1",
        {
          p_action_key: params.actionKey ?? "warehouse_transfers.scan_departure",
          p_resource_key: params.resourceKey ?? "warehouse_transfers",
          p_selection_ids: [params.transferId],
          p_selection_id: params.transferId,
          p_selection_count: 1,
          p_params: {
            barcode: params.barcode,
            handling_unit_code: params.handlingUnitCode ?? null,
            device_id: params.deviceId ?? null,
            ops_session_id: params.opsSessionId ?? null,
            notes: params.notes ?? null,
            metadata: params.metadata ?? {},
          },
        }
      ),
    scanWarehouseTransferArrival: (params: {
      transferId: string;
      barcode: string;
      handlingUnitCode?: string | null;
      deviceId?: string | null;
      opsSessionId?: string | null;
      notes?: string | null;
      actionKey?: string | null;
      resourceKey?: string | null;
      metadata?: Record<string, unknown> | null;
    }) =>
      rpc<UiExecuteWarehouseTransferCheckpointResult>(
        "ui_execute_warehouse_transfer_checkpoint_v1",
        {
          p_action_key: params.actionKey ?? "warehouse_transfers.scan_arrival",
          p_resource_key: params.resourceKey ?? "warehouse_transfers",
          p_selection_ids: [params.transferId],
          p_selection_id: params.transferId,
          p_selection_count: 1,
          p_params: {
            barcode: params.barcode,
            handling_unit_code: params.handlingUnitCode ?? null,
            device_id: params.deviceId ?? null,
            ops_session_id: params.opsSessionId ?? null,
            notes: params.notes ?? null,
            metadata: params.metadata ?? {},
          },
        }
      ),
    scanRouteLoad: (params: {
      routeRunId: string;
      barcode: string;
      routeStopId?: string | null;
      branchId?: string | null;
      deviceId?: string | null;
      opsSessionId?: string | null;
      capturedAt?: string | null;
      lat?: number | string | null;
      lng?: number | string | null;
      accuracyM?: number | string | null;
      notes?: string | null;
      idempotencyKey?: string | null;
      metadata?: Record<string, unknown> | null;
    }) => {
      const routeRunId = normalizeRequiredRouteScanoutText(params.routeRunId, "route_run_id");
      const barcode = normalizeRequiredRouteScanoutText(params.barcode, "barcode");
      return rpc<UiExecuteRouteRunScanoutResult>(
        "ui_execute_route_run_scanout_v1",
        {
          p_action_key: "routes.scan_load",
          p_resource_key: "routes",
          p_selection_ids: [routeRunId],
          p_selection_id: routeRunId,
          p_selection_count: 1,
          p_params: {
            barcode,
            route_stop_id: normalizeOptionalRouteScanoutText(params.routeStopId),
            branch_id: normalizeOptionalRouteScanoutText(params.branchId),
            device_id: normalizeOptionalRouteScanoutText(params.deviceId),
            ops_session_id: normalizeOptionalRouteScanoutText(params.opsSessionId),
            captured_at: normalizeOptionalRouteScanoutText(params.capturedAt),
            lat: params.lat ?? null,
            lng: params.lng ?? null,
            accuracy_m: params.accuracyM ?? null,
            notes: normalizeOptionalRouteScanoutText(params.notes),
            idempotency_key: normalizeOptionalRouteScanoutText(params.idempotencyKey),
            metadata: params.metadata ?? {},
          },
        }
      );
    },
    confirmRouteDeparture: (params: {
      routeRunId: string;
      routeStopId?: string | null;
      taskId?: string | null;
      opsSessionId?: string | null;
      metadata?: Record<string, unknown> | null;
    }) => {
      const routeRunId = normalizeRequiredRouteScanoutText(params.routeRunId, "route_run_id");
      return rpc<UiExecuteRouteRunScanoutResult>(
        "ui_execute_route_run_scanout_v1",
        {
          p_action_key: "routes.confirm_departure",
          p_resource_key: "routes",
          p_selection_ids: [routeRunId],
          p_selection_id: routeRunId,
          p_selection_count: 1,
          p_params: {
            route_stop_id: normalizeOptionalRouteScanoutText(params.routeStopId),
            task_id: normalizeOptionalRouteScanoutText(params.taskId),
            ops_session_id: normalizeOptionalRouteScanoutText(params.opsSessionId),
            metadata: params.metadata ?? {},
          },
        }
      );
    },
    createWorkflowTemplateStep: (params: {
      workflowTemplateId: string;
      step: Record<string, unknown>;
    }) =>
      rpc<UiCreateWorkflowTemplateStepResult>(
        "ui_create_workflow_template_step_v1",
        {
          p_workflow_template_id: params.workflowTemplateId,
          p_step: params.step,
        }
      ),
    createWorkflowScheduleTrigger: (params: {
      workflowTemplateId: string;
      schedule: Record<string, unknown>;
      contextPatch?: Record<string, unknown> | null;
      enabled?: boolean | null;
      notes?: string | null;
    }) =>
      rpc<UiCreateWorkflowScheduleTriggerResult>(
        "ui_create_workflow_schedule_trigger_v1",
        {
          p_workflow_template_id: params.workflowTemplateId,
          p_schedule: params.schedule,
          p_context_patch: params.contextPatch ?? {},
          p_enabled: params.enabled ?? true,
          p_notes: params.notes ?? null,
        }
      ),
    createWorkflowRunTrigger: (params: {
      sourceWorkflowTemplateId: string;
      targetWorkflowTemplateId: string;
      sourceStatuses?: string[] | null;
      contextPatch?: Record<string, unknown> | null;
      enabled?: boolean | null;
      notes?: string | null;
      scopeId?: string | null;
    }) =>
      rpc<UiCreateWorkflowRunTriggerResult>("ui_create_workflow_run_trigger_v1", {
        p_source_workflow_template_id: params.sourceWorkflowTemplateId,
        p_target_workflow_template_id: params.targetWorkflowTemplateId,
        p_source_statuses: params.sourceStatuses ?? null,
        p_context_patch: params.contextPatch ?? null,
        p_enabled: params.enabled ?? null,
        p_notes: params.notes ?? null,
        ...(params.scopeId === undefined ? {} : { p_scope_id: params.scopeId }),
      }),
    updateWorkflowRunTrigger: (params: {
      workflowRunTriggerId: string;
      sourceWorkflowTemplateId?: string | null;
      targetWorkflowTemplateId?: string | null;
      sourceStatuses?: string[] | null;
      contextPatch?: Record<string, unknown> | null;
      enabled?: boolean | null;
      notes?: string | null;
      scopeId?: string | null;
    }) =>
      rpc<UiUpdateWorkflowRunTriggerResult>("ui_update_workflow_run_trigger_v1", {
        p_workflow_run_trigger_id: params.workflowRunTriggerId,
        p_source_workflow_template_id: params.sourceWorkflowTemplateId ?? null,
        p_target_workflow_template_id: params.targetWorkflowTemplateId ?? null,
        p_source_statuses: params.sourceStatuses ?? null,
        p_context_patch: params.contextPatch ?? null,
        p_enabled: params.enabled ?? null,
        p_notes: params.notes ?? null,
        p_scope_id: params.scopeId ?? null,
      }),
    deleteWorkflowRunTrigger: (workflowRunTriggerId: string, scopeId?: string | null) =>
      rpc<UiDeleteWorkflowRunTriggerResult>("ui_delete_workflow_run_trigger_v1", {
        p_workflow_run_trigger_id: workflowRunTriggerId,
        p_scope_id: scopeId ?? null,
      }),
    runWorkflowScheduleTrigger: (workflowScheduleTriggerId: string) =>
      rpc<UiRunWorkflowScheduleTriggerResult>(
        "ui_run_workflow_schedule_trigger_v1",
        { p_workflow_schedule_trigger_id: workflowScheduleTriggerId }
      ),
    createAutomationAssetListing: (params: {
      listingId?: string | null;
      assetKind: string;
      sourceId: string;
      title?: string | null;
      summary?: string | null;
      visibility?: string | null;
      manifest?: Record<string, unknown> | null;
      docs?: Record<string, unknown> | null;
      metadata?: Record<string, unknown> | null;
      notes?: string | null;
    }) =>
      mutationRpc<UiAutomationMarketplaceListingResult>("automation_asset_create_listing_v1", {
        p_listing_id: params.listingId ?? null,
        p_asset_kind: params.assetKind,
        p_source_id: params.sourceId,
        p_title: params.title ?? null,
        p_summary: params.summary ?? null,
        p_visibility: params.visibility ?? "private",
        p_manifest: params.manifest ?? {},
        p_docs: params.docs ?? {},
        p_metadata: params.metadata ?? {},
        p_notes: params.notes ?? null,
      }),
    publishAutomationAssetVersion: (params: {
      listingVersionId: string;
      visibility?: string | null;
    }) =>
      mutationRpc<UiAutomationMarketplaceListingResult>("automation_asset_publish_version_v1", {
        p_listing_version_id: params.listingVersionId,
        p_visibility: params.visibility ?? "private",
      }),
    submitAutomationAssetReview: (params: {
      listingVersionId: string;
      submissionNotes?: string | null;
    }) =>
      mutationRpc<UiAutomationMarketplaceListingResult>("automation_asset_submit_review_v1", {
        p_listing_version_id: params.listingVersionId,
        p_submission_notes: params.submissionNotes ?? null,
      }),
    decideAutomationAssetReview: (params: {
      reviewId: string;
      decision: string;
      decisionNotes?: string | null;
    }) =>
      mutationRpc<UiAutomationMarketplaceListingResult>("automation_asset_review_decide_v1", {
        p_review_id: params.reviewId,
        p_decision: params.decision,
        p_decision_notes: params.decisionNotes ?? null,
      }),
    installAutomationAsset: (params: {
      listingVersionId: string;
      targetScopeType: string;
      targetScopeId: string;
      variableValues?: Record<string, unknown> | null;
      connectionBindings?: Record<string, unknown> | null;
      activate?: boolean | null;
    }) =>
      mutationRpc<UiAutomationMarketplaceInstallResult>("automation_asset_install_v1", {
        p_listing_version_id: params.listingVersionId,
        p_target_scope_type: params.targetScopeType,
        p_target_scope_id: params.targetScopeId,
        p_variable_values: params.variableValues ?? {},
        p_connection_bindings: params.connectionBindings ?? {},
        p_activate: params.activate ?? false,
      }),
    previewAutomationAssetUpgrade: (params: {
      installId: string;
      targetListingVersionId?: string | null;
    }) =>
      rpc<UiAutomationMarketplaceUpgradePreview>("automation_asset_upgrade_preview_v1", {
        p_install_id: params.installId,
        p_target_listing_version_id: params.targetListingVersionId ?? null,
      }),
    applyAutomationAssetUpgrade: (params: {
      installId: string;
      targetListingVersionId?: string | null;
    }) =>
      mutationRpc<UiAutomationMarketplaceInstallResult>("automation_asset_upgrade_apply_v1", {
        p_install_id: params.installId,
        p_target_listing_version_id: params.targetListingVersionId ?? null,
      }),
    forkAutomationAssetInstall: (params: { installId: string; reason?: string | null }) =>
      mutationRpc<UiAutomationMarketplaceInstallResult>("automation_asset_fork_v1", {
        p_install_id: params.installId,
        p_reason: params.reason ?? null,
      }),
    upsertIntegrationConnection: (params: {
      connectionId?: string | null;
      ownerScopeType?: string | null;
      ownerScopeId?: string | null;
      providerId?: string | null;
      providerKey?: string | null;
      name?: string | null;
      authType?: string | null;
      config?: Record<string, unknown> | null;
      oauthMetadata?: Record<string, unknown> | null;
      metadata?: Record<string, unknown> | null;
      secretPayload?: Record<string, unknown> | null;
      secretStorageMode?: string | null;
      generateSecret?: boolean | null;
      expiresAt?: string | null;
    }) =>
      mutationRpc<UiIntegrationConnectionResult>("integration_connection_upsert_v1", {
        p_connection_id: params.connectionId ?? null,
        p_owner_scope_type: normalizeUiScopeType(params.ownerScopeType),
        p_owner_scope_id: params.ownerScopeId ?? null,
        p_provider_id: params.providerId ?? null,
        p_provider_key: params.providerKey ?? null,
        p_name: params.name ?? null,
        p_auth_type: params.authType ?? null,
        p_config: params.config ?? null,
        p_oauth_metadata: params.oauthMetadata ?? null,
        p_metadata: params.metadata ?? null,
        p_secret_payload: params.secretPayload ?? null,
        p_secret_storage_mode: params.secretStorageMode ?? null,
        p_generate_secret: params.generateSecret ?? false,
        p_expires_at: params.expiresAt ?? null,
      }),
    testIntegrationConnection: (connectionId: string) =>
      mutationRpc<UiIntegrationConnectionResult>("integration_connection_test_v1", {
        p_connection_id: connectionId,
      }),
    rotateIntegrationConnection: (params: {
      connectionId: string;
      secretPayload?: Record<string, unknown> | null;
      generateSecret?: boolean | null;
      expiresAt?: string | null;
    }) =>
      mutationRpc<UiIntegrationConnectionResult>("integration_connection_rotate_v1", {
        p_connection_id: params.connectionId,
        p_secret_payload: params.secretPayload ?? null,
        p_generate_secret: params.generateSecret ?? false,
        p_expires_at: params.expiresAt ?? null,
      }),
    revokeIntegrationConnection: (params: {
      connectionId: string;
      notes?: string | null;
    }) =>
      mutationRpc<UiIntegrationConnectionResult>("integration_connection_revoke_v1", {
        p_connection_id: params.connectionId,
        p_notes: params.notes ?? null,
      }),
    bindIntegrationConnectionInstall: (params: {
      installId: string;
      bindingKey: string;
      connectionId: string;
      bindingType?: string | null;
      config?: Record<string, unknown> | null;
    }) =>
      mutationRpc<UiIntegrationConnectionBindingResult>("integration_connection_bind_install_v1", {
        p_install_id: params.installId,
        p_binding_key: params.bindingKey,
        p_connection_id: params.connectionId,
        p_binding_type: params.bindingType ?? "connection",
        p_config: params.config ?? {},
      }),
    getResource: (resource: string, id: string) =>
      rpc<UiResourceDetail>("ui_get_resource_v1", { p_resource: resource, p_id: id }),
    getWorkflowRunOutputStatus: (
      workflowRunId: string,
      outputUrlPaths?: string[] | null
    ) =>
      rpc<UiWorkflowRunOutputStatus>("ui_get_workflow_run_output_status_v1", {
        p_workflow_run_id: workflowRunId,
        p_output_url_paths: outputUrlPaths ?? null,
      }),
    getOnboardingReadiness: (
      scopeType?: string | null,
      scopeId?: string | null
    ) =>
      rpc<UiOnboardingReadiness>("ui_get_onboarding_readiness_v1", {
        p_scope_type: normalizeUiScopeType(scopeType),
        p_scope_id: scopeId ?? null,
      }),
    progressWorkflowRunUntilWait: (
      workflowRunId: string,
      options?: {
        operationResult?: Record<string, unknown> | null;
        budgetMs?: number | null;
        maxSteps?: number | null;
      } | null
    ) =>
      rpc<UiWorkflowRunProgress>("progress_workflow_run_until_wait_v1", {
        p_workflow_run_id: workflowRunId,
        p_operation_result: options?.operationResult ?? {},
        p_budget_ms: options?.budgetMs ?? null,
        p_max_steps: options?.maxSteps ?? null,
      }),
    getTrace: (correlationId: string) =>
      rpc<UiTrace>("ui_get_trace_v1", { p_correlation_id: correlationId }),
    getShipmentTimeline: (shipmentId: string) =>
      rpc<UiShipmentTimeline>("ui_get_shipment_timeline_v1", {
        p_shipment_id: shipmentId,
      }),
    getShipmentPodAssets: (shipmentId: string) =>
      rpc<UiShipmentPodAsset[]>("ui_list_shipment_pod_assets_v1", {
        p_shipment_id: shipmentId,
      }),
    shipmentChangeRequestStatus: (shipmentId: string) =>
      rpc<UiShipmentChangeRequestStatus>("shipment_change_request_status_v1", {
        p_shipment_id: shipmentId,
      }),
    submitShipmentChangeRequest: (input: UiShipmentChangeRequestInput) =>
      rpc<UiShipmentChangeRequestResult>("shipment_change_request_submit_v1", {
        p_input: input,
      }),
    resolveManualReviewTask: (
      taskId: string,
      outcome: string,
      notes?: string | null
    ) =>
      rpc<UiManualReviewTask>("resolve_manual_review_task_v1", {
        p_task_id: taskId,
        p_resolution_outcome: outcome,
        p_resolution_notes: notes ?? null,
      }),
    listReleases: (page: { limit: number; offset: number }) =>
      rpc<UiReleaseList>("list_releases_v1", { p_args: page }),
    markReleasesSeen: () => rpc<{ ok: boolean; seen_at: string }>("mark_releases_seen_v1"),
    listNotifications: (limit = 50) =>
      rpc<import("./index").UiNotificationList>("list_notifications_v1", { p_args: { limit } }),
    markNotificationRead: (notificationId: string) =>
      mutationRpc<{ ok: boolean; notification_id: string }>("mark_notification_read_v1", {
        p_notification_id: notificationId,
      }),
    markAllNotificationsRead: () =>
      mutationRpc<{ ok: boolean; read_at: string }>("mark_all_notifications_read_v1"),
    context: async (app: string) => {
      const [me, navigation] = await Promise.all([
        rpc<UiMe>("ui_me_v1"),
        rpc<UiNavigation>("ui_navigation_v1", { p_app: app }),
      ]);
      return { me, navigation };
    },
    ...marketplace,
  };
}
