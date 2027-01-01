const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const migrations = path.resolve(__dirname, '../../supabase/migrations');
const pgtap = path.resolve(__dirname, '../../supabase/tests/pgtap');
const file = '20261230102546_acc02_scoped_rbac_v1.sql';
const migration = fs.readFileSync(path.join(migrations, file), 'utf8');
const sql = migration.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');

test('scope validation precedes lifting the JIT constraint, with matching locks and approval', () => {
  const names = fs.readdirSync(migrations);
  expect(names.filter(name => name.startsWith(file.slice(0, 14)))).toEqual([file]);
  const hierarchy = names.find(name => name.endsWith('_saas_hierarchy_primitives_v1.sql'));
  expect(hierarchy && hierarchy < file).toBe(true);
  for (const name of names.filter(name => name.endsWith('_acc04_jit_access_windows_v1.sql'))) {
    expect(name < file).toBe(true);
  }
  const enable = 'ALTER TABLE public.rbac_user_role_assignments DROP CONSTRAINT rbac_user_role_assignments_unscoped_ck;';
  expect(sql).toContain(enable);
  const before = sql.split(enable)[0];
  expect(before).toContain('FOREIGN KEY (scope_node_id, organization_id) REFERENCES public.hierarchy_nodes(id, organization_id)');
  expect(before).toContain('CREATE TRIGGER trg_rbac_user_role_assignments_scope_validate_v1');
  expect(before).not.toContain('COMMIT;');
  for (const action of ['lock', 'unlock']) {
    expect(sql).toContain(`pg_advisory_${action}(hashtext('${file.slice(0, -4)}'))`);
  }
  const approvals = require('../../config/deploy/destructive-migrations.json');
  expect(approvals.find(entry => entry.file === file)?.sha256).toBe(
    createHash('sha256').update(migration).digest('hex'),
  );
});

test('tenant callers consume only unscoped assignments inside the effective time window', () => {
  const projection = sql.match(/CREATE OR REPLACE VIEW public\.rbac_effective_assignments_v1 [^;]+;/)?.[0];
  expect(projection).toContain('security_invoker = true');
  expect(projection).toContain('ura.scope_node_id IS NULL AND ura.revoked_at IS NULL');
  expect(projection).toContain('ura.effective_from <= now()');
  expect(projection).toContain('ura.effective_to IS NULL OR ura.effective_to > now()');
  expect(projection).toContain('public.organization_access_open_v1(ura.organization_id)');
  expect(projection).toContain('m.organization_id = ura.organization_id AND m.user_id = ura.user_id');
  expect(projection).toContain('NOT public.organization_membership_is_active_v1(m.user_id, m.organization_id)');
});

test('the role-key RPC locks and rejects a scoped conflict before expiry or reuse', () => {
  const grant = sql.match(/CREATE OR REPLACE FUNCTION public\.grant_user_role_v1.*?\$function\$;/)?.[0];
  expect(grant).toContain("public.assert_capability_v1('users.manage')");
  expect(grant).toContain("public.assert_organization_level_v1('grant_user_role_v1')");
  expect(grant).toMatch(/revoked_at IS NULL FOR UPDATE; IF v_scope IS NOT NULL .*?RAISE EXCEPTION .*?rbac_expire_locked_assignments_v1/);
  expect(grant).toContain("p_args->>'scope_node_id' IS NOT NULL");
});

test('scoped checks keep role sources tenant-bound and require downstream reachability', () => {
  expect(sql).toContain('rbac_user_role_assignments_scope_node_fk');
  expect(sql).toContain('CREATE OR REPLACE VIEW public.rbac_scoped_assignments_v1 WITH (security_invoker = true)');
  expect(sql).toContain("'branch_memberships'::TEXT AS source_table");
  expect(sql).toContain('a.organization_id = s.organization_id');
  expect(sql).toContain('public.is_in_scope_v1(s.id, auth.uid())');
  expect(sql).toContain('public.organization_membership_is_active_v1(a.user_id, s.organization_id)');
  expect(sql).toContain('c.descendant_node_id = s.id');
  expect(sql).toContain('c.descendant_node_id = p_scope_node_id');
  expect(sql).toContain('public.user_has_scoped_permission_v1(p_permission_key, p_scope_node_id, p_organization_id)');
  expect(sql.match(/c\.ancestor_node_id = a\.scope_node_id/g)).toHaveLength(2);
});

test('RLS binds the current member and keeps both hierarchy overloads and private grants intact', () => {
  const policies = sql.match(/ALTER POLICY [^;]+;/g);
  expect(policies).toHaveLength(3);
  expect(policies[0]).toContain('public.rbac_assignment_visible_v1(organization_id, scope_node_id)');
  expect(policies.join(' ')).not.toContain('organization_membership_is_active_v1');
  expect(sql).toContain('public.organization_membership_is_active_v1(auth.uid(), p_org)');
  expect(sql).not.toMatch(/FUNCTION public\.(is_in_scope_v1|organization_membership_is_active_v1)\(/);
  expect(sql).toContain('p_write IS FALSE OR b.organization_id = public.current_user_org_id()');
  expect(policies[1]).toContain('public.rbac_branch_visible_v1(branch_id, FALSE)');
  expect(policies[2].match(/user_has_permission_v1\('agreements.write'/g)).toHaveLength(2);
  expect(policies[2].match(/public\.rbac_branch_visible_v1\(branch_id, TRUE\)/g)).toHaveLength(2);
});

test('every new authenticated definer has explicit grants and exact 045a and 045e entries', () => {
  const allowlist = fs.readFileSync(path.join(pgtap, '045a_definer_execute_allowlist.sql'), 'utf8');
  const ratchet = fs.readFileSync(path.join(pgtap, '045e_definer_permission_ratchet.sql'), 'utf8');
  const grants = sql.toLowerCase().replace(/, /g, ',').match(/grant execute on function [^;]+;/g);
  const revokes = sql.toLowerCase().replace(/, /g, ',').match(/revoke all on function [^;]+;/g);
  for (const signature of [
    'public.rbac_assignment_visible_v1(uuid,uuid)',
    'public.rbac_branch_visible_v1(uuid,boolean)',
    'public.user_has_scoped_permission_v1(text,uuid,uuid)',
    'public.user_has_scoped_role_v1(text,uuid,uuid)',
    'public.user_has_permission_v1(text,uuid,uuid)',
  ]) {
    expect(grants.some(line => line.includes(signature) && line.includes(' to authenticated,'))).toBe(true);
    expect(revokes.some(line => line.includes(signature) && line.includes(' from public,anon,'))).toBe(true);
    expect(allowlist).toContain(`('${signature}', '{authenticated}'`);
    expect(ratchet).toContain(`('${signature}'`);
  }
  expect(allowlist).toContain("('public.user_has_permission_v1(text,uuid)', '{authenticated}'");
  expect(sql).not.toContain('CREATE OR REPLACE FUNCTION public.rbac_grant_role_v1(');
});
