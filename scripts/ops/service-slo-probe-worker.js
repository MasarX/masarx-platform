"use strict";

const { Pool } = require("pg");
const { isDeepStrictEqual } = require("node:util");
const { pgConnectionOptions } = require("../utils/pg-tls");
const { dev_smoke: smoke } = require("../../config/edge/functions.json");
const spec = require("../../config/ops/service-slos.json");

const positive = n => Number.isSafeInteger(n) && n > 0;

function validate({ schema_version, services, probe_worker: worker }) {
  if (schema_version !== 1 || !positive(worker?.tick_interval_s) || !services?.length)
    throw new Error("Invalid SLO worker configuration");
  const ids = new Set();
  for (const service of services) {
    const { id, surface, health_probe: p, uptime_check_interval_s: step,
      availability_slo_pct: slo, burn_rate_alerts: alerts } = service;
    const validRule = r => positive(r?.short_window_minutes) && positive(r.long_window_minutes) &&
      r.short_window_minutes < r.long_window_minutes && Number.isFinite(r.burn_rate) &&
      r.burn_rate > 0 && !(r.short_window_minutes * 60 % step) && !(r.long_window_minutes * 60 % step);
    if (typeof id !== "string" || !id || ids.has(id) || !positive(step) || step % worker.tick_interval_s ||
        !Number.isFinite(slo) || slo <= 0 || slo >= 100 || !validRule(alerts?.fast_page) ||
        !validRule(alerts?.slow_ticket) || Object.keys(alerts).length !== 2 || !positive(p?.timeout_ms) || p.timeout_ms >= worker.tick_interval_s * 1000)
      throw new Error("Invalid SLO policy for " + id);
    ids.add(id);
    if (p.kind === "postgres" && p.query === "SELECT 1" && p.connection === "session_pooler" && positive(p.port)) continue;
    if (p.kind !== "http" || !worker.origins[surface] || !["GET", "POST"].includes(p.method) ||
        !/^\/(?!\/)[a-z0-9/-]*$/.test(p.path) || !Number.isInteger(p.expected_status) ||
        p.expected_status < 200 || p.expected_status >= 500 ||
        (p.origin && !worker.request_origins[p.origin]) || (p.auth && p.auth !== "public_api_key") ||
        (p.expected_json !== undefined && (!p.expected_json || typeof p.expected_json !== "object" ||
          Array.isArray(p.expected_json) || !Object.keys(p.expected_json).length)))
      throw new Error("Invalid SLO probe for " + id);
  }
}

function origin(value) {
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.href !== url.origin + "/")
    throw new Error("Invalid probe origin");
  return url.origin;
}

async function probe(service, worker, env, database) {
  const { health_probe: p, surface, id: service_id } = service;
  const start = performance.now();
  const sample = { service_id, success: false };
  const signal = AbortSignal.timeout(p.timeout_ms);
  try {
    if (p.kind === "postgres") {
      await database.query({ text: p.query, query_timeout: p.timeout_ms });
    } else {
      sample.failure_code = "probe_config_invalid";
      const url = new URL(p.path, origin(env[worker.origins[surface]]));
      const headers = {};
      if (p.origin) headers.Origin = origin(env[worker.request_origins[p.origin]]?.split(",")[0].trim());
      const marker = p.path.startsWith("/functions/v1/") && smoke[p.path.split("/")[3]];
      if (p.auth) {
        if (!env.SUPABASE_ANON_KEY?.trim()) return sample;
        headers.apikey = env.SUPABASE_ANON_KEY.trim();
        if (marker) headers.authorization = "Bearer " + headers.apikey;
      }
      delete sample.failure_code;
      const response = await fetch(url, { method: p.method, signal, headers, redirect: "error", cache: "no-store" });
      sample.status_code = response.status;
      if (response.headers.has("sb-error-code")) sample.failure_code = "platform_error";
      else if (response.status !== p.expected_status) sample.failure_code = "http_" + response.status;
      if ((p.expected_json || marker) && !sample.failure_code) {
        sample.failure_code = "unexpected_payload";
        const body = await response.json();
        const matches = !marker || marker.field.split(".").reduce((item, key) => item?.[key], body) === marker.value;
        if (matches && Object.entries(p.expected_json ?? {}).every(([key, value]) => isDeepStrictEqual(body?.[key], value)))
          delete sample.failure_code;
      } else {
        await response.body?.cancel();
      }
    }
    sample.success = !sample.failure_code;
  } catch {
    if (signal.aborted) sample.failure_code = "timeout";
    else sample.failure_code ??= "probe_failed";
  } finally {
    sample.latency_ms = Math.round(performance.now() - start);
  }
  return sample;
}

async function runTick(tick, writer, database, env = process.env, config = spec) {
  const due = config.services.filter(s => tick % (s.uptime_check_interval_s * 1000) === 0);
  if (!due.length) return 0;
  const slot = new Date(tick);
  const client = await writer.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    const lock = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended('service_slo_probe_worker', 0)) AS acquired");
    if (!lock.rows[0].acquired) return 0;
    const existing = await client.query(
      "SELECT service_id FROM public.ops_probe_samples WHERE service_id = ANY($1) AND sampled_at = $2",
      [due.map(s => s.id), slot]);
    const seen = new Set(existing.rows.map(row => row.service_id));
    const pending = due.filter(s => !seen.has(s.id));
    if (!pending.length) return 0;
    const samples = await Promise.all(pending.map(s => probe(s, config.probe_worker, env, database)));
    await client.query(`INSERT INTO public.ops_probe_samples
      (service_id, sampled_at, success, status_code, latency_ms, failure_code)
      SELECT service_id, $1, success, status_code, latency_ms, failure_code
      FROM jsonb_to_recordset($2) AS s(service_id text, success boolean, status_code int, latency_ms int, failure_code text)`,
      [slot, JSON.stringify(samples)]);
    await client.query("SELECT public.evaluate_service_slo_burn_rate($1, $2)", [JSON.stringify(pending), slot]);
    await client.query("COMMIT");
    committed = true;
    return samples.length;
  } finally {
    // Discard on errors and early exits to roll back and release the transaction lock.
    client.release(!committed);
  }
}

// Align to UTC slots after every run. Never backfill a delayed tick with invented observations.
function schedule(config, run) {
  const period = config.probe_worker.tick_interval_s * 1000;
  function next() {
    return setTimeout(async () => {
      const slot = Math.floor(Date.now() / period) * period;
      try {
        const sampled = await run(slot);
        console.info(JSON.stringify({ event: "slo_tick", slot, sampled }));
      } catch {
        console.error(JSON.stringify({ event: "slo_tick_failed", slot }));
      } finally {
        next();
      }
    }, period - Date.now() % period);
  }
  next();
}

module.exports = { schedule, runTick, validate, probe };

function start() {
  validate(spec);
  const { DATABASE_URL, SLO_DATABASE_URL = DATABASE_URL } = process.env;
  const db = spec.services.find(s => s.health_probe.kind === "postgres").health_probe;
  const url = URL.parse(DATABASE_URL);
  if (!url || !/^postgres(ql)?:$/.test(url.protocol) || Number(url.searchParams.getAll("port").at(-1) || url.port || 5432) !== db.port ||
      !/^postgres(ql)?:$/.test(URL.parse(SLO_DATABASE_URL)?.protocol))
    throw new Error("Configure DATABASE_URL for the session pooler and SLO_DATABASE_URL for telemetry");
  function pool(dsn) {
    const options = pgConnectionOptions(dsn);
    const pool = new Pool({ ...options, connectionTimeoutMillis: db.timeout_ms, statement_timeout: db.timeout_ms, query_timeout: db.timeout_ms });
    pool.on("error", () => console.error("slo_connection_failed"));
    return pool;
  }
  const writer = pool(SLO_DATABASE_URL);
  const database = pool(DATABASE_URL);
  schedule(spec, slot => runTick(slot, writer, database));
}

if (require.main === module) {
  try {
    start();
  } catch (error) {
    // URL parsers may include credentials in diagnostics.
    console.error(error.message.startsWith("Invalid SLO") ? error.message : "Invalid SLO database configuration");
    process.exitCode = 1;
  }
}
