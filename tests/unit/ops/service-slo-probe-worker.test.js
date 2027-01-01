const { schedule, runTick, validate, probe } = require("../../../scripts/ops/service-slo-probe-worker");
const config = require("../../../config/ops/service-slos.json");
const { healthResponse } = require("../../../supabase/functions/_shared/healthz");
const worker = config.probe_worker;
const service = id => config.services.find(s => s.id === id);
const origin = "https://example.test";
const env = { INGRESS_ORIGIN: origin, SUPABASE_URL: origin, SUPABASE_ANON_KEY: "fixture" };

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test("rejects duplicate ids, bad intervals, unsafe targets and invalid windows", () => {
  expect(() => validate(config)).not.toThrow();
  const row = service("api-ingress");
  for (const patch of [
    { id: "portal" }, { uptime_check_interval_s: 45 },
    { health_probe: { ...row.health_probe, path: "//other" } },
    { burn_rate_alerts: { ...row.burn_rate_alerts, fast_page: {} } },
  ]) {
    expect(() => validate({ ...config, services: [service("portal"), { ...row, ...patch }] })).toThrow(/Invalid SLO/);
  }
});

test.each([
  [{ ok: true, extra: 1 }, true], [{ ok: false }, false], [{ ok: "true" }, false], [{}, false],
])("checks the configured JSON subset on HTTP 200 (%j)", async (payload, success) => {
  jest.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(payload));
  const sample = await probe(service("api-ingress"), worker, env);
  expect(sample).toMatchObject({ success, status_code: 200 });
  if (!success) expect(sample.failure_code).toBe("unexpected_payload");
});

test("checks the version on deep health probes", async () => {
  jest.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: true }));
  expect(await probe(service("portal"), worker, { PORTAL_ORIGIN: origin })).toMatchObject({
    success: false, failure_code: "unexpected_payload",
  });
});

test("uses the runtime anon JWT for protected Edge smoke and rejects gateway errors", async () => {
  const fetch = jest.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 403, headers: { "sb-error-code": "denied" } }))
    .mockResolvedValueOnce(Response.json({ error: {} }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ error: { code: "authorization_failed" } }, { status: 403 }));
  const call = () => probe(service("edge-api-caller"), worker, env);
  expect(await call()).toMatchObject({ success: false, failure_code: "platform_error" });
  expect(await call()).toMatchObject({ success: false, failure_code: "unexpected_payload" });
  expect(await call()).toMatchObject({ success: true, status_code: 403 });
  expect(fetch.mock.calls[0][1]).toMatchObject({
    method: "POST", redirect: "error", headers: { authorization: "Bearer fixture" },
  });
});

test("does not send credentials to invalid origins or include diagnostics in observations", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("sensitive"));
  const auth = service("supabase-auth");
  const invalid = await probe(auth, worker, { ...env, SUPABASE_URL: origin + "/path" });
  expect(invalid.failure_code).toBe("probe_config_invalid");
  expect(fetch).not.toHaveBeenCalled();
  const failed = await probe(auth, worker, env);
  expect(failed).toEqual({ service_id: auth.id, success: false, latency_ms: expect.any(Number), failure_code: "probe_failed" });
});

function writer(acquired = true, seen = []) {
  const client = {
    query: jest.fn(async sql => {
      if (sql.includes("pg_try_advisory")) return { rows: [{ acquired }] };
      if (sql.startsWith("SELECT service_id")) return { rows: seen.map(service_id => ({ service_id })) };
    }),
    release: jest.fn(),
  };
  return { client, connect: async () => client };
}

test("runs the real tick on 30s boundaries and probes 60s services only once per minute", async () => {
  jest.useFakeTimers({ now: 29000 });
  jest.spyOn(console, "info").mockImplementation(() => {});
  const fetch = jest.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ok: true }));
  const database = { query: jest.fn() };
  const pool = writer();
  const spec = { ...config, services: ["api-ingress", "supabase-db", "edge-api-caller"].map(service) };
  schedule(spec, slot => runTick(slot, pool, database, env, spec));
  await jest.advanceTimersByTimeAsync(999);
  expect(fetch).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(30001);
  expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual(["/healthz", "/healthz", "/functions/v1/api-caller"]);
  expect(database.query).toHaveBeenCalledTimes(2);
  expect(database.query).toHaveBeenCalledWith({ text: "SELECT 1", query_timeout: 5000 });
  const calls = pool.client.query.mock.calls;
  expect(calls.filter(([sql]) => sql.startsWith("INSERT")).map(([, [slot, rows]]) =>
    [slot.getTime(), JSON.parse(rows).map(row => row.service_id)])).toEqual([
    [30000, ["api-ingress", "supabase-db"]], [60000, ["api-ingress", "supabase-db", "edge-api-caller"]],
  ]);
  expect(calls.filter(([sql]) => sql.includes("evaluate_service_slo_burn_rate")).map(([, [rows, slot]]) =>
    [slot.getTime(), JSON.parse(rows).length])).toEqual([[30000, 2], [60000, 3]]);
  expect(calls.filter(([sql]) => sql === "COMMIT")).toHaveLength(2);
  expect(JSON.stringify(calls)).not.toContain(env.SUPABASE_ANON_KEY);
});

test.each([true, false])("skips existing slots and overlapping workers (lock acquired %s)", async acquired => {
  const pool = writer(acquired, ["api-ingress"]);
  const fetch = jest.spyOn(globalThis, "fetch");
  expect(await runTick(30000, pool, null, env, { ...config, services: [service("api-ingress")] })).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
  expect(pool.client.release).toHaveBeenCalledWith(true);
});

test("liveness avoids all dependencies and rejects unsupported methods", async () => {
  const fetch = jest.spyOn(globalThis, "fetch");
  const url = origin + "/healthz?mode=liveness";
  const live = await healthResponse("edge", new Request(url), {});
  expect(await live.json()).toEqual({ contract: "healthz.v1", ok: true, mode: "liveness", service: "edge" });
  expect((await healthResponse("edge", new Request(url, { method: "POST" }), {})).status).toBe(405);
  expect(fetch).not.toHaveBeenCalled();
});

test("readiness checks configured dependencies, redacts failures and isolates the public key", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockImplementation(async url => {
    if (url.pathname === "/queue") throw new Error("sensitive");
    if (url.pathname === "/cron") return new Response("sensitive", { status: 503 });
    if (url.pathname === "/functions/v1/api-gateway") return Response.json({ error: {} }, { status: 401 });
    return Response.json({});
  });
  const response = await healthResponse("edge", new Request(origin), {
    origin, key: "fixture", queues: origin + "/queue", cron: origin + "/cron",
  });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    contract: "healthz.v1", mode: "readiness", service: "edge", ok: false,
    checks: { auth: { ok: true }, db: { ok: true }, edge: { ok: false, code: "unexpected_payload" },
      queues: { ok: false, code: "unreachable" }, cron: { ok: false, code: "http_503" } },
  });
  expect(fetch.mock.calls.filter(([, options]) => options.headers.apikey).map(([url]) => url.pathname))
    .toEqual(["/auth/v1/health", "/rest/v1/"]);
});
