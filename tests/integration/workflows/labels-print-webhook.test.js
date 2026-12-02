const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('../helpers/integration-fixtures');

test('rejects a labels.print payload when explicit requests leave no printable targets', async () => {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error('DATABASE_URL is required for label print webhooks');
  assertLoopbackOnly({ DATABASE_URL: connectionString }, 'label print webhook fixture');

  const { organizations, clients } = getIntegrationFixtureProfile();
  const db = new Client({ connectionString });
  await db.connect();
  try {
    await db.query('BEGIN');
    const shipmentId = randomUUID();
    const { rows: [shipment] } = await db.query(`
      INSERT INTO public.shipments
        (id, organization_id, client_id, service_type, tracking_number, status, box_count)
      SELECT $1, organization.id, client.id, 'delivery', $2, 'pending', 1
        FROM public.organizations AS organization
        JOIN public.clients AS client ON client.organization_id = organization.id
       WHERE organization.slug = $3 AND client.slug = $4
      RETURNING organization_id
    `, [shipmentId, `LBL${shipmentId.slice(0, 8).toUpperCase()}`, organizations.alpha.slug, clients.oneOne.slug]);
    if (!shipment) throw new Error('Expected the hosted label print tenant and client');

    const invalidBoxId = randomUUID();
    const missingShipmentId = randomUUID();
    const payload = {
      organization_id: shipment.organization_id,
      shipments: [
        { shipment_id: shipmentId, box_ids: [invalidBoxId] },
        { shipment_id: missingShipmentId },
      ],
    };
    const { rows: [result] } = await db.query(`
      SELECT reply.status, reply.workflow_status, reply.operation_result
      FROM workflow_handlers.execute_label_print_execute_v1(
        jsonb_populate_record(NULL::public.workflow_run_steps, jsonb_build_object('id', $2::uuid)),
        jsonb_populate_record(NULL::public.workflow_runs, jsonb_build_object('context', $1::jsonb))
      ) AS reply
    `, [{ payload }, randomUUID()]);

    expect(result).toMatchObject({
      status: 'failed',
      workflow_status: 'failed',
      operation_result: {
        error: 'no_printable_label_targets',
        counts: { requested: 2, in_scope: 1, expected: 0, out_of_scope: 1, invalid_box_requests: 1 },
        out_of_scope: [{ shipment_id: missingShipmentId }],
        invalid_boxes: [{ shipment_id: shipmentId, shipment_box_id: invalidBoxId }],
      },
    });
    const { rows } = await db.query('SELECT id FROM public.label_jobs WHERE shipment_id = $1', [shipmentId]);
    expect(rows).toEqual([]);
  } finally {
    try {
      await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  }
});
