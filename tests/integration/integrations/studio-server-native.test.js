const { randomUUID } = require('node:crypto');
const { createClient } = require('@supabase/supabase-js');
const { Client } = require('pg');
const { environmentSecrets, outputTail } = require('../../../scripts/ci-hosted/diagnostics.cjs');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('../helpers/integration-fixtures');
const { buildPublicEdgeHeaders } = require('../helpers/public-edge-auth');
const { createUser } = require('../helpers/tenant-utils');

async function withStudioOperator(studio, { provisionRbac }, exercise) {
  const { DATABASE_URL, SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!DATABASE_URL || !SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('The Studio test requires the disposable Supabase stack');
  }
  assertLoopbackOnly({ DATABASE_URL }, 'Studio fixture');
  const endpoint = new URL(`/functions/v1/${studio}`, SUPABASE_URL);
  if (!['127.0.0.1', 'localhost'].includes(endpoint.hostname)) {
    throw new Error('The Studio test requires a loopback Edge endpoint');
  }

  const auth = { persistSession: false, autoRefreshToken: false };
  const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth });
  const operator = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth });
  const db = new Client({ connectionString: DATABASE_URL });
  const marker = randomUUID();
  const email = `studio-${marker}@example.test`;
  const password = `Aa1!${randomUUID()}`;
  const { slug } = getIntegrationFixtureProfile().organizations.alpha;
  let userId;

  await db.connect();
  try {
    const { rows: [organization] } = await db.query(
      'SELECT id FROM public.organizations WHERE slug = $1', [slug],
    );
    if (!organization) throw new Error('Expected the hosted fixture organization');
    const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (created.error) throw created.error;
    userId = created.data.user.id;
    await createUser(db, organization.id, email, { id: userId, fullName: 'Synthetic Studio operator', provisionRbac });
    const signedIn = await operator.auth.signInWithPassword({ email, password });
    if (signedIn.error) throw signedIn.error;

    await exercise({ db, endpoint, marker, operator, organization, password, signedIn });
  } finally {
    try {
      if (userId) {
        try {
          await db.query('DELETE FROM public.users WHERE id = $1', [userId]);
        } finally {
          const { error } = await admin.auth.admin.deleteUser(userId);
          if (error) throw error;
        }
      }
    } finally {
      await db.end();
    }
  }
}

test('the signed-in Studio parses a nested webhook sample without saving a draft', () =>
  withStudioOperator('integration-plugin-studio', { provisionRbac: false }, async ({ db, endpoint, marker, operator, organization, password, signedIn }) => {
    const sample = { shipment: { waybill: marker, status: 'accepted' } };
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: buildPublicEdgeHeaders({
        'content-type': 'application/json',
        authorization: `Bearer ${signedIn.data.session.access_token}`,
      }),
      body: JSON.stringify({
        action: 'parse',
        organization_id: organization.id,
        source_type: 'webhook_sample',
        source_payload: { sample },
        plugin_key: `studio-${marker}`,
        persist_draft: false,
      }),
    });
    if (response.status !== 200) {
      const body = await response.text().catch(() => '[unreadable]');
      const { access_token, refresh_token } = signedIn.data.session;
      const secrets = [...environmentSecrets(), password, access_token, refresh_token];
      const diagnostic = outputTail(body, secrets, 15, 1200);
      let projectionDiagnostic = '';
      if (response.status === 500) {
        const { status, data, error } = await operator.schema('api').rpc('integration_plugin_redact_projection_v1', {
          p_value: {
            ok: true,
            endpoint: 'parse',
            normalized_contract: {
              source_type: 'webhook_sample',
              plugin_kind: 'webhook',
              webhook: { sample_payload: sample },
              sample_schema: { type: 'object', properties: { shipment: {
                type: 'object', properties: { waybill: { type: 'string' }, status: { type: 'string' } },
              } } },
              metadata: {},
            },
            mapping_suggestion: {
              version: 1,
              mode: 'deterministic',
              plugin_kind: 'webhook',
              target: 'shipments.create',
              enabled: true,
              fields: [
                { target_field: 'tracking_number', source_path: '$.shipment.waybill', confidence: 0.75, source: 'deterministic' },
                { target_field: 'status', source_path: '$.shipment.status', confidence: 0.75, source: 'deterministic' },
              ],
            },
            draft: null,
            correlation_id: marker,
          },
        });
        const result = outputTail(JSON.stringify({
          status,
          code: error?.code ?? null,
          message: error?.message ?? null,
          returned_object: data !== null && typeof data === 'object' && !Array.isArray(data),
        }), secrets, 15, 1200);
        projectionDiagnostic = ` Projection RPC: ${JSON.stringify(result)}`;
      }
      throw new Error(`Studio parse expected HTTP 200, received ${response.status}. Response: ${JSON.stringify(diagnostic)}${projectionDiagnostic}`);
    }
    expect(await response.json()).toMatchObject({
      ok: true,
      endpoint: 'parse',
      normalized_contract: { plugin_kind: 'webhook', webhook: { sample_payload: sample } },
      mapping_suggestion: {
        fields: expect.arrayContaining([
          expect.objectContaining({ target_field: 'tracking_number', source_path: '$.shipment.waybill' }),
          expect.objectContaining({ target_field: 'status', source_path: '$.shipment.status' }),
        ]),
      },
      draft: null,
    });
    const { rows } = await db.query(
      'SELECT id FROM public.integration_plugins WHERE organization_id = $1 AND plugin_key = $2',
      [organization.id, `studio-${marker}`],
    );
    expect(rows).toEqual([]);
  }));

test('signed-in Resource Import Studio reads a prepared run through its gateway', () =>
  withStudioOperator('resource-import-studio', { provisionRbac: true }, async ({ db, endpoint, marker, organization, signedIn }) => {
    await db.query(
      `INSERT INTO public.tabular_import_runs (id, organization_id, resource_key, relation_name)
       VALUES ($1, $2, 'recipients', 'public.recipients')`,
      [marker, organization.id],
    );
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: buildPublicEdgeHeaders({
          'content-type': 'application/json',
          'x-correlation-id': marker,
          authorization: `Bearer ${signedIn.data.session.access_token}`,
        }),
        body: JSON.stringify({ action: 'get_run', run_id: marker }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-correlation-id')).toBe(marker);
      expect(await response.json()).toMatchObject({
        id: marker, organization_id: organization.id, resource_key: 'recipients', status: 'prepared',
      });
    } finally {
      await db.query('DELETE FROM public.tabular_import_runs WHERE id = $1', [marker]);
    }
  }));
