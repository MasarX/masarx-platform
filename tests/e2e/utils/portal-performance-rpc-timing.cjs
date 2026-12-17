const { subscribe } = require("node:diagnostics_channel");
const { appendFileSync } = require("node:fs");

function portalRpcTimingFile() {
  const report = process.env.PLAYWRIGHT_JSON_OUTPUT_NAME;
  return process.env.NIGHTLY_LOCAL_E2E === "1" && report
    ? `${report}.portal-rpcs.ndjson`
    : undefined;
}

module.exports = { portalRpcTimingFile };

// Only the disposable Portal web server preloads this module with the output path.
const output = process.env.E2E_PORTAL_RPC_TIMING_FILE;
if (output) {
  const pending = new WeakMap();
  subscribe("undici:request:create", ({ request }) => {
    const rpc = /^\/rest\/v1\/rpc\/([a-z][a-z0-9_]{0,79})(?:\?|$)/.exec(request.path)?.[1];
    const auth = request.path.split("?", 1)[0] === "/auth/v1/user";
    if (rpc || auth) {
      pending.set(request, { name: rpc ?? "auth_user", startedAt: Date.now(), start: performance.now() });
    }
  });

  function record({ request }, completed) {
    const timing = pending.get(request);
    if (!timing) return;
    pending.delete(request);
    const { name, startedAt, start } = timing;
    try {
      // The artifact records operation names and timings only.
      appendFileSync(output, JSON.stringify({
        name, startedAt, durationMs: Math.round(performance.now() - start), completed,
      }) + "\n");
    } catch {
      // Report-only telemetry must not affect the request.
    }
  }

  subscribe("undici:request:trailers", (event) => record(event, true));
  subscribe("undici:request:error", (event) => record(event, false));
}
