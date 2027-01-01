const { Pool } = require('pg');

const { createOrganization, createUser, DATABASE_URL, setAuthContext } = require('../helpers/tenant-utils');
const pool = new Pool({ connectionString: DATABASE_URL, max: 1 });

describe('FieldOps mobile telemetry ingestion contract', () => {
  afterAll(() => pool.end());

  test('deduplicates per tenant and never reads another organization’s samples', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const actors = [];
      for (const label of ['one', 'two']) {
        const { id } = await createOrganization(client, `Telemetry ${label}`);
        const user = await createUser(client, id, `driver-${id}@example.test`, { userType: 'driver', provisionRbac: false });
        actors.push({ id, user });
      }
      const batch = JSON.stringify([{
        idempotency_key: 'synthetic-sample', event_type: 'mobile.sync', device_cohort: 'web', app_version: '1.0',
        sync_state: 'success', sync_duration_ms: 130, outbox_state: 'failure', outbox_depth: 7, retry_count: 2, offline: true,
      }]);
      const ingest = async () => (await client.query('SELECT api.ingest_fieldops_mobile_telemetry_v1($1) AS ack', [batch])).rows[0].ack;
      const read = async () => (await client.query('SELECT api.read_fieldops_mobile_telemetry_rollups_v1() AS result')).rows[0].result.rollups;
      for (const { user, id } of actors) {
        await setAuthContext(client, user, { organization_id: id });
        expect(await read()).toEqual([]);
        expect(await ingest()).toEqual({ accepted: 1, received: 1, deduped: 0 });
        expect(await ingest()).toEqual({ accepted: 0, received: 1, deduped: 1 });
        expect(await read()).toMatchObject([{
          device_cohort: 'web', app_version: '1.0', event_count: 1, offline_event_count: 1, retry_attempt_count: 2,
          sync_success_rate: 1, sync_avg_duration_ms: 130, outbox_success_rate: 0, outbox_depth_max: 7,
        }]);
      }
      await setAuthContext(client, actors[0].user, { organization_id: actors[1].id });
      await expect(ingest()).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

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
