import * as fs from "node:fs";
import * as path from "node:path";

import { normalizeDebugMessage } from "../../../apps/fieldops/src/mobile-debug";
import {
  isSensitiveMobileLogKey,
  sanitizeMobileLogRecord,
  sanitizeMobileLogUrl,
} from "../../../apps/fieldops/src/mobile-log-redaction";
import { emitMobileV2TraceEvent } from "../../../apps/fieldops/src/mobile-v2-trace-context";

type TelemetryModule = typeof import("../../../apps/fieldops/src/mobile-telemetry");
type DebugModule = typeof import("../../../apps/fieldops/src/mobile-debug");
type CrashModule = typeof import("../../../apps/fieldops/src/mobile-crash-reporting");

function loadDebugAndTelemetryWithWebStorage() {
  jest.resetModules();
  const state = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (key: string) => state.get(key) ?? null,
      setItem: (key: string, value: string) => { state.set(key, value); },
      removeItem: (key: string) => { state.delete(key); },
    },
  };
  const telemetry = require("../../../apps/fieldops/src/mobile-telemetry") as TelemetryModule;
  const debug = require("../../../apps/fieldops/src/mobile-debug") as DebugModule;
  return { telemetry, debug, state };
}

describe("FieldOps telemetry & redaction follow-up (#2830 review)", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
  });

  test("1. preserves >8KB truncated stack traces, fixed failure labels, and /rest/v1/rpc/<name> paths across buffer + read", async () => {
    const { telemetry, debug, state } = loadDebugAndTelemetryWithWebStorage();
    const bigStack = Array.from({ length: 180 }, (_, idx) => `    at ComponentFrame${idx} (apps/fieldops/App.tsx:${100 + idx}:12)`).join("\n");
    expect(bigStack.length).toBeGreaterThan(8192);

    const err = new Error("Render boom");
    err.stack = `Error: Render boom\n${bigStack}`;
    debug.logDebugFailure("react_render_error", err, "fieldops");
    await telemetry.bufferMobileTelemetryEvent({
      event_type: "mobile.debug_failure",
      captured_at: "2026-12-28T01:00:00.000Z",
      metadata: {
        namespace: "fieldops",
        context: "failed to load auth session",
        message: "network timeout",
      },
    });

    const fixedLabels = [
      "failed to load auth session",
      "failed to log push token sync",
      "failed to start loader session",
      "failed to stop background location tracking after session loss",
      "failed to sync push token",
    ];
    for (const label of fixedLabels) {
      debug.logDebugFailure(label, "timeout");
    }

    const rpcNames = [
      "open_ops_session_v1",
      "read_driver_shift_session_v1",
      "pass_fieldops_pre_shift_gate_v2",
    ];
    for (const rpc of rpcNames) {
      debug.logMobileRequestTrace({
        phase: "end",
        method: "POST",
        url: `https://api.example.invalid/rest/v1/rpc/${rpc}`,
        status: 200,
        durationMs: 42,
        correlationId: "00000000-0000-4000-8000-000000000001",
        traceparent: "00-11111111111111111111111111111111-1111111111111111-01",
      });
    }

    const flushed: Array<{ event_type: string; metadata: Record<string, unknown> }> = [];
    await telemetry.flushMobileTelemetryEvents({
      enqueue: async (events) => {
        flushed.push(...events);
      },
    });

    const renderEvent = flushed.find((e) => e.metadata.context === "react_render_error");
    expect(renderEvent).toBeDefined();
    const renderMsg = String(renderEvent?.metadata.message ?? "");
    expect(renderMsg).not.toContain("[REDACTED: message withheld]");
    expect(renderMsg).toContain("Render boom");
    expect(renderMsg).toContain("ComponentFrame0");
    // Truncated text survives a second pass through telemetry storage normalization.
    expect(renderMsg.length).toBeGreaterThan(1000);

    for (const label of fixedLabels) {
      expect(flushed.some((e) => e.metadata.context === label)).toBe(true);
    }

    for (const rpc of rpcNames) {
      const expectedUrl = `https://api.example.invalid/rest/v1/rpc/${rpc}`;
      expect(sanitizeMobileLogUrl(expectedUrl)).toBe(expectedUrl);
      expect(flushed.some((e) => e.metadata.url === expectedUrl)).toBe(true);
    }

    // MV2-RPC trace keeps versioned RPC names containing session/pass intact.
    const debugSpy = jest.spyOn(console, "debug").mockImplementation(() => {});
    try {
      for (const rpc of rpcNames) {
        emitMobileV2TraceEvent("rpc.end", { rpc, status: 200 });
        const last = JSON.parse(String(debugSpy.mock.calls.at(-1)?.[1] ?? "{}"));
        expect(last.rpc).toBe(rpc);
      }
    } finally {
      debugSpy.mockRestore();
    }
    expect(state.get("fieldops_telemetry_events_v1")).toBeUndefined();
  });

  test("2. filters error objects before stringifying, drops Postgres details, and redacts free-text phones (incl. Arabic digits) and emails", () => {
    const postgrestError = {
      code: "23514",
      message: "Constraint violated for contact +966 50 123 4567 / ٠٥٠١٢٣٤٥٦٧ / driver.test@example.invalid",
      details: "Failing row contains (Synthetic Customer, +966509998888, 4419 Main St).",
      hint: "Retry request",
      phone: "+966501112222",
      customer_name: "Synthetic Customer",
      customerName: "Synthetic Customer Two",
    };

    const msg = normalizeDebugMessage(postgrestError);
    expect(msg).toContain("23514");
    expect(msg).toContain("Retry request");
    expect(msg).not.toContain("Failing row contains");
    expect(msg).not.toContain("Synthetic Customer");
    expect(msg).not.toContain("50 123 4567");
    expect(msg).not.toContain("٠٥٠١٢٣٤٥٦٧");
    expect(msg).not.toContain("+966501112222");
    expect(msg).not.toContain("+966509998888");
    expect(msg).not.toContain("driver.test@example.invalid");

    // captureMobileException also scrubs rejected plain objects before sending to Sentry.
    jest.resetModules();
    (globalThis as { __DEV__?: boolean }).__DEV__ = false;
    const sentry = {
      init: jest.fn(),
      setTag: jest.fn(),
      setUser: jest.fn(),
      addBreadcrumb: jest.fn(),
      captureException: jest.fn(),
    };
    jest.doMock("@sentry/react-native", () => sentry, { virtual: true });
    const crash = require("../../../apps/fieldops/src/mobile-crash-reporting") as CrashModule;
    crash.initMobileCrashReporting({ dsn: "https://dsn.example.invalid/1", environment: "prod" });
    crash.captureMobileException({
      code: "400",
      message: "Call +٩٦٦ ٥٠ ١٢٣ ٤٥٦٧ or mail ops@example.invalid",
      phone: "+966501112222",
      customer_name: "Synthetic Recipient",
      details: "Key (phone)=(+966501112222) already exists.",
    });
    const captured = sentry.captureException.mock.calls[0]?.[0] as Error;
    expect(captured).toBeInstanceOf(Error);
    expect(captured.message).not.toContain("Synthetic Recipient");
    expect(captured.message).not.toContain("already exists");
    expect(captured.message).not.toContain("+966501112222");
    expect(captured.message).not.toContain("٥٠ ١٢٣ ٤٥٦٧");
    expect(captured.message).not.toContain("ops@example.invalid");
  });

  test("3. key filter recognizes camelCase PII keys and extra sensitive fields", () => {
    const blockedKeys = [
      "customerPhone",
      "phoneNumber",
      "recipientName",
      "customerName",
      "fullName",
      "nationalId",
      "addressLines",
      "otpCode",
      "name",
      "iqama",
      "location",
      "geo",
    ];
    for (const key of blockedKeys) {
      expect(isSensitiveMobileLogKey(key)).toBe(true);
    }

    const sanitized = sanitizeMobileLogRecord({
      customerPhone: "+966500000111",
      phoneNumber: "+966500000222",
      recipientName: "Synthetic Recipient",
      customerName: "Synthetic Customer",
      fullName: "Synthetic Full",
      nationalId: "1000000001",
      addressLines: ["Line 1"],
      otpCode: "123456",
      name: "Bare Name",
      iqama: "2000000002",
      location: { lat: 24.7, lng: 46.6 },
      geo: "24.7,46.6",
      route_stop_id: "stop-opaque-1",
      rpc_name: "open_ops_session_v1",
      status: 200,
    });

    expect(sanitized).toEqual({
      route_stop_id: "stop-opaque-1",
      rpc_name: "open_ops_session_v1",
      status: 200,
    });
  });

  test("4. enqueueUiEvents and direct ui_log_events_v1 enqueues filter payloads and V2 runIntent omits customer_name at source", () => {
    const uiEventMod = require("../../../apps/fieldops/src/mobile-ui-event-log");
    expect(typeof uiEventMod.sanitizeMobileUiEventsForEnqueue).toBe("function");

    const sanitized = uiEventMod.sanitizeMobileUiEventsForEnqueue([
      {
        event_type: "mobile_route_contact",
        captured_at: "2026-12-28T01:00:00.000Z",
        metadata: {
          app: "fieldops",
          route_stop_id: "stop-1",
          customer_name: "Synthetic Name",
          customerPhone: "+966500000111",
          otpCode: "999999",
          note: "email driver@example.invalid",
        },
      },
    ]);
    expect(sanitized).toHaveLength(1);
    expect(sanitized[0]).toEqual({
      event_type: "mobile_route_contact",
      captured_at: "2026-12-28T01:00:00.000Z",
      metadata: {
        app: "fieldops",
        route_stop_id: "stop-1",
        note: "email [REDACTED]",
      },
    });

    const repoRoot = path.resolve(__dirname, "../../..");
    const appSource = fs.readFileSync(path.join(repoRoot, "apps/fieldops/App.tsx"), "utf8");
    const enqueueSlice = appSource.slice(
      appSource.indexOf("const enqueueUiEvents = React.useCallback("),
      appSource.indexOf("const telemetryFlushActiveRef"),
    );
    expect(enqueueSlice).toContain("sanitizeMobileUiEventsForEnqueue");

    const bootSlice = appSource.slice(
      appSource.indexOf("const bootEventQueuedRef"),
      appSource.indexOf("const devicePolicyScopeReady"),
    );
    expect(bootSlice).toContain("sanitizeMobileUiEventsForEnqueue");

    const v2Source = fs.readFileSync(
      path.join(repoRoot, "apps/fieldops/src/mobile-v2-preview-screen.tsx"),
      "utf8",
    );
    const runIntentEventSlice = v2Source.slice(
      v2Source.indexOf("const readback = await logRouteIntentEvent({"),
      v2Source.indexOf("setRouteIntentReadback(readback)"),
    );
    expect(runIntentEventSlice).toContain("event_type: routeEvent.eventType");
    expect(runIntentEventSlice).not.toContain("customer_name:");
    const v2PushSlice = v2Source.slice(
      v2Source.indexOf('logDebugFailure("failed to log push token sync"') - 600,
      v2Source.indexOf('logDebugFailure("failed to log push token sync"'),
    );
    expect(v2PushSlice).toContain("sanitizeMobileUiEventsForEnqueue");
  });
});
