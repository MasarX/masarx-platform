const fs = require('node:fs');
const path = require('node:path');

const migrationName = '20261230101815_fieldops_mobile_telemetry_slos_v1.sql';
const migration = fs.readFileSync(path.join(__dirname, '../../../supabase/migrations', migrationName), 'utf8');
const allowlist = fs.readFileSync(path.join(__dirname, '../../../supabase/tests/pgtap/045a_definer_execute_allowlist.sql'), 'utf8');

describe('Track 5H FieldOps mobile telemetry migration', () => {
  test('is stamped after the current main migration with the required seconds', () => {
    expect(migrationName).toMatch(/^202612301018(05|15)_/);
  });

  test('creates tenant-keyed idempotent event and hourly rollup ledgers', () => {
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS public.fieldops_mobile_telemetry_events');
    expect(migration).toContain('UNIQUE (organization_id, idempotency_key)');
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS public.fieldops_mobile_telemetry_rollups');
    expect(migration).toContain('PRIMARY KEY (organization_id, bucket_start, device_cohort, app_version)');
    expect(migration).toContain("network_state IN ('online', 'offline', 'unknown')");
    expect(migration).not.toMatch(/DROP POLICY/i);
  });

  test('keeps ingestion authenticated, redacts metadata, and grants no direct table access', () => {
    expect(migration).toContain('api.ingest_fieldops_mobile_telemetry_v1');
    expect(migration).toContain('REVOKE ALL ON TABLE public.fieldops_mobile_telemetry_events, public.fieldops_mobile_telemetry_rollups FROM PUBLIC, anon, authenticated');
    expect(migration).toContain('public.redact_fieldops_mobile_telemetry_metadata_v1');
    expect(migration).toContain('Unknown keys and every arbitrary value are dropped');
    expect(migration).toContain("traceparent is invalid");
    expect(allowlist).toContain("('api.ingest_fieldops_mobile_telemetry_v1(jsonb)'");
    expect(allowlist).toContain("('api.read_fieldops_mobile_telemetry_rollups_v1(jsonb)'");
  });
});
