const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '../../..');
const migration = join(root, 'supabase/migrations/20261225025500_list_read_access_once_per_statement_v1.sql');

test('list-read migration leaves trusted executor policies unchanged', () => {
  const source = readFileSync(migration, 'utf8');
  expect(source).toContain('ui_rpc_executor_trusted predicates are intentionally left unchanged');
  expect(source).not.toMatch(/\bALTER\s+POLICY\s+ui_rpc_executor_trusted\b/i);
});
