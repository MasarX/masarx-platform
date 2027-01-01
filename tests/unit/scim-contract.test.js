const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const migration = fs.readFileSync(path.resolve(__dirname, "../../supabase/migrations/20261230102616_enterprise_scim_v1.sql"), "utf8");

test("SCIM storage keeps bearer values hashed and tenant scoped", () => {
  assert.match(migration, /token_digest TEXT NOT NULL CHECK \(token_digest ~ '\^\[0-9a-f\]\{64\}\$'\)/);
  assert.match(migration, /organization_id UUID NOT NULL REFERENCES public\.organizations/);
  assert.match(migration, /enterprise_scim_authenticate_token_v1/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.enterprise_scim_authenticate_token_v1/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.enterprise_scim_authenticate_token_v1\(TEXT\) TO service_role/);
});

test("SCIM token rotation writes an audit record in SQL", () => {
  assert.match(migration, /INSERT INTO public\.enterprise_scim_audit[^;]*'token\.rotate'/);
});
