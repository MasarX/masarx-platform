const fs = require('fs');
const path = require('path');

const migrationPath = path.resolve(
  __dirname,
  '../../supabase/migrations/20261230101806_saas_hierarchy_primitives_v1.sql',
);
const migration = fs.readFileSync(migrationPath, 'utf8');

test('ACC-01 hierarchy migration keeps the multi-tenant contract', () => {
  expect(path.basename(migrationPath)).toMatch(/^20261230101806_/);
  expect(migration).toContain('CREATE TABLE public.organization_memberships');
  expect(migration).toContain('CREATE TABLE public.hierarchy_nodes');
  expect(migration).toContain('CREATE TABLE public.hierarchy_edges');
  expect(migration).toContain('CREATE TABLE public.hierarchy_closure');
  expect(migration).toContain('CREATE OR REPLACE FUNCTION public.is_in_scope_v1');
  expect(migration).toContain("'users.organization_id'");
  expect(migration).toContain('INSERT INTO public.organization_memberships');
  expect(migration).toContain("'branches'");
  expect(migration).toContain('ALTER TABLE public.hierarchy_nodes ENABLE ROW LEVEL SECURITY');
  expect(migration).toContain('label_ar TEXT NOT NULL');
  expect(migration).toContain('metadata JSONB NOT NULL');
  expect(migration).toContain('REVOKE ALL ON FUNCTION public.organization_memberships_set_audit_v1()');
});
