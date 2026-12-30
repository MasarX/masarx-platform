'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomInt, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseEnv } = require('node:util');
const { failureClass } = require('./diagnostics.cjs');

const reason = 'scanner_unavailable';
// The V2 shell uses the policy hook and the incident-types hook for these categories.
const fieldopsPolicyCategories = [
  'map_policy', 'scan_policy', 'mobile_pod_policy', 'mobile_loader_policy',
  'mobile_incident_policy', 'pickup_policy', 'mobile_damage_severity_policy', 'delivery_slot_policy',
];
const ingestRpcs = [
  'register_user_device_v1', 'record_location_ping_v1', 'record_scan_event_v1', 'open_ops_session_v1',
];

function fixtureDirectory() {
  const { GITHUB_ACTIONS, RUNNER_ENVIRONMENT, RUNNER_TEMP } = process.env;
  assert(GITHUB_ACTIONS === 'true' && RUNNER_ENVIRONMENT === 'github-hosted'
    && process.platform === 'linux' && path.isAbsolute(RUNNER_TEMP || ''));
  return path.join(RUNNER_TEMP, 'disposable-backend');
}

function connection() {
  const directory = fixtureDirectory();
  assert.match(fs.readFileSync(path.join(directory, 'project'), 'utf8'), /^journey-[a-f0-9]{16}$/);
  const values = parseEnv(fs.readFileSync(path.join(directory, 'connection.env'), 'utf8'));
  const api = new URL(values.SUPABASE_URL);
  const db = new URL(values.DATABASE_URL);
  assert(api.protocol === 'http:' && api.host.startsWith('127.0.0.1:') && api.href === api.origin + '/');
  assert(db.protocol === 'postgresql:' && db.host.startsWith('127.0.0.1:') && db.pathname === '/postgres'
    && !db.search && !db.hash);
  return values;
}

async function upsertPolicy(db, category, scope, id, value, version) {
  const { rowCount, rows } = await db.query(
    'SELECT * FROM public.upsert_settings_value_v1($1, $2, $3, $4, $5, $6)',
    [category, scope, id, value, version, 'Generated FieldOps CI fixture'],
  );
  assert.equal(rowCount, 1);
  return rows[0];
}

async function createFieldOpsAccount(service, fullName) {
  const email = 'fieldops-ci-' + randomUUID() + '@example.invalid';
  const password = randomBytes(24).toString('base64url') + 'A1!';
  const { data, error } = await service.auth.admin.createUser({ email, password, email_confirm: true });
  assert(!error && data.user?.id);
  return { id: data.user.id, fullName, email, password };
}

async function seed(db, values, stage, browser) {
  const { createClient } = require('@supabase/supabase-js');
  const {
    createCrossSurfaceActors, seedRouteRunWorkflowForShipment, assignRouteRunToDriver, markRouteRunInProgress,
  } = require('../../tests/integration/helpers/cross-surface-utils');
  const {
    createOrganization, createUser, setAuthContext, setFixtureUserPolicyCapabilities, setServiceContext,
    withFixtureAdminContext,
  } = require('../../tests/integration/helpers/tenant-utils');
  const { createPickupRequest } = require('../../tests/integration/helpers/pickup-utils');
  const service = createClient(values.SUPABASE_URL, values.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, {
      ...init, redirect: 'error', signal: AbortSignal.timeout(10_000),
    }) },
  });
  stage('create generated Auth accounts');
  const drivers = [];
  for (const label of browser ? ['A', 'B', 'Failed Delivery', 'Damage Hold'] : ['A', 'B']) {
    drivers.push(await createFieldOpsAccount(service, 'Synthetic Driver ' + label));
  }
  stage('seed generated tenant and driver roles');
  const actors = await createCrossSurfaceActors(db, 'FieldOps CI', { driver: drivers[0] });
  const { organizationId, branchId, clientId, senderId, operatorUserId } = actors;
  assert.equal(actors.driverUserId, drivers[0].id);
  for (const driver of drivers.slice(1)) {
    await createUser(db, organizationId, driver.email, {
      id: driver.id, userType: 'driver', rbacTemplateKey: 'driver', fullName: driver.fullName,
    });
  }
  stage('seed generated warehouse operator');
  const loader = await createFieldOpsAccount(service, 'Synthetic Loader');
  loader.bay = 'CI-BAY-' + randomUUID().slice(0, 8).toUpperCase();
  await createUser(db, organizationId, loader.email, {
    id: loader.id, userType: 'driver', rbacTemplateKey: 'warehouse_operator', fullName: loader.fullName,
  });
  await setServiceContext(db, operatorUserId, organizationId);
  stage('seed warehouse load scan identities and membership');
  const warehouseLoader = await createFieldOpsAccount(service, 'Synthetic Warehouse Loader');
  const otherLoader = await createFieldOpsAccount(service, 'Synthetic Loader at Another Warehouse');
  const otherBranchId = randomUUID();
  await db.query(
    `INSERT INTO public.branches (id, organization_id, code, name, timezone, branch_type)
     VALUES ($1, $2, $3, 'Generated Other Warehouse', 'UTC', 'warehouse')`,
    [otherBranchId, organizationId, 'ci-wh-' + otherBranchId.slice(0, 8)],
  );
  for (const [actor, warehouseId] of [[warehouseLoader, branchId], [otherLoader, otherBranchId]]) {
    // FieldOps mobile navigation resolves tasks.read from access_control_policy via user_type,
    // while RBAC grants only warehouse_operator so route access still requires warehouse scope.
    await createUser(db, organizationId, actor.email, {
      id: actor.id, userType: 'driver', rbacTemplateKey: 'warehouse_operator', fullName: actor.fullName,
    });
    await db.query(
      "INSERT INTO public.branch_memberships (branch_id, user_id, role_key) VALUES ($1, $2, 'warehouse_operator')",
      [warehouseId, actor.id],
    );
  }
  warehouseLoader.deviceId = randomUUID();
  await db.query(
    `INSERT INTO public.user_devices (id, organization_id, user_id, device_platform, device_identifier_sha256)
     VALUES ($1, $2, $3, 'scanner', $4)`,
    [warehouseLoader.deviceId, organizationId, warehouseLoader.id, randomBytes(32).toString('hex')],
  );
  for (const actor of [loader, warehouseLoader, otherLoader]) {
    const { rows: loaderRoles } = await db.query(
      `SELECT r.key, r.metadata->>'mobile_v2_role' AS persona
         FROM public.rbac_user_role_assignments a JOIN public.rbac_roles r
           ON r.id = a.role_id AND r.organization_id = a.organization_id
        WHERE a.user_id = $1 AND a.organization_id = $2 AND a.revoked_at IS NULL AND r.is_active`,
      [actor.id, organizationId],
    );
    assert.deepEqual(loaderRoles, [{ key: 'warehouse_operator', persona: 'loader' }]);
  }
  await upsertPolicy(db, 'mobile_shell_policy', 'tenant', organizationId, { version: 1, v2_enabled: true }, 1);
  stage('seed generated tenant policy rows');
  const { rows: [scan] } = await db.query(
    "SELECT public.resolve_settings('scan_policy', 'sender', $1::uuid) AS cached_value",
    [senderId],
  );
  const scanPolicy = {
    ...scan.cached_value,
    version: 3,
    enabled: true,
    accepted_scan_types: [...new Set([...scan.cached_value.accepted_scan_types, 'stop_parcel'])],
    scan_input_modes: ['scanner'],
    manual_entry: { enabled: true, reason_codes: [reason] },
  };
  const policies = { scan_policy: await upsertPolicy(db, 'scan_policy', 'tenant', organizationId, scanPolicy, 3) };
  await upsertPolicy(db, 'scan_policy', 'client', clientId, scanPolicy, 3);
  const senderScan = await upsertPolicy(db, 'scan_policy', 'sender', senderId, scanPolicy, 3);
  const otherPolicies = fieldopsPolicyCategories.filter(category => category !== 'scan_policy');
  const { rows: policyDefaults } = await db.query(
    `SELECT s.category, s.cached_value, sv.schema_version
       FROM public.settings s
       JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
      WHERE s.scope_type = 'global' AND s.category = ANY($1::text[])`,
    [otherPolicies],
  );
  for (const category of otherPolicies) {
    const defaults = policyDefaults.filter(row => row.category === category);
    assert.equal(defaults.length, 1);
    const [{ cached_value: value, schema_version: version }] = defaults;
    const policy = category === 'mobile_loader_policy'
      ? { ...value, session_context: { bay: loader.bay } }
      : value;
    stage('seed generated tenant policy ' + category);
    policies[category] = await upsertPolicy(db, category, 'tenant', organizationId, policy, version);
  }

  stage('seed generated proof handover mode');
  const { rowCount: modeCount, rows: [handoverMode] } = await db.query(
    `INSERT INTO public.lookup_values (lookup_definition_id, value, label, status, metadata)
     SELECT id, $1, $2, 'active', '{"requires_signature":true}'::jsonb
       FROM public.lookup_definitions WHERE category = 'delivery_handover_mode'
     RETURNING id, value, label`,
    ['proof-journey-' + randomUUID(), 'Generated signature handover'],
  );
  assert.equal(modeCount, 1);

  let rider;
  let riderPickup;
  let otherPickup;
  let supervisor;
  if (browser) {
    stage('seed generated rider role');
    rider = await createFieldOpsAccount(service, 'Synthetic Rider');
    riderPickup = await createFieldOpsAccount(service, 'Synthetic Pickup Rider');
    const riders = [rider, riderPickup];
    for (const account of riders) {
      await createUser(db, organizationId, account.email, {
        id: account.id, userType: 'driver', rbacTemplateKey: 'driver', fullName: account.fullName,
      });
    }
    const { rowCount: riderAssignments } = await db.query(
      `WITH role AS (
         INSERT INTO public.rbac_roles (organization_id, key, name)
         VALUES ($1, 'rider', 'Rider')
         RETURNING id
       )
       INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
       SELECT $1, assignee.user_id, role.id, $3
       FROM role CROSS JOIN unnest($2::uuid[]) AS assignee(user_id)`,
      [organizationId, riders.map(account => account.id), operatorUserId],
    );
    assert.equal(riderAssignments, riders.length);

    stage('seed unrelated pickup assignee');
    otherPickup = await createFieldOpsAccount(service, 'Synthetic Pickup Assignee');
    await createUser(db, organizationId, otherPickup.email, {
      id: otherPickup.id, userType: 'driver', rbacTemplateKey: 'driver', fullName: otherPickup.fullName,
    });

    stage('seed generated supervisor role and isolated approvals');
    const account = await createFieldOpsAccount(service, 'Synthetic Supervisor');
    await createUser(db, organizationId, account.email, {
      id: account.id, userType: 'driver', rbacTemplateKey: 'supervisor', fullName: account.fullName,
    });
    // Navigation evaluates the tenant access policy separately from the decision permission in RBAC.
    await setFixtureUserPolicyCapabilities(db, organizationId, account.id,
      ['tasks.read', 'routes.read', 'supervisor.home.read']);
    const { id: controlOrganizationId } = await createOrganization(db, 'FieldOps CI Approval Control');
    const routeRunId = randomUUID();
    const controlRouteRunId = randomUUID();
    await withFixtureAdminContext(db, async (adminDb) => {
      const { rowCount } = await adminDb.query(
        `INSERT INTO public.route_runs (id, organization_id, status)
         VALUES ($1, $2, 'pending_review'), ($3, $4, 'pending_review')`,
        [routeRunId, organizationId, controlRouteRunId, controlOrganizationId],
      );
      assert.equal(rowCount, 2);
    });
    supervisor = { ...account, routeRunId, controlRouteRunId, controlOrganizationId };
  }

  const assignedDrivers = browser ? [...drivers, rider, riderPickup, otherPickup] : drivers;
  for (const [index, driver] of assignedDrivers.entries()) {
    stage('create generated shipment');
    const input = { ...actors, driverUserId: driver.id, userId: operatorUserId, routeBranchId: branchId };
    // The damage-hold driver's two-parcel stop serves the @damage case.
    const boxCount = driver === drivers[0] || driver === drivers[3] ? 2 : 1;
    const pickup = driver === riderPickup || driver === otherPickup;
    await setServiceContext(db, operatorUserId, organizationId);
    let shipmentId;
    let trackingNumber;
    if (pickup) {
      const request = await createPickupRequest(db, input, { branch_id: branchId, box_count: boxCount });
      assert.equal(request.created, true);
      ({ shipment_id: shipmentId, tracking_number: trackingNumber } = request);
    } else {
      const { rows: [{ shipment }] } = await db.query(
        'SELECT public.tabular_import_write_shipment_v1($1) AS shipment',
        [{
          organization_id: organizationId,
          client_id: clientId,
          sender_id: senderId,
          tracking_number: 'CS-' + randomUUID(),
          client_reference_number: 'CS-REF-' + randomUUID(),
          service_type: 'delivery',
          status: 'pending',
          box_count: boxCount,
        }],
      );
      assert.equal(shipment.workflow_status, 'completed');
      // The create handler can omit the operation on a fresh insert.
      assert.equal(shipment.operation ?? 'inserted', 'inserted');
      ({ id: shipmentId, tracking_number: trackingNumber } = shipment);
    }

    stage('prepare labels and verify generated parcel counts');
    await db.query('SELECT public.resolve_label_print_targets_v1($1, $2)', [
      organizationId, JSON.stringify([{ shipment_id: shipmentId }]),
    ]);
    const { rows: parcels } = await db.query(
      'SELECT id, barcode FROM public.shipment_boxes WHERE shipment_id = $1 ORDER BY box_number',
      [shipmentId],
    );
    const { rows: [stored] } = await db.query(
      'SELECT box_count FROM public.shipments WHERE id = $1',
      [shipmentId],
    );
    assert.equal(stored.box_count, parcels.length);
    assert.equal(parcels.length, boxCount);
    stage('create and assign generated route stop');
    const route = await seedRouteRunWorkflowForShipment(db, { ...input, shipmentId, stopKind: pickup ? 'pickup' : 'delivery' });
    const assignment = await assignRouteRunToDriver(db, { ...input, ...route });
    assert.equal(assignment.status, 'assigned');
    if (index > 0) {
      stage('prepare assigned proof delivery');
      await markRouteRunInProgress(db, { ...input, ...route, status: 'in_progress' });
    }
    Object.assign(driver, {
      shipmentId, trackingNumber, routeRunId: route.routeRunId, routeStopId: route.routeStopId,
      routeStopTaskId: route.routeStopTaskId, parcels,
    });
    if (!pickup && index > 0 && process.env.FIELDOPS_BROWSER_RECIPIENT_IDENTITY === '1') {
      stage('configure generated recipient identity challenge');
      const recipientOtp = String(randomInt(1000, 10_000));
      const { rowCount } = await db.query(
        "UPDATE public.route_stops SET metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb WHERE id = $1",
        [route.routeStopId, { otp_required: true, otp_code: recipientOtp }],
      );
      assert.equal(rowCount, 1);
      driver.recipientOtp = recipientOtp;
    }
  }
  stage('verify effective stop parcel scan policy for each generated driver');
  for (const driver of drivers) {
    await setAuthContext(db, driver.id, { organization_id: organizationId });
    const { rows: [resolved] } = await db.query(
      'SELECT * FROM api.resolve_scan_policy($1)',
      [{ organization_id: organizationId, user_id: driver.id, client_id: clientId, sender_id: senderId, resource_id: branchId }],
    );
    assert.equal(resolved.scope_type, 'sender');
    assert.equal(resolved.scope_id, senderId);
    assert.equal(resolved.settings_version_id, senderScan.settings_version_id);
    assert.deepEqual(resolved.value, scanPolicy);
  }
  const [driverA, driverB, failedDeliveryDriver, damageHoldDriver] = drivers;
  return {
    organizationId, branchId, clientId, senderId, operatorUserId, drivers: [driverA, driverB], policies, handoverMode,
    loader, warehouseLoader, otherLoader,
    failedDeliveryDriver, damageHoldDriver, rider, riderPickup, supervisor,
    otherPickup: otherPickup ? { trackingNumber: otherPickup.trackingNumber, routeStopId: otherPickup.routeStopId } : undefined,
  };
}

async function seedHubPickup({ organizationId, branchId, clientId, senderId }, parcelCount = 1) {
  const values = connection();
  const { Client } = require('pg');
  const { createClient } = require('@supabase/supabase-js');
  const { createUser, setAuthContext } = require('../../tests/integration/helpers/tenant-utils');
  const service = createClient(values.SUPABASE_URL, values.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { id: actor, email, password } = await createFieldOpsAccount(service, 'Synthetic Counter Operator');
  const db = new Client({ connectionString: values.DATABASE_URL, connectionTimeoutMillis: 15_000, query_timeout: 15_000 });
  await db.connect();
  try {
    await db.query('BEGIN');
    await createUser(db, organizationId, email, { id: actor, userType: 'ops_admin', rbacTemplateKey: 'warehouse_operator' });
    await db.query('INSERT INTO public.branch_memberships(branch_id,user_id,role_key) VALUES ($1,$2,$3)',
      [branchId, actor, 'warehouse_operator']);
    await db.query(`UPDATE public.branches SET metadata = COALESCE(metadata,'{}') || '{"pickup_enabled":true}' WHERE id = $1`, [branchId]);
    // Branch intake resolves an active warehouse location through the canonical onboarding helper.
    await db.query(`UPDATE public.branches SET branch_type = 'warehouse' WHERE id = $1`, [branchId]);
    const { rows: [{ locationId }] } = await db.query(
      `SELECT public.ensure_branch_return_inventory_location_v1($1, $2, $3) AS "locationId"`,
      [organizationId, branchId, 'fixture:fieldops_hub_pickup'],
    );
    assert(locationId, 'Ensure the generated branch has a Returns QC location');
    const { rows: [location] } = await db.query(
      `SELECT id, code, location_type, is_active
         FROM public.warehouse_locations
        WHERE id = $1`,
      [locationId],
    );
    assert.deepEqual(location, {
      id: locationId, code: 'returns-qc', location_type: 'returns_qc', is_active: true,
    });
    const recipient = randomUUID();
    const provider = randomUUID();
    const mapping = randomUUID();
    const shipment = randomUUID();
    const customer = 'Synthetic Pickup Recipient ' + parcelCount;
    // Recipients are unique per client phone; each seeded pickup takes the next free fictional 555-01XX number.
    const { rows: [{ phone }] } = await db.query(`SELECT $2::text || n::text AS phone FROM generate_series(100, 199) AS n
      WHERE NOT EXISTS (SELECT 1 FROM public.recipients r WHERE r.client_id = $1
        AND r.phone_number_normalized = public.normalize_phone_number($2::text || n::text))
      ORDER BY n LIMIT 1`, [clientId, ['+1', '202', '555', '0'].join('')]);
    await db.query('INSERT INTO public.recipients(id,organization_id,client_id,name,phone_number) VALUES ($1,$2,$3,$4,$5)',
      [recipient, organizationId, clientId, customer, phone]);
    // The tenant keeps one SMS provider; a second seeded pickup reuses it.
    const { rowCount: createdProvider } = await db.query(`INSERT INTO public.providers(id,organization_id,name,provider_type)
      VALUES ($1,$2,'Synthetic SMS','comms') ON CONFLICT (organization_id, name, provider_type) DO NOTHING`,
    [provider, organizationId]);
    if (createdProvider) {
      await db.query(`INSERT INTO public.mapping_configs(id,mapping_type,mapping_key,mapping_config,mapping_version)
        VALUES ($1,'provider_response',$2,'{"success_path":"$.ok","field_mappings":{}}',1)`, [mapping, 'hub-' + mapping]);
      await db.query(`INSERT INTO public.operation_templates
        (provider_id,handler_key,operation_name,method,url_template,mapping_config_id,call_type,body_template)
        VALUES ($1,'outbound_http','hub_sms','POST','https://example.invalid/send',$2,'comms_sms',$3)`,
        [provider, mapping, { to: '{{recipient_phone}}', message: '{{message_text}}' }]);
    }
    const tracking = 'hub-' + shipment;
    await db.query(`INSERT INTO public.shipments
      (id,organization_id,client_id,sender_id,recipient_id,tracking_number,service_type,status,metadata,box_count)
      VALUES ($1,$2,$3,$4,$5,$6,'delivery','pending',$7,$8)`, [shipment, organizationId, clientId, senderId, recipient, tracking,
      { recipient_delivery_option: { option: 'branch_pickup', branch_id: branchId } }, parcelCount]);
    await setAuthContext(db, actor, { organization_id: organizationId });
    const { rows: [receipt] } = await db.query('SELECT * FROM api.record_scan_event_v1($1)', [{
      organization_id: organizationId, client_id: clientId, branch_id: branchId, shipment_id: shipment,
      scan_type: 'return_to_branch_intake', barcode: tracking, idempotency_key: tracking,
      metadata: { source: 'console_v2.returned_to_branch.intake_scan' },
    }]);
    assert(receipt?.created, 'Record synthetic shipment intake');
    await db.query('RESET ROLE');
    const { rows: [pickup] } = await db.query(`SELECT h.id, oc.id AS job_id,
      public.fieldops_hub_pickup_dispatch_body_v1(oc.id,oc.body)->>'message' AS message
      FROM public.fieldops_hub_pickups h JOIN public.outbound_calls oc ON oc.id = h.outbound_call_id
      WHERE h.shipment_id = $1 AND h.client_id = $2`, [shipment, clientId]);
    const code = /[0-9]{6}$/.exec(pickup?.message || '')?.[0];
    assert(code, 'Read the synthetic dispatched message');
    // Simulate provider acceptance in the disposable database.
    await db.query("UPDATE public.outbound_calls SET status = 'completed' WHERE id = $1", [pickup.job_id]);
    await db.query('COMMIT');
    return { actor, email, password, customer, queueId: pickup.id, code };
  } finally {
    await db.end();
  }
}

async function onboardDrivers(db, { organizationId, drivers }, stage) {
  const { setAuthContext, withFixtureAdminContext } = require('../../tests/integration/helpers/tenant-utils');
  const docKeys = { national_id: 'idDoc', iqama: 'iqamaDoc', driving_licence: 'licenseDoc' };
  for (const driver of drivers) {
    await setAuthContext(db, driver.id, { organization_id: organizationId });
    const readback = async () => {
      const { rows: [{ value }] } = await db.query(
        'SELECT api.resolve_fieldops_onboarding_readback_v1($1, $2) AS value',
        ['driver', { shift_id: driver.routeRunId }],
      );
      assert.equal(value.organization_id, organizationId);
      assert.equal(value.user_id, driver.id);
      return value;
    };
    const write = async (sql, params) => {
      const { rows: [{ value }] } = await db.query(sql, [...params, randomUUID()]);
      assert.equal(value.ok, true);
    };
    const registerEvidence = async (folder, metadata) => {
      const storageKey = `${organizationId}/${folder}/${randomUUID()}.jpg`;
      if (metadata?.artifact_kind === 'identity') {
        await withFixtureAdminContext(db, async (fixtureDb) => {
          await fixtureDb.query(`INSERT INTO storage.objects (bucket_id, name, owner)
            VALUES ('fieldops-evidence', $1, $2)`, [storageKey, driver.id]);
        });
      }
      const { rows: [registered] } = await db.query(
        'SELECT * FROM api.register_mobile_artifact_v1($1::jsonb)',
        [JSON.stringify({
          organization_id: organizationId,
          storage_bucket: 'fieldops-evidence',
          storage_key: storageKey,
          mime_type: 'image/jpeg',
          size_bytes: 1024,
          metadata,
          source_system: 'fieldops_mobile_v2',
        })],
      );
      assert(registered?.artifact_id);
      return storageKey;
    };

    stage('read generated driver onboarding requirements');
    const { policy, requirements } = await readback();
    stage('submit generated driver documents');
    for (const key of policy.required_documents.map(kind => docKeys[kind]).filter(Boolean)) {
      const storageKey = await registerEvidence('kyc', { artifact_kind: 'identity', doc_key: key });
      await write('SELECT api.submit_fieldops_kyc_doc_v1($1, $2, $3) AS value', [key, storageKey]);
    }

    stage('submit generated vehicle registration');
    const vehicleRef = randomBytes(8).toString('hex').toUpperCase();
    const istimara = await registerEvidence('kyc', { artifact_kind: 'identity', document_type: 'istimara' });
    await write('SELECT api.submit_fieldops_kyc_vehicle_v1($1, $2, $3, $4, $5, $6) AS value',
      ['CI-' + vehicleRef.slice(0, 6), 'C' + vehicleRef, '2026', 'Fixture vehicle', istimara]);

    stage('submit generated vehicle angle photos');
    const photos = {};
    for (const angle of policy.vehicle_photo_angles) {
      photos[angle] = await registerEvidence('vehicle-photos/' + angle);
    }
    await write('SELECT api.submit_fieldops_vehicle_photos_v1($1, $2) AS value', [photos]);

    if (requirements.cleaning_required) {
      stage('attest the configured cleaning items');
      const cleaningItems = policy.cleaning_items.map(item => typeof item === 'string' ? item : item.id);
      const cleaningKey = await registerEvidence('cleaning/' + driver.routeRunId);
      await write('SELECT api.record_fieldops_cleaning_check_v1($1, $2, $3) AS value', [cleaningItems, cleaningKey]);
    }

    stage('clear the generated driver pre-shift gate');
    await write('SELECT api.pass_fieldops_pre_shift_gate_v1($1, $2, $3) AS value', [driver.routeRunId, true]);

    stage('verify generated driver onboarding readback');
    const { requirements: ready } = await readback();
    for (const key of ['docs_complete', 'vehicle_submitted', 'vehicle_photos_submitted', 'cleaning_attested', 'pre_shift_cleared']) {
      assert.equal(ready[key], true, key);
    }
  }
}

async function attestation(db, mode, fixture) {
  const { organizationId, branchId, operatorUserId, drivers } = fixture;
  const { setAuthContext, setServiceContext } = require('../../tests/integration/helpers/tenant-utils');
  const category = 'mobile_attestation_policy';
  const enabled = mode === 'enforce';
  await setServiceContext(db, operatorUserId, organizationId);
  const { rows: [current] } = await db.query(
    'SELECT value, scope_type FROM public.resolve_mobile_attestation_policy($1)',
    [{ organization_id: organizationId, user_id: drivers[0].id, resource_id: branchId }],
  );
  assert(['global', 'tenant'].includes(current.scope_type));
  await upsertPolicy(db, category, 'tenant', organizationId, {
    ...current.value, version: 1, enabled, mode, enforce_rpcs: ingestRpcs,
    allow_background_without_attestation: false,
  }, 1);
  for (const driver of drivers) {
    await setAuthContext(db, driver.id, { organization_id: organizationId });
    for (const resourceId of [null, branchId]) {
      const { rows: [resolved] } = await db.query(
        'SELECT value, scope_id, scope_type FROM public.resolve_mobile_attestation_policy($1)',
        [{ organization_id: organizationId, user_id: driver.id, resource_id: resourceId }],
      );
      assert.equal(resolved.scope_type, 'tenant');
      assert.equal(resolved.scope_id, organizationId);
      assert.equal(resolved.value.enabled, enabled);
      assert.equal(resolved.value.mode, mode);
      assert.deepEqual(resolved.value.enforce_rpcs, ingestRpcs);
      assert.equal(resolved.value.allow_background_without_attestation, false);
    }
  }
}

async function main() {
  const [command, mode] = process.argv.slice(2);
  const action = ['seed', 'onboard', 'attestation'].includes(command) ? command : 'command';
  let stage = 'connect to disposable fixture';
  let db;
  try {
    const file = path.join(fixtureDirectory(), 'fieldops-fixture.json');
    const values = connection();
    process.env.DATABASE_URL = values.DATABASE_URL;
    const { Client } = require('pg');
    const client = new Client({ connectionString: values.DATABASE_URL, connectionTimeoutMillis: 15_000, query_timeout: 15_000 });
    await client.connect();
    db = client;
    stage = 'begin transaction';
    await db.query('BEGIN');
    if (command === 'seed') {
      assert(!fs.existsSync(file), 'FieldOps fixture already exists');
      assert(mode === undefined || mode === 'browser');
      const fixture = await seed(db, values, value => { stage = value; }, mode === 'browser');
      stage = 'commit generated fixtures';
      await db.query('COMMIT');
      fs.writeFileSync(file, JSON.stringify(fixture), { mode: 0o600, flag: 'wx' });
      console.log(JSON.stringify({
        organizationId: fixture.organizationId,
        branchId: fixture.branchId,
        drivers: fixture.drivers.map(({ id, shipmentId, routeRunId, routeStopId, parcels }) => ({
          id, shipmentId, routeRunId, routeStopId, parcelIds: parcels.map(parcel => parcel.id),
        })),
      }));
    } else if (command === 'onboard') {
      stage = 'select generated drivers for onboarding';
      assert(mode === undefined || mode === 'a' || mode === 'b');
      const { organizationId, drivers } = JSON.parse(fs.readFileSync(file, 'utf8'));
      const selectedDrivers = mode === undefined ? drivers : [drivers[mode === 'a' ? 0 : 1]];
      await onboardDrivers(db, { organizationId, drivers: selectedDrivers }, value => { stage = value; });
      stage = 'commit generated driver onboarding';
      await db.query('COMMIT');
      console.log(`FieldOps onboarding readback verified for ${selectedDrivers.length} generated driver(s).`);
    } else {
      stage = 'apply and read back tenant attestation policy';
      assert(command === 'attestation' && ['enforce', 'off'].includes(mode));
      await attestation(db, mode, JSON.parse(fs.readFileSync(file, 'utf8')));
      await db.query('COMMIT');
      console.log(`FieldOps tenant attestation: ${mode} for ${ingestRpcs.join(', ')}`);
    }
  } catch (error) {
    const cause = typeof error?.severity === 'string' && /^[A-Z0-9]{5}$/.test(error.code)
      ? `SQLSTATE ${error.code}` : failureClass(error);
    console.error(`FieldOps fixture: ${action}: ${stage} failed: ${cause}`);
    process.exitCode = 1;
  } finally {
    await db?.end();
  }
}

module.exports = { connection, fieldopsPolicyCategories, fixtureDirectory, reason, seedHubPickup };

if (require.main === module) main().catch(error => {
  console.error('FieldOps fixture: cleanup failed: ' + failureClass(error));
  process.exitCode = 1;
});
