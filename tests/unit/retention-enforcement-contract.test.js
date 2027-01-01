const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const migration = fs.readFileSync(
  path.join(root, 'supabase/migrations/20261231184608_retention_enforcement_workers_v1.sql'),
  'utf8',
);
const schedule = fs.readFileSync(
  path.join(root, 'docs/product/standards/privacy/retention-schedule.md'),
  'utf8',
);

test('retention leaves new policies off and keeps the existing screened cache path', () => {
  expect(migration).toMatch(/enabled BOOLEAN NOT NULL DEFAULT FALSE/);
  expect(migration).not.toMatch(/cron\.schedule/i);
  expect(migration).toContain("retention_delete_batch_v1('address_code_registry', p_limit, p_now)");
  expect(migration).toMatch(/SELECT t\.tableoid, t\.ctid, t\.id/);
  expect(migration).toMatch(/WHERE t\.tableoid = d\.tableoid AND t\.ctid = d\.ctid/);
  expect(migration).toContain("relation_name !~ '^public\\.[a-z]");
  expect(migration).not.toMatch(/EXECUTE v_query/);
  expect(migration).not.toMatch(/EXECUTE format\('(?:ALTER|GRANT|REVOKE|DROP POLICY)/i);
});

test('policy catalog includes named OPS-01 retention surfaces', () => {
  for (const name of [
    'marketing_demo_requests', 'bank_accounts', 'marketplace_disputes',
    'address_code_registry', 'message_templates', 'audit_table_changes',
    'settings_resolution_log', 'fieldops_v2_incidents', 'shipments',
    'driver_profiles', 'driver_compliance_events', 'audit_events', 'qa_runs',
  ]) expect(migration).toContain(name);
  expect(schedule).toContain('retention_policy_rules');
  expect(schedule).toContain('retention_erasure_replay');
});

test('each physical deletion appends a new event with the full key', () => {
  const batch = migration.split('CREATE OR REPLACE FUNCTION public.retention_delete_batch_v1(')[1]
    .split('$function$;')[0];
  expect(batch).toContain('public.retention_record_key_v1($6::regclass, to_jsonb(t))');
  expect(batch).toContain('SELECT physical_name, id, org, $6, record_key FROM erased');
  expect(batch).not.toMatch(/ON CONFLICT/i);
});
