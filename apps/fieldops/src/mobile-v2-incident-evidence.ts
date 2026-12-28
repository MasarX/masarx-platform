// Pure incident evidence & actor-scoped stop readback module for FieldOps V2 (#991).
// Reuses the established F619 route-stop incident contract
// (`ui_report_route_stop_incident_v1`, `ui_get_route_stop_incident_readback_v1`,
// `register_mobile_artifact_v1` in `fieldops-evidence`, and
// `mobile-completion-readback-storage.ts`) so V2 attaches persisted evidence,
// supports multiple reports per stop, preserves pending feedback until server
// confirmation, and verifies actor-scoped stop history across leave/reopen.
//
// React-free so Jest unit tests exercise every boundary directly.

import { createOutboxId, type KeyValueStore, type OutboxEntry } from "@masarx/mobile-core";

import { EN_STRINGS, selectFieldOpsPluralForm, type FieldOpsStrings } from "./i18n";
import { decodeBase64ToArrayBuffer } from "./mobile-base64";
import {
  boundedCompletionRead,
  forgetUnqueuedIncident,
  incidentReadbackDisplayState,
  incidentReadbackMatches,
  incidentSuccessObserver,
  listIncidentReadbacks,
  rememberIncidentReadback,
  type CompletionScope,
  type IncidentReadbackRecord,
} from "./mobile-completion-readback-storage";
import { MOBILE_V2_ICON_NAMES, type MobileV2IconName } from "./mobile-v2-icon-specs";
import type { MobileV2IncidentSeverity, MobileV2IncidentType } from "./mobile-v2-incident-types";
import {
  formatMobileV2Number,
  isolateFieldOpsValue,
  shortFieldOpsId,
} from "./mobile-v2-ops-helpers";
import {
  getMobileV2SupabaseSchemaClient,
  isRetryableRpcError,
  isRevokedSessionRpcError,
  withMobileV2Attestation,
  type MobileV2AttestRpc,
  type MobileV2LookupValue,
  type MobileV2OutboxHandle,
  type MobileV2SupabaseClient,
} from "./mobile-v2-rpc-hooks";

export const MOBILE_V2_ROUTE_STOP_INCIDENT_TYPE_CATEGORY = "route_stop_incident_type";
export const MOBILE_V2_INCIDENT_EVIDENCE_BUCKET = "fieldops-evidence";
export const MOBILE_V2_INCIDENT_EVIDENCE_MAX_ITEMS = 6;
export const MOBILE_V2_INCIDENT_ACTION_KEY = "tasks.report_incident";
export const MOBILE_V2_INCIDENT_RESOURCE_KEY = "tasks";
export const MOBILE_V2_INCIDENT_REPORT_RPC = "ui_report_route_stop_incident_v1";
export const MOBILE_V2_INCIDENT_READBACK_RPC = "ui_get_route_stop_incident_readback_v1";
export const MOBILE_V2_INCIDENT_TASK_TYPE_KEY = "route_stop_execute";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ICON_NAME_SET = new Set<string>(MOBILE_V2_ICON_NAMES as ReadonlyArray<string>);
const SEVERITY_SET = new Set<string>(["high", "med", "low"]);
const ACTIONABLE_TASK_STATUSES = new Set<string>(["open", "pending", "assigned", "in_progress"]);
const TERMINAL_TASK_STATUSES = new Set<string>([
  "completed",
  "complete",
  "done",
  "closed",
  "cancelled",
  "canceled",
  "exception",
  "failed",
]);

export interface MobileV2IncidentPhotoCapture {
  readonly mimeType: string;
  readonly base64: string;
  readonly capturedAt: string;
  readonly extension?: string;
}

export interface MobileV2IncidentEvidenceArtifact {
  readonly artifactId: string;
  readonly storageKey: string;
  readonly mimeType: string;
  readonly capturedAt: string;
}

export interface MobileV2StopSourceTask {
  readonly id: string;
  readonly status: string;
  readonly assignedTo: string | null;
  readonly routeStopId: string;
  readonly actionable: boolean;
}

export interface MobileV2StopIncidentProof {
  readonly sourceTaskId: string;
  readonly sourceTaskStatus: string;
  readonly incidentTaskId: string;
  readonly incidentTaskStatus: string;
  readonly incidentTaskEventId: string;
  readonly queueKey: string | null;
  readonly incidentType: string;
  readonly summary: string;
  readonly artifactIds: ReadonlyArray<string>;
  readonly reportedByUserId: string;
  readonly routeStopId: string;
  readonly routeRunId: string;
  readonly shipmentId: string | null;
}

export interface MobileV2StopIncidentHistoryItem {
  readonly queueId: string;
  readonly taskId: string;
  readonly routeStopId: string;
  readonly artifactIds: ReadonlyArray<string>;
  readonly state: "verified" | "pending";
  readonly proof: MobileV2StopIncidentProof | null;
}

export interface MobileV2StopIncidentHistoryState {
  readonly displayState: "verified" | "pending" | "error";
  readonly items: ReadonlyArray<MobileV2StopIncidentHistoryItem>;
  readonly sourceTaskId: string | null;
  readonly canReport: boolean;
  readonly isRefreshing: boolean;
}

export type MobileV2StopIncidentSubmitOutcome =
  | { readonly status: "accepted"; readonly queueId: string; readonly proof: MobileV2StopIncidentProof | null }
  | { readonly status: "queued"; readonly queueId: string };

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function asNonEmptyText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizePathPart(value: string): string {
  const sanitized = value.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
  let start = 0;
  let end = sanitized.length;
  while (start < end && sanitized[start] === "-") start += 1;
  while (end > start && sanitized[end - 1] === "-") end -= 1;
  return sanitized.slice(start, end) || "artifact";
}

export function isMobileV2IncidentUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

export function isMobileV2IncidentKeyValueStore(candidate: unknown): candidate is KeyValueStore {
  if (candidate === null || typeof candidate !== "object") return false;
  const store = candidate as Record<string, unknown>;
  return (
    typeof store.init === "function" &&
    typeof store.get === "function" &&
    typeof store.set === "function" &&
    typeof store.remove === "function" &&
    typeof store.clear === "function"
  );
}

export function resolveMobileV2IncidentCacheStore(
  ...candidates: ReadonlyArray<unknown>
): KeyValueStore | null {
  for (const candidate of candidates) {
    if (isMobileV2IncidentKeyValueStore(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function buildMobileV2IncidentEvidenceStorageKey(input: {
  readonly organizationId: string;
  readonly subjectId: string;
  readonly uniqueId: string;
  readonly extension?: string;
}): string {
  const ext = sanitizePathPart(input.extension ?? "jpg").replace(/^[.]+/, "") || "jpg";
  return [
    input.organizationId,
    sanitizePathPart(input.subjectId),
    `incident-${sanitizePathPart(input.uniqueId)}.${ext}`,
  ].join("/");
}

function normalizeDistinctUuidList(values: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!isMobileV2IncidentUuid(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function resolveRegisteredArtifactId(raw: unknown): string | null {
  const rows = Array.isArray(raw) ? raw : raw !== null && raw !== undefined ? [raw] : [];
  for (const row of rows) {
    const id = asNonEmptyText(asObject(row).artifact_id);
    if (id !== null && isMobileV2IncidentUuid(id)) {
      return id;
    }
  }
  return null;
}

export async function uploadAndRegisterMobileV2IncidentPhoto(params: {
  readonly supabase: MobileV2SupabaseClient;
  readonly organizationId: string;
  readonly subjectId: string;
  readonly activeRole: string;
  readonly capture: MobileV2IncidentPhotoCapture;
  readonly routeStopId?: string | null;
  readonly sourceTaskId?: string | null;
  readonly uniqueId?: string;
}): Promise<MobileV2IncidentEvidenceArtifact> {
  const base64 = params.capture.base64.trim();
  if (base64.length === 0) {
    throw new Error("incident_photo_empty");
  }
  const bytes = decodeBase64ToArrayBuffer(base64);
  if (bytes.byteLength === 0) {
    throw new Error("incident_photo_empty");
  }
  const mimeType = asNonEmptyText(params.capture.mimeType) ?? "image/jpeg";
  const storageKey = buildMobileV2IncidentEvidenceStorageKey({
    organizationId: params.organizationId,
    subjectId: params.subjectId,
    uniqueId: params.uniqueId ?? createOutboxId(),
    extension: params.capture.extension ?? (mimeType.includes("png") ? "png" : "jpg"),
  });

  const storage = (params.supabase as unknown as {
    storage?: {
      from: (bucket: string) => {
        upload: (
          path: string,
          body: ArrayBuffer,
          options: { contentType: string; upsert: boolean },
        ) => Promise<{ error: unknown }>;
      };
    };
  }).storage;
  if (storage === undefined) {
    throw new Error("incident_storage_unavailable");
  }
  const upload = await storage
    .from(MOBILE_V2_INCIDENT_EVIDENCE_BUCKET)
    .upload(storageKey, bytes, { contentType: mimeType, upsert: false });
  if (upload.error !== null && upload.error !== undefined) {
    throw upload.error;
  }

  const apiClient = getMobileV2SupabaseSchemaClient(params.supabase, "api");
  const registerResult = await apiClient.rpc("register_mobile_artifact_v1", {
    p_artifact: {
      organization_id: params.organizationId,
      storage_bucket: MOBILE_V2_INCIDENT_EVIDENCE_BUCKET,
      storage_key: storageKey,
      mime_type: mimeType,
      size_bytes: bytes.byteLength,
      source_system: "fieldops_mobile_v2",
      metadata: {
        app: "fieldops",
        surface: "mobile_v2_incident",
        active_role: params.activeRole,
        ...(isMobileV2IncidentUuid(params.routeStopId) ? { route_stop_id: params.routeStopId } : {}),
        ...(isMobileV2IncidentUuid(params.sourceTaskId) ? { source_task_id: params.sourceTaskId } : {}),
        artifact_kind: "photo",
        captured_at: params.capture.capturedAt,
      },
    },
  });
  if (registerResult.error !== null && registerResult.error !== undefined) {
    throw registerResult.error;
  }
  const artifactId = resolveRegisteredArtifactId(registerResult.data);
  if (artifactId === null) {
    throw new Error("incident_artifact_registration_missing_id");
  }
  return Object.freeze({
    artifactId,
    storageKey,
    mimeType,
    capturedAt: params.capture.capturedAt,
  });
}

function isTaskActionable(row: JsonObject): boolean {
  const status = asNonEmptyText(row.status)?.toLowerCase() ?? "";
  const reason = asNonEmptyText(row.status_reason)?.toLowerCase() ?? "";
  const completedAt = asNonEmptyText(row.completed_at);
  const canceledAt = asNonEmptyText(row.canceled_at);
  if (
    (completedAt !== null && completedAt !== "-") ||
    (canceledAt !== null && canceledAt !== "-") ||
    TERMINAL_TASK_STATUSES.has(status) ||
    TERMINAL_TASK_STATUSES.has(reason)
  ) {
    return false;
  }
  return ACTIONABLE_TASK_STATUSES.has(status);
}

/**
 * Selects the actor's `route_stop_execute` task for a given `route_stop` from
 * `api.ui_list_resource_v1('tasks', ...)`. Prefers an actionable task when one
 * exists; falls back to a closed task for the same stop so confirmed history
 * still reads back after stop closeout.
 */
export function selectRouteStopSourceTask(
  raw: unknown,
  routeStopId: string,
  actorUserId: string,
): MobileV2StopSourceTask | null {
  if (!isMobileV2IncidentUuid(routeStopId) || actorUserId.trim().length === 0) return null;
  const rows = Array.isArray(raw)
    ? raw
    : Array.isArray(asObject(raw).items)
      ? (asObject(raw).items as ReadonlyArray<unknown>)
      : [];
  let fallback: MobileV2StopSourceTask | null = null;
  for (const entry of rows) {
    const row = asObject(entry);
    const id = asNonEmptyText(row.id);
    const resourceType = asNonEmptyText(row.resource_type)?.toLowerCase();
    const resourceId = asNonEmptyText(row.resource_id);
    const taskTypeKey = asNonEmptyText(row.task_type_key)?.toLowerCase();
    const assignedTo = asNonEmptyText(row.assigned_to);
    const status = asNonEmptyText(row.status) ?? "open";
    if (
      id === null ||
      !isMobileV2IncidentUuid(id) ||
      resourceType !== "route_stop" ||
      resourceId !== routeStopId ||
      taskTypeKey !== MOBILE_V2_INCIDENT_TASK_TYPE_KEY ||
      assignedTo !== actorUserId
    ) {
      continue;
    }
    const candidate: MobileV2StopSourceTask = Object.freeze({
      id,
      status,
      assignedTo,
      routeStopId,
      actionable: isTaskActionable(row),
    });
    if (candidate.actionable) {
      return candidate;
    }
    if (fallback === null) {
      fallback = candidate;
    }
  }
  return fallback;
}

export async function readMobileV2StopSourceTask(params: {
  readonly supabase: MobileV2SupabaseClient;
  readonly routeStopId: string;
  readonly actorUserId: string;
}): Promise<MobileV2StopSourceTask | null> {
  if (!isMobileV2IncidentUuid(params.routeStopId) || params.actorUserId.trim().length === 0) {
    return null;
  }
  const apiClient = getMobileV2SupabaseSchemaClient(params.supabase, "api");
  const result = await apiClient.rpc("ui_list_resource_v1", {
    p_resource: MOBILE_V2_INCIDENT_RESOURCE_KEY,
    p_filters: {
      resource_type: "route_stop",
      resource_id: params.routeStopId,
      task_type_key: MOBILE_V2_INCIDENT_TASK_TYPE_KEY,
    },
    p_limit: 25,
    p_offset: 0,
    p_sort: null,
  });
  if (result.error !== null && result.error !== undefined) {
    throw result.error;
  }
  return selectRouteStopSourceTask(result.data, params.routeStopId, params.actorUserId);
}

/**
 * Maps active `route_stop_incident_type` lookup rows into `MobileV2IncidentType`
 * options for the V2 incident sheet. Every stop incident type enforces both
 * `photo` and `statement`, matching `ui_report_route_stop_incident_v1`.
 */
export function mapRouteStopIncidentLookupToTypes(
  rows: ReadonlyArray<MobileV2LookupValue>,
): ReadonlyArray<MobileV2IncidentType> {
  const out: MobileV2IncidentType[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const id = row.value.trim().toLowerCase();
    const label = row.label.trim();
    if (id.length === 0 || label.length === 0 || seen.has(id)) continue;
    seen.add(id);
    const meta = asObject(row.metadata);
    const iconRaw = asNonEmptyText(meta.icon);
    const icon: MobileV2IconName =
      iconRaw !== null && ICON_NAME_SET.has(iconRaw)
        ? (iconRaw as MobileV2IconName)
        : id === "package_damage"
          ? "alert"
          : "flag";
    const severityRaw = asNonEmptyText(meta.severity)?.toLowerCase() ?? null;
    const severity: MobileV2IncidentSeverity =
      severityRaw !== null && SEVERITY_SET.has(severityRaw)
        ? (severityRaw as MobileV2IncidentSeverity)
        : "med";
    out.push(
      Object.freeze({
        id,
        label,
        icon,
        severity,
        needs: Object.freeze(["photo", "statement"] as const),
      }),
    );
  }
  return Object.freeze(out);
}

export function buildRouteStopIncidentRpcArgs(input: {
  readonly sourceTaskId: string;
  readonly incidentType: string;
  readonly summary: string;
  readonly retryKey: string;
  readonly artifactIds: ReadonlyArray<string>;
}): Record<string, unknown> {
  return {
    p_action_key: MOBILE_V2_INCIDENT_ACTION_KEY,
    p_resource_key: MOBILE_V2_INCIDENT_RESOURCE_KEY,
    p_selection_ids: [input.sourceTaskId],
    p_selection_id: input.sourceTaskId,
    p_selection_count: 1,
    p_params: {
      incident_type: input.incidentType.trim().toLowerCase(),
      summary: input.summary.trim(),
      retry_key: input.retryKey,
      artifact_ids: [...input.artifactIds],
    },
  };
}

export function parseRouteStopIncidentProof(value: unknown): MobileV2StopIncidentProof | null {
  const proof = asObject(value);
  const source = asObject(proof.source_task);
  const task = asObject(proof.incident_task);
  const incident = asObject(proof.incident);
  const sourceTaskId = asNonEmptyText(source.id);
  const sourceTaskStatus = asNonEmptyText(source.status);
  const incidentTaskId = asNonEmptyText(task.id);
  const incidentTaskStatus = asNonEmptyText(task.status);
  const incidentTaskEventId = asNonEmptyText(task.task_event_id);
  const incidentType = asNonEmptyText(incident.type);
  const summary = asNonEmptyText(incident.summary);
  const reportedByUserId = asNonEmptyText(incident.reported_by_user_id);
  const routeStopId = asNonEmptyText(proof.route_stop_id);
  const routeRunId = asNonEmptyText(proof.route_run_id);
  const rawArtifacts = Array.isArray(incident.artifact_ids) ? incident.artifact_ids : [];
  const artifactIds = normalizeDistinctUuidList(
    rawArtifacts.filter((item): item is string => typeof item === "string"),
  );
  if (
    !isMobileV2IncidentUuid(sourceTaskId) ||
    sourceTaskStatus === null ||
    !isMobileV2IncidentUuid(incidentTaskId) ||
    incidentTaskStatus === null ||
    !isMobileV2IncidentUuid(incidentTaskEventId) ||
    incidentType === null ||
    summary === null ||
    reportedByUserId === null ||
    !isMobileV2IncidentUuid(routeStopId) ||
    !isMobileV2IncidentUuid(routeRunId) ||
    artifactIds.length === 0 ||
    artifactIds.length !== rawArtifacts.length
  ) {
    return null;
  }
  return Object.freeze({
    sourceTaskId,
    sourceTaskStatus,
    incidentTaskId,
    incidentTaskStatus,
    incidentTaskEventId,
    queueKey: asNonEmptyText(task.queue_key),
    incidentType,
    summary,
    artifactIds: Object.freeze(artifactIds),
    reportedByUserId,
    routeStopId,
    routeRunId,
    shipmentId: asNonEmptyText(proof.shipment_id),
  });
}

function buildPendingHistoryItem(record: IncidentReadbackRecord): MobileV2StopIncidentHistoryItem {
  return Object.freeze({
    queueId: record.queueId,
    taskId: record.taskId,
    routeStopId: record.routeStopId,
    artifactIds: Object.freeze([...record.artifactIds]),
    state: "pending" as const,
    proof: null,
  });
}

/**
 * Submits a stop-scoped incident through the established F619 contract
 * (`ui_report_route_stop_incident_v1`) and persists the actor-scoped
 * `IncidentReadbackRecord` in `cacheStore` before executing or enqueuing.
 * Never treats an unconfirmed or queued write as verified readback proof.
 */
export async function submitMobileV2RouteStopIncident(params: {
  readonly supabase: MobileV2SupabaseClient;
  readonly cacheStore: KeyValueStore;
  readonly outbox?: MobileV2OutboxHandle;
  readonly attestRpc?: MobileV2AttestRpc;
  readonly online: boolean;
  readonly scope: CompletionScope;
  readonly sourceTaskId: string;
  readonly routeStopId: string;
  readonly incidentType: string;
  readonly summary: string;
  readonly artifactIds: ReadonlyArray<string>;
  readonly queueId?: string;
  readonly readScope: () => Promise<CompletionScope | null>;
}): Promise<MobileV2StopIncidentSubmitOutcome> {
  const normalizedArtifacts = normalizeDistinctUuidList(params.artifactIds);
  const incidentType = params.incidentType.trim().toLowerCase();
  const summary = params.summary.trim();
  if (
    !isMobileV2IncidentUuid(params.sourceTaskId) ||
    !isMobileV2IncidentUuid(params.routeStopId) ||
    incidentType.length === 0 ||
    summary.length === 0 ||
    normalizedArtifacts.length === 0 ||
    normalizedArtifacts.length > MOBILE_V2_INCIDENT_EVIDENCE_MAX_ITEMS
  ) {
    throw new Error("route_stop_incident_invalid_request");
  }

  let queueId = params.queueId?.trim() || "";
  let reusedPendingQueueId = false;
  if (!queueId && typeof params.outbox?.list === "function") {
    const pending = await params.outbox
      .list({ status: ["queued", "in_flight", "failed"], limit: 200 })
      .catch(() => []);
    const existing = pending.find((entry) => {
      if (entry.rpc !== MOBILE_V2_INCIDENT_REPORT_RPC) return false;
      const entryArgs =
        entry.args !== null && typeof entry.args === "object"
          ? (entry.args as Record<string, unknown>)
          : null;
      const entryParams =
        entryArgs?.p_params !== null && typeof entryArgs?.p_params === "object"
          ? (entryArgs.p_params as Record<string, unknown>)
          : null;
      return (
        entryArgs?.p_selection_id === params.sourceTaskId &&
        entryParams?.incident_type === incidentType &&
        entryParams?.summary === summary
      );
    });
    const existingParams =
      existing?.args?.p_params !== null && typeof existing?.args?.p_params === "object"
        ? (existing.args.p_params as Record<string, unknown>)
        : null;
    const existingKey =
      typeof existingParams?.retry_key === "string" && existingParams.retry_key.trim().length > 0
        ? existingParams.retry_key.trim()
        : typeof existing?.id === "string" && existing.id.trim().length > 0
          ? existing.id.trim()
          : "";
    if (existingKey.length > 0) {
      queueId = existingKey;
      reusedPendingQueueId = true;
    }
  }
  if (!queueId) {
    queueId = createOutboxId();
  }
  const record: IncidentReadbackRecord = {
    version: 1,
    queueId,
    actor: params.scope.actor,
    scope: params.scope.scope,
    taskId: params.sourceTaskId,
    routeStopId: params.routeStopId,
    artifactIds: normalizedArtifacts,
  };
  const args = buildRouteStopIncidentRpcArgs({
    sourceTaskId: params.sourceTaskId,
    incidentType,
    summary,
    retryKey: queueId,
    artifactIds: normalizedArtifacts,
  });

  if (!reusedPendingQueueId) {
    await rememberIncidentReadback(params.cacheStore, record);
  }

  const enqueueForRetry = async (): Promise<MobileV2StopIncidentSubmitOutcome> => {
    if (reusedPendingQueueId) {
      return { status: "queued", queueId };
    }
    if (params.outbox === undefined) {
      await forgetUnqueuedIncident(params.cacheStore, record).catch(() => undefined);
      throw new Error("route_stop_incident_outbox_unavailable");
    }
    try {
      await params.outbox.enqueue({
        id: queueId,
        rpc: MOBILE_V2_INCIDENT_REPORT_RPC,
        args,
      });
    } catch (enqueueError) {
      const stillAbsent =
        typeof params.outbox.get === "function"
          ? (await params.outbox.get(queueId).catch(() => undefined)) === null
          : true;
      if (stillAbsent) {
        await forgetUnqueuedIncident(params.cacheStore, record).catch(() => undefined);
      }
      throw enqueueError;
    }
    return { status: "queued", queueId };
  };

  if (!params.online) {
    return enqueueForRetry();
  }

  let data: unknown;
  let responseStatus: number | undefined;
  try {
    const attestedArgs = await withMobileV2Attestation(
      { attestRpc: params.attestRpc },
      MOBILE_V2_INCIDENT_REPORT_RPC,
      args,
    );
    const apiClient = getMobileV2SupabaseSchemaClient(params.supabase, "api");
    const result = await apiClient.rpc(MOBILE_V2_INCIDENT_REPORT_RPC, attestedArgs);
    responseStatus = result.status;
    if (result.error !== null && result.error !== undefined) {
      throw result.error;
    }
    data = result.data;
  } catch (error) {
    if (
      params.outbox !== undefined &&
      (isRetryableRpcError(error, responseStatus) || isRevokedSessionRpcError(error))
    ) {
      return enqueueForRetry();
    }
    if (!reusedPendingQueueId) {
      await forgetUnqueuedIncident(params.cacheStore, record).catch(() => undefined);
    }
    throw error;
  }

  const observeIncident = incidentSuccessObserver(params.cacheStore, params.readScope);
  const syntheticEntry: OutboxEntry = {
    id: queueId,
    rpc: MOBILE_V2_INCIDENT_REPORT_RPC,
    args,
    status: "succeeded",
    created_at: "",
    updated_at: "",
    attempt_count: 1,
    next_attempt_at: null,
    last_error: null,
  };
  await observeIncident(syntheticEntry, data);

  return {
    status: "accepted",
    queueId,
    proof: parseRouteStopIncidentProof(data),
  };
}

/**
 * Actor-scoped stop incident history readback matching `App.tsx:3945-3972`.
 * Loads all saved incident receipts for `(actor, scope, sourceTaskId)` matching
 * `routeStopId`, verifies scope authority before and after server reads, and
 * confirms each accepted receipt via `api.ui_get_route_stop_incident_readback_v1`.
 */
export async function readMobileV2StopIncidentHistory(params: {
  readonly supabase: MobileV2SupabaseClient;
  readonly cacheStore: KeyValueStore;
  readonly online: boolean;
  readonly actor: string;
  readonly scope: string;
  readonly sourceTaskId: string;
  readonly routeStopId: string;
  readonly readScope: () => Promise<CompletionScope | null>;
  readonly isCurrent?: () => boolean;
}): Promise<ReadonlyArray<MobileV2StopIncidentHistoryItem> | null> {
  if (
    params.actor.trim().length === 0 ||
    params.scope.trim().length === 0 ||
    !isMobileV2IncidentUuid(params.sourceTaskId) ||
    !isMobileV2IncidentUuid(params.routeStopId)
  ) {
    return Object.freeze([]);
  }

  const records = (
    await listIncidentReadbacks(params.cacheStore, params.actor, params.scope, params.sourceTaskId)
  ).filter((row) => row.routeStopId === params.routeStopId);

  if (params.isCurrent !== undefined && !params.isCurrent()) return null;
  if (records.length === 0) return Object.freeze([]);
  if (!params.online) {
    return Object.freeze(records.map(buildPendingHistoryItem));
  }

  const before = await params.readScope();
  if (params.isCurrent !== undefined && !params.isCurrent()) return null;
  if (before === null || before.actor !== params.actor || before.scope !== params.scope) {
    throw new Error("Incident readback authority unavailable.");
  }

  const apiClient = getMobileV2SupabaseSchemaClient(params.supabase, "api");
  const outcomes = await Promise.all(
    records.map(async (record): Promise<MobileV2StopIncidentHistoryItem> => {
      if (record.accepted === undefined) {
        return buildPendingHistoryItem(record);
      }
      try {
        const result = await boundedCompletionRead((signal) => {
          const call = apiClient.rpc(MOBILE_V2_INCIDENT_READBACK_RPC, {
            p_source_task_id: record.taskId,
            p_incident_task_id: record.accepted!.incidentTaskId,
            p_incident_task_event_id: record.accepted!.taskEventId,
          }) as unknown as PromiseLike<{ data: unknown; error: unknown }> & {
            abortSignal?: (s: AbortSignal) => PromiseLike<{ data: unknown; error: unknown }>;
          };
          return typeof call.abortSignal === "function" ? call.abortSignal(signal) : call;
        });
        if (result.error !== null && result.error !== undefined) {
          return buildPendingHistoryItem(record);
        }
        if (!incidentReadbackMatches(result.data, record)) {
          return buildPendingHistoryItem(record);
        }
        const proof = parseRouteStopIncidentProof(result.data);
        if (proof === null) {
          return buildPendingHistoryItem(record);
        }
        return Object.freeze({
          queueId: record.queueId,
          taskId: record.taskId,
          routeStopId: record.routeStopId,
          artifactIds: Object.freeze([...record.artifactIds]),
          state: "verified" as const,
          proof,
        });
      } catch {
        return buildPendingHistoryItem(record);
      }
    }),
  );

  const after = await params.readScope();
  if (params.isCurrent !== undefined && !params.isCurrent()) return null;
  if (after === null || after.actor !== params.actor || after.scope !== params.scope) {
    throw new Error("Incident readback authority unavailable.");
  }
  return Object.freeze(outcomes);
}

export function resolveMobileV2StopIncidentDisplayState(
  online: boolean,
  query: { readonly isSuccess: boolean; readonly isFetching: boolean; readonly isError: boolean },
): "verified" | "pending" | "error" {
  return incidentReadbackDisplayState(online, query);
}

export function formatMobileV2StopIncidentTypeLabel(
  typeKey: string,
  strings: FieldOpsStrings,
): string {
  const normalized = typeKey.trim().toLowerCase();
  const stopTypes: Readonly<Record<string, string>> = strings.incident.stopTypes;
  if (Object.hasOwn(stopTypes, normalized)) {
    return stopTypes[normalized]!;
  }
  const generalTypes: Readonly<Record<string, string>> = strings.incident.types;
  if (Object.hasOwn(generalTypes, normalized)) {
    return generalTypes[normalized]!;
  }
  return isolateFieldOpsValue(typeKey);
}

export function formatMobileV2StopIncidentOptionLabel(
  option: MobileV2IncidentType,
  strings: FieldOpsStrings,
): string {
  const key = option.id.trim().toLowerCase();
  const enStopTypes: Readonly<Record<string, string>> = EN_STRINGS.incident.stopTypes;
  const localizedStopTypes: Readonly<Record<string, string>> = strings.incident.stopTypes;
  if (
    Object.hasOwn(localizedStopTypes, key) &&
    (option.label.trim().toLowerCase() === key.replace("_", " ") ||
      enStopTypes[key] === option.label)
  ) {
    return localizedStopTypes[key]!;
  }
  const enGeneralTypes: Readonly<Record<string, string>> = EN_STRINGS.incident.types;
  const localizedGeneralTypes: Readonly<Record<string, string>> = strings.incident.types;
  if (enGeneralTypes[key] === option.label && Object.hasOwn(localizedGeneralTypes, key)) {
    return localizedGeneralTypes[key]!;
  }
  return option.label;
}

export function formatMobileV2StopIncidentReviewStatus(
  status: string,
  strings: FieldOpsStrings,
): string {
  const key = status.trim().toLowerCase();
  const statuses: Readonly<Record<string, string>> = strings.incident.reviewStatuses;
  return Object.hasOwn(statuses, key) ? statuses[key]! : isolateFieldOpsValue(status);
}

export function formatMobileV2StopIncidentEvidenceCount(
  count: number,
  locale: string | undefined,
  strings: FieldOpsStrings,
): string {
  const formatted = formatMobileV2Number(count, locale);
  // The forms follow the catalog's language, which the caller chose with `strings`.
  const template = selectFieldOpsPluralForm(strings.incident, "evidenceCount", strings.listFormat.locale, count);
  return template.replace("{count}", () => formatted);
}

export function formatMobileV2StopIncidentReviewLine(
  proof: MobileV2StopIncidentProof,
  locale: string | undefined,
  strings: FieldOpsStrings,
): string {
  const reviewStatus = formatMobileV2StopIncidentReviewStatus(proof.incidentTaskStatus, strings);
  const evidence = formatMobileV2StopIncidentEvidenceCount(proof.artifactIds.length, locale, strings);
  return strings.incident.stopReviewLine
    .replace("{status}", () => reviewStatus)
    .replace("{evidence}", () => evidence);
}

export function formatMobileV2StopIncidentMetaLine(
  proof: MobileV2StopIncidentProof,
  strings: FieldOpsStrings,
): string {
  return strings.incident.stopMetaLine
    .replace("{task}", () => isolateFieldOpsValue(shortFieldOpsId(proof.incidentTaskId)))
    .replace("{event}", () => isolateFieldOpsValue(shortFieldOpsId(proof.incidentTaskEventId)));
}
