'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const path = require('node:path');
const { connection, fixtureDirectory } = require('./fieldops-fixture.cjs');

let phase = 'connection';
async function seedReadinessFixture(values, manifest) {
  process.env.DATABASE_URL = values.DATABASE_URL;
  const { Client } = require('pg');
  const { createClient: supabase } = require('@supabase/supabase-js');
  const { applySetting, createOrganization, createClient, createSender, createUser, setServiceContext } =
    require('../../tests/integration/helpers/tenant-utils');
  const { seedRouteRunWorkflowForShipment } = require('../../tests/integration/helpers/cross-surface-utils');
  const options = {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    db: { schema: 'api' },
    global: {
      fetch: (input, init) => fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) }),
    },
  };

  phase = 'Auth account';
  const service = supabase(values.SUPABASE_URL, values.SUPABASE_SERVICE_ROLE_KEY, options);
  async function account() {
    const email = 'console-readiness-' + randomUUID() + '@example.invalid';
    const password = randomBytes(24).toString('base64url') + 'A1!';
    const { data, error } = await service.auth.admin.createUser({ email, password, email_confirm: true });
    assert(!error && data.user?.id);
    return { id: data.user.id, email, password };
  }
  const { id: userId, email, password } = await account();
  const operator = await account();
  const driver = { ...await account(), name: 'Readiness Driver ' + randomUUID().slice(0, 8) };
  let dispatch;
  let configuration;

  phase = 'tenant and membership';
  const db = new Client({
    connectionString: values.DATABASE_URL, connectionTimeoutMillis: 15_000, query_timeout: 15_000,
  });
  await db.connect();
  try {
    await db.query('BEGIN');
    const { id: organizationId } = await createOrganization(db, 'Console V2 Readiness', { locale: 'en' });
    const { id: clientId } = await createClient(db, organizationId, 'Readiness Client');
    const senderId = await createSender(db, clientId, 'Readiness Sender');
    await createUser(db, organizationId, email, {
      id: userId, userType: 'super_admin', accessScopeType: 'platform', fullName: 'Readiness Operator',
    });

    await createUser(db, organizationId, operator.email, {
      id: operator.id, userType: 'ops_admin', fullName: 'Dispatch Operator',
    });
    await createUser(db, organizationId, driver.email, {
      id: driver.id, userType: 'driver', fullName: driver.name,
    });
    await db.query(
      `INSERT INTO public.driver_profiles (organization_id, user_id, status)
       VALUES ($1, $2, 'active') ON CONFLICT (organization_id, user_id) DO UPDATE SET status = 'active'`,
      [organizationId, driver.id],
    );

    // The shipment story uses the live form's first active offering and needs an existing row.
    phase = 'service offering';
    const offering = await db.query(
      `WITH branch AS (
         INSERT INTO public.branches (organization_id, code, name)
         VALUES ($1, 'readiness', 'Readiness Branch') RETURNING id
       )
       INSERT INTO public.service_offerings (service_level_id, branch_id, is_active)
       SELECT service_levels.id, branch.id, TRUE FROM public.service_levels CROSS JOIN branch
       WHERE organization_id = $1 AND key = 'standard' AND service_levels.is_active
       RETURNING branch_id`,
      [organizationId],
    );
    assert.equal(offering.rowCount, 1);
    // Keep the address workflow local for this synthetic tenant.
    phase = 'offline address policy';
    const policy = await db.query(
      `SELECT public.upsert_settings_value_v1(
         s.category, 'tenant', $1, jsonb_set(s.cached_value, '{address,re_geocode}', 'false'::jsonb),
         sv.schema_version, 'Generated Console V2 readiness fixture'
       ) FROM public.settings s
       JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
       WHERE s.category = 'shipment_operation_policy' AND s.scope_type = 'global'`,
      [organizationId],
    );
    assert.equal(policy.rowCount, 1);
    phase = 'API shipment route policy';
    const route = await db.query(
      `WITH pack AS (
         INSERT INTO public.api_route_packs (name, enabled, scope_type, scope_id)
         VALUES ('Console readiness', TRUE, 'tenant', $1) RETURNING id
       )
       INSERT INTO public.api_routes (pack_id, route_name, enabled, method, path_template, scope_type, scope_id, policy)
       SELECT id, 'Console readiness shipment', TRUE, 'POST', '/readiness/shipment', 'tenant', $1, $2::jsonb FROM pack
       RETURNING id`,
      [organizationId, {
        canonical_intent: 'shipment.create',
        postprocess: { extract: { recipient_name_path: 'recipient.name', destination_city_path: 'destination.city' } },
      }],
    );
    assert.equal(route.rowCount, 1);
    phase = 'tenant configuration';
    const category = 'acceptance_' + randomUUID().replaceAll('-', '');
    await applySetting(db, { category, scopeType: 'tenant', scopeId: organizationId, value: { enabled: false } });
    const policyContract = await db.query(
      `UPDATE public.settings_category_registry
          SET side_effecting = TRUE, allowed_scopes = '["tenant"]'::jsonb, request_capability = 'settings.request'
        WHERE category = $1`,
      [category],
    );
    assert.equal(policyContract.rowCount, 1);
    const { rows: [mapping] } = await db.query(
      `INSERT INTO public.mapping_configs (organization_id, mapping_type, mapping_key, mapping_config, mapping_version)
       VALUES ($1, 'webhook_inbound', $2, $3, 1)
       RETURNING id, mapping_key, mapping_config, mapping_version`,
      [organizationId, 'readiness-' + randomUUID(), { target: 'shipments.create', external_id_path: 'order.id' }],
    );
    configuration = { organizationId, category, mapping };

    phase = 'initial shipment';
    await setServiceContext(db, userId, organizationId);
    const shipment = await db.query(
      'SELECT public.tabular_import_write_shipment_v1($1) AS shipment',
      [{
        organization_id: organizationId, client_id: clientId, sender_id: senderId,
        service_type: 'delivery', status: 'pending', box_count: 1,
        tracking_number: 'READINESS-' + randomUUID(), client_reference_number: 'READINESS-' + randomUUID(),
      }],
    );
    assert.equal(shipment.rows[0].shipment.workflow_status, 'completed');
    phase = 'unassigned delivery stop';
    const shipmentId = shipment.rows[0].shipment.id;
    const { routeRunId, routeStopId } = await seedRouteRunWorkflowForShipment(db, {
      organizationId, clientId, shipmentId, userId: operator.id, routeBranchId: offering.rows[0].branch_id,
    });
    const { rows: [run] } = await db.query(
      'SELECT run_display_id, driver_user_id FROM public.v_route_run_directory WHERE id = $1', [routeRunId],
    );
    assert.equal(run.driver_user_id, null);
    dispatch = { operator, driver, shipmentId, routeRunId, routeStopId, runLabel: run.run_display_id };
    await db.query('COMMIT');
  } finally {
    await db.end();
  }

  phase = 'platform identity readback';
  const anon = supabase(values.SUPABASE_URL, values.SUPABASE_ANON_KEY, options);
  const signed = await anon.auth.signInWithPassword({ email, password });
  assert(!signed.error && signed.data.session?.user.id === userId);
  const identity = await anon.rpc('ui_me_v1');
  assert(!identity.error && identity.data?.user?.id === userId);
  assert.equal(identity.data.user.user_type, 'super_admin');
  assert.equal(identity.data.access_scope?.scope_type, 'platform');
  assert(identity.data.capabilities.includes('*'));
  phase = 'label asset Edge and storage readback';
  const assets = await anon.functions.invoke('label-designer-assets', {
    body: { mode: 'list', user_jwt: signed.data.session.access_token },
  });
  assert(!assets.error && assets.data?.ok === true && Array.isArray(assets.data.assets));
  const logout = await anon.auth.signOut();
  assert(!logout.error);

  phase = 'auth manifest';
  writeFileSync(manifest, JSON.stringify({ dispatch, configuration, password, users: [{ email, user_type: 'super_admin' }] }), {
    mode: 0o600, flag: 'wx',
  });
  console.log('Console V2 readiness fixture: platform role and tenant verified');
}

async function main() {
  const values = connection();
  const manifest = process.env.E2E_CONSOLE_AUTH_MANIFEST;
  assert.equal(path.dirname(manifest), fixtureDirectory());
  await seedReadinessFixture(values, manifest);
}

function reportFixtureFailure(error) {
  const code = /^[A-Z0-9]{5}$/.test(error.code) ? ' (' + error.code + ')' : '';
  console.error('Console V2 readiness fixture failed at ' + phase + code);
  process.exitCode = 1;
}

if (require.main === module) main().catch(reportFixtureFailure);
module.exports = { seedReadinessFixture, reportFixtureFailure };
