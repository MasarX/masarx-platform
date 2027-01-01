const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const edge = fs.readFileSync(path.resolve(__dirname, "../../supabase/functions/scim/index.ts"), "utf8");
const scim = require("../../config/edge/functions.json").functions.find(entry => entry.name === "scim");
const root = "/functions/v1/scim";
const routes = [
  ["ServiceProviderConfig", ["GET"]],
  ["Tokens", ["POST"]],
  ["Users", ["GET", "POST"]],
  ["Users/{id}", ["GET", "PUT", "PATCH", "DELETE"]],
  ["Groups", ["GET", "POST"]],
  ["Groups/{id}", ["GET", "PATCH", "DELETE"]],
];

test("SCIM operations are internal and excluded from public API generation", () => {
  expect(scim).toMatchObject({ surface: "internal", auth_mode: "public_no_jwt", enabled: true });
  expect(scim.route).toMatchObject({ path: root, methods: ["OPTIONS"] });
  expect(scim.route.subroutes.map(({ path, methods }) => [path, methods]))
    .toEqual(routes.map(([suffix, methods]) => [`${root}/v2.0/${suffix}`, methods]));
  for (const route of [scim.route, ...scim.route.subroutes]) {
    expect(route).toMatchObject({ version: "v1", published: false, deprecated: false, description: expect.stringMatching(/\S/) });
    expect(route).not.toHaveProperty("auth_scheme");
  }
});

test("SCIM contract exposes standard resources and mutation safeguards", () => {
  assert.match(edge, /ServiceProviderConfig/);
  assert.match(edge, /Users\|Groups/);
  assert.match(edge, /Idempotency-Key is required/);
  assert.match(edge, /invalidToken/);
  assert.match(edge, /enterprise_scim_rotate_token_v1/);
  assert.doesNotMatch(edge, /from\("enterprise_scim_audit"\)/);
});

test("SCIM function never returns a bearer token except at rotation", () => {
  assert.match(edge, /token: raw/);
  assert.match(edge, /const raw = newBearerToken\(\)/);
  assert.equal((edge.match(/token: raw/g) ?? []).length, 1);
});

async function scimHandler(mutationResult) {
  const ts = require("typescript");
  const { randomUUID, webcrypto } = require("node:crypto");
  const shared = await import("../../supabase/functions/_shared/mod.mjs");
  const id = randomUUID();
  const auth = { organization_id: randomUUID(), token_id: randomUUID() };
  const client = {
    select() { return this; }, eq() { return this; }, from() { return this; },
    order() { return this; }, range() { return this; },
    data: [{ id, members: [] }],
    maybeSingle: async () => ({ data: { id } }),
    rpc: jest.fn(async name => name === "enterprise_scim_authenticate_token_v1"
      ? { data: [auth] } : mutationResult),
  };
  const code = ts.transpileModule(edge, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let handler;
  require("node:vm").runInNewContext(`(function(require, exports){${code}\n})`, {
    Deno: { env: { get: () => "" }, serve: fn => { handler = fn; } },
    crypto: webcrypto, TextEncoder, Response, URL,
  })(specifier => specifier === "./_shared/mod.mjs" ? shared : { createClient: () => client }, {});
  const headers = { authorization: `Bearer ${randomUUID()}`, "idempotency-key": randomUUID() };
  return { client, handler, headers, id, auth };
}

test("only OPTIONS and GET discovery can succeed without a bearer token", async () => {
  const { client, handler } = await scimHandler();
  const base = `https://example.test${root}`;
  for (const path of [base, ...routes.map(([suffix]) => `${base}/v2.0/${suffix}`)]) {
    const response = await handler(new Request(path, { method: "OPTIONS" }));
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
  }
  const discovery = await handler(new Request(`${base}/v2.0/ServiceProviderConfig`));
  expect(discovery.status).toBe(200);
  expect(await discovery.json()).toMatchObject({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"] });
  expect(client.rpc).not.toHaveBeenCalled();
});

test("only the SCIM v2.0 route exposes discovery and provisioning", async () => {
  const { client, handler, headers } = await scimHandler();
  for (const path of ["/v2.0ServiceProviderConfig", "/v1/Users", "/extra/scim/v2.0/Tokens"]) {
    const response = await handler(new Request(`https://example.test${root}${path}`, { headers }));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ scimType: "invalidPath" });
  }
  expect(client.rpc.mock.calls.map(([name]) => name)).toEqual(Array(3).fill("enterprise_scim_authenticate_token_v1"));
});

test.each(routes)("%s enforces catalog methods and bearer authentication", async (suffix, allowed) => {
  const { client, handler, headers, id, auth } = await scimHandler({ data: { status: 204, body: {} } });
  const url = `https://example.test${root}/v2.0/${suffix.replace("{id}", id)}`;
  for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
    if (!allowed.includes(method)) {
      const response = await handler(new Request(url, { method, headers: { authorization: headers.authorization } }));
      expect(response.status).toBe(405);
      expect(response.headers.get("allow").split(", ").sort()).toEqual([...allowed, "OPTIONS"].sort());
      continue;
    }
    if (suffix === "ServiceProviderConfig") continue;
    const denied = await handler(new Request(url, { method }));
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({ scimType: "invalidToken" });
    client.rpc.mockResolvedValueOnce({ data: [] });
    expect((await handler(new Request(url, { method, headers }))).status).toBe(401);
    if (suffix === "Tokens") {
      client.rpc.mockResolvedValueOnce({ data: [auth] }).mockResolvedValueOnce({ data: [{}] });
    }
    const body = ["POST", "PUT", "PATCH"].includes(method)
      ? JSON.stringify({ externalId: id, userName: "test@example.test", displayName: "Test", roleKey: "operator" })
      : undefined;
    const response = await handler(new Request(url, { method, headers, body }));
    expect(response.status).toBe(method === "GET" ? 200 : suffix === "Tokens" ? 201 : 204);
  }
});

test("SCIM DELETE and retry send the same mutation and both return an empty 204", async () => {
  const { client, handler, headers, id, auth } = await scimHandler({ data: { status: 204, body: {} } });
  for (let i = 0; i < 2; i++) {
    const response = await handler(new Request(`https://example.test/scim/v2.0/Users/${id}`, { method: "DELETE", headers }));
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    expect(response.headers.get("x-request-id")).toBeTruthy();
  }
  const calls = client.rpc.mock.calls.filter(([name]) => name === "enterprise_scim_mutate_v1");
  expect(calls).toHaveLength(2);
  expect(calls[0][1]).toMatchObject({ p_organization_id: auth.organization_id, p_token_id: auth.token_id,
    p_idempotency_key: headers["idempotency-key"], p_operation: "user.delete", p_resource_id: id });
  expect(calls[1]).toEqual(calls[0]);
});

test.each([["POST", "group.create"], ["PATCH", "group.update"]])(
  "%s membership conflicts return a safe SCIM 409",
  async (method, operation) => {
    const { handler, headers, id, client } = await scimHandler({
      error: { code: "23505", message: "private assignment detail" },
    });
    const members = [{ value: require("node:crypto").randomUUID() }];
    const body = method === "POST"
      ? { externalId: id, displayName: "Group", roleKey: "operator", members }
      : { Operations: [{ op: "add", path: "members", value: members }] };
    const path = method === "POST" ? "Groups" : `Groups/${id}`;
    const response = await handler(new Request(`https://example.test/scim/v2.0/${path}`, {
      method, headers, body: JSON.stringify(body),
    }));
    expect(client.rpc).toHaveBeenCalledWith("enterprise_scim_mutate_v1",
      expect.objectContaining({ p_operation: operation }));
    expect(response.status).toBe(409);
    const error = await response.json();
    expect(error).toMatchObject({ status: "409", scimType: "uniqueness" });
    expect(JSON.stringify(error)).not.toContain("private assignment detail");
  },
);
