const fs = require("fs");
const path = require("path");
const root = path.resolve(__dirname, "..", "..");
const read = (name) => fs.readFileSync(path.join(root, name), "utf8");

test("ACC-08 migration records the 6B dependency and keeps authorization in SQL", () => {
  const migrationPath =
    "supabase/migrations/20261230102106_acc08_bulk_invites_scope_switch_v1.sql";
  const sql = read(migrationPath);
  const dependency = fs.readdirSync(path.join(root, "supabase/migrations"))
    .find((name) => name.endsWith("_saas_hierarchy_primitives_v1.sql"));
  expect(dependency && dependency < path.basename(migrationPath)).toBe(true);
  expect(sql).toContain("Depends on Track 6B");
  expect(sql).toContain("CREATE FUNCTION public.organization_switch_v1");
  expect(sql).toContain("public.organization_membership_is_active_v1(v_user, p_organization_id)");
  expect(sql).toContain("public.organization_membership_is_active_v1(auth.uid(), v_org)");
  expect(sql).toContain("CREATE FUNCTION public.hierarchy_scope_nodes_v1");
  expect(sql).toContain(
    "CREATE FUNCTION public.tenant_user_invite_bulk_prepare_v1",
  );
  expect(sql).toContain("jsonb_array_length(p_rows) > 500");
  expect(sql).toContain("public.tenant_user_invite_prepare_v1");
  expect(sql).toMatch(/assert_capability_v1\('users.manage', 'tenant', v_org\);[^;]*b.organization_id = v_org AND b.actor_user_id = auth.uid\(\);/);
  expect(sql).toContain("REVOKE ALL ON FUNCTION public.organization_switch_v1");
  expect(sql).toContain("GRANT EXECUTE ON FUNCTION api.organization_switch_v1");
});

test("ACC-08 hierarchy scope guard is node-authorized and the live registry is canonical", () => {
  const sql = read("supabase/migrations/20261230102106_acc08_bulk_invites_scope_switch_v1.sql");
  const registry = read("supabase/migrations/20261230102116_hierarchy_scope_registry_and_node_guard_v1.sql");
  expect(sql).toContain("AND public.is_in_scope_v1(n.id, auth.uid())");
  expect(sql).toContain("FROM public.hierarchy_scope_rows_v1() n;");
  expect(registry).toContain('"key":"hierarchy_nodes"');
  expect(registry).toContain('"relation":"public.hierarchy_scope_read_v1"');
  expect(registry).toContain("FROM public.hierarchy_scope_rows_v1();");
  expect(registry).not.toMatch(/GRANT .* ON (TABLE )?public\.hierarchy_nodes/);
});

test("bulk invite route accepts CSV and JSON through a bounded authenticated endpoint", () => {
  const route = read("apps/console/app/api/tenant-user-invites/bulk/route.ts");
  expect(route).toContain("validateTrustedBrowserRequest");
  expect(route).toContain("MAX_ROWS = 500");
  expect(route).toContain("text/csv");
  expect(route).toContain("tenant_user_invite_bulk_prepare_v1");
  expect(route).toContain("request_too_large");
});
