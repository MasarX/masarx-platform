import { logStructured } from "./mod.mjs";

export const AUDIT_SWEEP_HEADER = "x-masarx-audit-sweep";

export function hasReservedInlineOutboundWake(response) {
  return response?.headers.get("x-masarx-inline-outbound-wake") === "1";
}

// Call only after the producer RPC returns. Admission consumes the committed
// reservation and the leased worker reads the job details from the database.
export async function signalInlineOutboundWake(supabaseUrl, service, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(`${supabaseUrl.replace(/\/+$/, "")}/functions/v1/outbound-wake?inline=1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    if (response.status === 202) return;
  } catch {
    // The scheduled wake can still claim the committed handoff.
  }
  logStructured("warn", "edge.inline_wake.signal_failed", { service });
}

/**
 * Watch the trusted Data API response before the SDK discards its headers.
 * @param {string} supabaseUrl
 * @param {string} service
 * @param {typeof fetch} [fetchImpl]
 * @returns {typeof fetch}
 */
export function createInlineWakeRpcFetch(supabaseUrl, service, fetchImpl = fetch) {
  const rpcBase = `${supabaseUrl.replace(/\/+$/, "")}/rest/v1/rpc/`;
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    if (response.ok && !response.redirected && response.url.startsWith(rpcBase)
      && hasReservedInlineOutboundWake(response)) {
      const task = signalInlineOutboundWake(supabaseUrl, service, fetchImpl);
      const runtime = globalThis.EdgeRuntime;
      if (runtime?.waitUntil) runtime.waitUntil(task);
      else await task;
    }
    return response;
  };
}
