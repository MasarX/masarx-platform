import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

import { normalizeMobileUiEvent } from "../../../apps/fieldops/src/mobile-ui-event-log";
import { emitMobileV2TraceEvent } from "../../../apps/fieldops/src/mobile-v2-trace-context";

type CrashModule = typeof import("../../../apps/fieldops/src/mobile-crash-reporting");
type TelemetryModule = typeof import("../../../apps/fieldops/src/mobile-telemetry");

function loadCrashModule() {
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
  const mod = require("../../../apps/fieldops/src/mobile-crash-reporting") as CrashModule;
  return { mod, sentry };
}

function loadTelemetryWithWebStorage() {
  jest.resetModules();
  const state = new Map<string, string>();
  (globalThis as any).window = {
    localStorage: {
      getItem: (key: string) => state.get(key) ?? null,
      setItem: (key: string, value: string) => { state.set(key, value); },
      removeItem: (key: string) => { state.delete(key); },
    },
  };
  const telemetry = require("../../../apps/fieldops/src/mobile-telemetry") as TelemetryModule;
  return { telemetry, state };
}

describe("FieldOps logs and telemetry redaction", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = originalWindow;
  });

  test("Sentry disables default PII, omits user email, and scrubs PII, coordinates, and URL queries", () => {
    const { mod, sentry } = loadCrashModule();
    const secret = randomUUID();
    const phone = "+966500000123";
    const address = "4419 Synthetic Street, Riyadh";
    const email = "driver.synthetic@example.invalid";

    mod.initMobileCrashReporting({ dsn: "https://dsn.example.invalid/1", environment: "prod" });
    const options = sentry.init.mock.calls[0]?.[0] ?? {};
    expect(options.sendDefaultPii).toBe(false);

    mod.setMobileCrashReportingUser({ id: "driver-opaque-1", email });
    expect(sentry.setUser).toHaveBeenCalledWith({ id: "driver-opaque-1" });

    mod.addMobileNetworkFailureBreadcrumb({
      method: "GET",
      url: `https://api.example.invalid/rest/v1/stops?phone=${encodeURIComponent(phone)}&token=${secret}#frag`,
      status: 500,
      statusText: "Error",
      correlationId: "cid-1",
      traceparent: "00-11111111111111111111111111111111-1111111111111111-01",
      error: `Bearer ${secret}`,
    });
    const netBreadcrumb = sentry.addBreadcrumb.mock.calls[0]?.[0] ?? {};
    expect(netBreadcrumb.message).toBe("GET https://api.example.invalid/rest/v1/stops");
    expect(JSON.stringify(netBreadcrumb)).not.toContain(phone);
    expect(JSON.stringify(netBreadcrumb)).not.toContain(secret);

    const beforeSend = options.beforeSend as (event: Record<string, unknown>) => Record<string, unknown>;
    const scrubbedEvent = beforeSend({
      user: { id: "driver-opaque-1", email, username: "driver1", ip_address: "198.51.100.4" },
      request: {
        method: "POST",
        url: `https://api.example.invalid/rest/v1/rpc/test?email=${encodeURIComponent(email)}&lat=24.7136`,
      },
      extra: {
        feature: "delivery",
        phone,
        customer_name: "Synthetic Recipient",
        address,
        email,
        latitude: 24.7136,
        longitude: 46.6753,
        coords: { lat: 24.7136, lng: 46.6753 },
        cookie: `sid=${secret}`,
        apikey: secret,
        route_stop_id: "stop-opaque-1",
      },
      contexts: {
        stop: {
          route_stop_id: "stop-opaque-1",
          phone,
          address,
          latitude: 24.7136,
          longitude: 46.6753,
        },
      },
      tags: {
        surface: "fieldops",
        email,
      },
    });

    expect(scrubbedEvent.user).toEqual({ id: "driver-opaque-1" });
    expect(scrubbedEvent.request).toEqual({
      method: "POST",
      url: "https://api.example.invalid/rest/v1/rpc/test",
    });
    expect(scrubbedEvent.extra).toEqual({
      feature: "delivery",
      route_stop_id: "stop-opaque-1",
    });
    expect((scrubbedEvent.contexts as Record<string, unknown>).stop).toEqual({
      route_stop_id: "stop-opaque-1",
    });
    expect(scrubbedEvent.tags).toEqual({ surface: "fieldops" });
    const serialized = JSON.stringify(scrubbedEvent);
    expect(serialized).not.toContain(phone);
    expect(serialized).not.toContain(address);
    expect(serialized).not.toContain(email);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("24.7136");
    expect(serialized).not.toContain("46.6753");
    expect(serialized).not.toContain("198.51.100.4");

    const beforeBreadcrumb = options.beforeBreadcrumb as (b: Record<string, unknown>) => Record<string, unknown>;
    const scrubbedBreadcrumb = beforeBreadcrumb({
      category: "http",
      message: "POST https://api.example.invalid/rest/v1/rpc/test?token=" + secret,
      data: {
        url: `https://wa.me/966500000123?text=hello`,
        phone,
        address,
        latitude: 24.7136,
        longitude: 46.6753,
        status: 200,
      },
    });
    expect(scrubbedBreadcrumb.data).toEqual({
      url: "[redacted-contact-url]",
      status: 200,
    });
    expect(JSON.stringify(scrubbedBreadcrumb)).not.toContain(phone);
    expect(JSON.stringify(scrubbedBreadcrumb)).not.toContain(address);
    expect(JSON.stringify(scrubbedBreadcrumb)).not.toContain(secret);
  });

  test("mobile telemetry buffer strips PII, coordinates, and credentials before storage", async () => {
    const { telemetry, state } = loadTelemetryWithWebStorage();
    const secret = randomUUID();
    const phone = "+966500000456";
    const address = "123 Synthetic Road, Jeddah";

    await telemetry.bufferMobileTelemetryEvent({
      event_type: "mobile_route_contact",
      captured_at: "2026-12-27T18:00:00.000Z",
      metadata: {
        app: "fieldops",
        channel: "call",
        route_stop_id: "stop-opaque-2",
        authorization: `Bearer ${secret}`,
        phone,
        customer_name: "Synthetic Customer",
        address,
        health_status: "private-health",
        medical_notes: "private-note",
        latitude: 21.4858,
        longitude: 39.1925,
        url: `tel:${phone}`,
        note: `failed with Bearer ${secret}`,
      },
    });

    const raw = state.get("fieldops_telemetry_events_v1") ?? "[]";
    const parsed = JSON.parse(raw);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].metadata).toEqual({
      app: "fieldops",
      channel: "call",
      route_stop_id: "stop-opaque-2",
      url: "[redacted-contact-url]",
      note: expect.stringMatching(/\[REDACTED/),
    });
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain(phone);
    expect(raw).not.toContain(address);
    expect(raw).not.toContain("Synthetic Customer");
    expect(raw).not.toContain("21.4858");
  });

  test("UI event log normalization strips PII, coordinates, contact URLs, and secrets", () => {
    const secret = randomUUID();
    const phone = "+966500000789";
    const normalized = normalizeMobileUiEvent({
      event_type: "mobile_route_contact",
      captured_at: "2026-12-27T18:00:00.000Z",
      message: `Bearer ${secret}`,
      metadata: {
        app: "fieldops",
        channel: "whatsapp",
        contact_role: "customer",
        contact_source: "stop_detail",
        route_stop_id: "stop-opaque-3",
        phone,
        customer_name: "Synthetic Name",
        address: "88 Synthetic Ave",
        latitude: 24.7136,
        longitude: 46.6753,
        url: `https://wa.me/966500000789?text=hi`,
        token: secret,
      },
    });

    expect(normalized).toEqual({
      type: "mobile_route_contact",
      context: undefined,
      name: undefined,
      message: expect.stringMatching(/\[REDACTED/),
      digest: undefined,
      meta: {
        app: "fieldops",
        channel: "whatsapp",
        contact_role: "customer",
        contact_source: "stop_detail",
        route_stop_id: "stop-opaque-3",
        url: "[redacted-contact-url]",
        captured_at: "2026-12-27T18:00:00.000Z",
      },
    });
    const serialized = JSON.stringify(normalized);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(phone);
    expect(serialized).not.toContain("Synthetic Name");
    expect(serialized).not.toContain("88 Synthetic Ave");
  });

  test("V2 trace events redact PII and credentials across all fields", () => {
    const spy = jest.spyOn(console, "debug").mockImplementation(() => {});
    const secret = randomUUID();
    try {
      emitMobileV2TraceEvent("rpc.error", {
        rpc: "submit_fieldops_proof_v1",
        correlationId: "00000000-0000-4000-8000-000000000001",
        phone: "+966500000999",
        address: "Synthetic Address",
        latitude: 24.7136,
        detail: `token=${secret}`,
      });
      const body = String(spy.mock.calls[0]?.[1] ?? "");
      expect(body).not.toContain(secret);
      expect(body).not.toContain("+966500000999");
      expect(body).not.toContain("Synthetic Address");
      expect(body).not.toContain("24.7136");
      const parsed = JSON.parse(body);
      expect(parsed.rpc).toBe("submit_fieldops_proof_v1");
      expect(parsed.detail).toMatch(/\[REDACTED/);
    } finally {
      spy.mockRestore();
    }
  });

  test("route navigation and contact event callers in App.tsx and V2 shell omit raw PII fields", () => {
    const appSource = fs.readFileSync(
      path.resolve(__dirname, "../../../apps/fieldops/App.tsx"),
      "utf8",
    );
    const openExternalSlice = appSource.slice(
      appSource.indexOf("const openExternalAndLog"),
      appSource.indexOf("const contactChannels"),
    );
    const channelEventSlice = openExternalSlice.slice(
      openExternalSlice.indexOf('eventType: "mobile_route_contact"'),
    );
    expect(openExternalSlice).not.toContain("url: input.url");
    expect(openExternalSlice).not.toContain("latitude: coordinates?.latitude");
    expect(openExternalSlice).not.toContain("longitude: coordinates?.longitude");
    expect(channelEventSlice).not.toContain("customer_name: customerName");
    expect(channelEventSlice).not.toContain("phone: contact.phone");
    expect(channelEventSlice).not.toContain("contact_target:");

    const v2Source = fs.readFileSync(
      path.resolve(__dirname, "../../../apps/fieldops/src/mobile-v2-preview-screen.tsx"),
      "utf8",
    );
    expect(v2Source).not.toContain("phone: liveStop.customerPhone");
    expect(v2Source).not.toContain('provider: "device_default", address');
    expect(v2Source).not.toMatch(/eventType:\s*"mobile_route_navigate",\s*metadata:\s*\{\s*provider:\s*"device_default",\s*address:/);
  });
});
