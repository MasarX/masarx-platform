const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const sdk = require("@supabase/supabase-js");
const registry = require("../../../config/edge/functions.json");

const worker = "tenant-storage-erasure";
const url = "https://gateway.example.test";
const endpoint = url + "/functions/v1/" + worker;
const jwt = role => ["header", Buffer.from(JSON.stringify({ role })).toString("base64url"), "signature"].join(".");
const secret = Buffer.from("synthetic dedicated worker credential").toString("base64url");
const serviceKey = jwt("service_role");
const tokenHeader = "x-tenant-storage-erasure-token";
const leaseHeader = "x-tenant-storage-lease";
const requestId = "cdef0000-0000-4000-8000-000000000011";
const org = "abcd0000-0000-4000-8000-000000000012";
const lease = n => ({
  id: "00000000-0000-4000-8000-00000000002" + n,
  organization_id: org,
  bucket_id: "private-files",
  object_name: org + "/proof-" + n + ".pdf",
  attempts: n,
  lease_token: "00000000-0000-4000-8000-00000000003" + n,
});
const row = lease(1);
const fence = { p_id: row.id, p_lease_token: row.lease_token };
const claim = "/rest/v1/rpc/tenant_storage_claim_deletions_v1";
const authorize = "/rest/v1/rpc/tenant_storage_authorize_deletion_v1";
const storagePath = item => "/storage/v1/object/" + item.bucket_id + "/" + item.object_name;
const remove = storagePath(row);
const record = "/rest/v1/rpc/tenant_storage_record_deletion_v1";
const removed = { message: "Successfully deleted" };
let shared;
let source;
beforeAll(async () => {
  shared = await import("../../../supabase/functions/_shared/mod.mjs");
  source = ts.transpileModule(readFileSync(resolve(__dirname, "../../../supabase/functions", worker, "index.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
});
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

// A synthetic verifier exercises the lease loop while the deployed worker is disabled.
function loadWithVerifier(overrides = {}, env = {}, verify = () => true) {
  return load(overrides, env, { file: verify, "s3-unversioned": verify });
}

function load(overrides = {}, env = {}, verifiers) {
  const settings = { SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: serviceKey, TENANT_STORAGE_ERASURE_TOKEN: secret,
    TENANT_STORAGE_ERASURE_BACKEND: "file", ...env };
  const answers = { [claim]: [row], [authorize]: true, [remove]: removed, [record]: true, ...overrides };
  const calls = [];
  const transport = async (input, init) => {
    const path = new URL(input).pathname;
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({ url: String(input), path, ...init, headers: new Headers(init.headers), body });
    const result = answers[path];
    if (typeof result === "function") return result(body, init.signal);
    return Response.json(result);
  };
  let handler;
  const deno = { serve: fn => { handler = fn; }, env: { get: name => settings[name] } };
  const context = {
    Deno: deno, URL, Request, Response, TextEncoder, AbortController, setTimeout, clearTimeout,
    performance, fetch: transport, atob,
  };
  const entrypoint = {};
  vm.runInNewContext(`(function(require,exports){${source}\n})`, context)(name => {
    if (name === "./_shared/mod.mjs") {
      // The shared environment reader runs in its own realm.
      return { ...shared, readEnv(primary, fallback) {
        globalThis.Deno = deno;
        try { return shared.readEnv(primary, fallback); } finally { delete globalThis.Deno; }
      } };
    }
    if (name === "node:crypto") return require("node:crypto");
    if (name === "npm:@supabase/supabase-js@" + require("@supabase/supabase-js/package.json").version) return sdk;
    throw new Error("Unexpected module " + name);
  }, entrypoint);
  if (verifiers) handler = shared.withEdgeResponseContext(req => entrypoint.handleErasure(req, verifiers));
  async function send({ method = "POST", headers, query = "", body } = {}) {
    const response = await handler(new Request(endpoint + query, {
      method, body, duplex: "half",
      headers: { authorization: "Bearer " + jwt("anon"), [tokenHeader]: secret, "x-request-id": requestId, ...headers },
    }));
    expect(response.headers.get("x-correlation-id")).toBe(requestId);
    expect(response.headers.has(leaseHeader)).toBe(false);
    const json = await response.json();
    expect(json).toMatchObject({ correlation_id: requestId, request_id: requestId });
    for (const value of [org, row.lease_token, secret, serviceKey, "sensitive detail"]) {
      expect(JSON.stringify(json)).not.toContain(value);
    }
    return { status: response.status, ...json };
  }
  return { calls, send };
}

test("registered behind native JWT admission with a non-mutating DEV smoke", () => {
  expect(registry.functions.filter(entry => entry.name === worker)).toEqual([{
    name: worker, enabled: true, auth_mode: "supabase_jwt", surface: "internal",
    route: {
      path: new URL(endpoint).pathname, methods: ["POST"], version: "v1", auth: "supabase_jwt",
      deprecated: false, sunset: null, description: expect.stringMatching(/\S/),
    },
  }]);
  expect(registry.public_api_catalog?.some(entry => entry.name === worker)).toBeFalsy();
  expect(registry.dev_smoke[worker]).toMatchObject({ method: "GET", status: 405 });
});

test.each(["file", "s3-unversioned"])("pinned %s lacks companion proof and must not even claim", async backend => {
  const app = load({ [remove]: removed }, { TENANT_STORAGE_ERASURE_BACKEND: backend });
  expect(await app.send()).toMatchObject({ status: 503, ok: false, error: { code: "worker_unconfigured" } });
  expect(app.calls).toEqual([]);
});

test.each(["file", "s3-unversioned"])("a payload-only 200 cannot credit a %s companion", async backend => {
  const verify = jest.fn(() => false);
  const app = loadWithVerifier({ [remove]: removed }, { TENANT_STORAGE_ERASURE_BACKEND: backend }, verify);
  expect(await app.send()).toMatchObject({ status: 502, ok: false, failed: 1, deleted: 0 });
  expect(verify).toHaveBeenCalledWith(row, expect.any(Headers));
  expect(app.calls.map(call => call.path)).toEqual([claim, authorize, remove, record]);
  expect(app.calls.at(-1).body).toEqual({ ...fence, p_success: false, p_error: "storage_delete_failed" });
});

test.each([() => "true", () => null, () => { throw new Error("sensitive detail"); }])(
  "ambiguous or unavailable companion verification fails closed (%#)", async verify => {
    const app = loadWithVerifier({}, {}, verify);
    expect(await app.send()).toMatchObject({ status: 502, ok: false, failed: 1, deleted: 0 });
    expect(app.calls.at(-1).body).toEqual({ ...fence, p_success: false, p_error: "storage_delete_failed" });
  },
);

test("only the exact lease with verified companion removal receives credit", async () => {
  const next = lease(2);
  const app = loadWithVerifier({
    [claim]: [row, next], [storagePath(next)]: removed,
  }, {}, item => item.lease_token === next.lease_token);
  expect(await app.send()).toMatchObject({ status: 502, ok: false, failed: 1, deleted: 1 });
  expect(app.calls.filter(call => call.path === record).map(call => call.body)).toEqual([
    { ...fence, p_success: false, p_error: "storage_delete_failed" },
    { p_id: next.id, p_lease_token: next.lease_token, p_success: true, p_error: null },
  ]);
});

test.each([
  [{ method: "OPTIONS" }, {}, 405],
  [{ method: "GET" }, {}, 405],
  [{ headers: { origin: url } }, {}, 401],
  [{ headers: { authorization: "" } }, {}, 401],
  [{ headers: { [tokenHeader]: "" } }, {}, 401],
  [{ headers: { [tokenHeader]: secret.slice(1) + "-" } }, {}, 401],
  [{ headers: { [tokenHeader]: "", authorization: "Bearer " + serviceKey, apikey: serviceKey } }, {}, 401],
  [{}, { TENANT_STORAGE_ERASURE_TOKEN: "" }, 401],
  [{}, { SUPABASE_ANON_KEY: secret }, 401],
  [{ headers: { [tokenHeader]: "short" } }, { TENANT_STORAGE_ERASURE_TOKEN: "short" }, 401],
])("rejects invalid methods and credentials on the registered handler (%#)", async (request, env, status) => {
  const app = load({}, env);
  expect(await app.send(request)).toMatchObject({ ok: false, status });
  expect(app.calls).toEqual([]);
});

test.each([
  [{}, { SUPABASE_SERVICE_ROLE_KEY: "" }, 503],
  [{}, { SUPABASE_SERVICE_ROLE_KEY: secret }, 503],
  [{}, { TENANT_STORAGE_ERASURE_BACKEND: undefined }, 503],
  [{}, { TENANT_STORAGE_ERASURE_BACKEND: "s3" }, 503],
  [{}, { TENANT_STORAGE_ERASURE_BACKEND: "s3-versioned" }, 503],
  [{}, { SUPABASE_URL: "" }, 503],
  [{}, { EDGE_ENVIRONMENT: "prod" }, 503],
  [{}, { EDGE_ENVIRONMENT: "prod", EDGE_SUPABASE_URL: "http://gateway.example.test" }, 503],
  [{}, { EDGE_SUPABASE_URL: url + "/other" }, 503],
  [{ query: "?limit=500" }, {}, 400],
  [{ body: JSON.stringify({ organization_id: org }) }, {}, 400],
  [{ body: JSON.stringify({ object_name: "anything" }) }, {}, 400],
  [{ body: "[]" }, {}, 400],
  [{ body: "{" }, {}, 400],
  [{ body: " ".repeat(65) }, {}, 400],
])("denies unsupported input or missing credentials before any RPC (%#)", async (request, env, status) => {
  const app = loadWithVerifier({}, env);
  expect(await app.send(request)).toMatchObject({ ok: false, status });
  expect(app.calls).toEqual([]);
});

test("a bulk 200 naming the exact key cannot mask a failed single-object backend delete", async () => {
  const path = "/storage/v1/object/" + row.bucket_id + "/" + row.object_name;
  const app = loadWithVerifier({
    ["/storage/v1/object/" + row.bucket_id]: [{ name: row.object_name }],
    [path]: () => Response.json({ message: "sensitive detail" }, { status: 500 }),
  }, { TENANT_STORAGE_ERASURE_BACKEND: "s3-unversioned" });
  expect(await app.send()).toMatchObject({ status: 502, deleted: 0, failed: 1 });
  expect(app.calls.map(call => call.path)).toEqual([claim, authorize, path, record]);
  expect(app.calls.at(-1).body).toEqual({ ...fence, p_success: false, p_error: "storage_delete_failed" });
});

test.each(["file", "s3-unversioned"])("one exact Storage DELETE between api fences with verified %s cleanup", async backend => {
  const app = loadWithVerifier({}, { EDGE_SUPABASE_URL: url, SUPABASE_URL: "", EDGE_SUPABASE_SERVICE_ROLE_KEY: serviceKey,
    SUPABASE_SERVICE_ROLE_KEY: "", EDGE_ENVIRONMENT: "prod", TENANT_STORAGE_ERASURE_BACKEND: backend });
  expect(await app.send({ body: "{}", headers: { [leaseHeader]: lease(2).lease_token } }))
    .toMatchObject({ status: 200, ok: true, claimed: 1, deleted: 1, failed: 0 });
  expect(app.calls.map(({ path, method, body }) => [path, method, body])).toEqual([
    [claim, "POST", { p_limit: 4 }],
    [authorize, "POST", fence],
    [remove, "DELETE", undefined],
    [record, "POST", { ...fence, p_success: true, p_error: null }],
  ]);
  for (const call of app.calls) {
    expect(call.url).toBe(url + call.path);
    expect(call.redirect).toBe("error");
    expect(call.signal.aborted).toBe(false);
    expect(call.headers.get("apikey")).toBe(serviceKey);
    expect(call.headers.get("authorization")).toBe("Bearer " + serviceKey);
    expect(call.headers.has(tokenHeader)).toBe(false);
    expect(call.headers.get(leaseHeader)).toBe(call.path === remove ? row.lease_token : null);
    if (call.path !== remove) expect(call.headers.get("content-profile")).toBe("api");
  }
});

test("empty or dead ledger work causes no removal", async () => {
  const app = loadWithVerifier({ [claim]: [] });
  expect(await app.send()).toMatchObject({ ok: true, claimed: 0, deleted: 0 });
  expect(app.calls.map(call => call.path)).toEqual([claim]);
});

test("a caller-supplied lease cannot override a revoked legacy application authorization", async () => {
  const app = loadWithVerifier({
    [claim]: [{ ...row, bucket_id: "fieldops-evidence", object_name: "driver-applications/" + requestId.toUpperCase() + "/photo.jpg" }],
    [authorize]: false,
  });
  expect(await app.send({ headers: { [leaseHeader]: lease(2).lease_token } }))
    .toMatchObject({ status: 200, skipped: 1, deleted: 0 });
  expect(app.calls.map(call => [call.path, call.headers.get(leaseHeader)])).toEqual([[claim, null], [authorize, null]]);
  expect(app.calls[1].body).toEqual(fence);
});

test("a Storage lease rejection records only a safe failure and does not retry the DELETE", async () => {
  const app = loadWithVerifier({ [remove]: () => Response.json({ message: row.lease_token }, { status: 403 }) });
  expect(await app.send()).toMatchObject({ status: 502, failed: 1, deleted: 0 });
  expect(app.calls.map(call => [call.path, call.headers.get(leaseHeader)])).toEqual([
    [claim, null], [authorize, null], [remove, row.lease_token], [record, null],
  ]);
  expect(app.calls[3].body).toEqual({ ...fence, p_success: false, p_error: "forbidden" });
});

test.each([
  ["labels", "bundles/" + org + "/label.pdf"],
  ["labels", "bundles/" + org.toUpperCase() + "/Label.PDF"],
  ["fieldops-evidence", "driver-applications/" + requestId + "/file.jpg"],
  ["fieldops-evidence", "driver-applications/" + requestId.toUpperCase() + "/File.JPG"],
])("preserves the exact ledger-authorized legacy key in %s", async (bucket_id, object_name) => {
  const path = "/storage/v1/object/" + bucket_id + "/" + object_name;
  const app = loadWithVerifier({ [claim]: [{ ...row, bucket_id, object_name }], [path]: removed });
  expect(await app.send()).toMatchObject({ status: 200, deleted: 1 });
  expect(app.calls.map(call => call.path)).toEqual([claim, authorize, path, record]);
  expect(app.calls[2].url).toBe(url + path);
  expect(app.calls[2].body).toBeUndefined();
});

test("mixed-case legacy UUIDs leave adjacent canonical leases processable and all keys byte-exact", async () => {
  const rows = [
    row,
    { ...lease(2), bucket_id: "labels", object_name: "bundles/" + org.replace("ab", "AB") + "/One/PDF.pdf" },
    { ...lease(3), bucket_id: "fieldops-evidence", object_name: "driver-applications/" + requestId.toUpperCase() + "/Two.JPG" },
    lease(4),
  ];
  const app = loadWithVerifier({
    [claim]: rows,
    ...Object.fromEntries(rows.map(item => [storagePath(item), removed])),
  });
  expect(await app.send()).toMatchObject({ status: 200, claimed: 4, deleted: 4, failed: 0, unconfirmed: 0 });
  expect(app.calls.slice(1).map(({ path, body }) => [path, body])).toEqual(rows.flatMap(item => {
    const leaseArgs = { p_id: item.id, p_lease_token: item.lease_token };
    return [
      [authorize, leaseArgs],
      [storagePath(item), undefined],
      [record, { ...leaseArgs, p_success: true, p_error: null }],
    ];
  }));
});

test.each([
  null, {}, [null], [row, row], [row, { ...lease(2), object_name: row.object_name }],
  [row, { ...lease(2), lease_token: row.lease_token }], [1, 2, 3, 4, 5].map(lease),
  ...[{ id: "" }, { attempts: 0 }, { organization_id: null }, { lease_token: "token" },
    { object_name: requestId + "/file" }, { object_name: "../file" }, { object_name: "test/%2f" },
    { object_name: "global/default.pdf" }, { object_name: "fonts/shared" }, { object_name: org + "/../file" },
    { bucket_id: "labels", object_name: "bundles/" + requestId + "/file" },
    { bucket_id: "labels", object_name: "bundles/" + requestId.toUpperCase() + "/file" },
    { bucket_id: "labels", object_name: "bundles/" + org.replaceAll("-", "") + "/file" },
    { bucket_id: "labels", object_name: "bundles/" + org.toUpperCase() + "/../file" },
    { bucket_id: "fieldops-evidence", object_name: "driver-applications/" + requestId.replaceAll("-", "") + "/file" },
    { bucket_id: "fieldops-evidence", object_name: "driver-applications/" + requestId.toUpperCase() + " /file" },
    { object_name: org.toUpperCase() + "/file" },
    { bucket_id: "fieldops-evidence", object_name: "driver-applications/not-a-request/file" },
    { object_name: "driver-applications/" + requestId + "/file" },
    { object_name: "a//b" }, { object_name: "file?query" }, { bucket_id: "external_url" },
    { bucket_id: "../other" }].map(change => [row, { ...lease(2), ...change }]),
].map(value => [value]))("refuses a malformed or duplicate batch before any mutation (%#)", async value => {
  const app = loadWithVerifier({ [claim]: value });
  expect(await app.send()).toMatchObject({ status: 502, ok: false, error: { code: "invalid_claim" } });
  expect(app.calls.map(call => call.path)).toEqual([claim]);
});

const unavailable = () => Response.json({ message: "sensitive detail" }, { status: 503 });
const disconnected = () => { throw new Error("sensitive detail"); };

test.each([disconnected, unavailable, () => Response.json([], { status: 404 })])("never retries an ambiguous claim (%#)", async answer => {
  const app = loadWithVerifier({ [claim]: answer });
  expect(await app.send()).toMatchObject({ status: 502, ok: false, error: { code: "claim_failed" } });
  expect(app.calls.map(call => call.path)).toEqual([claim]);
});

test.each([false, null, "true", 1, { allowed: true }, unavailable, disconnected])(
  "only literal true authorizes deletion after claim (%#)", async answer => {
    const app = loadWithVerifier({ [authorize]: answer });
    expect(await app.send()).toMatchObject(answer === false
      ? { status: 200, skipped: 1, deleted: 0 }
      : { status: 502, ok: false, unconfirmed: 1, deleted: 0 });
    expect(app.calls.map(call => call.path)).toEqual([claim, authorize]);
  },
);

test.each([
  [[], "storage_delete_failed"],
  [null, "storage_delete_failed"],
  [[{ name: "other" }], "storage_delete_failed"],
  [[{ name: row.object_name, bucket_id: "other" }], "storage_delete_failed"],
  [[{ name: row.object_name, is_delete_marker: true }], "storage_delete_failed"],
  [[{ name: row.object_name }], "storage_delete_failed"],
  [[{ name: row.object_name }, { name: row.object_name }], "storage_delete_failed"],
  [{ message: "deleted" }, "storage_delete_failed"],
  [{ ...removed, Errors: [{ code: "AccessDenied" }] }, "storage_delete_failed"],
  [{ ...removed, is_delete_marker: true }, "storage_delete_failed"],
  [() => new Response(null, { status: 204 }), "storage_delete_failed"],
  [() => Response.json(removed, { status: 202 }), "storage_delete_failed"],
  [() => Response.json({ code: "NoSuchKey" }, { status: 404 }), "missing_object"],
  [() => Response.json({ code: "NoSuchBucket" }, { status: 404 }), "storage_delete_failed"],
  [() => new Response(null, { status: 403 }), "forbidden"],
  [() => new Response(null, { status: 429 }), "rate_limited"],
  [() => new Response(null, { status: 504 }), "timeout"],
  [unavailable, "storage_delete_failed"],
  [disconnected, "storage_delete_failed"],
])("records a safe durable failure on unconfirmed removal (%#)", async (answer, reason) => {
  const app = loadWithVerifier({ [remove]: answer });
  expect(await app.send()).toMatchObject({ status: 502, ok: false, deleted: 0, unconfirmed: 0,
    failed: Number(reason !== "missing_object"), missing: Number(reason === "missing_object") });
  expect(app.calls.map(call => call.path)).toEqual([claim, authorize, remove, record]);
  expect(app.calls[3].body).toEqual({ ...fence, p_success: false, p_error: reason });
});

test.each([false, "true", null, unavailable, disconnected])("a lost or rejected record never credits success (%#)", async answer => {
  const app = loadWithVerifier({ [record]: answer });
  expect(await app.send()).toMatchObject({ status: 502, deleted: 0, unconfirmed: 1 });
  expect(app.calls.map(call => call.path)).toEqual([claim, authorize, remove, record]);
});

test("a replay after a lost ACK needs fresh DB approval and cannot credit unverified absence", async () => {
  const app = loadWithVerifier({
    [claim]: jest.fn().mockReturnValueOnce(Response.json([row])).mockReturnValueOnce(Response.json([{ ...row,
      attempts: 2, lease_token: lease(2).lease_token }])),
    [authorize]: jest.fn().mockReturnValueOnce(Response.json(true)).mockReturnValueOnce(Response.json(false)),
    [record]: disconnected,
  });
  expect(await app.send()).toMatchObject({ status: 502, deleted: 0 });
  expect(await app.send()).toMatchObject({ status: 200, skipped: 1, deleted: 0 });
  expect(app.calls.map(call => call.path)).toEqual([claim, authorize, remove, record, claim, authorize]);
  expect(app.calls.at(-1).body.p_lease_token).toBe(lease(2).lease_token);
});

test("revoked, failed, and healthy leases are isolated in the same batch", async () => {
  const app = loadWithVerifier({
    [claim]: [row, lease(2), lease(3)],
    [authorize]: ({ p_id }) => Response.json(p_id !== row.id),
    [storagePath(lease(2))]: unavailable,
    [storagePath(lease(3))]: removed,
  });
  expect(await app.send()).toMatchObject({ status: 502, claimed: 3, deleted: 1, skipped: 1, failed: 1, unconfirmed: 0 });
  expect(app.calls.map(call => call.path)).toEqual([
    claim, authorize, authorize, storagePath(lease(2)), record, authorize, storagePath(lease(3)), record,
  ]);
  expect(app.calls.filter(call => call.method === "DELETE").map(call => call.headers.get(leaseHeader)))
    .toEqual([lease(2).lease_token, lease(3).lease_token]);
  expect(app.calls.filter(call => call.path === record).map(call => call.body)).toEqual([
    { p_id: lease(2).id, p_lease_token: lease(2).lease_token, p_success: false, p_error: "storage_delete_failed" },
    { p_id: lease(3).id, p_lease_token: lease(3).lease_token, p_success: true, p_error: null },
  ]);
});

const hang = () => new Promise(() => {});
const stalledBody = () => new Response(new ReadableStream({ start() {} }));
test.each([claim, authorize, remove, record].flatMap(path => [[path, hang], [path, stalledBody]]))(
  "caps %s at headers and body, even when cancellation is ignored (%#)", async (path, stall) => {
    const app = loadWithVerifier({ [path]: stall });
    const pending = app.send();
    await jest.advanceTimersByTimeAsync(2000);
    expect(await pending).toMatchObject({ ok: false, status: path === claim ? 504 : 502 });
    expect(app.calls.find(call => call.path === path).signal.aborted).toBe(true);
    expect(app.calls.map(call => call.path)).toEqual(path === claim ? [claim] :
      path === authorize ? [claim, authorize] : [claim, authorize, remove, record]);
    if (path === remove) expect(app.calls.at(-1).body).toEqual({ ...fence, p_success: false, p_error: "timeout" });
  },
);

test("late authorization cannot launch a detached DELETE", async () => {
  let resume;
  const app = loadWithVerifier({ [authorize]: () => new Promise(resolve => { resume = resolve; }) });
  const pending = app.send();
  await jest.advanceTimersByTimeAsync(2000);
  expect(await pending).toMatchObject({ status: 502, unconfirmed: 1 });
  resume(Response.json(true));
  await jest.advanceTimersByTimeAsync(0);
  expect(app.calls.map(call => call.path)).toEqual([claim, authorize]);
});

test("a stalled request body times out before claim", async () => {
  const app = loadWithVerifier();
  const pending = app.send({ body: stalledBody().body });
  await jest.advanceTimersByTimeAsync(2000);
  expect(await pending).toMatchObject({ status: 408 });
  expect(app.calls).toEqual([]);
});

test("a full slow batch stays within the total budget and isolates independent leases", async () => {
  const rows = [1, 2, 3, 4].map(lease);
  const replies = [];
  const defer = () => {
    const reply = Promise.withResolvers();
    replies.push(reply);
    return reply.promise;
  };
  const app = loadWithVerifier({
    [claim]: defer, [authorize]: defer, [record]: defer,
    ...Object.fromEntries(rows.map(item => [storagePath(item), hang])),
  });
  const respond = async (path, value) => {
    await jest.advanceTimersByTimeAsync(1900);
    expect(app.calls.at(-1).path).toBe(path);
    expect(replies).toHaveLength(1);
    replies.shift().resolve(Response.json(value));
  };
  const pending = app.send();
  await respond(claim, rows);
  for (const item of rows) {
    await respond(authorize, true);
    await jest.advanceTimersByTimeAsync(2000);
    expect(app.calls.at(-2).headers.get(leaseHeader)).toBe(item.lease_token);
    expect(app.calls.at(-2).signal.aborted).toBe(true);
    await respond(record, true);
  }
  expect(await pending).toMatchObject({ status: 502, claimed: 4, failed: 4, deleted: 0, unconfirmed: 0 });
  expect(performance.now()).toBe(9 * 1900 + 4 * 2000);
  expect(app.calls.filter(call => call.path === record).map(call => call.body.p_lease_token))
    .toEqual(rows.map(item => item.lease_token));
  expect(jest.getTimerCount()).toBe(0);
});
