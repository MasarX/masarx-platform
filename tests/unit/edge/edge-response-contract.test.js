const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const vm = require("vm");
const ts = require("typescript");

const root = path.join(__dirname, "../../..");
const registry = JSON.parse(fs.readFileSync(path.join(root, "config/edge/functions.json"), "utf8"));

let shared;
beforeAll(async () => {
  shared = await import(pathToFileURL(path.join(root, "supabase/functions/_shared/mod.mjs")).href);
});

function loadHandler(name, env = {}) {
  const compiled = ts.transpileModule(
    fs.readFileSync(path.join(root, "supabase/functions", name, "index.ts"), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  let handler;
  vm.runInNewContext(`(function(require,exports){${compiled}\n})`, {
    Request, Response, Headers, Set, Uint8Array, DataView, TextDecoder, AbortSignal, URL,
    crypto: globalThis.crypto,
    Deno: { serve: (candidate) => { handler = candidate; }, env: { get: (key) => env[key] } },
  })(specifier => {
    if (specifier === "./_shared/mod.mjs") return shared;
    if (specifier === "./_shared/healthz.ts") return require("../../../supabase/functions/_shared/healthz");
    throw new Error(`Unexpected import: ${specifier}`);
  }, {});
  return handler;
}

describe("healthz Edge entrypoint", () => {
  const requestId = "6b4f7e20-8e4a-4d4c-9f9b-2a3f16c77d41";
  const traceId = requestId.replaceAll("-", "");
  const base = { contract: "healthz.v1", service: "edge" };
  const route = "/functions/v1/healthz";

  afterEach(() => jest.restoreAllMocks());

  async function call(method, query = "") {
    const handler = loadHandler("healthz", {
      SUPABASE_URL: "https://backend.example.test",
      SUPABASE_ANON_KEY: "synthetic",
    });
    const response = await handler(new Request("https://edge.example.test" + route + query, {
      method, headers: { "x-request-id": requestId, traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
    }));
    expect(response.headers.get("x-request-id")).toBe(requestId);
    expect(response.headers.get("x-correlation-id")).toBe(requestId);
    expect(response.headers.get("traceparent")).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
    expect(response.headers.get("cache-control")).toBe("no-store");
    return response;
  }

  test("declares an internal operational route without gateway JWT verification", () => {
    expect(registry.functions.find(entry => entry.name === "healthz")).toMatchObject({
      surface: "internal", auth_mode: "public_no_jwt",
      route: { path: route, methods: ["GET", "HEAD", "OPTIONS"], version: "v1", auth: "public_no_jwt", deprecated: false },
    });
  });

  test.each([["GET", "?mode=liveness"], ["OPTIONS", ""]])("%s liveness skips all probes", async (method, query) => {
    const probe = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected probe"));
    const response = await call(method, query);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ...base, ok: true, mode: "liveness" });
    expect(probe).not.toHaveBeenCalled();
  });

  test.each([200, 503])("returns only redacted readiness fields on %i and no body on HEAD", async status => {
    jest.spyOn(globalThis, "fetch").mockImplementation(async url => {
      if (url.pathname === "/functions/v1/api-gateway") {
        return Response.json({ error: { code: "http_401" } }, { status: 401 });
      }
      return new Response("private dependency details", { status: url.pathname === "/rest/v1/" ? status : 200 });
    });
    const response = await call("GET");
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({
      ...base, ok: status === 200, mode: "readiness",
      checks: {
        auth: { ok: true }, edge: { ok: true },
        db: status === 200 ? { ok: true } : { ok: false, code: "http_503" },
        queues: { ok: true, skipped: true }, cron: { ok: true, skipped: true },
      },
    });
    const head = await call("HEAD");
    expect(head.status).toBe(status);
    expect(head.body).toBeNull();
  });
});

describe("registry-wide Edge response contract", () => {
  test("loads all enabled registry entries and resolves a native entrypoint for each", () => {
    const functionsRoot = path.join(root, "supabase/functions");
    const entrypointNames = fs.readdirSync(functionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(functionsRoot, entry.name, "index.ts")))
      .map((entry) => entry.name)
      .sort();
    expect(entrypointNames.length).toBeGreaterThan(0);
    expect(registry.functions.map((entry) => entry.name).sort()).toEqual(entrypointNames);
    for (const entry of registry.functions) {
      expect(entry).toMatchObject({ name: expect.any(String), enabled: true });
      const entrypoint = path.join(functionsRoot, entry.name, "index.ts");
      expect(fs.existsSync(entrypoint)).toBe(true);
      expect(fs.readFileSync(entrypoint, "utf8")).toMatch(/Deno\.serve\s*\(/);
    }
  });

  test("every enabled entrypoint applies the shared response and correlation envelope", () => {
    for (const entry of registry.functions) {
      const entrypoint = path.join(root, "supabase/functions", entry.name, "index.ts");
      const source = fs.readFileSync(entrypoint, "utf8");
      expect(source).toMatch(/Deno\.serve\([\s\S]*withEdgeResponseContext/);
    }
  });

  test("every response context returns safe JSON IDs and matching transport headers", async () => {
    const requestId = "6b4f7e20-8e4a-4d4c-9f9b-2a3f16c77d41";
    const request = new Request("https://edge.example.test", {
      headers: { "x-request-id": requestId, origin: "https://console.example.test" },
    });
    const context = shared.createEdgeResponseContext(request);
    const response = context.error(400, "invalid input / unsafe detail");
    const body = await response.json();
    expect(response.headers.get("x-correlation-id")).toBe(requestId);
    expect(response.headers.get("x-request-id")).toBe(requestId);
    expect(body).toMatchObject({ ok: false, correlation_id: requestId, request_id: requestId });
    expect(body.error).toEqual({ code: "http_400" });
    expect(JSON.stringify(body)).not.toContain("unsafe detail");
  });

  test("shared wrapper adds IDs and hides uncaught error details", async () => {
    const requestId = "6b4f7e20-8e4a-4d4c-9f9b-2a3f16c77d41";
    const request = new Request("https://edge.example.test", {
      headers: { "x-request-id": requestId },
    });
    const handler = shared.withEdgeResponseContext(async () => {
      throw new Error("private database detail");
    });

    const response = await handler(request);
    const body = await response.json();
    expect(response.status).toBe(500);
    expect(response.headers.get("x-correlation-id")).toBe(requestId);
    expect(response.headers.get("x-request-id")).toBe(requestId);
    expect(body).toMatchObject({ ok: false, error: { code: "internal_error" }, correlation_id: requestId });
    expect(JSON.stringify(body)).not.toContain("private database detail");
  });

  test("injects context without consuming the inbound body", async () => {
    const request = new Request("https://edge.example.test", {
      method: "POST",
      body: JSON.stringify({ shipment_id: "synthetic" }),
      headers: { "content-type": "application/json" },
    });
    let observed;
    const handler = shared.withEdgeResponseContext(async (req) => {
      observed = { bodyUsed: req.bodyUsed, payload: await req.json(), correlation: req.headers.get("x-correlation-id"), requestId: req.headers.get("x-request-id") };
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    });
    expect(request.bodyUsed).toBe(false);
    await handler(request);
    expect(observed).toMatchObject({ bodyUsed: false, payload: { shipment_id: "synthetic" } });
    expect(observed.correlation).toMatch(/^[0-9a-f-]{36}$/);
    expect(observed.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("runs handlers when the inbound Request headers are immutable", async () => {
    const requestId = "6b4f7e20-8e4a-4d4c-9f9b-2a3f16c77d41";
    const traceId = requestId.replaceAll("-", "");
    const incomingTraceparent = `00-${traceId}-00f067aa0ba902b7-01`;
    const request = new Request("https://edge.example.test/context", {
      method: "POST",
      body: JSON.stringify({ shipment_id: "synthetic" }),
      headers: {
        "content-type": "application/json",
        "x-request-id": requestId,
        traceparent: incomingTraceparent,
      },
    });
    const immutableHeaders = new Headers(request.headers);
    Object.defineProperty(immutableHeaders, "set", {
      value: () => { throw new TypeError("immutable request headers"); },
    });
    Object.defineProperty(request, "headers", { value: immutableHeaders, configurable: true });

    let observed;
    const handler = shared.withEdgeResponseContext(async (req) => {
      const cloned = req.clone();
      const textClone = req.clone();
      const arrayBufferClone = req.clone();
      observed = {
        body: req.body,
        method: req.method,
        url: req.url,
        payload: await req.json(),
        clonedPayload: await cloned.json(),
        textPayload: await textClone.text(),
        arrayBufferBytes: [...new Uint8Array(await arrayBufferClone.arrayBuffer())],
        correlation: req.headers.get("x-correlation-id"),
        traceparent: req.headers.get("traceparent"),
      };
      return new Response(JSON.stringify({ ok: true, observed: { shipment_id: observed.payload.shipment_id } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const response = await handler(request);
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(observed).toMatchObject({
      method: "POST",
      url: "https://edge.example.test/context",
      payload: { shipment_id: "synthetic" },
      clonedPayload: { shipment_id: "synthetic" },
      textPayload: JSON.stringify({ shipment_id: "synthetic" }),
      arrayBufferBytes: expect.any(Array),
      correlation: requestId,
    });
    expect(observed.arrayBufferBytes.length).toBeGreaterThan(0);
    expect(observed.traceparent).toMatch(new RegExp(`^00-${traceId}-[0-9a-f]{16}-01$`));
    expect(observed.body).toBeTruthy();
    expect(response.headers.get("x-correlation-id")).toBe(requestId);
    expect(response.headers.get("traceparent")).toBe(observed.traceparent);
    expect(body).toMatchObject({
      ok: true,
      observed: { shipment_id: "synthetic" },
      correlation_id: requestId,
      request_id: requestId,
    });
  });

  test("passes through binary upstream errors and preserves transport headers", async () => {
    const request = new Request("https://edge.example.test");
    const handler = shared.withEdgeResponseContext(async () => new Response(new Uint8Array([1, 2, 3]), {
      status: 502,
      headers: { "content-type": "application/octet-stream", "content-length": "3", "x-upstream": "kept" },
    }));
    const response = await handler(request);
    expect(response.status).toBe(502);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-length")).toBe("3");
    expect(response.headers.get("x-upstream")).toBe("kept");
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3]);
  });

  test("passes through JSON arrays without wrapping or dropping headers", async () => {
    const request = new Request("https://edge.example.test");
    const handler = shared.withEdgeResponseContext(async () => new Response("[1,2]", {
      status: 200,
      headers: { "content-type": "application/json", "content-length": "5", "x-upstream": "kept" },
    }));
    const response = await handler(request);
    expect(response.headers.get("content-length")).toBe("5");
    expect(response.headers.get("x-upstream")).toBe("kept");
    expect(await response.json()).toEqual([1, 2]);
  });

  test("explicitly passes through upstream JSON errors without local sanitization", async () => {
    const requestId = "6b4f7e20-8e4a-4d4c-9f9b-2a3f16c77d41";
    const request = new Request("https://edge.example.test", { headers: { "x-request-id": requestId } });
    const upstream = shared.markEdgeResponsePassThrough(new Response(
      JSON.stringify({ message: "provider detail", error: { code: "provider_failure" } }),
      { status: 502, headers: { "content-type": "application/json", "content-length": "65", "x-upstream": "kept" } },
    ));
    const response = await shared.withEdgeResponseContext(async () => upstream)(request);
    expect(response.status).toBe(502);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("content-length")).toBe("65");
    expect(response.headers.get("x-upstream")).toBe("kept");
    expect(response.headers.get("x-request-id")).toBe(requestId);
    await expect(response.json()).resolves.toMatchObject({ message: "provider detail" });
  });

  test("fails closed when a request has no headers", async () => {
    const handler = shared.withEdgeResponseContext(async () => { throw new Error("must not run"); });
    const response = await handler({});
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ ok: false, error: { code: "request_context_failed" } });
  });

  test("keeps all legacy smoke probes on stable envelope reason codes", () => {
    for (const name of ["api-caller", "webhook-receiver", "label-renderer", "ui-resource-download", "api-gateway", "fieldops-android-integrity-submit", "fieldops-android-integrity-verify"]) {
      expect(registry.dev_smoke[name]).toMatchObject({ field: "error.code", value: expect.any(String) });
    }
    expect(registry.dev_smoke["api-caller"].value).toBe("authorization_failed");
    expect(registry.dev_smoke["label-renderer"].value).toBe("authorization_failed");
    expect(registry.dev_smoke["fieldops-android-integrity-submit"].value).toBe("authentication_required");
    expect(registry.dev_smoke["fieldops-android-integrity-verify"].value).toBe("authentication_required");
  });

  test("canonical IDs win over response body IDs and nested exception fields", async () => {
    const requestId = "6b4f7e20-8e4a-4d4c-9f9b-2a3f16c77d41";
    const request = new Request("https://edge.example.test", { headers: { "x-request-id": requestId } });
    const handler = shared.withEdgeResponseContext(async () => new Response(JSON.stringify({
      code: "db_failure",
      message: "raw top-level exception",
      error: { code: "SELECT password FROM users", message: "raw nested exception", details: "raw details", hint: "raw hint", safe: { domain: "kept" } },
      request_id: "550e8400-e29b-41d4-a716-446655440000",
    }), { status: 502, headers: { "content-type": "application/json" } }));
    const response = await handler(request);
    const body = await response.json();
    expect(response.headers.get("x-request-id")).toBe(requestId);
    expect(body.request_id).toBe(requestId);
    expect(body.correlation_id).toBe(requestId);
    expect(body.trace_id).toMatch(/^[0-9a-f]{32}$/i);
    expect(body.error).toEqual({ code: "http_502", safe: { domain: "kept" } });
    expect(JSON.stringify(body)).not.toContain("raw top-level exception");
    expect(JSON.stringify(body)).not.toContain("raw nested exception");
  });

  test("preserves validated domain IDs on successful JSON and replaces invalid IDs", async () => {
    const transportId = "6b4f7e20-8e4a-4d4c-9f9b-2a3f16c77d41";
    const domainId = "550e8400-e29b-41d4-a716-446655440000";
    const request = new Request("https://edge.example.test", { headers: { "x-request-id": transportId } });
    const response = await shared.withEdgeResponseContext(async () => new Response(JSON.stringify({
      ok: true, request_id: domainId, correlation_id: domainId, value: "kept",
    }), { headers: { "content-type": "application/json" } }))(request);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, request_id: domainId, correlation_id: domainId, value: "kept" });
    expect(response.headers.get("x-request-id")).toBe(transportId);

    const invalid = await shared.withEdgeResponseContext(async () => new Response(JSON.stringify({
      ok: true, request_id: "forged", correlation_id: "forged",
    }), { headers: { "content-type": "application/json" } }))(request);
    await expect(invalid.json()).resolves.toMatchObject({
      request_id: transportId, correlation_id: transportId,
    });
  });

  test("strips nested diagnostics while retaining safe messages", async () => {
    const requestId = "6b4f7e20-8e4a-4d4c-9f9b-2a3f16c77d41";
    const request = new Request("https://edge.example.test", { headers: { "x-request-id": requestId } });
    const response = await shared.withEdgeResponseContext(async () => new Response(JSON.stringify({
      error: {
        code: "invalid_image",
        message: "The uploaded image is invalid",
        nested: { message: "private database detail", details: "raw details", safe: true },
      },
    }), { status: 400, headers: { "content-type": "application/json" } }))(request);
    const body = await response.json();
    expect(body.error).toEqual({ code: "invalid_image", message: "The uploaded image is invalid", nested: { safe: true } });
    expect(JSON.stringify(body)).not.toContain("private database detail");
    expect(JSON.stringify(body)).not.toContain("raw details");
  });

  test.each([
    [400, "invalid_json_payload", "Invalid JSON payload", "Invalid JSON payload"],
    [400, "invalid_json_payload", "Invalid JSON payload: diagnostic", { code: "http_400" }],
    [400, "different", "Invalid JSON payload", { code: "http_400" }],
    [500, "invalid_json_payload", "Invalid JSON payload", { code: "http_500" }],
  ])("only restores the exact public JSON error for %i %s %s", async (status, code, error, expected) => {
    const request = new Request("https://edge.example.test");
    const response = await shared.withEdgeResponseContext(() => Response.json({
      code, error, message: "private diagnostic", details: { raw: "diagnostic" },
    }, { status }))(request);
    const body = await response.json();
    expect(body.error).toEqual(expected);
    expect(body.request_id).toBe(response.headers.get("x-request-id"));
    expect(JSON.stringify(body)).not.toContain("diagnostic");
  });

  test("sanitizes textual non-JSON failures locally", async () => {
    const request = new Request("https://edge.example.test");
    const response = await shared.withEdgeResponseContext(async () => new Response(
      "private upstream diagnostic", { status: 502, headers: { "content-type": "text/plain" } },
    ))(request);
    const body = JSON.parse(await response.text());
    expect(JSON.stringify(body)).not.toContain("private upstream diagnostic");
    expect(body).toMatchObject({ ok: false, error: { code: "edge.response.invalid_body" } });
  });

  test.each([
    ["raw auth message", JSON.stringify({ error: "Unauthorized role" }), "http_500"],
    ["nested exception message", JSON.stringify({ error: { message: "private database detail" } }), "http_500"],
    ["malformed JSON", "{\"error\":\"private database detail\"", "edge.response.invalid_json"],
    ["raw text", "private database detail", "edge.response.invalid_json"],
  ])("normalizes %s into the safe error envelope", async (_label, payload, expectedCode) => {
    const requestId = "6b4f7e20-8e4a-4d4c-9f9b-2a3f16c77d41";
    const request = new Request("https://edge.example.test", {
      headers: { "x-request-id": requestId },
    });
    const handler = shared.withEdgeResponseContext(async () => new Response(payload, {
      status: 500,
      headers: { "content-type": "application/json" },
    }));

    const response = await handler(request);
    const body = await response.json();
    expect(response.status).toBe(500);
    expect(body).toMatchObject({
      ok: false,
      error: { code: expectedCode },
      correlation_id: requestId,
      request_id: requestId,
      trace_id: expect.any(String),
    });
    expect(body.error.message).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("Unauthorized role");
    expect(JSON.stringify(body)).not.toContain("private database detail");
  });

  test("keeps only stable reason codes from legacy error bodies", async () => {
    const request = new Request("https://edge.example.test", {
      headers: { "x-request-id": "6b4f7e20-8e4a-4d4c-9f9b-2a3f16c77d41" },
    });
    const handler = shared.withEdgeResponseContext(async () => new Response(
      JSON.stringify({ error: { message: "private detail" } }),
      { status: 401, headers: { "content-type": "application/json" } },
    ));
    const body = await (await handler(request)).json();
    expect(body.error).toEqual({ code: "http_401" });
    expect(body.message).toBeUndefined();
  });

  test("named entrypoints never interpolate auth or exception messages into responses", () => {
    const apiCaller = fs.readFileSync(path.join(root, "supabase/functions/api-caller/index.ts"), "utf8");
    const resourceImport = fs.readFileSync(path.join(root, "supabase/functions/resource-import-studio/index.ts"), "utf8");
    expect(apiCaller).not.toMatch(/error:\s*auth\.message/);
    expect(apiCaller).not.toMatch(/error:\s*operationAuth\.message/);
    expect(apiCaller).not.toMatch(/JSON\.stringify\(\{ error: err\.message/);
    expect(resourceImport).not.toMatch(/const message = error instanceof Error \? error\.message/);
  });

  test("rate limits at the boundary, isolates origin and IP keys, and remains bounded", () => {
    const limiter = shared.createEdgeRateLimiter({ limit: 2, windowMs: 1_000, maxEntries: 2 });
    const request = (ip, origin) => new Request("https://edge.example.test", {
      headers: { "cf-connecting-ip": ip, origin },
    });
    const first = request("192.0.2.1", "https://sign.example.test");
    expect(limiter.check(first, 0).allowed).toBe(true);
    expect(limiter.check(first, 1).allowed).toBe(true);
    expect(limiter.check(first, 2)).toMatchObject({ allowed: false, retryAfterSeconds: 1 });
    expect(limiter.check(request("192.0.2.1", "https://other.example.test"), 2).allowed).toBe(true);
    expect(limiter.check(request("192.0.2.2", "https://sign.example.test"), 2).allowed).toBe(true);
    expect(limiter.size()).toBeLessThanOrEqual(2);
    expect(limiter.check(first, 1_001).allowed).toBe(true);

    const full = shared.createEdgeRateLimiter({ limit: 1, windowMs: 1_000, maxEntries: 1 });
    expect(full.check(first, 0).allowed).toBe(true);
    expect(full.check(first, 1).allowed).toBe(false);
  });

  test("contactless keeps the database five-attempt guard and uses structured failure paths", () => {
    const contactless = fs.readFileSync(
      path.join(root, "supabase/functions/contactless-pod-intake/index.ts"), "utf8",
    );
    const migration = fs.readdirSync(path.join(root, "supabase/migrations"))
      .filter((name) => name.includes("contactless_delivery_signing_links"))
      .map((name) => fs.readFileSync(path.join(root, "supabase/migrations", name), "utf8"))
      .join("\n");
    expect(contactless).toContain("createEdgeRateLimiter");
    expect(contactless).toContain('respond(429, "rate_limited")');
    expect(contactless).toContain('respond(400, "invalid_signature")');
    expect(migration).toContain("s.attempt_count < 5");
  });

  test("contactless rejection responses are safe and carry correlation/request IDs", async () => {
    const requestId = "d4edc0de-4f2f-4e46-8d22-7a0e9d95a913";
    const handler = loadHandler("contactless-pod-intake", { CONTACTLESS_POD_SIGNING_ORIGIN: "https://sign.example.test" });
    const response = await handler(new Request("https://edge.example.test", {
      method: "POST",
      headers: {
        origin: "https://sign.example.test",
        "x-request-id": requestId,
        "x-forwarded-for": "192.0.2.55",
        "x-signing-token": "bad",
      },
    }));
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(response.headers.get("x-correlation-id")).toBe(requestId);
    expect(response.headers.get("x-request-id")).toBe(requestId);
    expect(body).toMatchObject({ ok: false, error: { code: "invalid_signing_token" }, correlation_id: requestId, request_id: requestId });
    expect(body.error.message).toBeUndefined();

    const denied = await loadHandler("contactless-pod-intake", { CONTACTLESS_POD_SIGNING_ORIGIN: "https://sign.example.test" })(
      new Request("https://edge.example.test", { method: "POST", headers: { origin: "https://evil.example.test" } }),
    );
    expect(denied.status).toBe(403);
    expect((await denied.json()).error.code).toBe("origin_not_allowed");
  });
});
