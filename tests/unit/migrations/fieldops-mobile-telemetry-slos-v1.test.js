const fs = require('node:fs');
const path = require('node:path');

const migrationName = '20261231165105_fieldops_mobile_telemetry_slos_v1.sql';
const migration = fs.readFileSync(path.join(__dirname, '../../../supabase/migrations', migrationName), 'utf8');
const allowlist = fs.readFileSync(path.join(__dirname, '../../../supabase/tests/pgtap/045a_definer_execute_allowlist.sql'), 'utf8');

describe('Track 5H FieldOps mobile telemetry migration', () => {
  test('follows the webhook catalog migration and locks its own revision', () => {
    const revision = migrationName.slice(0, 14);
    expect(revision).toMatch(/^\d{12}(05|15)$/);
    expect(Number(revision)).toBeGreaterThan(20261230101913);
    expect(migration).toContain(`pg_advisory_xact_lock(hashtext('${path.basename(migrationName, '.sql')}'))`);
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
