const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { ensureRecurringShipmentWorkflowTemplate } = require('../../../scripts/tests/bootstrap/lib/integration-fixtures');

test('reuses the recurring shipment template and restores its disabled shipment-create step', async () => {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error('DATABASE_URL is required for recurring shipment provisioning');
  const client = new Client({ connectionString });
  const name = `synthetic-recurring-${randomUUID()}`;

  await client.connect();
  try {
    await client.query('BEGIN');
    const templateId = await ensureRecurringShipmentWorkflowTemplate(client, name);
    const { rows: disabledSteps } = await client.query(`
      UPDATE public.workflow_template_steps
      SET enabled = false
      WHERE workflow_template_id = $1 AND sequence_order = 1 AND enabled
      RETURNING id
    `, [templateId]);
    expect(disabledSteps).toHaveLength(1);

    await expect(ensureRecurringShipmentWorkflowTemplate(client, name)).resolves.toBe(templateId);

    const { rows } = await client.query(`
      SELECT step.id, step.sequence_order, step.handler_key, step.enabled
      FROM public.workflow_templates AS template
      JOIN public.workflow_template_steps AS step ON step.workflow_template_id = template.id
      WHERE template.name = $1 AND template.status = 'active'
      ORDER BY step.sequence_order
    `, [name]);
    expect(rows).toEqual([
      { id: expect.any(String), sequence_order: 0, handler_key: 'reserve_shipment_identifiers', enabled: true },
      { id: disabledSteps[0].id, sequence_order: 1, handler_key: 'shipment_create', enabled: true },
    ]);
  } finally {
    try {
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  }
});
