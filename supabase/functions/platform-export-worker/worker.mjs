import { timingSafeEqual } from "node:crypto";
import {
  createEdgeResponseContext, decodeJwtPayload, normalizeUuid, readRequestText,
  resolveSupabaseUrl, validateInternalEdgeClaims,
} from "./_shared/mod.mjs";

const BUCKET = "platform-exports";
const MAX_BYTES = 8 * 1024 * 1024;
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
      const response = await send(`/rest/v1/rpc/platform_export_${name}_v1`, JSON.stringify(args), {
        "content-profile": "api", "content-type": "application/json",
      }, signal);
      return readRequestText(response, limit);
    },
    async upload(id, parts, signal) {
      const form = new FormData();
      form.append("cacheControl", "0");
      form.append("", new Blob(parts, { type: "application/json" }), "export.json");
      const response = await send(`/storage/v1/object/${BUCKET}/${keyFor(id)}`, form, { "x-upsert": "false" }, signal);
      await response.body?.cancel();
    },
    async remove(ids) {
      if (!Array.isArray(ids) || ids.length > 100 || !ids.every(uuid)) throw new Error("export_cleanup_invalid");
      if (!ids.length) return;
      const response = await send(`/storage/v1/object/${BUCKET}`, JSON.stringify({ prefixes: ids.map(keyFor) }),
        { "content-type": "application/json" }, AbortSignal.timeout(5_000), "DELETE");
      await response.body?.cancel();
    },
  };
}

function selection(items, max, valid) {
  return Array.isArray(items) && items.length > 0 && items.length <= max &&
    new Set(items).size === items.length && items.every(valid);
}

function validatePage(page, tenant, dataset, after) {
  if (page?.tenant_id !== tenant || page.dataset !== dataset || Object.keys(page).length !== 4 ||
    !Array.isArray(page.rows) || page.rows.length > PAGE_SIZE) throw new Error("export_page_invalid");
  let last = after;
  for (const row of page.rows) {
    // Sender tenancy is established by the SQL join through clients.
    const scope = dataset === "organization" ? row?.id : row?.organization_id;
    if (!uuid(row?.id) || (last && row.id <= last) ||
      (scope !== tenant && !(dataset === "senders" && scope === undefined && uuid(row.client_id)))) {
      throw new Error("export_row_invalid");
    }
    last = row.id;
  }
  if (page.next !== (page.rows.length === PAGE_SIZE ? last : null)) throw new Error("export_cursor_invalid");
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
        }, signal, remaining);
        const page = JSON.parse(text);
        validatePage(page, tenant, dataset, after);
        const bytes = encoder.encode(text);
        remaining -= bytes.length;
        if (remaining < 0) throw new Error("export_size_limit");
        parts.push(bytes);
        count += page.rows.length;
        after = page.next;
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
    if (JSON.parse(await api.rpc("can_upload", { p_job_id: job.id }, signal)) !== true) {
      throw new Error("export_scope_unavailable");
    }
    stage = "upload";
    await api.upload(job.id, parts, signal);
    stage = "complete";
    const completed = JSON.parse(await api.rpc("complete", { p_args: {
      job_id: job.id, artifact_bucket: BUCKET, artifact_key: keyFor(job.id),
      artifact_expires_at: new Date(Date.now() + 3_600_000).toISOString(), row_count: count,
    } }, signal));
    if (completed?.status !== "ready" || completed.id !== job.id) throw new Error("export_not_ready");
  } catch {
    // On an ambiguous completion never remove a committed artifact. Only a
    // confirmed failure owns immediate cleanup. Cancellation and lost replies
    // are reconciled by the next sweep against terminal database state.
    const result = JSON.parse(await api.rpc("fail", { p_args: {
      job_id: job.id, error_code: signal.aborted ? "worker_timeout" : `export_${stage}_failed`,
    } }, AbortSignal.timeout(5_000)));
    if ((stage === "upload" || stage === "complete") && result?.id === job.id && result.status === "failed") {
      await api.remove([job.id]);
    }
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
      const { job, cleanup = [] } = JSON.parse(await api.rpc("dispatch", {}, signal));
      // Without a confirmed claim, do not enter the publication failure path
      // or accept a contradictory request to delete an in-flight upload.
      if (job != null && (!uuid(job.id) || job.status !== "processing" || cleanup.includes(job.id))) {
        return edge.error(502, "export_dispatch_failed");
      }
      const results = await Promise.allSettled([api.remove(cleanup), job && publish(job, api, signal)]);
      if (results.some(result => result.status === "rejected")) return edge.error(502, "export_sweep_failed");
      return edge.empty(204);
    } catch {
      return edge.error(502, "export_dispatch_failed");
    }
  };
}
