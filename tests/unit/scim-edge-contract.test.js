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

const { randomUUID, webcrypto } = require("node:crypto");
const { createClient } = require("@supabase/supabase-js");
const ts = require("typescript");
const code = ts.transpileModule(edge, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

async function scimHandler({ dbError, env = {} } = {}) {
  const shared = await import("../../supabase/functions/_shared/mod.mjs");
  const config = {
    EDGE_ENVIRONMENT: "prod", EDGE_SUPABASE_URL: "https://canonical.example.test",
    EDGE_SUPABASE_SERVICE_ROLE_KEY: randomUUID(), SUPABASE_URL: "https://stale.example.test",
    SUPABASE_SERVICE_ROLE_KEY: randomUUID(), ...env,
  };
  const auth = { organization_id: randomUUID(), token_id: randomUUID() };
  const identity = { id: randomUUID(), email: "test@example.test", full_name: "Test" };
  const user = { id: randomUUID(), email: identity.email, full_name: identity.full_name, active: true, external_id: randomUUID() };
  const group = { id: randomUUID(), role_key: "operator", display_name: "Group", active: true, external_id: randomUUID(),
    members: [{ id: user.id, email: identity.email }] };
  const scope = { p_organization_id: auth.organization_id, p_token_id: auth.token_id };
  const calls = [];
  const mutations = [];
  const authenticate = jest.fn(() => [auth]);
  // Exercise the installed SDK's real PostgREST serialization without making network requests.
  const fetch = async (input, init) => {
    const url = new URL(input);
    const name = url.pathname.replace(/^\/rest\/v1\//, "");
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ name, url, method: init.method, headers: new Headers(init.headers), body });
    if (init.method !== "POST" || calls.at(-1).headers.get("content-profile") !== "api") {
      return Response.json({ code: "PGRST106" }, { status: 406 });
    }
    if (name === "rpc/enterprise_scim_authenticate_token_v1") return Response.json(authenticate());
    if (name === "rpc/enterprise_scim_rotate_token_v1") return Response.json([{ ...auth, token_id: randomUUID() }]);
    if (body.p_organization_id !== scope.p_organization_id || body.p_token_id !== scope.p_token_id) {
      return Response.json({ code: "42501" }, { status: 403 });
    }
    if (name === "rpc/enterprise_scim_mutate_v1") {
      mutations.push(body);
      if (dbError) return Response.json(dbError, { status: 400 });
      if (body.p_operation.endsWith(".delete")) return Response.json({ status: 204, body: {} });
      const resource = body.p_operation.startsWith("user.")
        ? { id: user.id, userName: user.email, active: body.p_payload.active ?? true }
        : { id: group.id, displayName: group.display_name, members: body.p_payload.members ?? group.members.map(m => ({ value: m.id, display: m.email })) };
      return Response.json({ status: body.p_operation.endsWith(".create") ? 201 : 200, body: resource });
    }
    if (name === "rpc/enterprise_scim_preprovisioned_user_v1") return Response.json(body.p_email === identity.email ? identity : null);
    const row = { "rpc/enterprise_scim_users_v1": user, "rpc/enterprise_scim_groups_v1": group }[name];
    if (!row) return Response.json({ code: "PGRST205" }, { status: 404 });
    const found = (body.p_resource_id === null || body.p_resource_id === row.id)
      && (!body.p_email || body.p_email === row.email);
    return Response.json({ total_results: Number(found), resources: found && body.p_start_index === 1 && body.p_count > 0 ? [row] : [] });
  };
  let handler;
  const Deno = { env: { get: key => config[key] }, serve: fn => { handler = fn; } };
  const previous = globalThis.Deno;
  try {
    globalThis.Deno = Deno;
    require("node:vm").runInNewContext(`(function(require, exports){${code}\n})`, {
      Deno, crypto: webcrypto, TextEncoder, Response, URL,
    })(specifier => specifier === "./_shared/mod.mjs" ? shared : {
      createClient: (url, key, options) => createClient(url, key, { ...options, global: { fetch } }),
    }, {});
  } finally {
    if (previous === undefined) delete globalThis.Deno;
    else globalThis.Deno = previous;
  }
  const headers = { authorization: `Bearer ${randomUUID()}`, "idempotency-key": randomUUID(), "content-type": "application/scim+json" };
  const call = (path, method = "GET", body) => handler(new Request(`https://example.test${root}/v2.0/${path}`, {
    headers, method, body: JSON.stringify(body),
  }));
  return { handler, call, headers, config, identity, user, group, auth, scope, calls, mutations, authenticate };
}

test("only OPTIONS and GET discovery can succeed without a bearer token", async () => {
  const { calls, handler } = await scimHandler();
  const base = `https://example.test${root}`;
  for (const path of [base, ...routes.map(([suffix]) => `${base}/v2.0/${suffix}`)]) {
    const response = await handler(new Request(path, { method: "OPTIONS" }));
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
  }
  const discovery = await handler(new Request(`${base}/v2.0/ServiceProviderConfig`));
  expect(discovery.status).toBe(200);
  expect(await discovery.json()).toMatchObject({ sort: { supported: false }, schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"] });
  expect(calls).toEqual([]);
});

test("only the SCIM v2.0 route exposes discovery and provisioning", async () => {
  const { calls, handler, headers } = await scimHandler();
  for (const path of ["/v2.0ServiceProviderConfig", "/v1/Users", "/extra/scim/v2.0/Tokens"]) {
    const response = await handler(new Request(`https://example.test${root}${path}`, { headers }));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ scimType: "invalidPath" });
  }
  expect(calls.map(({ name }) => name)).toEqual(Array(3).fill("rpc/enterprise_scim_authenticate_token_v1"));
});

test.each(routes)("%s enforces catalog methods and bearer authentication", async (suffix, allowed) => {
  const { handler, headers, user, group, authenticate } = await scimHandler();
  const id = suffix.startsWith("Groups") ? group.id : user.id;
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
    authenticate.mockReturnValueOnce([]);
    expect((await handler(new Request(url, { method, headers }))).status).toBe(401);
    const body = method === "PATCH" ? JSON.stringify({ Operations: [{ op: "replace", path: "active", value: false }] })
      : ["POST", "PUT"].includes(method)
        ? JSON.stringify({ externalId: id, userName: user.email, displayName: "Test", roleKey: "operator" })
        : undefined;
    const response = await handler(new Request(url, { method, headers, body }));
    expect(response.status).toBe(method === "POST" ? 201 : method === "DELETE" ? 204 : 200);
  }
});

test("SCIM DELETE and retry send the same mutation and both return an empty 204", async () => {
  const { mutations, handler, headers, user: { id }, auth } = await scimHandler();
  for (let i = 0; i < 2; i++) {
    const response = await handler(new Request(`https://example.test/scim/v2.0/Users/${id}`, { method: "DELETE", headers }));
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    expect(response.headers.get("x-request-id")).toBeTruthy();
  }
  expect(mutations).toHaveLength(2);
  expect(mutations[0]).toMatchObject({ p_organization_id: auth.organization_id, p_token_id: auth.token_id,
    p_idempotency_key: headers["idempotency-key"], p_operation: "user.delete", p_resource_id: id });
  expect(mutations[1]).toEqual(mutations[0]);
});

test.each([["POST", "group.create"], ["PATCH", "group.update"]])(
  "%s membership conflicts return a safe SCIM 409",
  async (method, operation) => {
    const { handler, headers, group: { id }, user, mutations } = await scimHandler({
      dbError: { code: "23505", message: "private assignment detail" },
    });
    const members = [{ value: user.id }];
    const body = method === "POST"
      ? { externalId: id, displayName: "Group", roleKey: "operator", members }
      : { Operations: [{ op: "add", path: "members", value: members }] };
    const path = method === "POST" ? "Groups" : `Groups/${id}`;
    const response = await handler(new Request(`https://example.test/scim/v2.0/${path}`, {
      method, headers, body: JSON.stringify(body),
    }));
    expect(mutations).toMatchObject([{ p_operation: operation }]);
    expect(response.status).toBe(409);
    const error = await response.json();
    expect(error).toMatchObject({ status: "409", scimType: "uniqueness" });
    expect(JSON.stringify(error)).not.toContain("private assignment detail");
  },
);

test("all six PostgREST calls use the canonical production service client and api profile", async () => {
  const { call, calls, config, identity, user, scope } = await scimHandler();
  expect((await call("Users")).status).toBe(200);
  expect((await call("Groups")).status).toBe(200);
  const created = await call("Users", "POST", { externalId: user.external_id, userName: identity.email });
  expect(created.status).toBe(201);
  const mapped = await created.json();
  expect(mapped.id).toBe(user.id);
  expect(mapped.id).not.toBe(identity.id);
  const rotation = await call("Tokens", "POST");
  expect(rotation.status).toBe(201);
  const rotated = await rotation.json();
  expect(rotated.token).toMatch(/^scim_[a-f0-9]{48}$/);
  expect(calls.map(c => c.name)).toEqual([
    "rpc/enterprise_scim_authenticate_token_v1", "rpc/enterprise_scim_users_v1",
    "rpc/enterprise_scim_authenticate_token_v1", "rpc/enterprise_scim_groups_v1",
    "rpc/enterprise_scim_authenticate_token_v1", "rpc/enterprise_scim_preprovisioned_user_v1",
    "rpc/enterprise_scim_mutate_v1", "rpc/enterprise_scim_authenticate_token_v1", "rpc/enterprise_scim_rotate_token_v1",
  ]);
  for (const { url, method, headers, name, body } of calls) {
    expect(url.origin).toBe(config.EDGE_SUPABASE_URL);
    expect(method).toBe("POST");
    expect(headers.get("content-profile")).toBe("api");
    expect(headers.get("apikey")).toBe(config.EDGE_SUPABASE_SERVICE_ROLE_KEY);
    expect(headers.get("authorization")).toBe("Bearer " + config.EDGE_SUPABASE_SERVICE_ROLE_KEY);
    if (!name.endsWith("_token_v1")) expect(body).toMatchObject(scope);
  }
  const page = { ...scope, p_resource_id: null, p_start_index: 1, p_count: 100 };
  expect(calls[1].body).toEqual({ ...page, p_email: null });
  expect(calls[3].body).toEqual(page);
  expect(calls[5].body).toEqual({ ...scope, p_email: identity.email });
  expect(calls[6].body).toMatchObject({ p_operation: "user.create", p_payload: { user_id: identity.id } });
  expect(calls[8].body).toEqual({
    p_current_digest: calls[7].body.p_token_digest, p_next_prefix: rotated.tokenPrefix,
    p_next_digest: require("node:crypto").createHash("sha256").update(rotated.token).digest("hex"),
  });
});

test("missing production settings fail closed while dev retains local aliases", async () => {
  for (const key of ["EDGE_SUPABASE_URL", "EDGE_SUPABASE_SERVICE_ROLE_KEY"]) {
    await expect(scimHandler({ env: { [key]: undefined } })).rejects.toThrow(/required/i);
  }
  const { calls, call, config } = await scimHandler({ env: {
    EDGE_ENVIRONMENT: "dev", EDGE_SUPABASE_URL: undefined, EDGE_SUPABASE_SERVICE_ROLE_KEY: undefined,
  } });
  expect((await call("Groups")).status).toBe(200);
  expect(calls[0].url.origin).toBe(config.SUPABASE_URL);
  expect(calls[0].headers.get("apikey")).toBe(config.SUPABASE_SERVICE_ROLE_KEY);
});

test("userName equality, exact total, count zero and missing items use scoped projections", async () => {
  const { call, calls, user, auth } = await scimHandler();
  const result = await call('Users?filter=userName eq "TEST@example.test"&count=200');
  expect(await result.json()).toMatchObject({
    totalResults: 1, itemsPerPage: 1, startIndex: 1, Resources: [{ id: user.id, userName: user.email }],
  });
  expect(calls[1].body).toEqual({
    p_organization_id: auth.organization_id, p_token_id: auth.token_id, p_resource_id: null,
    p_start_index: 1, p_count: 100, p_email: user.email,
  });
  expect(await (await call('Users?filter=userName eq "absent@example.test"')).json()).toMatchObject({ totalResults: 0, Resources: [] });
  expect(await (await call("Groups?count=0")).json()).toMatchObject({ totalResults: 1, Resources: [], itemsPerPage: 0 });
  expect(await (await call("Users?startIndex=2")).json()).toMatchObject({ totalResults: 1, Resources: [], startIndex: 2 });
  expect((await call("Groups/" + randomUUID())).status).toBe(404);
  expect((await call("Users?startIndex=1.2")).status).toBe(400);
});

test.each([
  'Users?filter=externalId eq "missing"', 'Groups?filter=externalId eq "missing"', 'Groups?Filter=active eq true',
  'Users?filter=active eq false', 'Users?filter=userName co "test"', 'Users?filter=userName eq "a" or active eq true',
  'Users?filter=userName eq "a"&filter=userName eq "b"', "Users?filter=", 'Groups?filter=displayName eq "Group"',
  'Groups?filter=members[value eq "bad"]',
])("invalid filter cannot request the entire collection for %s", async path => {
  const { call, calls } = await scimHandler();
  const response = await call(path);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ status: "400", scimType: "invalidFilter" });
  expect(calls.map(c => c.name)).toEqual(["rpc/enterprise_scim_authenticate_token_v1"]);
});

test("group members use User mapping IDs on reads and batched writes", async () => {
  const { call, calls, user, group, identity, mutations } = await scimHandler();
  const mapped = await (await call("Users/" + user.id)).json();
  expect(mapped.id).toBe(user.id);
  const target = "Groups/" + group.id;
  const fetched = await (await call(target)).json();
  expect(fetched.members).toEqual([{ value: mapped.id, display: identity.email, $ref: "/scim/v2.0/Users/" + mapped.id }]);
  const members = [{ value: mapped.id }, { value: randomUUID() }];
  const create = await call("Groups", "POST", { externalId: group.external_id, displayName: "Group", roleKey: "operator", members });
  expect(create.status).toBe(201);
  expect((await create.json()).members).toEqual(members);
  const update = await call(target, "PATCH", { Operations: [
    { op: "Add", value: { members } },
    { op: "replace", value: { active: true } },
    { op: "REPLACE", path: "Active", value: false },
    { op: "Remove", path: 'members[value eq "' + members[1].value + '"]' },
  ] });
  expect(update.status).toBe(200);
  expect((await update.json()).members).toEqual([{ value: mapped.id, display: identity.email }]);
  expect(mutations[0].p_payload.members).toEqual(members);
  expect(mutations[1]).toMatchObject({ p_resource_id: group.id, p_operation: "group.update", p_payload: { operations: [
    { op: "add", path: "members", value: members },
    { op: "replace", path: "active", value: true },
    { op: "replace", path: "active", value: false },
    { op: "remove", path: "members", value: [members[1]] },
  ] } });
  expect(JSON.stringify([mapped, fetched, mutations])).not.toContain(identity.id);
  expect(calls).toHaveLength(8);
  expect(calls[1].body).toMatchObject({ p_resource_id: user.id, p_count: 1 });
  expect(calls[3].body).toMatchObject({ p_resource_id: group.id, p_count: 1 });
});

test("explicit members removal is distinct from malformed member lists", async () => {
  const { call, group, mutations } = await scimHandler();
  const operations = [{ op: "remove", path: "members" }];
  expect((await call("Groups/" + group.id, "PATCH", { Operations: operations })).status).toBe(200);
  expect(mutations[0].p_payload.operations).toEqual(operations);
});

test.each([
  [[{ op: "replace", value: { active: false } }], false],
  [[{ op: "add", path: "active", value: true }, { op: "Replace", path: "active", value: false }], false],
  [[{ op: "replace", value: { active: false } }, { op: "replace", path: "Active", value: true }], true],
])("User PATCH applies active assignments in order %j", async (Operations, active) => {
  const { call, user, mutations } = await scimHandler();
  const response = await call("Users/" + user.id, "PATCH", { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id: user.id, active });
  expect(mutations).toMatchObject([{ p_operation: "user.update", p_resource_id: user.id,
    p_payload: { active, reason: active ? "user_reactivated" : "user_deprovisioned" } }]);
});

test.each([
  ["Users", []], ["Users", [null]], ["Users", [{ op: "remove", path: "active" }]],
  ["Users", [{ op: "add", path: "active", value: "false" }]],
  ["Users", [{ op: "replace", value: { active: false, userName: "other" } }]],
  ["Users", [{ op: "replace", path: "active", value: true }, { op: "replace", path: "unsupported", value: false }]],
  ["Groups", [{ op: "replace", path: "members", value: [] }]],
  ["Groups", [{ op: "remove", path: "members", value: [] }]],
  ["Groups", [{ op: "remove", path: "members", values: [] }]],
  ["Groups", [{ op: "remove", path: 'members[value eq "bad"]' }]],
  ["Groups", [{ op: "remove", path: "members", value: [{ value: randomUUID() }, {}] }]],
  ["Groups", [{ op: "add", path: "members", value: [{ type: "Group", value: randomUUID() }] }]],
  ["Groups", [{ op: "add", path: "members", value: null }]],
])("rejects the entire %s patch before mutation for %j", async (resource, Operations) => {
  const { call, user, group, mutations } = await scimHandler();
  const response = await call(resource + "/" + (resource === "Users" ? user.id : group.id), "PATCH", { Operations });
  expect(response.status).toBe(400);
  expect(mutations).toEqual([]);
});

test("a malformed group member or missing pre-provisioned identity cannot create a partial resource", async () => {
  const { call, user, mutations } = await scimHandler();
  expect((await call("Groups", "POST", {
    externalId: randomUUID(), displayName: "Group", roleKey: "operator", members: [{ value: user.id }, { value: null }],
  })).status).toBe(400);
  expect((await call("Users", "POST", { externalId: randomUUID(), userName: "missing@example.test" })).status).toBe(409);
  expect(mutations).toHaveLength(0);
});

test.each([["22023", 400], ["42501", 403], ["P0002", 404]])("database refusal %s redacts private detail", async (code, status) => {
  const dbError = { code, message: "private identity information" };
  const { call, group } = await scimHandler({ dbError });
  const response = await call("Groups/" + group.id, "PATCH", {
    Operations: [{ op: "add", path: "members", value: [{ value: randomUUID() }] }],
  });
  expect(response.status).toBe(status);
  const body = await response.json();
  expect(body.status).toBe(String(status));
  expect(JSON.stringify(body)).not.toContain(dbError.message);
});
