import {
  createOtlpExporter, formatTraceparent, newTraceContext, resolveObservabilityConfig,
  shouldSample, traceAlertAttributes,
} from "../../../supabase/functions/_shared/observability";

const endpoint = "https://collector.example";
const id = "11111111-1111-4111-8111-111111111111";
const config = resolveObservabilityConfig({
  OTEL_EXPORTER_OTLP_ENDPOINT: endpoint + "/", OTEL_SERVICE_NAME: "edge",
  OTEL_TRACES_SAMPLER_ARG: "0.25", OTEL_EXPORTER_OTLP_HEADERS: "x-tenant=synthetic",
})!;

test("resolves a vendor-neutral OTLP adapter from environment", () => {
  expect(config).toMatchObject({ enabled: true, endpoint, serviceName: "edge", sampleRate: 0.25, headers: { "x-tenant": "synthetic" } });
  expect(resolveObservabilityConfig({})).toMatchObject({ enabled: false, sampleRate: 1, timeoutMs: 3000 });
  expect(resolveObservabilityConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_SDK_DISABLED: "true" })?.enabled).toBe(false);
  for (const url of ["http://collector.example", endpoint + "?key=unsafe", "https://user@collector.example"]) {
    expect(resolveObservabilityConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: url })?.enabled).toBe(false);
  }
});

test("sampling respects remote opt-out, invalid parents and alert identifiers", () => {
  expect(shouldSample("0".repeat(32), 0)).toBe(false);
  expect(shouldSample("f".repeat(32), 1)).toBe(true);
  const parent = newTraceContext(id);
  expect(parent.traceId).toBe(id.replace(/-/g, ""));
  const child = newTraceContext(undefined, formatTraceparent({ ...parent, sampled: false }));
  expect(child).toMatchObject({ traceId: parent.traceId, parentSpanId: parent.spanId, sampled: false });
  expect(newTraceContext(id, "00-" + "a".repeat(32) + "-0000000000000000-01").traceId).toBe(parent.traceId);
  expect(traceAlertAttributes(parent.traceId, id, id)).toEqual({ "trace.id": parent.traceId, "correlation.id": id, "alert.id": id });
});

test("exports OTLP JSON over bounded HTTP without payloads, free text or secrets", async () => {
  const fetchMock = jest.fn().mockResolvedValue({ ok: true });
  const context = newTraceContext(id);
  const record = { durationMs: 12, failed: true, statusCode: 503, tenantId: id, correlationId: id,
    email: "person@example.com", token: "secret", nested: { phone: "+966 50 123 4567" }, alertId: "unsafe" };
  expect(await createOtlpExporter(config, fetchMock)("edge.invocation", context, record)).toBe(true);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["traces", "metrics", "logs"].map(kind => endpoint + "/v1/" + kind));
  const [traces, metrics, logs] = fetchMock.mock.calls.map(([, init]) => {
    expect(init).toMatchObject({ method: "POST", redirect: "error", credentials: "omit", signal: expect.any(AbortSignal) });
    expect(init.body).not.toMatch(/person|secret|unsafe|966 50 123 4567|token|email|phone/);
    return JSON.parse(init.body);
  });
  const span = traces.resourceSpans[0].scopeSpans[0].spans[0];
  expect(span).toMatchObject({ traceId: context.traceId, spanId: context.spanId, status: { code: 2 } });
  expect(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)).toBe(BigInt(12000000));
  expect(span.attributes).toContainEqual({ key: "tenant.id", value: { stringValue: id } });
  const [duration, count] = metrics.resourceMetrics[0].scopeMetrics[0].metrics;
  expect(duration.gauge.dataPoints[0].asDouble).toBe(12);
  expect(count.sum.dataPoints[0].asDouble).toBe(1);
  expect(logs.resourceLogs[0].scopeLogs[0].logRecords[0]).toMatchObject({
    traceId: context.traceId, spanId: context.spanId, body: { stringValue: "edge.invocation.error" },
  });
});

test("no spans at zero sampling and no export at all when disabled", async () => {
  const send = jest.fn().mockRejectedValue(new Error("collector unavailable"));
  const context = newTraceContext(id, undefined, 0);
  const record = { durationMs: 1, failed: false };
  await createOtlpExporter({ ...config, enabled: false }, send)("mobile.rpc", context, record);
  expect(send).not.toHaveBeenCalled();
  expect(await createOtlpExporter(config, send)("mobile.rpc", context, record)).toBe(false);
  expect(send.mock.calls.map(([url]) => url)).toEqual([endpoint + "/v1/metrics", endpoint + "/v1/logs"]);
});
