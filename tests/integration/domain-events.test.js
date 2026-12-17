const { Pool } = require('pg');
const { randomUUID } = require('crypto');
const { loadEnv } = require('../../scripts/utils/load-env');

loadEnv();

const { DATABASE_URL } = process.env;

if (!DATABASE_URL) {
  throw new Error('DATABASE_URL must be defined for domain events integration tests');
}

const pool = new Pool({ connectionString: DATABASE_URL });

describe('Domain events engine pipeline', () => {
  test('shipment action emits domain event and worker records decision', async () => {
    const orgId = randomUUID();
    const client = await pool.connect();
    try {
      // Cron cannot see the event or the cadence changes before rollback.
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO organizations (id, name, slug, timezone, locale, billing_status)
         VALUES ($1::uuid, 'Domain Event Org', $2, 'Asia/Riyadh', 'en-US', 'active')`,
        [orgId, `domain-event-org-${orgId.slice(0, 8)}`],
      );

      const { rows: templates } = await client.query(
        `SELECT id FROM workflow_templates WHERE name = 'webhook_intake_v1' AND status = 'active'`,
      );
      expect(templates).toHaveLength(1);
      await client.query(
        `SELECT * FROM upsert_settings_value_v1(
           'domain_event_policy', 'tenant', $1::uuid, $2::jsonb, 1,
           'integration test domain event policy'
         )`,
        [orgId, { events: { 'integration.manual_event': { workflow_template_id: templates[0].id } } }],
      );
      const { rows: events } = await client.query(
        `SELECT enqueue_domain_event(
           $1::uuid, 'integration.manual_event', 'integration_resource', $2::uuid,
           jsonb_build_object('source', 'integration-test'), NULL
         ) AS event_id`,
        [orgId, randomUUID()],
      );
      const eventId = events[0].event_id;
      const outside = await pool.query('SELECT id FROM domain_events WHERE id = $1', [eventId]);
      expect(outside.rowCount).toBe(0);

      // The worker takes the oldest pending event and has no per-event due time.
      // Limit its batch to this fixture and move its cadence relative to transaction now().
      await client.query("UPDATE domain_events SET created_at = '-infinity' WHERE id = $1", [eventId]);
      await client.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ role: 'service_role', organization_id: orgId }),
      ]);
      await client.query(
        `UPDATE cron_config SET enabled = true, batch_size = 1 WHERE worker_name = 'domain_events_worker'`,
      );
      const { rows: cadence } = await client.query(
        "SELECT batch_size, interval_seconds_config FROM check_throttle('domain_events_worker')",
      );
      expect(cadence[0].batch_size).toBe(1);

      const tick = async (millisecondsUntilDue) => {
        await client.query(
          `UPDATE cron_config
              SET last_run_at = now() - make_interval(secs => $1) + $2::double precision * interval '1 millisecond'
            WHERE worker_name = 'domain_events_worker'`,
          [cadence[0].interval_seconds_config, millisecondsUntilDue],
        );
        const { rows } = await client.query('SELECT run_domain_events_worker() AS result');
        return rows[0].result;
      };
      const readEvent = async () => {
        const { rows } = await client.query(
          'SELECT status, processed_at, workflow_run_id FROM domain_events WHERE id = $1',
          [eventId],
        );
        return rows[0];
      };
      const readDecisions = async () => {
        const { rows: decisions } = await client.query(
          `SELECT decision_outcome, decision_inputs->>'workflow_run_id' AS run_id
             FROM decision_log
            WHERE resource_type = 'domain_event' AND resource_id = $1
              AND decision_point = 'dispatch' AND performed_by_system = 'domain_events_worker'`,
          [eventId],
        );
        return decisions;
      };

      const pending = await readEvent();
      expect(pending).toEqual({ status: 'pending', processed_at: null, workflow_run_id: null });
      // Throttled ticks omit items_processed. Check the event and count actual dispatches.
      expect(await tick(1)).toMatchObject({ status: 'throttled' });
      expect(await readEvent()).toEqual(pending);
      expect(await readDecisions()).toHaveLength(0);

      expect(await tick(0)).toMatchObject({ status: 'completed', items_processed: 1, error_occurred: false });
      const dispatched = await readEvent();
      expect(dispatched.status).toBe('processing');
      expect(dispatched.processed_at).toBeTruthy();
      expect(dispatched.workflow_run_id).toBeTruthy();

      expect(await readDecisions()).toEqual([{ decision_outcome: 'enqueued', run_id: dispatched.workflow_run_id }]);
    } finally {
      try {
        await client.query('ROLLBACK');
      } finally {
        client.release();
      }
    }
  });
});

afterAll(() => pool.end());
