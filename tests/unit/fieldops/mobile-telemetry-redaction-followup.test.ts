import * as fs from "node:fs";
import * as path from "node:path";

import { normalizeDebugMessage } from "../../../apps/fieldops/src/mobile-debug";
import {
  isSensitiveMobileLogKey,
  redactMobileLogText,
  sanitizeMobileLogRecord,
  sanitizeMobileLogUrl,
} from "../../../apps/fieldops/src/mobile-log-redaction";
import { sanitizeMobileUiEventsForEnqueue } from "../../../apps/fieldops/src/mobile-ui-event-log";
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

function loadCrashModuleWithSentry() {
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
  const initOptions = sentry.init.mock.calls[0]?.[0] as {
    beforeSend: (event: Record<string, unknown>) => Record<string, unknown>;
    beforeBreadcrumb: (b: Record<string, unknown>) => Record<string, unknown>;
  };
  return { crash, sentry, beforeSend: initOptions.beforeSend, beforeBreadcrumb: initOptions.beforeBreadcrumb };
}

class SyntheticStorageApiError extends Error {
  status: number;
  statusCode: string;
  constructor(message: string, status: number, statusCode: string) {
    super(message);
    this.name = "StorageApiError";
    this.status = status;
    this.statusCode = statusCode;
  }
}

class SyntheticPostgrestError extends Error {
  code: string;
  details: string;
  hint: string;
  constructor(message: string, code: string, details: string, hint: string) {
    super(message);
    this.name = "PostgrestError";
    this.code = code;
    this.details = details;
    this.hint = hint;
  }
}

class SyntheticFunctionsHttpError extends Error {
  status: number;
  code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "FunctionsHttpError";
    this.status = status;
    this.code = code;
  }
}

describe("FieldOps telemetry & redaction follow-up (table-driven survive vs remove)", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
  });

  describe("must survive (diagnostics, error metadata, Sentry OS/runtime contexts, structured IDs, safe free text)", () => {
    test.each([
      {
        label: "plain TypeError object keeps name, code, status, and message",
        input: { name: "TypeError", message: "Cannot read properties of undefined", code: "ERR_RENDER", status: 500 },
        expectContain: ["TypeError", "ERR_RENDER", "500", "Cannot read properties of undefined"],
      },
      {
        label: "plain AbortError object keeps name and message",
        input: { name: "AbortError", message: "The operation was aborted" },
        expectContain: ["AbortError", "The operation was aborted"],
      },
      {
        label: "nested StorageApiError keeps name, status 413, statusCode, and message",
        input: { reason: new SyntheticStorageApiError("Payload too large", 413, "413"), promise: {} },
        expectContain: ["StorageApiError", "Payload too large", "413"],
      },
      {
        label: "nested PostgrestError keeps name, code 23514, and hint while dropping details",
        input: {
          error: new SyntheticPostgrestError(
            "check constraint violated",
            "23514",
            "Failing row contains (Synthetic Customer, +966509998888).",
            "Retry request",
          ),
        },
        expectContain: ["PostgrestError", "23514", "Retry request"],
        expectAbsent: ["Failing row contains", "Synthetic Customer", "+966509998888"],
      },
      {
        label: "nested FunctionsHttpError keeps name, status, and code",
        input: { error: new SyntheticFunctionsHttpError("Edge function returned non-2xx", 502, "EDGE_502") },
        expectContain: ["FunctionsHttpError", "502", "EDGE_502", "Edge function returned non-2xx"],
      },
    ])("$label", ({ input, expectContain, expectAbsent }) => {
      const normalized = normalizeDebugMessage(input);
      for (const expected of expectContain) {
        expect(normalized).toContain(expected);
      }
      for (const forbidden of expectAbsent ?? []) {
        expect(normalized).not.toContain(forbidden);
      }
    });

    test.each([
      { label: "alphanumeric tracking code", text: "tracking SYN-12345678 delivered" },
      { label: "order number with hash", text: "order #10048213 queued" },
      { label: "13-digit epoch ms", text: "epoch 1766880000000 recorded" },
      { label: "compact YYYYMMDD date", text: "release 20261228 ready" },
      { label: "ISO calendar date", text: "date 2026-12-28 ok" },
      { label: "ISO timestamp", text: "at 2026-12-28T02:15:30.123Z" },
      { label: "dotted version date", text: "version 2026.12.28 loaded" },
      { label: "decimal float duration", text: "took 1234.56789012 ms" },
      { label: "HTTP status code list", text: "status 500 200 404 403" },
      { label: "Android build identifier", text: "build UP1A.231005.007" },
      { label: "UUID", text: "id 00000000-0000-4000-8000-000000000001" },
      { label: "W3C traceparent", text: "tp 00-11111111111111111111111111111111-1111111111111111-01" },
    ])("free-text non-PII value survives: $label", ({ text }) => {
      expect(redactMobileLogText(text)).toBe(text);
    });

    test("structured all-digit IDs and narrowed location/geo metadata keys survive sanitization", () => {
      const input = {
        tracking: "123456789012",
        tracking_number: "0500000123",
        reference: "10048213",
        order_id: "10048213",
        shipment_id: "9876543210",
        digest: "123456789012",
        version: "20261228",
        build: "UP1A.231005.007",
        location_id: "loc-10048213",
        warehouse_location_id: "wh-10048213",
        geo_zone_id: "zone-42",
        background_location_status: "granted",
        locationPermission: "always",
        route_stop_id: "stop-opaque-1",
        rpc_name: "open_ops_session_v1",
        status: 200,
      };
      expect(sanitizeMobileLogRecord(input)).toEqual(input);

      const uiEvents = sanitizeMobileUiEventsForEnqueue([
        {
          event_type: "mobile_route_contact",
          captured_at: "2026-12-28T01:00:00.000Z",
          metadata: {
            app: "fieldops",
            tracking: "123456789012",
            reference: "10048213",
            order_id: "10048213",
            location_id: "loc-1",
            customer_name: "Synthetic Customer",
          },
        },
      ]);
      expect(uiEvents[0]?.metadata).toEqual({
        app: "fieldops",
        tracking: "123456789012",
        reference: "10048213",
        order_id: "10048213",
        location_id: "loc-1",
      });
    });

    test("Sentry preserves os.name, runtime.name, browser.name, app.name, and Android build while dropping PII", () => {
      const { beforeSend } = loadCrashModuleWithSentry();
      const scrubbed = beforeSend({
        contexts: {
          os: { name: "Android", version: "14", build: "UP1A.231005.007" },
          runtime: { name: "Hermes", version: "0.14.0" },
          app: { name: "Fieldops", version: "1.0.0" },
          browser: { name: "Mobile Safari", version: "17.4" },
          stop: { name: "Synthetic Customer", route_stop_id: "stop-1", phone: "+966500000123" },
        },
      });
      const contexts = scrubbed.contexts as Record<string, Record<string, unknown>>;
      expect(contexts.os).toEqual({ name: "Android", version: "14", build: "UP1A.231005.007" });
      expect(contexts.runtime).toEqual({ name: "Hermes", version: "0.14.0" });
      expect(contexts.app).toEqual({ name: "Fieldops", version: "1.0.0" });
      expect(contexts.browser).toEqual({ name: "Mobile Safari", version: "17.4" });
      expect(contexts.stop).toEqual({ route_stop_id: "stop-1" });
    });

    test("render error { error, componentStack } with 150 frames preserves 4,000 chars through buffer + flush", async () => {
      const { telemetry, debug, state } = loadDebugAndTelemetryWithWebStorage();
      const componentStack = Array.from(
        { length: 150 },
        (_, idx) => `    in DeliveryStopCard${idx} (apps/fieldops/src/mobile-v2-preview-screen.tsx:${100 + idx}:12)`,
      ).join("\n");
      expect(componentStack.length).toBeGreaterThan(8192);

      const renderError = new Error("Render boom");
      renderError.stack = "Error: Render boom\n    at DeliveryStopCard (apps/fieldops/src/mobile-v2-preview-screen.tsx:42:5)";

      debug.logDebugFailure(
        "react_render_error",
        { error: renderError, componentStack },
        "fieldops:crash",
      );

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
      expect(renderMsg).toContain("DeliveryStopCard0");
      expect(renderMsg.length).toBe(4000);

      for (const label of fixedLabels) {
        expect(flushed.some((e) => e.metadata.context === label)).toBe(true);
      }
      for (const rpc of rpcNames) {
        const expectedUrl = `https://api.example.invalid/rest/v1/rpc/${rpc}`;
        expect(sanitizeMobileLogUrl(expectedUrl)).toBe(expectedUrl);
        expect(flushed.some((e) => e.metadata.url === expectedUrl)).toBe(true);
      }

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
  });

  describe("must be removed (PII keys, Postgres details, nested arrays, free-text phones & emails)", () => {
    test.each([
      "customerPhone",
      "phoneNumber",
      "recipientName",
      "customerName",
      "fullName",
      "nationalId",
      "addressLines",
      "otpCode",
      "userName",
      "receiverName",
      "displayName",
      "name",
      "iqama",
      "location",
      "geo",
    ])("sensitive key %s is flagged and dropped", (key) => {
      expect(isSensitiveMobileLogKey(key)).toBe(true);
      expect(sanitizeMobileLogRecord({ [key]: "Synthetic Secret", route_stop_id: "stop-1" })).toEqual({
        route_stop_id: "stop-1",
      });
    });

    test("bare name with spaces is dropped even alongside message", () => {
      expect(
        sanitizeMobileLogRecord({ name: "Synthetic Customer", message: "deliver now" }),
      ).toEqual({ message: "deliver now" });
    });

    test.each([
      { label: "Saudi spaced international", input: "Call +966 50 123 4567 soon", leak: "50 123 4567" },
      { label: "Saudi 00966", input: "Contact 00966501234567", leak: "00966501234567" },
      { label: "Saudi local", input: "Call 0501234567 now", leak: "0501234567" },
      { label: "Bracketed local", input: "Call (050) 123-4567 now", leak: "123-4567" },
      { label: "Arabic digits local", input: "اتصل ٠٥٠١٢٣٤٥٦٧", leak: "٠٥٠١٢٣٤٥٦٧" },
      { label: "Arabic digits international", input: "Call +٩٦٦ ٥٠ ١٢٣ ٤٥٦٧", leak: "٥٠ ١٢٣ ٤٥٦٧" },
      { label: "Persian digits", input: "Call ۰۵۰۱۲۳۴۵۶۷", leak: "۰۵۰۱۲۳۴۵۶۷" },
      { label: "UK number", input: "Call +44 7700 900123", leak: "7700 900123" },
      { label: "US number", input: "Call (415) 555-0199", leak: "555-0199" },
      { label: "UAE number", input: "Call +971 50 123 4567", leak: "50 123 4567" },
      { label: "Colon-prefixed phone", input: "phone:0500000123", leak: "0500000123" },
      { label: "Colon-suffixed local phone", input: "0500000123: not found", leak: "0500000123" },
      { label: "Colon-suffixed international phone", input: "+966500000123: not found", leak: "966500000123" },
      { label: "Trailing hyphen phone", input: "for 0500000123-", leak: "0500000123" },
      { label: "URL-encoded + phone", input: "eq.%2B966500000123", leak: "966500000123" },
      { label: "Slash-separated phone", input: "050/000/0123", leak: "050/000/0123" },
      { label: "Plain email", input: "mail driver.test@example.invalid", leak: "driver.test@example.invalid" },
      { label: "URL-encoded email", input: "eq.a%40example.invalid", leak: "a%40example.invalid" },
    ])("free-text PII is removed: $label", ({ input, leak }) => {
      const redacted = redactMobileLogText(input);
      expect(redacted).not.toContain(leak);
      expect(redacted).toContain("[REDACTED");
    });

    test("nested arrays, Postgres details, and captureMobileException drop PII safely without throwing on edge objects", () => {
      const nestedArrayMsg = normalizeDebugMessage([
        [{ customer_name: "Synthetic Nested", customerPhone: "+966500000123", route_stop_id: "stop-9" }],
      ]);
      expect(nestedArrayMsg).toContain("stop-9");
      expect(nestedArrayMsg).not.toContain("Synthetic Nested");
      expect(nestedArrayMsg).not.toContain("966500000123");

      const { crash, sentry } = loadCrashModuleWithSentry();
      crash.captureMobileException({
        code: "400",
        message: "Call +٩٦٦ ٥٠ ١٢٣ ٤٥٦٧ or mail a%40example.invalid",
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
      expect(captured.message).not.toContain("a%40example.invalid");

      // Edge-case inputs: circular reference, throwing getter, BigInt, symbol must never throw.
      const circular: Record<string, unknown> = { ok: 1, count: BigInt(42), sym: Symbol("s") };
      circular.self = circular;
      Object.defineProperty(circular, "boom", {
        enumerable: true,
        get() {
          throw new Error("getter exploded");
        },
      });
      expect(() => normalizeDebugMessage(circular)).not.toThrow();
      expect(normalizeDebugMessage(circular)).toContain("[Circular]");
    });
  });

  describe("runtime safety, regex portability, performance, and V2 source wiring", () => {
    test("mobile-log-redaction.ts uses no regex lookbehind (Safari <16.4 safe)", () => {
      const source = fs.readFileSync(
        path.resolve(__dirname, "../../../apps/fieldops/src/mobile-log-redaction.ts"),
        "utf8",
      );
      expect(source).not.toMatch(/\(\?<[=!]/);
    });

    test("64 KB adversarial inputs stay bounded and fast (8 KB cap before pattern matching)", () => {
      const inputs = [
        "a.".repeat(32768),
        "a-".repeat(32768),
        "1.".repeat(32768),
        " ".repeat(65536),
        "\n".repeat(65536),
      ];
      for (const input of inputs) {
        const start = Date.now();
        const out = redactMobileLogText(input);
        const elapsedMs = Date.now() - start;
        expect(elapsedMs).toBeLessThan(250);
        expect(out.length).toBeLessThanOrEqual(8210);
      }
    });

    test("V2 route intent event omits customer_name at source and direct ui_log_events_v1 paths sanitize payloads", () => {
      const repoRoot = path.resolve(__dirname, "../../..");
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
      expect(v2Source).toContain("sanitizeMobileUiEventsForEnqueue");

      const appSource = fs.readFileSync(path.join(repoRoot, "apps/fieldops/App.tsx"), "utf8");
      expect(appSource).toContain("sanitizeMobileUiEventsForEnqueue");
    });
  });
});
