const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { upsertSettingValue } = require('../../scripts/tests/bootstrap/lib/integration-fixtures');
const { signHmac } = require('../fixtures/builders/webhook');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');

describe('Simulated provider webhook over Edge', () => {
  const templateName = 'labels_print_workflow_v2';
  let db;
  let url;
  let source;
  let isolatedSource;

  async function createSignedSource(organizationId) {
    const sourceId = randomUUID();
    const token = randomUUID();
    const signingSecret = randomUUID();
    const authConfigId = randomUUID();
    const providerId = randomUUID();
    const mappingId = randomUUID();
    await db.query(`
      INSERT INTO public.providers (id, organization_id, name, provider_type, enabled, priority_rank, health_status)
      VALUES ($1, $2, $3, 'http', true, 10, 'healthy')
    `, [providerId, organizationId, `simulated-${sourceId}`]);
    await db.query(`
      INSERT INTO public.provider_auth_configs (id, provider_id, auth_type, credentials_vault_id)
      VALUES ($1, $2, 'hmac', vault.create_secret($3, $4, 'Synthetic webhook signer', NULL))
    `, [authConfigId, providerId, JSON.stringify({ signing_secret: signingSecret }), `simulated-${authConfigId}`]);
    await db.query(`
      INSERT INTO public.mapping_configs (id, organization_id, mapping_type, mapping_key, mapping_config, mapping_version)
      VALUES ($1, $2, 'webhook_inbound', $3, '{}'::jsonb, 1)
    `, [mappingId, organizationId, `simulated-${sourceId}`]);
    await db.query(`
      INSERT INTO public.webhook_sources
        (id, organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id, enabled)
      VALUES ($1, $2, $3, 'Simulated provider webhook', 'provider', $4, $5, true)
    `, [sourceId, organizationId, `simulated-${sourceId}`, token, mappingId]);
    await upsertSettingValue(db, {
      category: 'webhook_ingest_policy',
      scopeType: 'source',
      scopeId: sourceId,
      value: {
        version: 1,
        ack: { mode: 'accepted_async' },
        validation: {
          idempotency: { body_path: 'event.id', required: true },
          hmac: {
            enabled: true,
            header: 'x-signature',
            algorithm: 'HMAC-SHA256',
            signature_encoding: 'hex',
            auth_config_id: authConfigId,
          },
        },
        workflow: { intent: 'labels.print', template_name: templateName },
      },
    });
    return { organizationId, sourceId, token, signingSecret, authConfigId };
  }

  beforeAll(async () => {
    const { DATABASE_URL, SUPABASE_URL, TEST_FIXTURE_MUTATION_MODE } = process.env;
    if (!DATABASE_URL || !SUPABASE_URL || TEST_FIXTURE_MUTATION_MODE !== 'local') {
      throw new Error('Simulated provider webhook requires a disposable local database and Edge stack');
    }
    assertLoopbackOnly({ DATABASE_URL, SUPABASE_URL }, 'simulated provider webhook');
    url = new URL('/functions/v1/webhook-receiver', SUPABASE_URL);
    db = new Client({ connectionString: DATABASE_URL });
    await db.connect();
    const { slug } = getIntegrationFixtureProfile().organizations.alpha;
    await db.query('BEGIN');
    try {
      const { rows: [organization] } = await db.query('SELECT id FROM public.organizations WHERE slug = $1', [slug]);
      if (!organization) throw new Error('Expected the hosted synthetic organization');
      source = await createSignedSource(organization.id);
      // Only the denied-origin test uses this organization, so no other suite or earlier async work can write its audit rows.
      const isolatedOrganizationId = randomUUID();
      await db.query('INSERT INTO public.organizations (id, name, slug) VALUES ($1, $2, $3)',
        [isolatedOrganizationId, 'Simulated webhook audit isolation', `simulated-webhook-${isolatedOrganizationId}`]);
      isolatedSource = await createSignedSource(isolatedOrganizationId);
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
  });

  afterAll(async () => {
    // The shard destroys the database, including the immutable rejection ledger and its fixture references.
    await db?.end();
  });

  function delivery() {
    const eventId = randomUUID();
    return {
      eventId,
      body: JSON.stringify({
        event: { id: eventId, type: 'labels.print' },
        shipments: [{ shipment_id: randomUUID(), box_ids: [randomUUID()] }],
      }),
    };
  }

  function post(body, correlationId, headers = {}, { token, signingSecret } = source) {
    return fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-webhook-token': token,
        'x-correlation-id': correlationId,
        'x-signature': signHmac(body, signingSecret),
        ...headers,
      },
      body,
    });
  }

  async function readInbox(eventId, { sourceId } = source) {
    const { rows } = await db.query(`
      SELECT id, idempotency_key, correlation_id, processing_status, workflow_run_id
      FROM public.webhook_inbox
      WHERE webhook_source_id = $1 AND raw_payload #>> '{event,id}' = $2
    `, [sourceId, eventId]);
    return rows;
  }

  async function readInboxByCorrelation(correlationId, { sourceId } = source) {
    const { rows } = await db.query(`
      SELECT id, idempotency_key, correlation_id, processing_status, workflow_run_id, raw_payload
      FROM public.webhook_inbox
      WHERE webhook_source_id = $1 AND correlation_id = $2
    `, [sourceId, correlationId]);
    return rows;
  }

  async function readRuns(eventId) {
    const { rows } = await db.query(`
      SELECT run.id, template.name
      FROM public.workflow_runs AS run
      JOIN public.workflow_templates AS template ON template.id = run.workflow_template_id
      WHERE run.context #>> '{payload,event,id}' = $1
    `, [eventId]);
    return rows;
  }

  test('accepts a signed delivery and replays the duplicate without starting another workflow', async () => {
    const { eventId, body } = delivery();
    const requestCorrelationId = randomUUID();
    const accepted = await post(body, requestCorrelationId);
    expect(accepted.status).toBe(202);
    const receipt = await accepted.json();
    const { correlation_id: correlationId } = receipt;
    expect(receipt).toMatchObject({
      status: 'accepted_async',
      correlation_id: expect.any(String),
      workflow_run_id: expect.any(String),
      followup_workflow_run_id: expect.any(String),
    });

    expect(correlationId).not.toBe(requestCorrelationId);
    expect(accepted.headers.get('x-correlation-id')).toBe(correlationId);

    const replay = await post(body, randomUUID());
    expect(replay.status).toBe(202);
    expect(replay.headers.get('x-correlation-id')).toBe(correlationId);
    await expect(replay.json()).resolves.toEqual(receipt);
    const inbox = await readInbox(eventId);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      idempotency_key: eventId,
      correlation_id: correlationId,
      workflow_run_id: receipt.workflow_run_id,
    });
    const runs = await readRuns(eventId);
    expect(runs).toHaveLength(2);
    expect(runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: receipt.workflow_run_id }),
      { id: receipt.followup_workflow_run_id, name: templateName },
    ]));
    const { rows: audit } = await db.query(`
      SELECT decision_outcome AS outcome, correlation_id,
             decision_inputs #>> '{validation_results,hmac,status}' AS hmac_status,
             (decision_inputs->>'status')::int AS http_status
      FROM public.decision_log
      WHERE resource_type = 'webhook_inbox' AND resource_id = $1 AND decision_category = 'http_response_emitted'
      ORDER BY decision_outcome
    `, [inbox[0].id]);
    expect(audit).toEqual([
      { outcome: 'response_replayed', correlation_id: correlationId, hmac_status: 'passed', http_status: 202 },
      { outcome: 'response_sent', correlation_id: correlationId, hmac_status: 'passed', http_status: 202 },
    ]);
  });

  test('records an invalid signature and starts no workflow', async () => {
    const { eventId, body } = delivery();
    const requestCorrelationId = randomUUID();
    const rejected = await post(body, requestCorrelationId, { 'x-signature': signHmac(body, randomUUID()) });
    expect(rejected.status).toBe(400);
    const rejection = await rejected.json();
    const { correlation_id: correlationId } = rejection;
    expect(rejection).toMatchObject({ message: 'HMAC signature mismatch', correlation_id: expect.any(String) });
    expect(correlationId).not.toBe(requestCorrelationId);
    expect(rejected.headers.get('x-correlation-id')).toBe(correlationId);
    await expect(readInbox(eventId)).resolves.toEqual([]);
    const inbox = await readInboxByCorrelation(correlationId);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      processing_status: 'failed',
      workflow_run_id: null,
      idempotency_key: null,
      correlation_id: correlationId,
      raw_payload: {},
    });
    await expect(readRuns(eventId)).resolves.toEqual([]);
    const { rows: audit } = await db.query(`
      SELECT failure_code, http_status, provider_auth_config_id, request_headers ? 'x-signature' AS has_signature
      FROM public.intake_auth_rejections
      WHERE source_id = $1 AND correlation_id = $2
    `, [source.sourceId, correlationId]);
    expect(audit).toEqual([{
      failure_code: 'hmac_signature_mismatch', http_status: 400, provider_auth_config_id: source.authConfigId, has_signature: false,
    }]);
  });

  test('rejects a signed delivery from a disallowed origin before intake', async () => {
    const { eventId, body } = delivery();
    const readAuditCounts = async () => {
      // Count decisions even if an unexpected write has no inbox row.
      const { rows: [counts] } = await db.query(`
        SELECT (SELECT count(*)::int FROM public.decision_log WHERE organization_id = $1) AS intake_decisions,
               (SELECT count(*)::int FROM public.intake_auth_rejections WHERE source_id = $2) AS auth_rejections
      `, [isolatedSource.organizationId, isolatedSource.sourceId]);
      return counts;
    };
    const auditBefore = await readAuditCounts();
    const correlationId = randomUUID();
    const rejected = await post(body, correlationId, { origin: 'https://denied.example.test' }, isolatedSource);
    expect(rejected.status).toBe(403);
    await expect(rejected.json()).resolves.toMatchObject({ code: 'cors_request_denied', correlation_id: correlationId });
    await expect(readInbox(eventId, isolatedSource)).resolves.toEqual([]);
    await expect(readInboxByCorrelation(correlationId, isolatedSource)).resolves.toEqual([]);
    await expect(readRuns(eventId)).resolves.toEqual([]);
    await expect(readAuditCounts()).resolves.toEqual(auditBefore);
  });
});
