'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { createClient } = require('@supabase/supabase-js');
const { Pool } = require('pg');
const { failureClass } = require('./diagnostics.cjs');
const { connection, fixtureDirectory } = require('./fieldops-fixture.cjs');
const { projects } = require('./signed-in-journeys.cjs');
const {
  createOrganization, createClient: createTenantClient, createSender, createUser, withFixtureAdminContext,
} = require('../../tests/integration/helpers/tenant-utils.js');

const recipient = {
  name: 'Synthetic Label Recipient',
  phone: '+12025550101',
  email: 'label-recipient@example.invalid',
  address: '17 Synthetic Label Avenue',
};
const rendererConfig = {
  page: { width_inch: 4, height_inch: 6, dpi: 203, orientation: 'portrait' },
  blocks: [
    { type: 'text', x: 24, y: 130, width: 220, height: 24, font_size: 16, value_path: 'shipment.tracking_number' },
    { type: 'barcode', x: 24, y: 42, width: 220, height: 64, value_path: 'shipment.tracking_number' },
  ],
  barcode: { type: 'CODE128', value_path: 'shipment.tracking_number' },
};

async function seed(db, admin, setStage) {
  setStage('create generated Auth account');
  const email = 'label-operator-' + randomBytes(12).toString('hex') + '@example.invalid';
  const password = randomBytes(24).toString('base64url') + 'A1!';
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  assert(!error && data.user);
  const userId = data.user.id;

  return withFixtureAdminContext(db, async client => {
    setStage('seed tenant, client, sender, and operator');
    const org = await createOrganization(client, 'Console Label Print Fixture', { locale: 'en' });
    const tenantClient = await createTenantClient(client, org.id, 'Synthetic Label Client');
    const senderId = await createSender(client, tenantClient.id, 'Synthetic Label Sender');
    await createUser(client, org.id, email, {
      id: userId, fullName: 'Synthetic Label Operator', userType: 'ops_admin', accessScopeType: 'tenant',
      rbacTemplateKey: 'ops_admin',
    });

    setStage('seed recipient, address, shipment, and box');
    const { rows: [contact] } = await client.query(
      `INSERT INTO public.recipients (organization_id, client_id, name, phone_number, email)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [org.id, tenantClient.id, recipient.name, recipient.phone, recipient.email],
    );
    const { rows: [address] } = await client.query(
      `INSERT INTO public.addresses (organization_id, client_id, raw_input, city, province, country, validation_status)
       VALUES ($1, $2, $3, 'Riyadh', 'Riyadh', 'SA', 'pending') RETURNING id`,
      [org.id, tenantClient.id, recipient.address],
    );
    const tracking = 'LBL-' + randomBytes(6).toString('hex').toUpperCase();
    const { rows: [shipment] } = await client.query(
      `INSERT INTO public.shipments
         (organization_id, client_id, sender_id, recipient_id, origin_address_id, destination_address_id,
          service_type, service_level, tracking_number, status, box_count)
       VALUES ($1, $2, $3, $4, $5, $5, 'delivery', 'standard', $6, 'pending', 1)
       RETURNING id`,
      [org.id, tenantClient.id, senderId, contact.id, address.id, tracking],
    );
    const barcode = tracking + ':1';
    const { rows: [box] } = await client.query(
      `INSERT INTO public.shipment_boxes (shipment_id, organization_id, client_id, box_number, barcode)
       VALUES ($1, $2, $3, 1, $4) RETURNING id`,
      [shipment.id, org.id, tenantClient.id, barcode],
    );

    setStage('bind synthetic shipping label_design');
    const design = {
      version: '1',
      templates: { shipping: { template_key: 'console_label_print', version: '1', ...rendererConfig } },
    };
    // Onboarding bootstrap materializes global label_design defaults at tenant, client, and sender scopes.
    for (const [scopeType, scopeId] of [['tenant', org.id], ['client', tenantClient.id], ['sender', senderId]]) {
      await client.query(
        `SELECT public.upsert_settings_value_v1('label_design', $1, $2, $3::jsonb, version,
                                                 'Synthetic Console shipping label binding')
         FROM (SELECT max(version) AS version FROM public.schema_registry
               WHERE category = 'label_design' AND is_active) schema_version`,
        [scopeType, scopeId, design],
      );
    }

    setStage('resolve and verify published label template');
    const { rows: [resolved] } = await client.query(
      `SELECT template_id, template_version, resolved_scope
       FROM public.resolve_label_template($1, $2, $3, 'shipping')`,
      [org.id, tenantClient.id, senderId],
    );
    assert(resolved?.template_id && resolved.template_version === 1 && resolved.resolved_scope === 'sender');
    await client.query('SELECT public.assert_label_template_published($1, $2)', [resolved.template_id, org.id]);

    return {
      account: { email, password }, recipient, organizationId: org.id, shipmentId: shipment.id,
      boxId: box.id, templateId: resolved.template_id, tracking, barcode,
    };
  });
}

async function main() {
  let stage = 'load disposable backend connection';
  let db;
  try {
    const { DATABASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = connection();
    db = new Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 15_000, query_timeout: 15_000 });
    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: (input, init) => fetch(input, {
        ...init, redirect: 'error', signal: AbortSignal.timeout(10_000),
      }) },
    });
    const fixtures = {};
    for (const { name } of projects) {
      fixtures[name] = await seed(db, admin, value => { stage = `${name}: ${value}`; });
    }
    stage = 'write fixture file';
    await writeFile(join(fixtureDirectory(), 'console-label-print.json'), JSON.stringify(fixtures), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    const cause = typeof error?.severity === 'string' && /^[A-Z0-9]{5}$/.test(error.code)
      ? `SQLSTATE ${error.code}` : failureClass(error);
    console.error(`Console label print fixture setup failed (${stage}): ${cause}`);
    process.exitCode = 1;
  } finally {
    await db?.end();
  }
}

main().catch(error => {
  console.error('Console label print fixture cleanup failed: ' + failureClass(error));
  process.exitCode = 1;
});
