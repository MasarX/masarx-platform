'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { lstatSync, readFileSync, unlinkSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { connection, fixtureDirectory } = require('./fieldops-fixture.cjs');

async function connectFixture(values) {
  const { Client } = require('pg');
  const db = new Client({
    connectionString: values.DATABASE_URL, connectionTimeoutMillis: 15_000, query_timeout: 15_000,
  });
  await db.connect();
  return db;
}

async function mappedShipment(db, viewport, organizationId, clientId, senderId, status, x, y) {
  const tracking = 'MAP-' + randomUUID().slice(0, 8);
  const { rows: [address] } = await db.query(
    `INSERT INTO public.addresses (organization_id, client_id, raw_input, city, province, country, validation_status)
     VALUES ($1, $2, $3, 'Riyadh', 'Riyadh', 'SA', 'pending') RETURNING id`,
    [organizationId, clientId, tracking],
  );
  // Place isolated points inside the configured viewport, independently of the browser projection.
  const { minLng, maxLng, minLat, maxLat } = viewport.bounds;
  const lng = minLng + x * (maxLng - minLng);
  const lat = maxLat - y * (maxLat - minLat);
  const { rows: [point] } = await db.query(
    `INSERT INTO public.geocodes (organization_id, client_id, address_id, provider_name, coordinates, is_primary)
     VALUES ($1, $2, $3, 'fixture', ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography, true)
     RETURNING id`,
    [organizationId, clientId, address.id, lng, lat],
  );
  const { rows: [shipment] } = await db.query(
    `INSERT INTO public.shipments (organization_id, client_id, sender_id, service_type, tracking_number, status, destination_address_id)
     VALUES ($1, $2, $3, 'delivery', $4, $5, $6) RETURNING id, tracking_number, status, destination_address_id`,
    [organizationId, clientId, senderId, tracking, status, address.id],
  );
  return { shipment, geocodeId: point.id, lat, lng };
}

let phase = 'connection';
async function seedReadinessFixture(values, manifest) {
  process.env.DATABASE_URL = values.DATABASE_URL;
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
  const otherOperator = await account();
  const viewer = await account();
  let dispatch, tracking, exception, configuration;

  phase = 'tenant and membership';
  const db = await connectFixture(values);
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

    phase = 'tracking map tenants';
    await db.query('SET LOCAL search_path TO public, extensions, pg_temp');
    const { id: otherOrg } = await createOrganization(db, 'Map Control', { locale: 'en' });
    const { id: otherClient } = await createClient(db, otherOrg, 'Map Control Client');
    const otherSender = await createSender(db, otherClient, 'Map Control Sender');
    await createUser(db, otherOrg, otherOperator.email, {
      id: otherOperator.id, userType: 'ops_admin', fullName: 'Map Operator',
    });
    const { rows: [viewport] } = await db.query(
      `SELECT cached_value->'default_viewport' AS bounds FROM public.settings
       WHERE category = 'map_policy' AND scope_type = 'global' AND scope_id IS NULL`,
    );
    tracking = {
      otherOperator, bounds: viewport.bounds,
      own: [
        await mappedShipment(db, viewport, organizationId, clientId, senderId, 'created', 0.25, 0.35),
        await mappedShipment(db, viewport, organizationId, clientId, senderId, 'pending', 0.75, 0.65),
      ],
      control: await mappedShipment(db, viewport, otherOrg, otherClient, otherSender, 'created', 0.5, 0.5),
    };

    phase = 'dispatch exception';
    await createUser(db, organizationId, viewer.email, {
      id: viewer.id, userType: 'finance_viewer', provisionRbac: false, fullName: 'Finance Viewer',
    });
    const subject = 'Missed delivery ' + randomUUID().slice(0, 8);
    const { rows: [review] } = await db.query(
      `WITH shipment AS (
         INSERT INTO public.shipments (organization_id, client_id, sender_id, service_type, tracking_number, status)
         VALUES ($1, $2, $3, 'delivery', $4, 'pending') RETURNING id
       )
       INSERT INTO public.tasks (organization_id, client_id, sender_id, task_type_id, task_type_key,
         resource_type, resource_id, status, priority, assigned_to, assigned_at, sla_due_at, metadata)
       SELECT $1, $2, $3, public.ensure_task_type_from_catalog_v1(
         $1, 'dispatch_exception_review', jsonb_build_object('organization_id', $1::uuid)),
         'dispatch_exception_review', 'shipment', shipment.id, 'open', 1, $5, now(), now() + interval '1 hour', $6
       FROM shipment RETURNING id`,
      [organizationId, clientId, senderId, 'NDR-' + randomUUID(), operator.id, {
        subject, dispatch_exception_reason: 'no_answer', allowed_ndr_actions: ['reattempt'], evidence_required: true,
      }],
    );
    exception = { id: review.id, subject, viewer, notes: 'Recipient confirmed a second delivery attempt' };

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
    // Do not geocode the shipment that Story 02 creates: the scheduled run would add a third map pin.
    // Onboarding copies this policy to every sender, including the client's default sender, and the
    // sender's copy wins over the tenant's.
    phase = 'offline address policy';
    await db.query(
      `SELECT public.upsert_settings_value_v1(
         s.category, 'sender', senders.id, jsonb_set(s.cached_value, '{address,re_geocode}', 'false'::jsonb),
         sv.schema_version, 'Generated Console V2 readiness fixture'
       ) FROM public.settings s
       JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
       JOIN public.senders ON senders.client_id = $1
       WHERE s.category = 'shipment_operation_policy' AND s.scope_type = 'global'`,
      [clientId],
    );
    const { rows: [policy] } = await db.query(
      `SELECT bool_and(public.resolve_shipment_operation_policy_v1(jsonb_build_object(
         'organization_id', $1::uuid, 'client_id', client_id, 'sender_id', id
       )) #> '{address,re_geocode}' = 'false'::jsonb) AS offline
       FROM public.senders WHERE client_id = $2`,
      [organizationId, clientId],
    );
    assert.equal(policy.offline, true);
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
  writeFileSync(manifest, JSON.stringify({ dispatch, tracking, exception, configuration, password, users: [{ email, user_type: 'super_admin' }] }), {
    mode: 0o600, flag: 'wx',
  });
  console.log('Console V2 readiness fixture: platform role and tenant verified');
}

async function verifyExceptionEvent(values, manifest) {
  phase = 'saved exception event';
  const { dispatch: { operator }, exception } = JSON.parse(readFileSync(manifest, 'utf8'));
  const receipt = manifest + '.event-id';
  const stat = lstatSync(receipt);
  let eventId;
  try {
    assert(stat.isFile() && stat.size === 36);
    eventId = readFileSync(receipt, 'utf8');
  } finally {
    unlinkSync(receipt);
  }
  assert.match(eventId, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
  const db = await connectFixture(values);
  try {
    const { rows } = await db.query(
      `SELECT id, task_id, actor_user_id, event_type, to_status,
              payload->>'resolution_action' AS action, payload->>'resolution_notes' AS notes
       FROM public.task_events WHERE id = $1 AND task_id = $2`,
      [eventId, exception.id],
    );
    assert.deepEqual(rows, [{
      id: eventId, task_id: exception.id, actor_user_id: operator.id, event_type: 'status_changed',
      to_status: 'completed', action: 'reattempt', notes: exception.notes,
    }]);
  } finally {
    await db.end();
  }
  console.log('Console V2 readiness fixture: saved exception event verified');
}

async function main() {
  const values = connection();
  const manifest = process.env.E2E_CONSOLE_AUTH_MANIFEST;
  assert.equal(path.dirname(manifest), fixtureDirectory());
  if (process.argv[2] === 'verify-exception') return verifyExceptionEvent(values, manifest);
  assert.equal(process.argv[2], undefined);
  await seedReadinessFixture(values, manifest);
}

function reportFixtureFailure(error) {
  const code = /^[A-Z0-9]{5}$/.test(error.code) ? ' (' + error.code + ')' : '';
  console.error('Console V2 readiness fixture failed at ' + phase + code);
  process.exitCode = 1;
}

if (require.main === module) main().catch(reportFixtureFailure);
module.exports = { seedReadinessFixture, verifyExceptionEvent, reportFixtureFailure };
