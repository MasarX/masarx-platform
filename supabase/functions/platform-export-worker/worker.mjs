import { timingSafeEqual } from "node:crypto";
import {
  createEdgeResponseContext, decodeJwtPayload, normalizeUuid, readRequestText,
  resolveSupabaseUrl, validateInternalEdgeClaims,
} from "./_shared/mod.mjs";

const BUCKET = "platform-exports";
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_CURSOR_BYTES = 512;
// PostgreSQL JSON text already escapes control characters. Wrapping a page or
// cursor as a JSON string can at most double it, plus the envelope's keys and punctuation.
const MAX_ENVELOPE_OVERHEAD = 2 * MAX_CURSOR_BYTES + 32;
const MAX_PAGES = 1000;
const PAGE_SIZE = 200;
const encoder = new TextEncoder();
const uuid = value => typeof value === "string" && normalizeUuid(value) === value;
const keyFor = id => `${BUCKET}/${id}/export.json`;

function authorized(request, expected) {
  // The gateway verifies the signature. Also pin this operation to the relay's
  // server token, including when running behind a local gateway.
  const token = /^Bearer ([\w.-]+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token || !expected || token.length !== expected.length ||
    !timingSafeEqual(encoder.encode(token), encoder.encode(expected))) return false;
  const claims = decodeJwtPayload(token);
  return claims?.role === "edge_api_caller_role" && validateInternalEdgeClaims(claims, claims.role).ok;
}

function transport(origin, serviceKey, fetchImpl) {
  async function send(path, body, headers, signal, method = "POST") {
    const response = await fetchImpl(origin + path, {
      method, body, redirect: "error",
      headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, ...headers },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("export_request_failed");
    }
    return response;
  }

  return {
    async rpc(name, args, signal, limit = 128 * 1024) {
      const version = name === "read_page" ? "v2" : "v1";
      const response = await send(`/rest/v1/rpc/platform_export_${name}_${version}`, JSON.stringify(args), {
        "content-profile": "api", "content-type": "application/json",
      }, signal);
      return readRequestText(response, limit);
    },
    async upload(id, parts, signal) {
      const response = await send(`/storage/v1/object/${BUCKET}/${keyFor(id)}`,
        new Blob(parts, { type: "application/json" }), {
          "content-type": "application/json", "cache-control": "private, no-store", "x-upsert": "false",
        }, signal);
      await response.body?.cancel();
    },
    async remove(ids, signal) {
      if (!Array.isArray(ids) || ids.length > 100 || new Set(ids).size !== ids.length || !ids.every(uuid)) {
        throw new Error("export_cleanup_invalid");
      }
      // Only single-object DELETE waits for backend deletion in the same
      // transaction as the receipt. Bound parallelism and join every request.
      for (let i = 0; i < ids.length; i += 4) {
        signal.throwIfAborted();
        const results = await Promise.allSettled(ids.slice(i, i + 4).map(async id => {
          const response = await send(`/storage/v1/object/${BUCKET}/${keyFor(id)}`, undefined, {}, signal, "DELETE");
          const receipt = JSON.parse(await readRequestText(response, 1024));
          if (response.status !== 200 || receipt?.message !== "Successfully deleted") {
            throw new Error("export_cleanup_unconfirmed");
          }
        }));
        if (results.some(result => result.status === "rejected")) throw new Error("export_cleanup_failed");
      }
    },
  };
}

function selection(items, max, valid) {
  return Array.isArray(items) && items.length > 0 && items.length <= max &&
    new Set(items).size === items.length && items.every(valid);
}

// The shared slice emits UTC timestamptz values with zero to six fractional
// digits. Pad fractions before comparing, including across whole seconds.
function scanTime(value) {
  const match = typeof value === "string" &&
    /^(\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,6}))?\+00:00$/.exec(value);
  if (!match) throw new Error("export_scan_time_invalid");
  const [, second, month, day, fraction = ""] = match;
  const year = Number(second.slice(0, 4));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  if (!year || Number(day) > [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][Number(month) - 1]) {
    throw new Error("export_scan_time_invalid");
  }
  return second + fraction.padEnd(6, "0");
}

function keyParts(row, tenant, dataset) {
  if (!uuid(row?.id)) throw new Error("export_row_invalid");
  if (dataset === "addresses" || dataset === "shipments") {
    if (!uuid(row.client_id)) throw new Error("export_client_invalid");
    return [row.id, row.client_id];
  }
  if (dataset === "scan_events") {
    if (row.organization_id !== tenant) throw new Error("export_scan_scope_invalid");
    return [row.id, tenant, scanTime(row.captured_at)];
  }
  return [row.id];
}

function cursorParts(text, tenant, dataset) {
  if (typeof text !== "string" || encoder.encode(text).length > MAX_CURSOR_BYTES) throw new Error("export_cursor_invalid");
  const key = uuid(text) ? { id: text } : JSON.parse(text);
  const parts = keyParts(key, tenant, dataset);
  if (Object.keys(key).length !== parts.length || (parts.length === 1 && key.id !== text)) {
    throw new Error("export_cursor_invalid");
  }
  return parts;
}

function validatePage(envelope, tenant, dataset, after) {
  if (typeof envelope?.page !== "string" || Object.keys(envelope).length !== 2) throw new Error("export_page_invalid");
  const page = JSON.parse(envelope.page);
  if (page?.tenant_id !== tenant || page.dataset !== dataset || Object.keys(page).length !== 3 ||
    !Array.isArray(page.rows) || page.rows.length > PAGE_SIZE) throw new Error("export_page_invalid");
  let last = after === null ? null : cursorParts(after, tenant, dataset);
  for (const row of page.rows) {
    const parts = keyParts(row, tenant, dataset);
    // Sender tenancy is established by the SQL join through clients.
    const scope = dataset === "organization" ? row.id : row.organization_id;
    if ("row_cursor" in row || (scope !== tenant && !(dataset === "senders" && scope === undefined && uuid(row.client_id)))) {
      throw new Error("export_row_invalid");
    }
    if (last) {
      const changed = parts.findIndex((part, index) => part !== last[index]);
      if (changed < 0 || parts[changed] < last[changed]) throw new Error("export_order_invalid");
    }
    last = parts;
  }
  if (page.rows.length === PAGE_SIZE) {
    const next = cursorParts(envelope.next, tenant, dataset);
    if (next.some((part, index) => part !== last[index])) throw new Error("export_cursor_invalid");
  } else if (envelope.next !== null) throw new Error("export_cursor_invalid");
  return page.rows.length;
}

async function collect(job, api, signal) {
  if (!selection(job.tenant_ids, 50, uuid) ||
    !selection(job.datasets, 12, name => typeof name === "string" && /^[a-z_]+$/.test(name))) {
    throw new Error("export_selection_invalid");
  }

  // Keep the validated page bytes intact, including PostgreSQL numeric precision.
  const parts = ['{"pages":['];
  let remaining = MAX_BYTES - parts[0].length - 2;
  let pages = 0;
  let count = 0;
  for (const tenant of job.tenant_ids) {
    for (const dataset of job.datasets) {
      let after = null;
      do {
        signal.throwIfAborted();
        if (++pages > MAX_PAGES) throw new Error("export_page_limit");
        if (pages > 1) {
          parts.push(",");
          remaining--;
        }
        const text = await api.rpc("read_page", {
          p_job_id: job.id, p_organization_id: tenant, p_dataset: dataset, p_after: after, p_limit: PAGE_SIZE,
        }, signal, remaining * 2 + MAX_ENVELOPE_OVERHEAD);
        const envelope = JSON.parse(text);
        count += validatePage(envelope, tenant, dataset, after);
        const bytes = encoder.encode(envelope.page);
        remaining -= bytes.length;
        if (remaining < 0) throw new Error("export_size_limit");
        parts.push(bytes);
        after = envelope.next;
      } while (after);
    }
  }
  parts.push("]}");
  return { parts, count };
}

async function publish(job, api, signal) {
  let stage = "read";
  try {
    const { parts, count } = await collect(job, api, signal);
    stage = "authorization";
    if (JSON.parse(await api.rpc("reserve", { p_job_id: job.id }, signal)) !== true) {
      throw new Error("export_scope_unavailable");
    }
    stage = "upload";
    await api.upload(job.id, parts, signal);
    signal.throwIfAborted();
    stage = "complete";
    const completed = JSON.parse(await api.rpc("publish", { p_args: {
      job_id: job.id, artifact_bucket: BUCKET, artifact_key: keyFor(job.id),
      artifact_expires_at: new Date(Date.now() + 3_600_000).toISOString(), row_count: count,
    } }, signal));
    if (completed?.status !== "ready" || completed.id !== job.id) throw new Error("export_not_ready");
  } catch {
    // Never delete directly on failure. Only a later sweep with positive
    // hold and object-identity evidence can reconcile a private upload.
    await api.rpc("fail", { p_args: {
      job_id: job.id, error_code: signal.aborted ? "worker_timeout" : `export_${stage}_failed`,
    } }, AbortSignal.timeout(5_000));
    throw new Error("export_failed");
  }
}

export function createExportWorker({ supabaseUrl, serviceKey, callerJwt, fetchImpl = fetch }) {
  const api = transport(resolveSupabaseUrl(supabaseUrl), serviceKey, fetchImpl);
  return async request => {
    const edge = createEdgeResponseContext(request);
    if (request.method !== "POST") return edge.error(405, "method_not_allowed");
    if (!authorized(request, callerJwt)) return edge.error(403, "authorization_failed");
    if (!serviceKey || !supabaseUrl) return edge.error(503, "export_unconfigured");
    const signal = AbortSignal.timeout(55_000);
    try {
      const { job, cleanup = [], bucket_blocked = false } = JSON.parse(await api.rpc("dispatch", {}, signal));
      // Without a confirmed claim, do not enter the publication failure path
      // or accept a contradictory request to delete an in-flight upload.
      if (!Array.isArray(cleanup) || typeof bucket_blocked !== "boolean" ||
        (job != null && (bucket_blocked || !uuid(job.id) || job.status !== "processing" || cleanup.length))) {
        return edge.error(502, "export_dispatch_failed");
      }
      if (job) await publish(job, api, signal);
      else await api.remove(cleanup, signal);
      if (bucket_blocked) return edge.error(503, "private_export_bucket_required");
      return edge.empty(204);
    } catch {
      return edge.error(502, "export_dispatch_failed");
    }
  };
}
