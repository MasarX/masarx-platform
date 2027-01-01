/** Dependency-free OTLP/HTTP JSON. Edge packaging mirrors this directory verbatim. */
type Environment = Record<string, string | undefined>;
type Attributes = Record<string, string | number | boolean>;
type Context = { traceId: string; spanId: string; parentSpanId?: string; sampled: boolean };
type Operation = "edge.invocation" | "browser.ui.flush" | "server.ui.events" | "mobile.rpc";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRACEPARENT = /^00-(?!0{32}-)([a-f0-9]{32})-(?!0{16}-)([a-f0-9]{16})-([a-f0-9]{2})$/;
const label = (value: string | undefined, fallback: string) =>
  value && /^[a-z][a-z0-9_.-]{0,119}$/i.test(value) ? value : fallback;

function endpointOf(value = "") {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    return url.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function resolveObservabilityConfig(env: Environment) {
  const endpoint = endpointOf(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  const disabled = /^(true|1)$/i.test(env.OTEL_SDK_DISABLED ?? "");
  const headers: Record<string, string> = {};
  for (const entry of (env.OTEL_EXPORTER_OTLP_HEADERS ?? "").split(",")) {
    const key = entry.slice(0, entry.indexOf("=")).trim().toLowerCase();
    const value = entry.slice(entry.indexOf("=") + 1).trim();
    if (!entry.includes("=") || !/^[a-z][a-z0-9-]*$/.test(key) || !value) continue;
    try {
      headers[key] = decodeURIComponent(value);
    } catch {
      return null;
    }
  }
  const rate = Number(env.OTEL_TRACES_SAMPLER_ARG?.trim() || "1");
  const timeout = Number(env.OTEL_EXPORTER_OTLP_TIMEOUT?.trim() || "3000");
  return {
    endpoint, headers, disabled, enabled: !!endpoint && !disabled,
    serviceName: label(env.OTEL_SERVICE_NAME, "masarx"),
    environment: label(env.APP_ENV || env.NODE_ENV, "unknown"),
    sampleRate: Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : 0,
    timeoutMs: Number.isInteger(timeout) && timeout >= 100 && timeout <= 10000 ? timeout : 3000,
  };
}
type Config = NonNullable<ReturnType<typeof resolveObservabilityConfig>>;

export function shouldSample(traceId: string, rate: number) {
  let hash = 2166136261;
  for (const char of traceId) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return (hash >>> 0) / 2 ** 32 < rate;
}

function randomHex(bytes: number) {
  const values = new Uint8Array(bytes);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(values);
  else for (let i = 0; i < bytes; i++) values[i] = Math.floor(Math.random() * 256);
  if (!values.some(Boolean)) values[0] = 1;
  return Array.from(values, v => v.toString(16).padStart(2, "0")).join("");
}

// A transmitted traceparent identifies the sending span itself. Only receivers create a child.
export function transmittedTraceContext(traceparent: unknown, rate = 1): Context | undefined {
  const match = typeof traceparent === "string" && TRACEPARENT.exec(traceparent);
  if (!match) return undefined;
  const traceId = match[1]!;
  return { traceId, spanId: match[2]!, sampled: !!(parseInt(match[3]!, 16) & 1) && shouldSample(traceId, rate) };
}

export function newTraceContext(correlationId?: string, traceparent?: string, rate = 1): Context {
  const parent = transmittedTraceContext(traceparent, rate);
  const uuid = correlationId && UUID.test(correlationId) ? correlationId.replace(/-/g, "").toLowerCase() : "";
  const traceId = parent?.traceId || (uuid && !/^0+$/.test(uuid) ? uuid : randomHex(16));
  const sampled = parent?.sampled ?? shouldSample(traceId, rate);
  return { traceId, spanId: randomHex(8), parentSpanId: parent?.spanId, sampled };
}

export function formatTraceparent(context: Context) {
  return ["00", context.traceId, context.spanId, context.sampled ? "01" : "00"].join("-");
}

export function traceAlertAttributes(traceId: string, correlationId?: string, alertId?: string): Attributes {
  const attributes: Attributes = { "trace.id": traceId };
  if (correlationId && UUID.test(correlationId)) attributes["correlation.id"] = correlationId;
  if (alertId && UUID.test(alertId)) attributes["alert.id"] = alertId;
  return attributes;
}

// Construct attributes from typed, validated fields only. Never serialize event
// context, request URLs, exception messages, headers or arbitrary metadata.
function attributesOf(values: Attributes) {
  return Object.entries(values).map(([key, value]) => ({
    key, value: typeof value === "number" ? { intValue: String(value) }
      : typeof value === "boolean" ? { boolValue: value } : { stringValue: value },
  }));
}

const nanos = (ms: number) => String(Math.round(ms)) + "000000";

export function createOtlpExporter(config: Config, fetchImpl = globalThis.fetch) {
  const resource = { attributes: attributesOf({
    "service.name": config.serviceName, "deployment.environment.name": config.environment,
  }) };
  async function send(signal: string, body: unknown) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    try {
      const response = await fetchImpl(config.endpoint + "/v1/" + signal, {
        method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        headers: { ...config.headers, "content-type": "application/json" },
        body: JSON.stringify(body), signal: controller.signal,
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  return async (name: Operation, context: Context, record: {
    durationMs: number; failed: boolean; statusCode?: number; count?: number;
    correlationId?: string; tenantId?: string | null; alertId?: string;
  }) => {
    if (!config.enabled) return true;
    const { traceId, spanId, parentSpanId } = context;
    const { failed, correlationId, tenantId, alertId } = record;
    const duration = Math.max(0, Math.round(record.durationMs));
    const end = Date.now();
    const timeUnixNano = nanos(end);
    const dimensions: Attributes = { outcome: failed ? "error" : "ok" };
    if (tenantId && UUID.test(tenantId)) dimensions["tenant.id"] = tenantId;
    if (record.statusCode) dimensions["http.response.status_code"] = record.statusCode;
    const attributes = attributesOf({
      ...dimensions, ...traceAlertAttributes(traceId, correlationId, alertId), duration_ms: duration,
    });
    const scope = { name: "masarx.observability" };
    const spans = [{
      traceId, spanId, parentSpanId, name, attributes,
      startTimeUnixNano: nanos(end - duration), endTimeUnixNano: timeUnixNano,
      status: { code: failed ? 2 : 1 },
    }];
    const logRecords = [{
      timeUnixNano, traceId, spanId, attributes, severityNumber: failed ? 17 : 9,
      body: { stringValue: name + (failed ? ".error" : ".ok") },
    }];
    const point = (value: number) => ({ timeUnixNano, asDouble: value, attributes: attributesOf(dimensions) });
    const metrics = [
      { name: name + ".duration", unit: "ms", gauge: { dataPoints: [point(duration)] } },
      { name: name + ".count", sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: [point(record.count ?? 1)] } },
    ];
    const results = await Promise.all([
      context.sampled && send("traces", { resourceSpans: [{ resource, scopeSpans: [{ scope, spans }] }] }),
      send("metrics", { resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics }] }] }),
      send("logs", { resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords }] }] }),
    ]);
    return (context.sampled ? results : results.slice(1)).every(Boolean);
  };
}
