const fs = require('fs');
const path = require('path');

const migrationPath = path.resolve(
  __dirname,
  '../../supabase/migrations/20261230102616_acc02_scoped_rbac_v1.sql',
);
const migration = fs.readFileSync(migrationPath, 'utf8');
const permissionRatchetPath = path.resolve(
  __dirname,
  '../../supabase/tests/pgtap/045e_definer_permission_ratchet.sql',
);
const permissionRatchet = fs.readFileSync(permissionRatchetPath, 'utf8');

 test('ACC-02 migration defines a tenant-isolated canonical scoped RBAC contract', () => {
  expect(path.basename(migrationPath)).toMatch(/^20261230102616_/);
  expect(migration).toContain('ADD COLUMN IF NOT EXISTS scope_node_id UUID');
  expect(migration).toContain('rbac_user_role_assignments_scope_node_fk');
  expect(migration).toContain('CREATE OR REPLACE VIEW public.rbac_scoped_assignments_v1');
  expect(migration).toContain("'branch_memberships'::TEXT AS source_table");
  expect(migration).toContain('CREATE OR REPLACE FUNCTION public.user_has_scoped_permission_v1');
  expect(migration).toContain('CREATE OR REPLACE FUNCTION public.user_has_scoped_role_v1');
  expect(migration).toContain('CREATE OR REPLACE FUNCTION public.user_has_permission_v1');
  expect(migration).toContain('p_scope_node_id UUID');
  expect(migration).toContain('CREATE OR REPLACE FUNCTION public.is_in_scope_v1');
  expect(migration).toContain('public.organization_membership_is_active_v1');
  expect(migration).toContain('public.hierarchy_closure');
  expect(migration).toContain('requested_scope');
  expect(migration).toContain('a.organization_id = s.organization_id');
  expect(migration).toContain('public.is_in_scope_v1(s.id, auth.uid())');
  expect(migration).toContain('p_scope_node_id');
  expect(migration).toContain('subject_membership.organization_id = s.organization_id');
  expect(migration).toContain("a.scope_node_id IS NULL OR a.scope_node_id = s.id");
  expect(migration).toContain('DROP POLICY IF EXISTS branch_memberships_select_policy');
  expect(migration).toContain('REVOKE ALL ON FUNCTION public.is_in_scope_v1(UUID)');
  expect(migration).toContain('GRANT EXECUTE ON FUNCTION public.is_in_scope_v1(UUID)');
});

test('ACC-02 SECURITY DEFINER functions stay registered in the permission ratchet', () => {
  const signatures = [
    'public.user_has_scoped_permission_v1(text,uuid,uuid)',
    'public.user_has_scoped_role_v1(text,uuid,uuid)',
    'public.user_has_permission_v1(text,uuid,uuid)',
  ];
  const normalizedMigration = migration.toLowerCase().replace(/\s+/g, ' ');
  const revokeBlock = 'revoke all on function public.is_in_scope_v1(uuid), public.is_in_scope_v1(uuid, uuid), public.user_has_scoped_permission_v1(text, uuid, uuid), public.user_has_scoped_role_v1(text, uuid, uuid), public.user_has_permission_v1(text, uuid, uuid) from public, anon, authenticated, service_role, ui_rpc_executor';
  const grantBlock = 'grant execute on function public.is_in_scope_v1(uuid), public.is_in_scope_v1(uuid, uuid), public.user_has_scoped_permission_v1(text, uuid, uuid), public.user_has_scoped_role_v1(text, uuid, uuid), public.user_has_permission_v1(text, uuid, uuid) to authenticated, service_role, ui_rpc_executor';

  expect(normalizedMigration).toContain(revokeBlock);
  expect(normalizedMigration).toContain(grantBlock);

  for (const signature of signatures) {
    expect(permissionRatchet).toContain(`('${signature}'`);
  }
});
