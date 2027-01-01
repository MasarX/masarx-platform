type Dependencies = { origin?: string; key?: string; queues?: string; cron?: string };

function endpoint(raw?: string) {
  try {
    const url = new URL(raw ?? "");
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

async function probe(url: URL | null, label: string, key?: string) {
  if (!url) return { ok: false, code: label + "_config_missing" };
  const signal = AbortSignal.timeout(1500);
  try {
    const response = await fetch(url, {
      headers: key ? { apikey: key } : {},
      signal, redirect: "error", cache: "no-store",
    });
    if (label === "edge" && response.status === 401 && !response.headers.has("sb-error-code")) {
      const body = await response.json();
      return body?.error?.code === "http_401" ? { ok: true } : { ok: false, code: "unexpected_payload" };
    }
    await response.body?.cancel();
    return label !== "edge" && response.ok
      ? { ok: true } : { ok: false, code: "http_" + response.status };
  } catch {
    return { ok: false, code: signal.aborted ? "timeout" : "unreachable" };
  }
}

export async function healthResponse(
  service: string, request: Request, env: Dependencies,
) {
  const base = { contract: "healthz.v1", service };
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  const send = (ok: boolean, details: object) =>
    new Response(request.method === "HEAD" ? null : JSON.stringify({ ...base, ok, ...details }), {
      status: ok ? 200 : 503, headers,
    });
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) return new Response(null, { status: 405 });
  if (request.method === "OPTIONS" || new URL(request.url).searchParams.get("mode") === "liveness")
    return send(true, { mode: "liveness" });
  const origin = endpoint(env.origin);
  const key = env.key?.trim();
  const optional = (value: string | undefined, label: string) =>
    value === undefined ? { ok: true, skipped: true } : probe(endpoint(value), label);
  const [auth, db, edge, queues, cron] = await Promise.all([
    probe(origin && key ? new URL("/auth/v1/health", origin) : null, "auth", key),
    probe(origin && key ? new URL("/rest/v1/", origin) : null, "db", key),
    probe(origin && new URL("/functions/v1/api-gateway", origin), "edge"),
    optional(env.queues, "queue"),
    optional(env.cron, "cron"),
  ]);
  const checks = { auth, db, edge, queues, cron };
  return send(Object.values(checks).every(check => check.ok), { mode: "readiness", checks });
}
