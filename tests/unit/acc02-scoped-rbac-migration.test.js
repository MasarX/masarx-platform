const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const migrations = path.resolve(__dirname, '../../supabase/migrations');
const pgtap = path.resolve(__dirname, '../../supabase/tests/pgtap');
const file = '20261230102546_acc02_scoped_rbac_v1.sql';
const migration = fs.readFileSync(path.join(migrations, file), 'utf8');
const sql = migration.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');

test('scoped RBAC follows hierarchy and any JIT predicate replacement, with matching locks and approval', () => {
  const names = fs.readdirSync(migrations);
  expect(names.filter(name => name.startsWith(file.slice(0, 14)))).toEqual([file]);
  const hierarchy = names.find(name => name.endsWith('_saas_hierarchy_primitives_v1.sql'));
  expect(hierarchy && hierarchy < file).toBe(true);
  for (const name of names.filter(name => name.endsWith('_acc04_jit_access_windows_v1.sql'))) {
    expect(name < file).toBe(true);
  }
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
  const legacy = sql.match(/CREATE OR REPLACE FUNCTION public\.user_has_permission_v1\( p_permission_key TEXT, p_organization_id UUID DEFAULT NULL \).*?\$function\$;/)?.[0];
  for (const column of ['effective_from', 'effective_to']) {
    expect(sql).toContain(`ADD COLUMN IF NOT EXISTS ${column} TIMESTAMPTZ`);
  }
  expect(projection).toContain('security_invoker = true');
  expect(projection).toContain('ura.scope_node_id IS NULL AND ura.revoked_at IS NULL');
  expect(projection).toContain('COALESCE(ura.effective_from, ura.assigned_at) <= now()');
  expect(projection).toContain('ura.effective_to IS NULL OR ura.effective_to > now()');
  expect(legacy).toContain('FROM public.rbac_effective_assignments_v1 ura');
  expect(legacy).toContain('v_org IS DISTINCT FROM public.current_user_org_id()');
  expect(legacy).toContain("public.capability_level_in_reach_v1(v_perm, 'tenant')");
  expect(legacy).toContain('r.organization_id = v_org AND r.is_active');
  expect(legacy).toContain('ura.user_id = v_user');
});

test('scoped checks keep role sources tenant-bound and require downstream reachability', () => {
  expect(sql).toContain('rbac_user_role_assignments_scope_node_fk');
  expect(sql).toContain('CREATE OR REPLACE VIEW public.rbac_scoped_assignments_v1 WITH (security_invoker = true)');
  expect(sql).toContain("'branch_memberships'::TEXT AS source_table");
  expect(sql).toContain('a.organization_id = s.organization_id');
  expect(sql).toContain('public.is_in_scope_v1(s.id, auth.uid())');
  expect(sql).toContain('subject_membership.organization_id = s.organization_id');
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
  expect(policies[2].match(/user_has_permission_v1\('agreements.write'/g)).toHaveLength(2);
  expect(policies[2].match(/public\.rbac_branch_visible_v1\(branch_id\)/g)).toHaveLength(2);
});

test('every new authenticated definer has explicit grants and exact 045a and 045e entries', () => {
  const allowlist = fs.readFileSync(path.join(pgtap, '045a_definer_execute_allowlist.sql'), 'utf8');
  const ratchet = fs.readFileSync(path.join(pgtap, '045e_definer_permission_ratchet.sql'), 'utf8');
  const grants = sql.toLowerCase().replace(/, /g, ',').match(/grant execute on function [^;]+;/g);
  const revokes = sql.toLowerCase().replace(/, /g, ',').match(/revoke all on function [^;]+;/g);
  for (const signature of [
    'public.rbac_assignment_visible_v1(uuid,uuid)',
    'public.rbac_branch_visible_v1(uuid)',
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
  expect(sql).toContain('REVOKE ALL ON FUNCTION public.user_has_permission_v1(TEXT, UUID) FROM PUBLIC, anon');
});
