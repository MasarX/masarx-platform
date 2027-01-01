const rpc = jest.fn();
const getVerifiedAccessToken = jest.fn();
const validateTrustedBrowserRequest = jest.fn();
const mockCreateServerClient = jest.fn(() => {
  throw new Error("telemetry must reuse the verified API-schema client");
});

jest.mock("@masarx/auth", () => ({
  getVerifiedAccessToken,
  validateTrustedBrowserRequest,
  createServerClient: mockCreateServerClient,
}));
import {
  enrichWithRequestId,
  parseEventPayload,
  normalizeUiEvent,
  sanitizeEventMetadata,
  handleUiEventRequest,
  MAX_UI_EVENT_PAYLOAD_BYTES,
} from "../../apps/shared/ui-event-route";
import { POST as consolePost } from "../../apps/console/app/api/ui-event/route";
import { POST as portalPost } from "../../apps/portal/app/api/ui-event/route";

describe("ui-event route handler", () => {
  beforeEach(() => {
    rpc.mockReset();
    getVerifiedAccessToken.mockReset();
    validateTrustedBrowserRequest.mockReset();
    mockCreateServerClient.mockClear();
    rpc.mockResolvedValue({ error: null });
    validateTrustedBrowserRequest.mockReturnValue({ ok: true });
  });

  test.each(["console", "portal"] as const)(
    "%s telemetry uses the same verified API-schema client without creating another client",
    async (app) => {
      const verifiedClient = { rpc };
      getVerifiedAccessToken.mockResolvedValue({
        client: verifiedClient,
        user: { id: "user-1" },
        accessToken: "verified-token",
        error: null,
      });

      const response = await handleUiEventRequest(
        app,
        new Request(`https://example.test/${app}/api/ui-event`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-request-id": "verified-client-request",
          },
          body: JSON.stringify({ event: { type: "ui.click" } }),
        }),
      );

      expect(getVerifiedAccessToken).toHaveBeenCalledTimes(1);
      expect(getVerifiedAccessToken).toHaveBeenCalledWith({ allowCookieSet: false });
      expect(mockCreateServerClient).not.toHaveBeenCalled();
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc.mock.contexts[0]).toBe(verifiedClient);
      expect(rpc).toHaveBeenCalledWith("ui_log_events_v1", {
        p_app: app,
        p_events: [expect.objectContaining({
          type: "ui.click",
          requestId: "verified-client-request",
        })],
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("x-request-id")).toBe("verified-client-request");
    },
  );

  test("returns a response with correlation header when request-id header is provided", async () => {
    getVerifiedAccessToken.mockResolvedValue({
      client: { rpc },
      user: { id: "user-1" },
      accessToken: "token",
      error: null,
    });

    const response = await handleUiEventRequest(
      "console",
      new Request("https://example.test/console/api/ui-event", {
        method: "POST",
        headers: {
          "x-request-id": "capture-req-123",
          "content-type": "application/json",
        },
        body: JSON.stringify({ event: { type: "ui.click" } }),
      })
    );

    expect(getVerifiedAccessToken).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith(
      "ui_log_events_v1",
      expect.objectContaining({
        p_app: "console",
        p_events: expect.arrayContaining([
          expect.objectContaining({ type: "ui.click", requestId: "capture-req-123" }),
        ]),
      })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe("capture-req-123");
  });

  test("uses request_id query parameter for correlation when request-id header is missing", async () => {
    getVerifiedAccessToken.mockResolvedValue({
      client: { rpc },
      user: { id: "user-1" },
      accessToken: "token",
      error: null,
    });

    const response = await handleUiEventRequest(
      "console",
      new Request(
        "https://example.test/console/api/ui-event?request_id=query-req-456",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event: { type: "ui.click" } }),
        }
      )
    );

    expect(rpc).toHaveBeenCalledWith(
      "ui_log_events_v1",
      expect.objectContaining({
        p_app: "console",
        p_events: expect.arrayContaining([
          expect.objectContaining({ type: "ui.click", requestId: "query-req-456" }),
        ]),
      })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe("query-req-456");
  });

  test("returns method not allowed for non-POST requests", async () => {
    getVerifiedAccessToken.mockResolvedValue({
      client: { rpc },
      user: { id: "user-1" },
      accessToken: "token",
      error: null,
    });

    const response = await handleUiEventRequest(
      "console",
      new Request("https://example.test/console/api/ui-event", {
        method: "GET",
      })
    );

    expect(response.status).toBe(405);
    const payload = (await response.json()) as { error: string };
    expect(payload.error).toBe("Method not allowed.");
    expect(rpc).not.toHaveBeenCalled();
  });

  test("returns bad request for malformed JSON payload", async () => {
    getVerifiedAccessToken.mockResolvedValue({
      client: { rpc },
      user: { id: "user-1" },
      accessToken: "token",
      error: null,
    });

    const response = await handleUiEventRequest(
      "portal",
      new Request("https://example.test/portal/api/ui-event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad json",
      })
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("x-request-id")).toBeTruthy();
    const payload = (await response.json()) as { error: string };
    expect(payload.error).toBe("Invalid payload.");
    expect(rpc).not.toHaveBeenCalled();
  });

  test("returns too many events when payload contains more events than allowed", async () => {
    getVerifiedAccessToken.mockResolvedValue({
      client: { rpc },
      user: { id: "user-1" },
      accessToken: "token",
      error: null,
    });

    const events = Array.from({ length: 201 }, () => ({ type: "ui.too-many" }));

    const response = await handleUiEventRequest(
      "portal",
      new Request("https://example.test/portal/api/ui-event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ events }),
      })
    );

    expect(response.status).toBe(413);
    const payload = (await response.json()) as { error: string };
    expect(payload.error).toBe("Too many events.");
    expect(rpc).not.toHaveBeenCalledWith("ui_log_events_v1", expect.anything());
  });

  test.each([undefined, "1"])("bounds actual UTF-8 body bytes with content-length %s", async (contentLength) => {
    getVerifiedAccessToken.mockResolvedValue({
      client: { rpc },
      accessToken: "token",
      error: null,
    });
    const response = await handleUiEventRequest(
      "console",
      new Request("https://example.test/api/ui-event", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(contentLength ? { "content-length": contentLength } : {}),
        },
        body: JSON.stringify({ event: { type: "ui.click", message: "ش".repeat(MAX_UI_EVENT_PAYLOAD_BYTES / 2) } }),
      })
    );

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: "Request payload too large." });
    expect(rpc).not.toHaveBeenCalled();
  });

  test("stops reading and cancels streamed payloads once the byte limit is exceeded", async () => {
    getVerifiedAccessToken.mockResolvedValue({
      client: { rpc },
      accessToken: "token",
      error: null,
    });
    const cancel = jest.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_UI_EVENT_PAYLOAD_BYTES));
        controller.enqueue(new Uint8Array(1));
      },
      cancel,
    });

    const response = await handleUiEventRequest(
      "portal",
      new Request("https://example.test/api/ui-event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        duplex: "half",
      } as RequestInit)
    );

    expect(response.status).toBe(413);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(rpc).not.toHaveBeenCalled();
  });

  test("propagates generated request correlation when request-id is missing", async () => {
    getVerifiedAccessToken.mockResolvedValue({
      client: { rpc },
      user: { id: "user-1" },
      accessToken: "token",
      error: null,
    });

    const response = await handleUiEventRequest(
      "portal",
      new Request("https://example.test/portal/api/ui-event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: { type: "ui.view" } }),
      })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")?.length).toBeGreaterThan(0);
  });

  test("returns unauthorized responses with correlation id header when session is absent", async () => {
    getVerifiedAccessToken.mockResolvedValue({
      client: { rpc },
      user: null,
      accessToken: null,
      error: null,
    });

    const response = await handleUiEventRequest(
      "console",
      new Request("https://example.test/console/api/ui-event", {
        method: "POST",
        headers: {
          "x-request-id": "unauth-req-321",
          "content-type": "application/json",
        },
        body: JSON.stringify({ event: { type: "ui.click" } }),
      })
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("x-request-id")).toBe("unauth-req-321");
    expect(rpc).not.toHaveBeenCalled();
  });

  test("rejects untrusted browser requests before auth lookup", async () => {
    validateTrustedBrowserRequest.mockReturnValueOnce({
      ok: false,
      status: 403,
      code: "cross_site_request_rejected",
      message: "Cross-site browser request rejected.",
    });

    const response = await handleUiEventRequest(
      "console",
      new Request("https://example.test/console/api/ui-event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: { type: "ui.click" } }),
      })
    );

    expect(response.status).toBe(403);
    expect(getVerifiedAccessToken).not.toHaveBeenCalled();
  });
});

describe.each([
  {
    app: "console",
    post: consolePost,
  },
  {
    app: "portal",
    post: portalPost,
  },
])("ui-event surface route binding ($app)", ({ app, post }) => {
  beforeEach(() => {
    rpc.mockReset();
    getVerifiedAccessToken.mockReset();
    validateTrustedBrowserRequest.mockReset();
    rpc.mockResolvedValue({ error: null });
    validateTrustedBrowserRequest.mockReturnValue({ ok: true });
    getVerifiedAccessToken.mockResolvedValue({
      client: { rpc },
      user: { id: "user-1" },
      accessToken: "token",
      error: null,
    });
  });

  test("forwards app context to shared handler and preserves x-request-id", async () => {
    const response = await post(
      new Request(`https://example.test/${app}/api/ui-event`, {
        method: "POST",
        headers: {
          "x-request-id": "app-route-req",
          "content-type": "application/json",
        },
        body: JSON.stringify({ event: { type: "ui.click" } }),
      })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe("app-route-req");
    expect(rpc).toHaveBeenCalledWith(
      "ui_log_events_v1",
      expect.objectContaining({ p_app: app })
    );
  });

  test("returns method-not-allowed for non-POST requests with app binding preserved", async () => {
    const response = await post(
      new Request(`https://example.test/${app}/api/ui-event`, {
        method: "GET",
        headers: { "x-request-id": "app-route-method-block" },
      })
    );

    expect(response.status).toBe(405);
    const payload = (await response.json()) as { error: string };
    expect(payload.error).toBe("Method not allowed.");
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe("ui-event route helpers", () => {
  test("parseEventPayload accepts event arrays", () => {
    expect(
      parseEventPayload([
        { type: "ui.test", message: "x" },
        { type: "ui.test2" },
      ])
    ).toEqual([
      { type: "ui.test", message: "x" },
      { type: "ui.test2" },
    ]);
  });

  test("parseEventPayload accepts wrapped object payloads", () => {
    expect(
      parseEventPayload({
        events: [{ type: "ui.test", message: "x" }],
        event: { type: "ui.shadow" },
      })
    ).toEqual([{ type: "ui.test", message: "x" }]);

    expect(parseEventPayload({ event: { type: "ui.wrap" } })).toEqual([
      { type: "ui.wrap" },
    ]);
  });

  test("normalizeUiEvent filters and trims event fields", () => {
    expect(
      normalizeUiEvent({
        type: "  ui.test  ",
        message: "  event message  ",
        context: 42,
        meta: {
          token: "should remove",
          scopeType: "scope",
        },
        requestId: "  req-123  ",
      })
    ).toEqual({
      type: "ui.test",
      timestamp: undefined,
      context: undefined,
      name: undefined,
      digest: undefined,
      message: "event message",
      meta: {
        token: "[redacted]",
        scopeType: "scope",
      },
      requestId: "req-123",
    });
  });

  test("normalizeUiEvent drops non-object events", () => {
    expect(normalizeUiEvent("bad")).toBe(null);
    expect(normalizeUiEvent(null)).toBe(null);
    expect(normalizeUiEvent(["bad"])).toBe(null);
  });

  test("redacts JWT values in event fields before truncation and storage", () => {
    const token = "eyJhbGciOiJIUzI1NiJ9.payload.signature";
    const event = normalizeUiEvent({
      type: "ui.error",
      message: `Request failed: ${token}`,
      context: `Bearer ${token}`,
      meta: {
        client_secret: "private-client-secret",
        supabase_service_role_key: "private-service-role",
        detail: `Bearer ${token}`,
      },
    });

    expect(event).toMatchObject({
      message: "Request failed: [redacted]",
      context: "Bearer [redacted]",
      meta: {
        client_secret: "[redacted]",
        supabase_service_role_key: "[redacted]",
        detail: "Bearer [redacted]",
      },
    });
    expect(JSON.stringify(event)).not.toContain(token);
  });

  test("parseEventPayload + normalizeUiEvent drops invalid event rows", () => {
    const parsed = parseEventPayload({
      events: [{ type: "ui.good" }, { noType: true }, "bad", { type: "   " }],
    });

    expect(parsed).toHaveLength(4);
    const normalized = parsed.map(normalizeUiEvent).filter(Boolean);
    expect(normalized).toHaveLength(1);
    expect(normalized[0]).toMatchObject({ type: "ui.good" });
  });

  test("parseEventPayload returns empty array for unsupported payloads", () => {
    expect(parseEventPayload("invalid")).toEqual([]);
    expect(parseEventPayload(null)).toEqual([]);
    expect(parseEventPayload({ event: null })).toEqual([]);
  });

  test("enrichWithRequestId injects request id into both event and meta", () => {
    const events = enrichWithRequestId(
      [{ type: "ui.test", message: "x" }, { type: "ui.test", meta: { note: "one" } }],
      "req-123"
    );

    expect(events).toEqual([
      {
        type: "ui.test",
        message: "x",
        requestId: "req-123",
        meta: { requestId: "req-123" },
      },
      {
        type: "ui.test",
        requestId: "req-123",
        meta: { note: "one", requestId: "req-123" },
      },
    ]);
  });

  test("enrichWithRequestId preserves event-provided request id when valid", () => {
    const events = enrichWithRequestId(
      [
        {
          type: "ui.test",
          requestId: "evt-456",
          meta: { requestId: "meta-000", token: "should-redact" },
        },
      ],
      "req-123"
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      requestId: "evt-456",
    });
    expect(events[0].meta).toMatchObject({
      requestId: "evt-456",
      token: "[redacted]",
    });
  });

  test("sanitizeEventMetadata redacts sensitive keys recursively and caps deep data", () => {
    const sanitized = sanitizeEventMetadata({
      token: "abc",
      nested: {
        Authorization: "Bearer abcdef",
        normal: "keep",
        child: {
          password: "topsecret",
          array: ["value", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.longtoken.signature"],
        },
      },
    });

    expect(sanitized).toMatchObject({
      token: "[redacted]",
      nested: {
        Authorization: "[redacted]",
        normal: "keep",
        child: {
          password: "[redacted]",
          array: ["value", "[redacted]"],
        },
      },
    });
  });

  test("redacts PII, health details, prefixed secrets, and inline contacts while preserving IDs and flags", () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const orgId = "00000000-0000-4000-8000-000000000001";
    const event = normalizeUiEvent({
      type: "ui.error",
      message: "Delivery failed for customer@example.test (+966500000123) Bearer secret-abc-123 password=topsecret",
      meta: {
        organization_id: orgId,
        trace_id: traceId,
        has_destination_address: true,
        service_health: "degraded",
        email: "customer@example.test",
        phone: "+966500000123",
        customer_name: "Secret Customer",
        address: "123 Riyadh St",
        health_status: "diabetic",
        medical_notes: "insulin delivery",
        diagnosis: "private-condition",
        x_webhook_token: "wh-secret-1",
      },
    });

    expect(event?.message).toBe(
      "Delivery failed for [redacted] ([redacted]) Bearer [redacted] password=[redacted]"
    );
    expect(event?.meta).toEqual({
      organization_id: orgId,
      trace_id: traceId,
      has_destination_address: true,
      service_health: "degraded",
      email: "[redacted]",
      phone: "[redacted]",
      customer_name: "[redacted]",
      address: "[redacted]",
      health_status: "[redacted]",
      medical_notes: "[redacted]",
      diagnosis: "[redacted]",
      x_webhook_token: "[redacted]",
    });
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain("customer@example.test");
    expect(serialized).not.toContain("+966500000123");
    expect(serialized).not.toContain("Secret Customer");
    expect(serialized).not.toContain("diabetic");
    expect(serialized).not.toContain("insulin delivery");
    expect(serialized).not.toContain("wh-secret-1");
  });

  test("redacts camelCase contact/health keys and Arabic-Indic phone digits while preserving UUID, requestId, and trace IDs", () => {
    const requestId = "00000000-0000-4000-8000-000000000011";
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const traceparent = `00-${traceId}-00f067aa0ba902b7-01`;
    const event = normalizeUiEvent({
      type: "ui.error",
      requestId,
      message: `اتصل على +٩٦٦ ٥٠ ٠٠٠ ٠١٢٣ أو ٠٥٠٠٠٠٠١٢٣ للطلب ${requestId} trace ${traceId} ${traceparent}`,
      meta: {
        requestId,
        traceId,
        traceparent,
        hasHealthNotes: true,
        serviceHealth: "ok",
        phoneNumber: "+٩٦٦٥٠٠٠٠٠١٢٣",
        dobValue: "1990-01-02",
        healthDetails: "private-health",
        medicalNotes: "insulin",
        emailAddress: "customer@example.test",
        customerName: "Secret Customer",
      },
    });

    expect(event?.requestId).toBe(requestId);
    expect(event?.message).toBe(
      `اتصل على [redacted] أو [redacted] للطلب ${requestId} trace ${traceId} ${traceparent}`
    );
    expect(event?.meta).toEqual({
      requestId,
      traceId,
      traceparent,
      hasHealthNotes: true,
      serviceHealth: "ok",
      phoneNumber: "[redacted]",
      dobValue: "[redacted]",
      healthDetails: "[redacted]",
      medicalNotes: "[redacted]",
      emailAddress: "[redacted]",
      customerName: "[redacted]",
    });
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain("٩٦٦");
    expect(serialized).not.toContain("٠٥٠٠٠٠٠١٢٣");
    expect(serialized).not.toContain("1990-01-02");
    expect(serialized).not.toContain("private-health");
  });
});

test.each(["01", "00"])("server follows browser trace flags %s without sending the UI payload", async flags => {
  const send = jest.spyOn(global, "fetch").mockResolvedValue(new Response());
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://collector.example";
  try {
    getVerifiedAccessToken.mockResolvedValue({ client: { rpc }, accessToken: "verified" });
    validateTrustedBrowserRequest.mockReturnValue({ ok: true });
    rpc.mockResolvedValue({ error: { message: "private" } });
    const traceId = "a".repeat(32);
    const parentSpanId = "b".repeat(16);
    const response = await handleUiEventRequest("console", new Request("https://example.test/ui-event", {
      method: "POST", headers: { traceparent: ["00", traceId, parentSpanId, flags].join("-") },
      body: JSON.stringify({ event: { type: "ui.click", message: "private" } }),
    }));
    expect(response.status).toBe(500);
    const log = JSON.parse(String(send.mock.calls.at(-1)?.[1]?.body)).resourceLogs[0].scopeLogs[0].logRecords[0];
    expect(log.traceId).toBe(traceId);
    if (flags === "01") {
      expect(send).toHaveBeenCalledTimes(3);
      const traces = JSON.parse(String(send.mock.calls[0]?.[1]?.body));
      expect(traces.resourceSpans[0].scopeSpans[0].spans[0]).toMatchObject({
        traceId, parentSpanId, spanId: log.spanId, status: { code: 2 },
      });
    } else {
      expect(send.mock.calls.map(([url]) => url)).toEqual(["https://collector.example/v1/metrics", "https://collector.example/v1/logs"]);
    }
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/private|verified/);
  } finally {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    send.mockRestore();
  }
});
