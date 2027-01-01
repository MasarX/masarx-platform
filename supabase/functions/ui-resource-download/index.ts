import { withEdgeResponseContext } from "../_shared/mod.mjs";
import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import { canonicalStorageKey, decodeJwtPayload, extractToken, isStorageBucketId, logStructured, parseRequestBody, parseStorageObjectUrl, readEnv, resolveCorrelationId, resolveTraceContext } from "../_shared/mod.mjs";
import { AUTHENTICATED_BROWSER_CORS_HEADERS, resolveCorsPolicy, withCorsJson } from "../_shared/cors.mjs";
import { projectSignedStorageUrlForResponse } from "../_shared/label-storage-url.ts";

type JsonRecord = Record<string, unknown>;

type DownloadConfig = {
  capability?: string | null;
  bucket?: string | null;
  path_column?: string | null;
  expires_seconds?: number | string | null;
};

type DownloadResult = {
  bucket: string;
  path: string;
};

// Private files with their own server check: the function answers only when the caller may read that file.
const CHECKED_FILES: Record<string, { rpc: string; idParam: string; unavailable: string; failed: string; maxSeconds: number }> = {
  // Identity and vehicle papers drivers send from the app, for the reviewer.
  driver_kyc_file: {
    rpc: "ui_get_driver_kyc_file_v1", idParam: "p_submission_id",
    unavailable: "Driver paper is unavailable.", failed: "Driver paper could not be opened.", maxSeconds: 3600,
  },
  // Files on support cases. The id is the message that carries the file.
  support_case_file: {
    rpc: "ui_get_support_case_file_v1", idParam: "p_message_id",
    unavailable: "Support file is unavailable.", failed: "Support file could not be opened.", maxSeconds: 120,
  },
};

type WorkflowOutputStatus = {
  organization_id?: unknown;
  output_url?: unknown;
  output_file_path?: unknown;
  output_bucket?: unknown;
  status_checked_at?: unknown;
};

const SUPABASE_URL = readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL", "API_URL"]);
const PUBLIC_SUPABASE_URL = readEnv("EDGE_PUBLIC_SUPABASE_URL");
const SUPABASE_ANON_KEY = readEnv("EDGE_SUPABASE_ANON_KEY", ["SUPABASE_ANON_KEY"]);
const SUPABASE_SERVICE_ROLE_KEY = readEnv("EDGE_SUPABASE_SERVICE_ROLE_KEY", [
  "SUPABASE_SERVICE_ROLE_KEY",
  "SERVICE_ROLE_KEY",
]);

const DEFAULT_BUCKET = readEnv("LABEL_DOWNLOAD_BUCKET", ["LABEL_RENDER_BUCKET"])
  .trim();

const DEFAULT_EXPIRES_SECONDS = Number.parseInt(
  readEnv("LABEL_DOWNLOAD_EXPIRES_SECONDS", ["LABEL_SIGNED_URL_EXPIRES_SECONDS"]),
  10,
);
const WORKFLOW_OUTPUT_ALLOWED_ORIGINS = readEnv("UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS", [
  "UI_TRUSTED_EXTERNAL_DATA_ORIGINS",
]);

const publicStorageUrl = (signedUrl: string) =>
  projectSignedStorageUrlForResponse(signedUrl, SUPABASE_URL, PUBLIC_SUPABASE_URL);

const extractHttpsOrigin = (value: string, strictOriginOnly = false): string | null => {
  const trimmed = value.trim();
  if (!trimmed || (strictOriginOnly && /[\s*]/.test(trimmed))) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    if (strictOriginOnly && ((parsed.pathname !== "/" && parsed.pathname !== "") || parsed.search || parsed.hash)) {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
};

const allowedWorkflowOutputOrigins = (): Set<string> => {
  const origins = new Set<string>();
  const internalOrigin = extractHttpsOrigin(SUPABASE_URL);
  if (internalOrigin) origins.add(internalOrigin);
  const publicOrigin = extractHttpsOrigin(PUBLIC_SUPABASE_URL);
  if (publicOrigin) origins.add(publicOrigin);
  for (const entry of WORKFLOW_OUTPUT_ALLOWED_ORIGINS.split(",")) {
    const normalized = extractHttpsOrigin(entry, true);
    if (normalized) origins.add(normalized);
  }
  return origins;
};

const resolveAllowedWorkflowOutputUrl = (rawUrl: string): string | null => {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    if (!allowedWorkflowOutputOrigins().has(parsed.origin.toLowerCase())) return null;
    return extractHttpsOrigin(PUBLIC_SUPABASE_URL)
      ? publicStorageUrl(parsed.toString())
      : parsed.toString();
  } catch {
    return null;
  }
};

const parsePositiveInt = (value: number, fallback: number) => {
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.max(Math.floor(value), 60), 3600);
};

const normalizeStoragePath = (
  rawPath: string,
  bucketFallback: string,
  organizationId: unknown,
): DownloadResult | null => {
  const url = parseStorageObjectUrl(rawPath);
  const bucket = url?.bucket ?? bucketFallback;
  const normalized = rawPath.startsWith("/") ? rawPath.slice(1) : rawPath;
  const prefix = `${bucketFallback}/`;
  const key = url?.path ?? (bucketFallback && normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized);
  const path = canonicalStorageKey(key, organizationId);
  return isStorageBucketId(bucket) && path ? { bucket, path } : null;
};

const ensureConfig = (correlationId: string, traceId: string) => {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
    logStructured("error", "ui_resource_download.missing_config", {
      service: "ui-resource-download",
      correlation_id: correlationId,
      trace_id: traceId,
    });
    return false;
  }
  return true;
};

const asRecord = (value: unknown): JsonRecord | null => {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) return null;
  return value as JsonRecord;
};

const getString = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

Deno.serve((typeof withEdgeResponseContext === "function" ? withEdgeResponseContext : (handler => handler))(async (req: Request) => {
  const correlationId = resolveCorrelationId(req);
  const trace = resolveTraceContext(req, correlationId);
  const cors = resolveCorsPolicy(req, {
    hostedAllowedOrigins: readEnv("API_GATEWAY_CORS_ALLOW_ORIGINS"),
    localAllowedOrigins: readEnv("PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS"),
    allowedMethods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: AUTHENTICATED_BROWSER_CORS_HEADERS,
  });
  const corsHeaders: Record<string, string> = {
    ...cors.headers,
    "x-correlation-id": correlationId,
    ...(trace.traceparent ? { traceparent: trace.traceparent } : {}),
    ...(trace.tracestate ? { tracestate: trace.tracestate } : {}),
  };
  if (cors.isCorsRequest && !cors.allowed) {
    if (cors.reason === "method_not_allowed" && req.method !== "OPTIONS") {
      return withCorsJson(405, { error: "Method not allowed." }, corsHeaders);
    }
    return withCorsJson(403, { error: "Origin not allowed." }, corsHeaders);
  }
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== "GET" && req.method !== "POST") {
    return withCorsJson(405, { error: "Method not allowed." }, corsHeaders);
  }

  if (!ensureConfig(correlationId, trace.trace_id)) {
    return withCorsJson(500, { error: "Missing Supabase configuration." }, corsHeaders);
  }

  const token = extractToken(req, { prefer: "authorization", allowQueryParam: false, allowWebhookHeader: false });
  if (!token) {
    return withCorsJson(401, { error: "Missing authorization token." }, corsHeaders);
  }
  const tokenClaims = decodeJwtPayload(token);
  const actorUserId = typeof tokenClaims?.sub === "string" ? tokenClaims.sub : "";

  let body: JsonRecord = {};
  if (req.method !== "GET") {
    try {
      const parsed = await parseRequestBody(req);
      if (parsed?.json && typeof parsed.json === "object") {
        body = parsed.json as JsonRecord;
      }
    } catch {
      return withCorsJson(
        400,
        { error: "Invalid JSON." },
        corsHeaders,
      );
    }
  }

  const url = new URL(req.url);
  const workflowRunId = getString(url.searchParams.get("workflow_run_id") ?? body.workflow_run_id);
  const resource = getString(url.searchParams.get("resource") ?? body.resource);
  const id = getString(url.searchParams.get("id") ?? body.id);
  const shipmentId = getString(url.searchParams.get("shipment_id") ?? body.shipment_id);
  const outputUrlPaths = Array.isArray(body.output_url_paths)
    ? body.output_url_paths.map((entry) => getString(entry)).filter(Boolean)
    : null;

  const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false },
    db: { schema: "api" },
    global: { headers: {
      Authorization: `Bearer ${token}`,
      "x-correlation-id": correlationId,
      ...(trace.traceparent ? { traceparent: trace.traceparent } : {}),
      ...(trace.tracestate ? { tracestate: trace.tracestate } : {}),
    } },
  });

  const expiresRaw = Number.parseInt(String(body.expires_seconds ?? url.searchParams.get("expires_seconds") ?? ""), 10);
  const expiresSeconds = parsePositiveInt(
    Number.isFinite(expiresRaw) ? expiresRaw : DEFAULT_EXPIRES_SECONDS,
    900,
  );

  const serviceClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
    db: { schema: "api" },
    global: { headers: {
      "x-correlation-id": correlationId,
      ...(trace.traceparent ? { traceparent: trace.traceparent } : {}),
      ...(trace.tracestate ? { tracestate: trace.tracestate } : {}),
    } },
  });

  const emitDownloadAudit = async (
    resourceType: string,
    resourceId: string,
    organizationId: string,
    metadata: JsonRecord = {},
  ) => {
    const normalizedResourceType = resourceType.toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^([^a-z])/, "download_$1");
    if (!organizationId) {
      logStructured("error", "ui_resource_download.audit_failed", {
        service: "ui-resource-download",
        correlation_id: correlationId,
        trace_id: trace.trace_id,
        resource_type: normalizedResourceType,
        reason: "tenant_attribution_unavailable",
      });
      return false;
    }
    // The user RPCs above establish authorization and tenant scope. The audit sink is
    // service-role-only, matching the append-only audit boundary used by other Edge code.
    const { error } = await serviceClient.rpc("audit_sensitive_access_v1", {
      p_action: "security.sensitive_downloaded",
      p_resource_type: normalizedResourceType,
      p_resource_id: resourceId,
      p_organization_id: organizationId,
      p_metadata: {
        ...metadata,
        correlation_id: correlationId,
        ...(actorUserId ? { actor_user_id: actorUserId } : {}),
      },
    });
    if (error) {
      logStructured("error", "ui_resource_download.audit_failed", {
        service: "ui-resource-download",
        correlation_id: correlationId,
        trace_id: trace.trace_id,
        resource_type: normalizedResourceType,
      });
      return false;
    }
    return true;
  };

  const denyWithoutAudit = async (resourceType: string, resourceId: string, organizationId: string) => {
    const recorded = await emitDownloadAudit(resourceType, resourceId, organizationId);
    return recorded ? null : withCorsJson(503, { error: "Download audit is unavailable." }, corsHeaders);
  };

  if (workflowRunId) {
    const { data: status, error: statusError } = await userClient.rpc(
      "ui_get_workflow_run_output_status_v1",
      {
        p_workflow_run_id: workflowRunId,
        p_output_url_paths: outputUrlPaths && outputUrlPaths.length > 0 ? outputUrlPaths : null,
      },
    );
    if (statusError || !status) {
      return withCorsJson(404, {
        error: "Workflow output not available.",
      }, corsHeaders);
    }

    const statusRecord = asRecord(status as WorkflowOutputStatus);
    const readyUrl = getString(statusRecord?.output_url);
    if (readyUrl) {
      const trustedReadyUrl = resolveAllowedWorkflowOutputUrl(readyUrl);
      if (!trustedReadyUrl) {
        return withCorsJson(403, { error: "Workflow output URL is not allowed." }, corsHeaders);
      }
      const auditFailure = await denyWithoutAudit("workflow_output", workflowRunId, getString(statusRecord?.organization_id));
      if (auditFailure) return auditFailure;
      return withCorsJson(200, {
        url: trustedReadyUrl,
        expires_at:
          typeof statusRecord?.status_checked_at === "string"
            ? statusRecord.status_checked_at
            : null,
      }, corsHeaders);
    }

    const rawPath = statusRecord?.output_file_path;
    const readyBucket = getString(statusRecord?.output_bucket) || DEFAULT_BUCKET;
    if (!rawPath) {
      return withCorsJson(409, { error: "Workflow output is not ready." }, corsHeaders);
    }
    const readyFilePath = canonicalStorageKey(rawPath, statusRecord?.organization_id);
    if (!isStorageBucketId(readyBucket) || !readyFilePath) {
      return withCorsJson(500, { error: "Unable to resolve workflow storage path." }, corsHeaders);
    }

    const { data: signedData, error: signedError } = await serviceClient.storage
      .from(readyBucket)
      .createSignedUrls([readyFilePath], expiresSeconds);
    if (signedError) {
      return withCorsJson(502, { error: "Unable to create signed URL." }, corsHeaders);
    }

    const signedRecord = asRecord(signedData?.[0]);
    const signedUrl = getString(
      signedRecord?.signedUrl ?? signedRecord?.signedURL ?? signedRecord?.url,
    );
    if (!signedUrl) {
      return withCorsJson(502, { error: "Signed URL missing." }, corsHeaders);
    }

    const auditFailure = await denyWithoutAudit("workflow_output", workflowRunId, getString(statusRecord?.organization_id));
    if (auditFailure) return auditFailure;

    return withCorsJson(200, {
      url: publicStorageUrl(signedUrl),
      expires_at: signedRecord?.expires_at ?? signedRecord?.expiration ?? null,
    }, corsHeaders);
  }

  if (!resource || !id) {
    return withCorsJson(400, { error: "resource and id are required." }, corsHeaders);
  }

  if (resource === "shipment_pod_asset") {
    if (!shipmentId) {
      return withCorsJson(400, { error: "shipment_id is required for shipment POD asset downloads." }, corsHeaders);
    }

    const { data: podAssetDownload, error: podAssetError } = await userClient.rpc(
      "ui_get_shipment_pod_asset_download_v1",
      {
        p_shipment_id: shipmentId,
        p_artifact_id: id,
      },
    );

    if (podAssetError) {
      return withCorsJson(404, { error: "Shipment POD asset is unavailable." }, corsHeaders);
    }

    const podAssetRecord = asRecord(Array.isArray(podAssetDownload) ? podAssetDownload[0] : podAssetDownload);
    const podAssetBucket = getString(podAssetRecord?.storage_bucket);
    if (!isStorageBucketId(podAssetBucket) || !podAssetRecord?.storage_key) {
      return withCorsJson(404, { error: "Shipment POD asset download path is unavailable." }, corsHeaders);
    }
    const { data: shipment, error: shipmentError } = await userClient.rpc("ui_get_resource_v1", {
      p_resource: "shipments",
      p_id: shipmentId,
    });
    const podAssetPath = canonicalStorageKey(podAssetRecord.storage_key, asRecord(shipment)?.organization_id);
    if (shipmentError || !podAssetPath) {
      return withCorsJson(404, { error: "Shipment POD asset download path is unavailable." }, corsHeaders);
    }

    const { data: signedData, error: signedError } = await serviceClient.storage
      .from(podAssetBucket)
      .createSignedUrls([podAssetPath], expiresSeconds);

    if (signedError) {
      return withCorsJson(502, { error: "Unable to create signed URL." }, corsHeaders);
    }

    const signedRecord = asRecord(signedData?.[0]);
    const signedUrl = getString(
      signedRecord?.signedUrl ?? signedRecord?.signedURL ?? signedRecord?.url,
    );
    if (!signedUrl) {
      return withCorsJson(502, { error: "Signed URL missing." }, corsHeaders);
    }

    // The POD RPC emits its own event at the canonical read boundary.

    return withCorsJson(200, {
      url: publicStorageUrl(signedUrl),
      expires_at: signedRecord?.expires_at ?? signedRecord?.expiration ?? null,
      file_name: getString(podAssetRecord?.file_name) || null,
      mime_type: getString(podAssetRecord?.mime_type) || null,
      asset_kind: getString(podAssetRecord?.asset_kind) || null,
    }, corsHeaders);
  }

  const checkedFile = Object.hasOwn(CHECKED_FILES, resource) ? CHECKED_FILES[resource] : null;
  if (checkedFile) {
    const { data: fileData, error: fileError } = await userClient.rpc(checkedFile.rpc, { [checkedFile.idParam]: id });
    const fileRecord = asRecord(Array.isArray(fileData) ? fileData[0] : fileData);
    const fileBucket = getString(fileRecord?.storage_bucket);
    const filePath = canonicalStorageKey(fileRecord?.storage_key, fileRecord?.organization_id);
    if (fileError || !isStorageBucketId(fileBucket) || !filePath) {
      return withCorsJson(404, { error: checkedFile.unavailable }, corsHeaders);
    }
    const { data: signedData, error: signedError } = await serviceClient.storage
      .from(fileBucket)
      .createSignedUrls([filePath], Math.min(expiresSeconds, checkedFile.maxSeconds));
    const signedUrl = getString(asRecord(signedData?.[0])?.signedUrl);
    if (signedError || !signedUrl) {
      return withCorsJson(502, { error: checkedFile.failed }, corsHeaders);
    }
    const auditFailure = await denyWithoutAudit(resource, id, getString(fileRecord?.organization_id));
    if (auditFailure) return auditFailure;
    return withCorsJson(200, {
      url: publicStorageUrl(signedUrl),
      mime_type: getString(fileRecord?.mime_type) || null,
    }, corsHeaders);
  }

  const { data: registry, error: registryError } = await userClient.rpc("ui_read_registry_v1");
  if (registryError || !registry) {
    return withCorsJson(403, { error: "Unable to load registry." }, corsHeaders);
  }

  const registryRecord = asRecord(registry);
  const resources = Array.isArray(registryRecord?.resources) ? registryRecord?.resources : [];
  const match = resources.find((entry) => asRecord(entry)?.key === resource) as JsonRecord | undefined;
  if (!match) {
    return withCorsJson(404, { error: "Resource not registered." }, corsHeaders);
  }

  const download = asRecord(match.download) as DownloadConfig | null;
  const capability = getString(download?.capability ?? match.capability_read);
  const pathColumn = getString(download?.path_column);

  if (!download || !pathColumn) {
    return withCorsJson(400, { error: "Resource does not define download settings." }, corsHeaders);
  }

  if (capability) {
    const { error: capabilityError } = await userClient.rpc("assert_capability_v1", {
      p_capability_key: capability,
      p_scope_type: null,
      p_scope_id: null,
    });
    if (capabilityError) {
      return withCorsJson(403, { error: "Capability check failed." }, corsHeaders);
    }
  }

  const { data: record, error: recordError } = await userClient.rpc("ui_get_resource_v1", {
    p_resource: resource,
    p_id: id,
  });

  if (recordError) {
    return withCorsJson(404, { error: "Resource unavailable." }, corsHeaders);
  }

  const recordData = asRecord(record);
  const filePath = recordData?.[pathColumn];
  if (typeof filePath !== "string" || !filePath) {
    return withCorsJson(404, { error: "Download path missing." }, corsHeaders);
  }

  const bucket = getString(download?.bucket) || DEFAULT_BUCKET;
  const normalized = normalizeStoragePath(filePath, bucket, recordData?.organization_id);
  if (!normalized) {
    return withCorsJson(500, { error: "Unable to resolve storage path." }, corsHeaders);
  }

  const resourceExpiresRaw = Number.parseInt(String(download?.expires_seconds ?? ""), 10);
  const resourceExpiresSeconds = parsePositiveInt(
    Number.isFinite(resourceExpiresRaw) ? resourceExpiresRaw : expiresSeconds,
    900,
  );

  const { data: signedData, error: signedError } = await serviceClient.storage
    .from(normalized.bucket)
    .createSignedUrls([normalized.path], resourceExpiresSeconds);

  if (signedError) {
    return withCorsJson(502, { error: "Unable to create signed URL." }, corsHeaders);
  }

  const signedRecord = asRecord(signedData?.[0]);
  const urlValue = getString(
    signedRecord?.signedUrl ?? signedRecord?.signedURL ?? signedRecord?.url,
  );

  if (!urlValue) {
    return withCorsJson(502, { error: "Signed URL missing." }, corsHeaders);
  }

  const auditFailure = await denyWithoutAudit(resource, id, getString(recordData?.organization_id));
  if (auditFailure) return auditFailure;

  return withCorsJson(200, {
    url: publicStorageUrl(urlValue),
    expires_at: signedRecord?.expires_at ?? signedRecord?.expiration ?? null,
  }, corsHeaders);
}));
