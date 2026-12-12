const { Pool } = require('pg');
const { randomUUID } = require('crypto');
const { loadEnv } = require('../../scripts/utils/load-env');
const { processPendingDomainEvents } = require('./helpers/domain-event-waiter');

loadEnv();

const { DATABASE_URL } = process.env;

if (!DATABASE_URL) {
  throw new Error('DATABASE_URL must be defined for domain events integration tests');
}

const pool = new Pool({ connectionString: DATABASE_URL });

describe('Domain events engine pipeline', () => {
  test('shipment action emits domain event and worker records decision', async () => {
    const orgId = randomUUID();
    const resourceId = randomUUID();
    const client = await pool.connect();
    try {
      // Keep the pending event private to this worker tick and discard the full fixture.
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO public.organizations (id, name, slug, timezone, locale, billing_status)
         VALUES ($1::uuid, 'Domain Event Org', $2, 'Asia/Riyadh', 'en-US', 'active')`,
        [orgId, `domain-event-org-${orgId.slice(0, 8)}`],
      );

      const { rows: [template] } = await client.query(
        `SELECT id FROM public.workflow_templates WHERE name = 'webhook_intake_v1' LIMIT 1`,
      );
      expect(template).toBeDefined();
      await client.query(
        `SELECT public.upsert_settings_value_v1(
           'domain_event_policy',
           'tenant',
           $1::uuid,
           jsonb_build_object('events', jsonb_build_object(
             'integration.manual_event', jsonb_build_object('workflow_template_id', $2::uuid)
           )),
           1,
           'integration test domain event policy'
         )`,
        [orgId, template.id],
      );

      const { rows: [{ event_id: eventId }] } = await client.query(
        `SELECT public.enqueue_domain_event(
           $1::uuid, 'integration.manual_event', 'integration_resource', $2::uuid,
           jsonb_build_object('source', 'integration-test'), NULL
         ) AS event_id`,
        [orgId, resourceId],
      );

      const readEvent = async () => {
        const { rows: [event] } = await client.query(
          'SELECT status, workflow_run_id FROM public.domain_events WHERE id = $1::uuid',
          [eventId],
        );
        return event;
      };
      expect(await readEvent()).toEqual({ status: 'pending', workflow_run_id: null });

      await client.query('SELECT set_config($1, $2, true)', [
        'request.jwt.claims',
        JSON.stringify({ role: 'service_role', organization_id: orgId }),
      ]);
      await processPendingDomainEvents(client);

      // Dispatch records both writes in the same transaction. Workflow completion runs separately.
      expect(await readEvent()).toEqual({
        status: 'processing',
        workflow_run_id: expect.any(String),
      });
      const { rows: decisions } = await client.query(
        `SELECT decision_outcome, performed_by_system
           FROM public.decision_log
          WHERE organization_id = $1::uuid
            AND resource_type = 'domain_event'
            AND resource_id = $2::uuid
            AND decision_point = 'dispatch'`,
        [orgId, eventId],
      );
      expect(decisions).toEqual([{ decision_outcome: 'enqueued', performed_by_system: 'domain_events_worker' }]);
    } finally {
      try {
        await client.query('ROLLBACK');
      } finally {
        client.release(true);
      }
    }
  });
});

afterAll(() => pool.end());
