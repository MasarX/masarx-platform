const { Pool } = require('pg');

const describeIfDb = process.env.DATABASE_URL ? describe : describe.skip;
const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, max: 1 }) : null;

describeIfDb('FieldOps mobile telemetry ingestion contract', () => {
  afterAll(async () => { await pool?.end(); });

  test('keeps the telemetry ledgers tenant-keyed and the RPCs authenticated-only', async () => {
    const result = await pool.query(`
      SELECT
        (SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'fieldops_mobile_telemetry_events_org_time_idx') AS event_index,
        (SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'fieldops_mobile_telemetry_rollups_org_time_idx') AS rollup_index,
        has_function_privilege('authenticated', 'api.ingest_fieldops_mobile_telemetry_v1(jsonb)', 'EXECUTE') AS authenticated_ingest,
        has_function_privilege('anon', 'api.ingest_fieldops_mobile_telemetry_v1(jsonb)', 'EXECUTE') AS anon_ingest,
        has_table_privilege('authenticated', 'public.fieldops_mobile_telemetry_events', 'SELECT') AS direct_read
    `);
    expect(result.rows[0]).toMatchObject({ event_index: '1', rollup_index: '1', authenticated_ingest: true, anon_ingest: false, direct_read: false });
  });

  test('server rollups expose retry, offline, sync, and outbox dimensions', async () => {
    const result = await pool.query(`
      SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'fieldops_mobile_telemetry_rollups'
         AND column_name = ANY($1::text[])
    `, [['offline_event_count', 'retry_attempt_count', 'sync_success_count', 'outbox_success_count', 'outbox_depth_max']]);
    expect(result.rows.map(row => row.column_name).sort()).toEqual([
      'offline_event_count', 'outbox_depth_max', 'outbox_success_count', 'retry_attempt_count', 'sync_success_count',
    ]);
  });
});
