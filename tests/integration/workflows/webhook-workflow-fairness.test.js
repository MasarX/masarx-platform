const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('../helpers/integration-fixtures');

// Each session owns a different ready job in the same synthetic tenant.
// Transactions overlap but neither publishes fixtures or worker results.
async function prepareDelivery(db, slug) {
  await db.query('BEGIN');
  await db.query("SET LOCAL statement_timeout = '5s'");
  await db.query(`SET LOCAL request.jwt.claims = '{"role":"service_role"}'`);
  const { rows: [org] } = await db.query('SELECT id FROM public.organizations WHERE slug = $1', [slug]);
  const source = randomUUID();
  const inbox = randomUUID();
  const template = randomUUID();
  await db.query(
    `WITH mapping AS (
       INSERT INTO public.mapping_configs (mapping_type, mapping_key, mapping_config)
       VALUES ('webhook_inbound', $1::text, '{}') RETURNING id
     )
     INSERT INTO public.webhook_sources
       (id, organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id)
     SELECT $1::text::uuid, $2, $1::text, 'Worker fixture', 'generic', $3, id FROM mapping`,
    [source, org.id, randomUUID()],
  );
  await db.query(
    `INSERT INTO public.workflow_templates (id, name, version, description, status, scope_type, scope_id)
     VALUES ($1::uuid, 'worker-' || $1::uuid, 1, 'Worker fixture', 'active', 'tenant', $2)`,
    [template, org.id],
  );
  await db.query(
    `INSERT INTO public.workflow_template_steps
       (workflow_template_id, sequence_order, operation_name, operation_settings_category,
        transition_condition, handler_key, handler_version, metadata, enabled)
     VALUES ($1, 1, 'workflow_control', 'workflow', 'always', 'workflow_control', 'v1', '{"action":"complete"}', true)`,
    [template],
  );
  await db.query(
    `INSERT INTO public.webhook_inbox
       (id, webhook_source_id, organization_id, provider_type, raw_payload, processing_status, correlation_id)
     VALUES ($1, $2, $3, 'generic', '{}', 'in_progress', gen_random_uuid())`,
    [inbox, source, org.id],
  );
  const { rows: [run] } = await db.query(
    `SELECT public.start_workflow_run($1, jsonb_build_object('organization_id', $2::uuid, 'webhook_id', $3::uuid)) AS id`,
    [template, org.id, inbox],
  );
  await db.query('UPDATE public.webhook_inbox SET workflow_run_id = $1 WHERE id = $2', [run.id, inbox]);
  return async () => {
    const { rows: [row] } = await db.query(
      'SELECT public.run_workflow_engine_worker_step_v1($1) AS result', [run.id],
    );
    return row.result;
  };
}

test('concurrent workers skip an occupied tenant and resume once after rollback', async () => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('Missing isolated workflow database');
  assertLoopbackOnly({ DATABASE_URL }, 'webhook workflow fairness fixture');
  const { slug } = getIntegrationFixtureProfile().organizations.alpha;
  const first = new Client({ connectionString: DATABASE_URL });
  const second = new Client({ connectionString: DATABASE_URL });
  await first.connect();
  try {
    await second.connect();
    try {
      const runFirst = await prepareDelivery(first, slug);
      const runSecond = await prepareDelivery(second, slug);
      expect(await runFirst()).toMatchObject({ items_processed: 1, progress: { status: 'completed' } });
      const { rows } = await second.query(
        "SELECT public.system_work_try_lock_v1('events_received', id) AS available FROM public.organizations WHERE slug = $1",
        [slug],
      );
      expect(rows).toEqual([{ available: false }]);
      expect(await runSecond()).toMatchObject({ status: 'idle', items_processed: 0 });
      await first.query('ROLLBACK');
      expect(await runSecond()).toMatchObject({ items_processed: 1, progress: { status: 'completed' } });
      expect(await runSecond()).toMatchObject({ status: 'idle', items_processed: 0 });
    } finally {
      await second.end();
    }
  } finally {
    await first.end();
  }
});
