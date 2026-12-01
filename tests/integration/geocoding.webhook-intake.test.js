const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const {
  BASE_SOURCE_IDENTIFIER,
  executeWebhookRpc,
} = require('./helpers/geocodingWebhookIntake');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');

test('persists the mapped address and passes its supplied coordinates to geocoding', async () => {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error('DATABASE_URL is required for the geocoding webhook');
  assertLoopbackOnly({ DATABASE_URL: connectionString }, 'geocoding webhook fixture');

  const { slug } = getIntegrationFixtureProfile().organizations.alpha;
  const db = new Client({ connectionString });
  await db.connect();
  try {
    await db.query('BEGIN');
    const token = randomUUID();
    const { rows: [source] } = await db.query(`
      UPDATE public.webhook_sources AS source
         SET auth_token = $3
        FROM public.organizations AS organization, public.senders AS sender
       WHERE source.source_identifier = $1
         AND organization.id = source.organization_id AND organization.slug = $2
         AND sender.id = source.sender_id AND source.enabled
      RETURNING source.organization_id, sender.client_id
    `, [BASE_SOURCE_IDENTIFIER, slug, token]);
    if (!source) throw new Error('Expected the hosted geocoding webhook source');

    const eventId = randomUUID();
    const line1 = `Synthetic address ${eventId}`;
    const line2 = 'Unit 12';
    const postalCode = '12345';
    const coordinates = { latitude: 24.7136, longitude: 46.6753 };
    const receipt = await executeWebhookRpc(db, {
      event: { id: eventId, type: 'geocoding' },
      originAddress: {
        addressLine1: line1,
        addressLine2: line2,
        zipCode: postalCode,
        country: 'SA',
        ...coordinates,
      },
    }, token);

    expect(receipt.status).toBe(202);
    expect(receipt.followup_workflow_run_id).toEqual(expect.any(String));
    await db.query('SELECT public.progress_workflow_run($1::uuid)', [receipt.followup_workflow_run_id]);
    const { rows } = await db.query(`
      SELECT address.organization_id, address.client_id, address.line1, address.line2,
             address.postal_code, address.country,
             run.context #> '{geocoding,provided_coordinates}' AS provided_coordinates
        FROM public.workflow_runs AS run
        JOIN public.addresses AS address ON address.id = (run.context->>'address_id')::uuid
       WHERE run.id = $1
    `, [receipt.followup_workflow_run_id]);
    expect(rows).toEqual([{
      ...source, line1, line2, postal_code: postalCode, country: 'SA',
      provided_coordinates: coordinates,
    }]);
  } finally {
    try {
      await db.query('ROLLBACK');
    } finally {
      await db.end();
    }
  }
});
