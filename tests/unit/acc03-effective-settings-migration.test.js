const fs = require('fs');
const path = require('path');

const migrationPath = path.resolve(
  __dirname,
  '../../supabase/migrations/20261230111616_acc03_effective_settings_resolver_v1.sql',
);
const migration = fs.readFileSync(migrationPath, 'utf8');

test('ACC-03 settings migration keeps the effective hierarchy contract', () => {
  expect(path.basename(migrationPath)).toMatch(/^20261230111616_/);
  expect(migration).toContain('CREATE TABLE public.effective_settings_versions');
  expect(migration).toContain('CREATE TABLE public.effective_settings');
  expect(migration).toContain('resolve_effective_settings_lineage_v1');
  expect(migration).toContain('resolve_effective_settings_v1');
  expect(migration).toContain('winning_layer');
  expect(migration).toContain('inherited BOOLEAN');
  expect(migration).toContain('is_locked BOOLEAN');
  expect(migration).toContain('created_at TIMESTAMPTZ NOT NULL DEFAULT now()');
  expect(migration).toContain('updated_at TIMESTAMPTZ NOT NULL DEFAULT now()');
  expect(migration).toContain("COALESCE(auth.role(), '') = 'service_role'");
  expect(migration).toContain("v_auth_role TEXT := COALESCE(auth.role(), '')");
  expect(migration).not.toMatch(/\bcurrent_user\b/i);
  expect(migration).toContain('public.is_in_scope_v1(p_target_node_id)');
  expect(migration).toContain('Dependency: PR #3017');
  expect(migration).toContain('NOT e.parent_node_id = ANY(w.path)');
  expect(migration).toContain('effective_until = GREATEST(clock_timestamp(),');
  expect(migration).toContain('REVOKE ALL ON FUNCTION public.resolve_effective_settings_v1');
});

test('ACC-03 uses the same active-tenant scope check for the resolver and both read policies', () => {
  const guard = migration.match(/FUNCTION public\.effective_settings_can_read_v1\([^]*?\$function\$;/)?.[0];
  expect(guard).toContain('SECURITY INVOKER');
  expect(guard).toContain('n.is_active');
  expect(guard).toContain('n.organization_id = public.current_user_org_id()');
  expect(guard).toContain('public.is_in_scope_v1(p_target_node_id)');
  expect(migration).toContain('public.effective_settings_can_read_v1(p_target_node_id) IS NOT TRUE');
  expect(
    migration.match(/USING \(public\.effective_settings_can_read_v1\(hierarchy_node_id\)\)/g),
  ).toHaveLength(2);
  expect(migration).not.toMatch(/GRANT [^;]+ TO [^;]*ui_rpc_executor/i);
});

test('ACC-03 allocates versions from the table and shares the effective boundary', () => {
  expect(migration).toContain('max(history.version)');
  expect(migration).toContain('RETURNING history.effective_until INTO v_effective_from');
  expect(migration).toContain('COALESCE(v_effective_from, clock_timestamp())');
});

test('ACC-03 binds every version to its locked node owner, including the platform', () => {
  const validator = migration.match(
    /FUNCTION public\.effective_settings_validate_v1\(\)[^]*?\$function\$;/,
  )?.[0];
  expect(validator).toMatch(/WHERE id = NEW\.hierarchy_node_id AND is_active\s+FOR SHARE/);
  expect(validator).toContain('NEW.settings_owner_key := v_node.settings_owner_key');
  expect(migration).toContain("COALESCE(organization_id::text, 'platform')");
  expect(migration).toMatch(
    /FOREIGN KEY \(hierarchy_node_id, settings_owner_key\)\s+REFERENCES public\.hierarchy_nodes\(id, settings_owner_key\) ON UPDATE NO ACTION/,
  );
});
