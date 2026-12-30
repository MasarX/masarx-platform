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
  assert.match(edge, /enterprise_scim_audit/);
});

test("SCIM function never returns a bearer token except at rotation", () => {
  assert.match(edge, /token: raw/);
  assert.match(edge, /const raw = newBearerToken\(\)/);
  assert.equal((edge.match(/token: raw/g) ?? []).length, 1);
});

test("SCIM mutations use transactional row locks and persist DELETE idempotency", () => {
  const atomic = fs.readFileSync(path.resolve(__dirname, "../../supabase/migrations/20261230143000_enterprise_scim_atomic_mutations_v1.sql"), "utf8");
  assert.match(atomic, /enterprise_scim_user_mutate_v1/);
  assert.match(atomic, /enterprise_scim_group_mutate_v1/);
  assert.match(atomic, /FOR UPDATE/);
  assert.match(atomic, /enterprise_scim_idempotency/);
  assert.match(atomic, /user_deactivated/);
  assert.match(atomic, /group_member_removed/);
  assert.match(atomic, /pg_advisory_xact_lock/);
  assert.match(edge, /enterprise_scim_user_mutate_v1/);
  assert.match(edge, /enterprise_scim_group_mutate_v1/);
});
