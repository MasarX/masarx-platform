const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const migration = fs.readFileSync(path.resolve(__dirname, "../../supabase/migrations/20261230103016_enterprise_scim_atomic_mutations_v1.sql"), "utf8");
const edge = fs.readFileSync(path.resolve(__dirname, "../../supabase/functions/scim/index.ts"), "utf8");
const definerAllowlist = fs.readFileSync(path.resolve(__dirname, "../../supabase/tests/pgtap/045a_definer_execute_allowlist.sql"), "utf8");

test("SCIM advisory lock is bound to the landed migration identity", () => {
  assert.match(migration, /pg_advisory_xact_lock\(hashtext\('20261230102616_enterprise_scim_v1'\)\)/);
  assert.doesNotMatch(migration, /20261230101606_enterprise_scim_v1/);
});

test("SCIM mutation boundary claims idempotency before locking and commits the response", () => {
  assert.match(migration, /INSERT INTO public\.enterprise_scim_idempotency[\s\S]*ON CONFLICT \(organization_id, idempotency_key\) DO NOTHING/);
  assert.match(migration, /FROM public\.enterprise_scim_idempotency[\s\S]*FOR UPDATE/);
  assert.match(migration, /UPDATE public\.enterprise_scim_idempotency SET response_status = v_status, response_body = v_body/);
  assert.match(migration, /enterprise_scim_mutate_v1/);
  assert.match(edge, /client\.rpc\("enterprise_scim_mutate_v1"/);
});

test("SCIM deprovisioning revokes canonical assignments with mapped-role filtering and audit provenance", () => {
  assert.match(migration, /UPDATE public\.rbac_user_role_assignments[\s\S]*'source', 'scim'/);
  assert.match(migration, /'reason', CASE WHEN p_operation = 'user\.delete'/);
  assert.match(migration, /g\.active AND g\.role_id = v_role_id/);
  assert.match(migration, /'group_deleted'/);
  assert.match(migration, /'group_deactivated'/);
  assert.match(migration, /'group_member_removed'/);
});

test("SCIM writes cannot silently ignore uniqueness or audit failures", () => {
  assert.doesNotMatch(edge, /\.upsert\(/);
  assert.match(edge, /if \(dbError\) return mutationFailure\(dbError\)/);
  assert.match(edge, /if \(audited\.error\) return error\(500/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.enterprise_scim_mutate_v1/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.enterprise_scim_mutate_v1\(UUID, UUID, TEXT, TEXT, TEXT, UUID, JSONB\) TO service_role/);
  assert.doesNotMatch(migration, /GRANT EXECUTE ON FUNCTION public\.enterprise_scim_mutate_v1[^;]*(?:anon|authenticated)/);
  assert.doesNotMatch(definerAllowlist, /enterprise_scim_/);
});
