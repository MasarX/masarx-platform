const fs = require('fs');
const path = require('path');

const migrationPath = path.resolve(
  __dirname,
  '../../supabase/migrations/20261230101616_acc03_effective_settings_resolver_v1.sql',
);
const migration = fs.readFileSync(migrationPath, 'utf8');

test('ACC-03 settings migration keeps the effective hierarchy contract', () => {
  expect(path.basename(migrationPath)).toMatch(/^20261230101616_/);
  expect(migration).toContain('CREATE TABLE public.effective_settings_versions');
  expect(migration).toContain('CREATE TABLE public.effective_settings');
  expect(migration).toContain('resolve_effective_settings_lineage_v1');
  expect(migration).toContain('resolve_effective_settings_v1');
  expect(migration).toContain('winning_layer');
  expect(migration).toContain('inherited BOOLEAN');
  expect(migration).toContain('is_locked BOOLEAN');
  expect(migration).toContain('NOT e.parent_node_id = ANY(w.path)');
  expect(migration).toContain('effective_until = clock_timestamp()');
  expect(migration).toContain('REVOKE ALL ON FUNCTION public.resolve_effective_settings_v1');
});
