// Unit coverage for the mobile-v2 trace-context helper. Closes the audit's
// MINOR follow-up by pinning the contract for newMobileV2Uuid /
// uuidToTraceId / newSpanId / newMobileV2TraceContext / emitMobileV2TraceEvent
// so callRpc's correlation-id emission stays predictable across RN targets.

import { createMobileClient } from "../../../packages/auth/src/mobile";
import {
  emitMobileV2TraceEvent,
  newMobileV2TraceContext,
  newMobileV2Uuid,
  newSpanId,
  uuidToTraceId,
} from "../../../apps/fieldops/src/mobile-v2-trace-context";

const UUID_CANONICAL_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const TRACEPARENT_RE = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;

describe("newMobileV2Uuid", () => {
  test("produces a canonical RFC 4122 v4 UUID", () => {
    const out = newMobileV2Uuid();
    expect(UUID_CANONICAL_RE.test(out)).toBe(true);
    // v4 byte 6 high nibble must be 4, byte 8 high nibble must be 8/9/a/b
    expect(out[14]).toBe("4");
    expect(["8", "9", "a", "b"]).toContain(out[19]?.toLowerCase());
  });

  test("returns a fresh UUID on each call", () => {
    const a = newMobileV2Uuid();
    const b = newMobileV2Uuid();
    expect(a).not.toBe(b);
  });
});

describe("uuidToTraceId", () => {
  test("strips dashes and lowercases", () => {
    expect(uuidToTraceId("AAAAAAAA-BBBB-4CCC-9DDD-EEEEEEEEEEEE")).toBe(
      "aaaaaaaabbbb4ccc9dddeeeeeeeeeeee",
    );
    expect(TRACE_ID_RE.test(uuidToTraceId(newMobileV2Uuid()))).toBe(true);
  });

  test("throws on non-canonical input", () => {
    expect(() => uuidToTraceId("not-a-uuid")).toThrow(/not a canonical UUID/);
  });
});

describe("newSpanId", () => {
  test("produces a 16-char hex string", () => {
    const out = newSpanId();
    expect(SPAN_ID_RE.test(out)).toBe(true);
  });

  test("returns a fresh id on each call", () => {
    expect(newSpanId()).not.toBe(newSpanId());
  });
});

describe("newMobileV2TraceContext", () => {
  test("returns a frozen context with a valid W3C traceparent", () => {
    const ctx = newMobileV2TraceContext();
    expect(UUID_CANONICAL_RE.test(ctx.correlationId)).toBe(true);
    expect(TRACE_ID_RE.test(ctx.traceId)).toBe(true);
    expect(SPAN_ID_RE.test(ctx.parentId)).toBe(true);
    expect(TRACEPARENT_RE.test(ctx.traceparent)).toBe(true);
    expect(Object.isFrozen(ctx)).toBe(true);
  });

  test("traceId is derived from correlationId via uuidToTraceId", () => {
    const ctx = newMobileV2TraceContext();
    expect(ctx.traceId).toBe(uuidToTraceId(ctx.correlationId));
  });

  test("traceparent embeds traceId and parentId verbatim", () => {
    const ctx = newMobileV2TraceContext();
    expect(ctx.traceparent).toBe(`00-${ctx.traceId}-${ctx.parentId}-01`);
  });
});

describe("emitMobileV2TraceEvent", () => {
  test("emits a console.debug line with the structured tag + body", () => {
    const spy = jest.spyOn(console, "debug").mockImplementation(() => {});
    try {
      emitMobileV2TraceEvent("rpc.start", {
        rpc: "submit_fieldops_proof_v1",
        correlationId: "00000000-0000-4000-8000-000000000001",
      });
      expect(spy).toHaveBeenCalledTimes(1);
      const [tag, body] = spy.mock.calls[0] ?? [];
      expect(tag).toBe("MV2-RPC");
      expect(typeof body).toBe("string");
      const parsed = JSON.parse(body as string);
      expect(parsed.step).toBe("rpc.start");
      expect(parsed.rpc).toBe("submit_fieldops_proof_v1");
      expect(parsed.correlationId).toBe("00000000-0000-4000-8000-000000000001");
      expect(typeof parsed.ts).toBe("string");
    } finally {
      spy.mockRestore();
    }
  });

  test("swallows logging errors without throwing", () => {
    const spy = jest.spyOn(console, "debug").mockImplementation(() => {
      throw new Error("console broke");
    });
    try {
      expect(() =>
        emitMobileV2TraceEvent("rpc.end", { rpc: "x", correlationId: "y" }),
      ).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("FieldOps RPC export", () => {
  const endpoint = "https://collector.example";
  const correlationId = "11111111-1111-4111-8111-111111111111";
  const traceId = "a".repeat(32);
  const spanId = "b".repeat(16);

  function setup(rate = "1") {
    const send = jest.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ok: true }));
    jest.spyOn(console, "debug").mockImplementation(() => {});
    jest.replaceProperty(process, "env", {
      ...process.env, EXPO_PUBLIC_OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
      EXPO_PUBLIC_OTEL_TRACES_SAMPLER_ARG: rate, EXPO_PUBLIC_OTEL_SDK_DISABLED: "false",
    });
    let mobile!: typeof import("../../../apps/fieldops/src/mobile-v2-trace-context");
    jest.isolateModules(() => { mobile = require("../../../apps/fieldops/src/mobile-v2-trace-context"); });
    const payload = (signal: string) => {
      const call = send.mock.calls.find(([url]) => url === endpoint + "/v1/" + signal);
      return JSON.parse(String(call?.[1]?.body));
    };
    return {
      send, emit: mobile.emitMobileV2TraceEvent, createContext: mobile.newMobileV2TraceContext,
      span: () => payload("traces").resourceSpans[0].scopeSpans[0].spans[0],
      log: () => payload("logs").resourceLogs[0].scopeLogs[0].logRecords[0],
    };
  }

  afterEach(() => jest.restoreAllMocks());

  test.each(["01", "00", "03", "02"])("reuses the transmitted RPC IDs and sampling bit (%s)", async flags => {
    const { send, emit, span, log } = setup();
    const client = createMobileClient({
      supabaseUrl: "https://telemetry.invalid", supabaseAnonKey: "synthetic",
      storage: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
      getTraceContext: () => ({ correlationId, traceparent: `00-${traceId}-${spanId}-${flags}` }),
      onRequestTrace: event => emit(`rpc.${event.phase}`, { ...event }),
    });
    await client.rpc("resolve_fieldops_tasks_v2");
    const [url, init] = send.mock.calls[0]!;
    expect(String(url)).toBe("https://telemetry.invalid/rest/v1/rpc/resolve_fieldops_tasks_v2");
    const header = new Headers(init?.headers).get("traceparent");
    expect(header).toBe(`00-${traceId}-${spanId}-${flags}`);
    expect(log()).toMatchObject({ traceId, spanId, body: { stringValue: "mobile.rpc.ok" } });
    if (flags === "01" || flags === "03") {
      expect(span()).toMatchObject({ traceId, spanId, name: "mobile.rpc", status: { code: 1 } });
      expect(span()).not.toHaveProperty("parentSpanId");
    } else {
      expect(send.mock.calls.slice(1).map(([target]) => target)).toEqual([endpoint + "/v1/metrics", endpoint + "/v1/logs"]);
    }
  });

  test("zero sampling propagates an unsampled context and retains the error log IDs", () => {
    const { send, emit, createContext, log } = setup("0");
    const context = createContext();
    expect(context.traceparent).toBe(`00-${context.traceId}-${context.parentId}-00`);
    emit("rpc.error", { ...context, durationMs: 7 });
    expect(log()).toMatchObject({
      traceId: context.traceId, spanId: context.parentId, body: { stringValue: "mobile.rpc.error" },
    });
    expect(send.mock.calls.map(([target]) => target)).toEqual([endpoint + "/v1/metrics", endpoint + "/v1/logs"]);
  });

  test.each([undefined, "malformed", `00-${"0".repeat(32)}-${spanId}-01`, `00-${traceId}-${"0".repeat(16)}-01`])(
    "falls back to the correlation trace without free text for %s", traceparent => {
      const { send, emit, span, log } = setup();
      emit("rpc.error", { correlationId, traceparent, durationMs: 43, message: "private" });
      expect(send).toHaveBeenCalledTimes(3);
      expect(span()).toMatchObject({
        traceId: uuidToTraceId(correlationId), spanId: expect.stringMatching(SPAN_ID_RE),
        name: "mobile.rpc", status: { code: 2 },
      });
      expect(span()).not.toHaveProperty("parentSpanId");
      expect(log()).toMatchObject({ traceId: span().traceId, spanId: span().spanId });
      expect(JSON.stringify(send.mock.calls)).not.toContain("private");
    },
  );
});
