const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const migration = fs.readFileSync(path.resolve(__dirname, "../../supabase/migrations/20261230102616_enterprise_scim_v1.sql"), "utf8");
const edge = fs.readFileSync(path.resolve(__dirname, "../../supabase/functions/scim/index.ts"), "utf8");

test("SCIM storage keeps bearer values hashed and tenant scoped", () => {
  assert.match(migration, /token_digest TEXT NOT NULL CHECK \(token_digest ~ '\^\[0-9a-f\]\{64\}\$'\)/);
  assert.match(migration, /organization_id UUID NOT NULL REFERENCES public\.organizations/);
  assert.match(migration, /enterprise_scim_authenticate_token_v1/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.enterprise_scim_authenticate_token_v1/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.enterprise_scim_authenticate_token_v1\(TEXT\) TO service_role/);
});

test("SCIM contract exposes standard resources and mutation safeguards", () => {
  assert.match(edge, /ServiceProviderConfig/);
  assert.match(edge, /Users\|Groups/);
  assert.match(edge, /Idempotency-Key is required/);
  assert.match(edge, /invalidToken/);
  assert.match(edge, /enterprise_scim_rotate_token_v1/);
  assert.match(migration, /INSERT INTO public\.enterprise_scim_audit[^;]*'token\.rotate'/);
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
