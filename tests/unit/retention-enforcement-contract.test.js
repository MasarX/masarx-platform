const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const migration = fs.readFileSync(
  path.join(root, 'supabase/migrations/20261230100108_retention_enforcement_workers_v1.sql'),
  'utf8',
);
const restoreMigration = fs.readFileSync(
  path.join(root, 'supabase/migrations/20261230100118_retention_backup_restore_archive_v1.sql'),
  'utf8',
);
const schedule = fs.readFileSync(
  path.join(root, 'docs/product/standards/privacy/retention-schedule.md'),
  'utf8',
);

test('OPS-01 migrations use the required seconds suffixes and expose service workers', () => {
  expect('20261230100108_retention_enforcement_workers_v1.sql').toMatch(/08_/);
  expect('20261230100118_retention_backup_restore_archive_v1.sql').toMatch(/18_/);
  expect(migration).toMatch(/CREATE TABLE IF NOT EXISTS public\.retention_policy_rules/);
  expect(migration).toMatch(/CREATE OR REPLACE FUNCTION public\.run_retention_enforcement_v1/);
  expect(migration).toMatch(/CREATE OR REPLACE FUNCTION public\.retention_delete_batch_v1/);
  expect(migration).toMatch(/SELECT t\.tableoid, t\.ctid, t\.id/);
  expect(migration).toMatch(/WHERE t\.tableoid = d\.tableoid AND t\.ctid = d\.ctid/);
  expect(migration).toContain("relation_name !~ '^public\\.[a-z]");
  expect(migration).not.toMatch(/EXECUTE v_query/);
  expect(migration).not.toMatch(/EXECUTE format\('(?:ALTER|GRANT|REVOKE|DROP POLICY)/i);
  expect(restoreMigration).toMatch(/CREATE OR REPLACE FUNCTION public\.register_backup_expiry_v1/);
  expect(restoreMigration).toMatch(/CREATE TABLE IF NOT EXISTS public\.retention_backup_inventory/);
  expect(restoreMigration).toMatch(/DELETE FROM public\.retention_backup_inventory/);
  expect(restoreMigration).toMatch(/CREATE OR REPLACE FUNCTION public\.replay_erasure_after_restore_v1/);
  expect(restoreMigration).toMatch(/DROP TABLE %I\.%I/);
  expect(restoreMigration).not.toMatch(/DROP TABLE %s/);
  expect(restoreMigration).not.toMatch(/DELETE FROM %s/);
  expect(restoreMigration).not.toMatch(/drop_failed:/);
});

test('policy catalog includes named OPS-01 retention surfaces', () => {
  for (const name of [
    'marketing_demo_requests', 'bank_accounts', 'marketplace_disputes',
    'address_code_registry', 'message_templates', 'audit_table_changes',
    'settings_resolution_log', 'retention_backup_expiry',
  ]) expect(`${migration}\n${restoreMigration}`).toContain(name);
  expect(schedule).toContain('retention_policy_rules');
  expect(schedule).toContain('prove_retention_restore_replay_v1');
});

test('OPS-01 replay keeps shared erasure metadata and handles later events', () => {
  expect(restoreMigration).toMatch(/WHERE e\.erased_at > v_restore\.snapshot_created_at/);
  expect(restoreMigration).toMatch(/NOT EXISTS \(\s*SELECT 1 FROM public\.retention_restore_replays/);
  expect(restoreMigration).toMatch(/post_snapshot_event_replayed/);
  expect(restoreMigration).not.toMatch(/UPDATE public\.retention_erasure_replay SET replayed_at/);
});
