const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');
const { upsertSettingValue } = require('../../../scripts/tests/bootstrap/lib/integration-fixtures');
const { getIntegrationFixtureProfile } = require('../helpers/integration-fixtures');

const policyCategory = 'webhook_ingest_policy';
const templateName = 'labels_print_workflow_v2';

test('acknowledges labels.print over HTTP and hands the requested boxes to the print workflow', async () => {
  const { DATABASE_URL, SUPABASE_URL } = process.env;
  if (!DATABASE_URL?.trim() || !SUPABASE_URL?.trim()) {
    throw new Error('Label print webhook integration requires the isolated database and Edge stack');
  }
  assertLoopbackOnly({ DATABASE_URL, SUPABASE_URL }, 'label print webhook Edge fixture');

  const { slug } = getIntegrationFixtureProfile().organizations.alpha;
  const sourceId = randomUUID();
  const mappingId = randomUUID();
  const token = randomUUID();
  const eventId = randomUUID();
  const db = new Client({ connectionString: DATABASE_URL });
  await db.connect();

  let organizationId;
  try {
    await db.query('BEGIN');
    try {
      const { rows: [organization] } = await db.query(
        'SELECT id FROM public.organizations WHERE slug = $1', [slug],
      );
      if (!organization) throw new Error('Expected the hosted label print organization');
      organizationId = organization.id;
      await db.query(`
        INSERT INTO public.mapping_configs
          (id, organization_id, mapping_type, mapping_key, mapping_config, mapping_version)
        VALUES ($1, $2, 'webhook_inbound', $3, '{}'::jsonb, 1)
      `, [mappingId, organizationId, `labels-print-${sourceId}`]);
      await db.query(`
        INSERT INTO public.webhook_sources
          (id, organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id, enabled)
        VALUES ($1, $2, $3, 'Synthetic print webhook', 'provider', $4, $5, true)
      `, [sourceId, organizationId, `labels-print-${sourceId}`, token, mappingId]);
      await upsertSettingValue(db, {
        category: policyCategory,
        scopeType: 'source',
        scopeId: sourceId,
        value: {
          version: 1,
          ack: { mode: 'accepted_async' },
          validation: { idempotency: { body_path: 'event.id' } },
          workflow: { intent: 'labels.print', template_name: templateName },
        },
      });
      // The Edge request reads its fixture in a separate database session.
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }

    // A synthetic missing shipment lets us verify the handoff without rendering a label.
    const shipments = [{ shipment_id: randomUUID(), box_ids: [randomUUID()] }];
    const response = await fetch(new URL('/functions/v1/webhook-receiver', SUPABASE_URL), {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-webhook-token': token,
      },
      body: JSON.stringify({ event: { id: eventId, type: 'labels.print' }, shipments }),
    });
    expect(response.status).toBe(202);
    const receipt = await response.json();
    expect(receipt).toMatchObject({ status: 'accepted_async', correlation_id: expect.any(String) });
    expect(response.headers.get('x-correlation-id')).toBe(receipt.correlation_id);

    const { rows } = await db.query(`
      SELECT inbox.correlation_id, inbox.workflow_run_id,
             followup.id AS followup_workflow_run_id,
             followup.context->>'organization_id' AS organization_id,
             followup.context #> '{payload,shipments}' AS shipments,
             template.name AS template_name
        FROM public.webhook_inbox AS inbox
        JOIN public.workflow_runs AS entry ON entry.id = inbox.workflow_run_id
        JOIN public.workflow_runs AS followup
          ON followup.id = (entry.context->>'followup_workflow_run_id')::uuid
        JOIN public.workflow_templates AS template ON template.id = followup.workflow_template_id
       WHERE inbox.webhook_source_id = $1 AND inbox.idempotency_key = $2
    `, [sourceId, eventId]);
    expect(rows).toEqual([{
      correlation_id: receipt.correlation_id,
      workflow_run_id: receipt.workflow_run_id,
      followup_workflow_run_id: receipt.followup_workflow_run_id,
      organization_id: organizationId,
      shipments,
      template_name: templateName,
    }]);
  } finally {
    try {
      await db.query('BEGIN');
      const { rows } = await db.query(`
        SELECT inbox.correlation_id, run.id
          FROM public.webhook_inbox AS inbox
          LEFT JOIN public.workflow_runs AS entry ON entry.id = inbox.workflow_run_id
          LEFT JOIN public.workflow_runs AS run
            ON run.id IN (entry.id, (entry.context->>'followup_workflow_run_id')::uuid)
         WHERE inbox.webhook_source_id = $1
      `, [sourceId]);
      const runIds = rows.map(({ id }) => id).filter(Boolean);
      const correlationIds = rows.map(({ correlation_id }) => correlation_id);
      await db.query('DELETE FROM public.webhook_inbox WHERE webhook_source_id = $1', [sourceId]);
      await db.query('DELETE FROM public.workflow_run_steps WHERE workflow_run_id = ANY($1::uuid[])', [runIds]);
      await db.query('DELETE FROM public.workflow_runs WHERE id = ANY($1::uuid[])', [runIds]);
      await db.query('DELETE FROM public.decision_log WHERE correlation_id = ANY($1::uuid[])', [correlationIds]);
      await db.query(`
        DELETE FROM public.settings_resolution_log
        WHERE category = $1 AND winning_scope_type = 'source' AND winning_scope_id = $2
      `, [policyCategory, sourceId]);
      await db.query(`
        DELETE FROM public.settings WHERE category = $1 AND scope_type = 'source' AND scope_id = $2
      `, [policyCategory, sourceId]);
      await db.query(`
        DELETE FROM public.settings_versions WHERE category = $1 AND scope_type = 'source' AND scope_id = $2
      `, [policyCategory, sourceId]);
      await db.query('DELETE FROM public.webhook_sources WHERE id = $1', [sourceId]);
      await db.query('DELETE FROM public.mapping_configs WHERE id = $1', [mappingId]);
      await db.query('COMMIT');
    } finally {
      await db.end();
    }
  }
});
