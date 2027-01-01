import { timingSafeEqual } from "node:crypto";
import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import {
  canonicalStorageKey, isStorageBucketId, normalizeUuid, readEnv, readRequestText, withEdgeResponseContext,
} from "./_shared/mod.mjs";

// Leave room for all three calls per lease, including a failure acknowledgement.
// Never claim work beyond the invocation budget or retry a mutation in place.
const runtimeMs = 30_000;
const callMs = 2_000;
const batchSize = Math.floor((runtimeMs / callMs - 2) / 3);
const timeout = new Error("timeout");

async function bounded<T>(end: number, run: (signal: AbortSignal) => PromiseLike<T>): Promise<T> {
  const deadline = Math.min(end, performance.now() + callMs);
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw timeout;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(timeout);
      controller.abort();
    }, remaining);
  });
  try {
    // Keep the timer through SDK parsing and response body reads. A late result
    // must never resume the surrounding lease loop or authorize a new request.
    const value = await Promise.race([expired, run(controller.signal)]);
    if (performance.now() >= deadline) throw timeout;
    return value;
  } finally {
    clearTimeout(timer);
  }
}

type Lease = {
  id: string;
  organization_id: string;
  bucket_id: string;
  object_name: string;
  attempts: number;
  lease_token: string;
};

function validLease(row: Lease): boolean {
  if (!row || ![row.id, row.organization_id, row.lease_token].every(
    value => typeof value === "string" && normalizeUuid(value) === value,
  )) return false;
  if (!Number.isSafeInteger(row.attempts) || row.attempts < 1 ||
    !isStorageBucketId(row.bucket_id) || row.bucket_id === "external_url" ||
    typeof row.object_name !== "string") return false;

  // Legacy bundles are tenant-prefixed after their namespace. Only the
  // ledger can resolve the request UUID of a legacy driver application.
  const { object_name: name, bucket_id: bucket, organization_id: org } = row;
  if (canonicalStorageKey(name, org, { write: true })) return true;
  const [namespace, id] = name.split("/", 2);
  // Compare UUID identity case-insensitively. Validate the original dashed
  // segment below and preserve the exact case of the Storage key.
  if (!(bucket === "labels" && namespace === "bundles" && id?.toLowerCase() === org) &&
    !(bucket === "fieldops-evidence" && namespace === "driver-applications")) return false;
  return !!canonicalStorageKey(name.slice(namespace.length + 1), id, { write: true });
}

function validBatch(rows: unknown): rows is Lease[] {
  return Array.isArray(rows) && rows.length <= batchSize && rows.every(validLease) &&
    new Set(rows.map(row => row.id)).size === rows.length &&
    new Set(rows.map(row => row.lease_token)).size === rows.length &&
    new Set(rows.map(row => row.bucket_id + "/" + row.object_name)).size === rows.length;
}

function authorized(req: Request): boolean {
  // Signature verification belongs to the supabase_jwt gateway. Its public
  // anon JWT alone never authorizes a drain, even on a direct runtime.
  const token = Deno.env.get("TENANT_STORAGE_ERASURE_TOKEN") ?? "";
  const supplied = req.headers.get("x-tenant-storage-erasure-token") ?? "";
  if (req.headers.has("origin") || !/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/i.test(req.headers.get("authorization") ?? "") ||
    !/^[\w-]{32,128}$/.test(token) || supplied.length !== token.length || !/^[\w-]+$/.test(supplied) ||
    token === readEnv("EDGE_SUPABASE_ANON_KEY", ["SUPABASE_ANON_KEY"]) || token.startsWith("sb_publishable_")) return false;
  const encoder = new TextEncoder();
  return timingSafeEqual(encoder.encode(token), encoder.encode(supplied));
}

// Only a trusted Storage receipt bound to this lease, key and physical version
// can confirm removal of both the payload and any resumable upload metadata.
type VerifyErasure = (row: Readonly<Lease>, headers: Headers) => boolean;
type Verifiers = Partial<Record<"file" | "s3-unversioned", VerifyErasure>>;

async function removeObject(row: Lease, url: string, key: string, signal: AbortSignal, verify: VerifyErasure) {
  // Storage v1.70.3 awaits a single backend delete inside the transaction.
  // Multi-delete can return names despite per-key S3 errors. validLease has
  // already rejected escaping, empty and relative path segments.
  const response = await fetch(`${url}/storage/v1/object/${row.bucket_id}/${row.object_name}`, {
    method: "DELETE", signal, redirect: "error",
    headers: {
      apikey: key,
      "x-tenant-storage-lease": row.lease_token,
      ...(!key.startsWith("sb_secret_") && { authorization: `Bearer ${key}` }),
    },
  });
  if (response.status !== 200 && response.status !== 404) {
    await response.body?.cancel();
    if (response.status === 429) return "rate_limited";
    if (response.status === 401 || response.status === 403) return "forbidden";
    if (response.status === 408 || response.status === 504) return "timeout";
    return "storage_delete_failed";
  }
  const result = await response.json();
  // Missing metadata goes to reconciliation. Neither a 404 nor a bulk
  // receipt proves that the backend removed this object's bytes.
  if (response.status === 404 && result?.code === "NoSuchKey") return "missing_object";
  if (response.status !== 200 || result?.message !== "Successfully deleted" ||
    Object.keys(result).length !== 1) return "storage_delete_failed";
  return verify(row, response.headers) === true ? null : "storage_delete_failed";
}

const refusal = (status: number, code: string) => Response.json({ ok: false, error: { code } }, { status });

export async function handleErasure(req: Request, verifiers: Verifiers) {
  const end = performance.now() + runtimeMs;
  if (req.method !== "POST") return refusal(405, "method_not_allowed");
  if (!authorized(req)) return refusal(401, "authorization_failed");
  // Only a verified deployment can declare these semantics. Versioned
  // buckets can acknowledge a delete marker while retaining prior bytes.
  const backend = Deno.env.get("TENANT_STORAGE_ERASURE_BACKEND");
  if (backend !== "file" && backend !== "s3-unversioned") return refusal(503, "worker_unconfigured");
  const verify = Object.hasOwn(verifiers, backend) && verifiers[backend];
  if (typeof verify !== "function") return refusal(503, "worker_unconfigured");
  const key = readEnv("EDGE_SUPABASE_SERVICE_ROLE_KEY", ["SUPABASE_SERVICE_ROLE_KEY"]);
  const url = readEnv("EDGE_SUPABASE_URL", ["SUPABASE_URL"]).replace(/\/+$/, "");
  const origin = URL.parse(url);
  if (!key || key === req.headers.get("x-tenant-storage-erasure-token") ||
    !origin || origin.origin !== url || !["https:", "http:"].includes(origin.protocol) ||
    (origin.protocol !== "https:" && ["prod", "stg"].includes(readEnv("EDGE_ENVIRONMENT")))) {
    return refusal(503, "worker_unconfigured");
  }
  try {
    const body = await bounded(end, () => readRequestText(req, 64));
    if (new URL(req.url).search || (body && !/^\s*\{\s*\}\s*$/.test(body))) return refusal(400, "invalid_request");
  } catch (error) {
    return error === timeout ? refusal(408, "request_timeout") : refusal(400, "invalid_request");
  }

  const db = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      fetch: async (input, init) => {
        const response = await fetch(input, { ...init, redirect: "error" });
        // PostgREST clients can normalize a 404 with an array body to an empty success.
        if (response.status !== 200) {
          await response.body?.cancel();
          throw new Error("rpc_failed");
        }
        return response;
      },
    },
  });
  const api = db.schema("api");
  const rpc = async (name: string, args: Record<string, unknown>) => {
    const result = await bounded(end, signal => api.rpc(name, args).retry(false).abortSignal(signal));
    if (result.error) throw new Error("rpc_failed");
    return result.data;
  };

  let rows: unknown;
  try {
    rows = await rpc("tenant_storage_claim_deletions_v1", { p_limit: batchSize });
    if (!validBatch(rows)) return refusal(502, "invalid_claim");
  } catch (error) {
    return error === timeout ? refusal(504, "claim_timeout") : refusal(502, "claim_failed");
  }

  const counts = { claimed: rows.length, deleted: 0, skipped: 0, failed: 0, missing: 0, unconfirmed: 0 };
  for (const row of rows) {
    const lease = { p_id: row.id, p_lease_token: row.lease_token };
    try {
      const allowed = await rpc("tenant_storage_authorize_deletion_v1", lease);
      if (allowed === false) {
        counts.skipped++;
        continue;
      }
      if (allowed !== true) throw new Error("invalid_authorization");

      let failure;
      try {
        failure = await bounded(end, signal => removeObject(row, url, key, signal, verify));
      } catch (error) {
        failure = error === timeout ? "timeout" : "storage_delete_failed";
      }
      const recorded = await rpc("tenant_storage_record_deletion_v1", {
        ...lease, p_success: failure === null, p_error: failure,
      });
      if (recorded !== true) throw new Error("unconfirmed_record");
      if (failure === null) counts.deleted++;
      else if (failure === "missing_object") counts.missing++;
      else counts.failed++;
    } catch {
      // Unknown authorization or acknowledgement state. Never repeat a
      // mutation under this token. Only the ledger can issue a fresh lease.
      counts.unconfirmed++;
    }
  }
  const ok = counts.failed + counts.missing + counts.unconfirmed === 0;
  return Response.json({ ...counts, ok, ...(!ok && { error: { code: "erasure_incomplete" } }) },
    { status: ok ? 200 : 502 });
}

// Storage v1.70.3 only acknowledges the payload. Neither file (.json) nor
// S3 (.info) has a companion-aware receipt. Refuse before consuming a lease.
Deno.serve(withEdgeResponseContext((req: Request) => handleErasure(req, {})));
