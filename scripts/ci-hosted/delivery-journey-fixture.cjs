'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomInt } = require('node:crypto');
const { writeFileSync } = require('node:fs');
const path = require('node:path');
const { failureClass } = require('./diagnostics.cjs');

const locales = { en: 'en-US', ar: 'ar-SA' };
const names = {
  en: { recipient: 'Sara Test', driver: 'Journey Driver' },
  ar: { recipient: 'سارة تجربة', driver: 'سائق الرحلة' },
};

function requireLoopback(value, protocols) {
  const url = new URL(value);
  assert(url.hostname === '127.0.0.1' && protocols.includes(url.protocol) && !url.search && !url.hash,
    'The delivery journey only runs against a disposable backend on this machine');
}

let stage = 'connection';

// One generated tenant for each language. It holds the people and settings the journey needs. The shipment, plan,
// assignment and proof are all made in the apps by the test.
async function seedTenant(db, service, language) {
  const {
    createOrganization, createClient, createSender, createUser, setFixtureUserPolicyCapabilities,
    withFixtureAdminContext,
  } = require('../../tests/integration/helpers/tenant-utils');
  const text = names[language];
  const account = async label => {
    stage = `${language} ${label} account`;
    const email = `journey-${label}-${randomBytes(12).toString('hex')}@example.invalid`;
    const password = randomBytes(24).toString('base64url') + 'A1!';
    const { data, error } = await service.auth.admin.createUser({ email, password, email_confirm: true });
    assert(!error && data.user?.id);
    return { id: data.user.id, email, password };
  };

  stage = `${language} tenant`;
  const { id: organizationId } = await createOrganization(db, `Journey ${language}`, { locale: locales[language] });
  const { id: clientId } = await createClient(db, organizationId, `Journey client ${language}`);
  const senderId = await createSender(db, clientId, `Journey sender ${language}`);

  const sender = await account('sender');
  await createUser(db, organizationId, sender.email, {
    id: sender.id, userType: 'sender_user', fullName: 'Journey Sender', accessScopeType: 'sender', accessScopeId: senderId,
  });
  const operator = await account('operator');
  await createUser(db, organizationId, operator.email, {
    id: operator.id, userType: 'ops_admin', fullName: 'Journey Operator',
  });
  const driver = { ...await account('driver'), name: text.driver };
  await createUser(db, organizationId, driver.email, { id: driver.id, userType: 'driver', fullName: driver.name });

  // The default sender role can neither create shipments nor list the services to pick from, so this tenant grants both.
  stage = `${language} sender permissions`;
  await setFixtureUserPolicyCapabilities(db, organizationId, sender.id,
    ['shipments.read', 'shipments.write', 'senders.read', 'agreements.read', 'lookups.read'], { scopeType: 'sender', scopeId: senderId });

  stage = `${language} driver profile and recipient`;
  const recipientPhone = '+9665' + String(randomInt(10_000_000, 100_000_000));
  const recipientId = await withFixtureAdminContext(db, async admin => {
    await admin.query(
      `INSERT INTO public.driver_profiles (organization_id, user_id, status) VALUES ($1, $2, 'active')
       ON CONFLICT (organization_id, user_id) DO UPDATE SET status = 'active'`,
      [organizationId, driver.id],
    );
    const { rows: [recipient] } = await admin.query(
      'INSERT INTO public.recipients (organization_id, client_id, name, phone_number) VALUES ($1, $2, $3, $4) RETURNING id',
      [organizationId, clientId, text.recipient, recipientPhone],
    );
    return recipient.id;
  });

  stage = `${language} driver app policy`;
  await db.query('SELECT public.upsert_settings_value_v1($1, $2, $3, $4, $5, $6)',
    ['mobile_shell_policy', 'tenant', organizationId, { version: 1, v2_enabled: true }, 1, 'Delivery journey fixture']);

  // Keep address checks inside the disposable backend.
  stage = `${language} address policy`;
  const { rowCount: policies } = await db.query(
    `SELECT public.upsert_settings_value_v1(
       s.category, 'tenant', $1, jsonb_set(s.cached_value, '{address,re_geocode}', 'false'::jsonb),
       sv.schema_version, 'Delivery journey fixture')
       FROM public.settings s
       JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
      WHERE s.category = 'shipment_operation_policy' AND s.scope_type = 'global'`,
    [organizationId],
  );
  assert.equal(policies, 1);

  return {
    organizationId, clientId, senderId, sender, operator, driver,
    recipient: { id: recipientId, name: text.recipient, phone: recipientPhone },
  };
}

async function main() {
  const { DATABASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, JOURNEY_FIXTURE_FILE } = process.env;
  requireLoopback(DATABASE_URL, ['postgres:', 'postgresql:']);
  requireLoopback(SUPABASE_URL, ['http:']);
  assert(SUPABASE_SERVICE_ROLE_KEY && path.isAbsolute(JOURNEY_FIXTURE_FILE || ''));
  const { Client } = require('pg');
  const { createClient } = require('@supabase/supabase-js');
  const service = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) }) },
  });
  const db = new Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 15_000, query_timeout: 15_000 });
  await db.connect();
  try {
    await db.query('BEGIN');
    const fixture = {};
    for (const language of Object.keys(locales)) fixture[language] = await seedTenant(db, service, language);
    await db.query('COMMIT');
    writeFileSync(JOURNEY_FIXTURE_FILE, JSON.stringify(fixture), { mode: 0o600, flag: 'wx' });
  } finally {
    await db.end();
  }
  console.log('Delivery journey fixture: English and Arabic tenants ready');
}

if (require.main === module) main().catch(error => {
  // Database and provider messages can quote generated credentials, so report only the stage and class.
  const cause = /^[A-Z0-9]{5}$/.test(error?.code) ? 'SQLSTATE ' + error.code : failureClass(error);
  console.error(`Delivery journey fixture failed at ${stage}: ${cause}`);
  process.exitCode = 1;
});
