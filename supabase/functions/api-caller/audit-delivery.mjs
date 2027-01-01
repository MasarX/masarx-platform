import { AUDIT_SWEEP_HEADER } from "../_shared/inline-outbound-wake.mjs";
import { logStructured, resolveCorrelationId, resolveTraceContext } from "../_shared/mod.mjs";
import { canonicalizeHttpsUrl, executeBoundedEgress } from "./egress.mjs";
import { MAX_BATCH_SIZE } from "./invocation.mjs";
import { GuardedProxyConfigurationError } from "./proxy.mjs";

const blocked = { p_code: null, p_failure: "audit_dispatch_blocked" };
const retry = { p_code: null, p_failure: "audit_transport_failed" };
const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const keyPattern = new RegExp(`^${uuid}:${uuid}$`);

async function rpc(client, name, args, signal = AbortSignal.timeout(5000)) {
  const { data, error } = await client.rpc(name, args).abortSignal(signal);
  if (error) throw new Error("audit_rpc_failed");
  return data;
}

function dispatchPolicy(spec, { resolveEgressPolicy, enforceEgressPolicy }) {
  const url = canonicalizeHttpsUrl(spec.url);
  const raw = spec.policy;
  // Audit contains sensitive fields. Require explicit header and host approval
  // even when the general policy would default to unrestricted hosts.
  if (url.href !== spec.url || /[?#]/.test(spec.url) || url.port ||
      !Number.isInteger(spec.timeout_ms) || spec.timeout_ms < 100 || spec.timeout_ms > 60000 ||
      typeof spec.body !== "string" || !spec.body ||
      !/^sha256=[0-9a-f]{64}$/.test(spec.signature) || !keyPattern.test(spec.idempotency_key) ||
      raw?.transport_mode !== "guarded_proxy" || raw.enforce_https_only !== true ||
      raw.block_private_networks !== true ||
      !["domain_allowlist", "domain_denylist", "header_allowlist", "allowed_methods"].every(
        (key) => Array.isArray(raw[key]) && raw[key].every((item) => typeof item === "string" && item.trim()),
      ) ||
      !raw.domain_allowlist.some((host) => host.toLowerCase() === url.hostname) ||
      !Number.isInteger(raw.max_payload_bytes) || raw.max_payload_bytes < 1 ||
      !Number.isInteger(raw.max_timeout_seconds) || raw.max_timeout_seconds < 1) {
    throw new Error("audit_policy_invalid");
  }
  const policy = resolveEgressPolicy({ enforce: true, policy: raw });
  const headers = {
    "content-type": "application/json",
    "idempotency-key": spec.idempotency_key,
    "x-masarx-signature": spec.signature,
  };
  enforceEgressPolicy({ url: spec.url, headers }, "POST", spec.timeout_ms / 1000,
    new TextEncoder().encode(spec.body).byteLength, policy);
  return { headers, policy: { ...policy, followRedirects: false } };
}

async function dispatch(job, lease, worker) {
  const { spec, fence } = job;
  if (!spec || !/^[a-f0-9]{64}$/.test(fence)) return blocked;
  let configuration;
  try {
    configuration = dispatchPolicy(spec, worker);
  } catch {
    return blocked;
  }

  let refused = false;
  const started = performance.now();
  try {
    const response = await executeBoundedEgress({
      ...configuration,
      method: "POST",
      url: spec.url,
      body: spec.body,
      timeoutMs: spec.timeout_ms,
      resolveDns: worker.resolveDns,
      guardedFetch: async (url, init) => {
        // Recheck after DNS, using the same deadline as the network operation.
        const live = await rpc(worker.client, "confirm_audit_delivery_v1",
          { ...lease, p_fence: fence }, init.signal);
        if (live !== true) {
          refused = true;
          throw new Error("audit_fence_rejected");
        }
        init.signal.throwIfAborted();
        if (performance.now() - started >= spec.timeout_ms) throw new Error("audit_deadline");
        const answer = await worker.guardedFetch(url, init);
        // The receipt is the HTTP status alone. Never read or forward a provider body.
        await answer.body?.cancel();
        return new Response(null, { status: answer.status });
      },
    });
    return { p_code: response.status, p_failure: null };
  } catch (error) {
    return refused || error instanceof GuardedProxyConfigurationError ? blocked : retry;
  }
}

// Runs only inside an authorized batch. A broken audit lane must not prevent the
// regular job drain or return any part of the audit request to the wake caller.
export async function drainAuditDeliveries(worker) {
  if (worker.request.headers.get(AUDIT_SWEEP_HEADER) !== "1") return;
  const requestId = resolveCorrelationId(worker.request);
  const { trace_id, span_id } = resolveTraceContext(worker.request, requestId);
  const context = { service: "api-caller", request_id: requestId, trace_id, span_id };
  const limit = Math.min(worker.batch, MAX_BATCH_SIZE);
  const started = performance.now();
  let stage = "prepare";
  try {
    const unsigned = await rpc(worker.client, "prepare_audit_deliveries_v1", { p_limit: limit });
    if (!Number.isInteger(unsigned) || unsigned < 0 || unsigned > limit) throw new Error("audit_prepare_invalid");
    if (unsigned > 0) logStructured("warn", "audit.signing_unavailable", { ...context, count: unsigned });
    for (let index = 0; index < limit && performance.now() - started < 30000; index++) {
      stage = "claim";
      const job = await rpc(worker.client, "claim_signed_audit_delivery_v1", {});
      if (!job) return;
      const lease = { p_id: job.id, p_token: job.lease_token };
      stage = "dispatch";
      const outcome = await dispatch(job, lease, worker);
      stage = "finish";
      const result = await rpc(worker.client, "finish_audit_delivery_v1", { ...lease, ...outcome });
      if (!["succeeded", "pending", "dead"].includes(result)) throw new Error("audit_result_invalid");
      logStructured(result === "succeeded" ? "info" : "warn", "audit.delivery_finished", {
        ...context, outbox_id: job.id, result, code: outcome.p_failure, status: outcome.p_code,
      });
    }
  } catch {
    logStructured("error", "audit.worker_failed", { ...context, stage });
  }
}
