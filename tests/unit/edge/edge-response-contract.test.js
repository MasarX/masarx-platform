const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const vm = require("vm");
const ts = require("typescript");

const root = path.join(__dirname, "../../..");
const registry = JSON.parse(fs.readFileSync(path.join(root, "config/edge/functions.json"), "utf8"));

let shared;
let contactlessCompiled;
beforeAll(async () => {
  shared = await import(pathToFileURL(path.join(root, "supabase/functions/_shared/mod.mjs")).href);
  contactlessCompiled = ts.transpileModule(
    fs.readFileSync(path.join(root, "supabase/functions/contactless-pod-intake/index.ts"), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
});

function loadContactless(env = {}) {
  let handler;
  vm.runInNewContext(`(function(require,exports){${contactlessCompiled}\n})`, {
    Request, Response, Headers, Set, Uint8Array, DataView, TextDecoder, AbortSignal, URL,
    crypto: globalThis.crypto,
    Deno: { serve: (candidate) => { handler = candidate; }, env: { get: (key) => env[key] || "" } },
  })(specifier => {
    if (specifier === "./_shared/mod.mjs") return shared;
    throw new Error(`Unexpected import: ${specifier}`);
  }, {});
  return handler;
}

describe("registry-wide Edge response contract", () => {
  test("loads all enabled registry entries and resolves a native entrypoint for each", () => {
    expect(registry.functions).toHaveLength(29);
    for (const entry of registry.functions) {
      expect(entry).toMatchObject({ name: expect.any(String), enabled: true });
      const entrypoint = path.join(root, "supabase/functions", entry.name, "index.ts");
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
    expect(body.error).toEqual({ code: "invalid_input_unsafe_detail" });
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
      JSON.stringify({ error: { code: "missing_authorization", message: "private detail" } }),
      { status: 401, headers: { "content-type": "application/json" } },
    ));
    const body = await (await handler(request)).json();
    expect(body.error).toEqual({ code: "missing_authorization" });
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
    const handler = loadContactless({ CONTACTLESS_POD_SIGNING_ORIGIN: "https://sign.example.test" });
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

    const denied = await loadContactless({ CONTACTLESS_POD_SIGNING_ORIGIN: "https://sign.example.test" })(
      new Request("https://edge.example.test", { method: "POST", headers: { origin: "https://evil.example.test" } }),
    );
    expect(denied.status).toBe(403);
    expect((await denied.json()).error.code).toBe("origin_not_allowed");
  });
});
