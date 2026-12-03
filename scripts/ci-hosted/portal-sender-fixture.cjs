'use strict';

const { randomBytes } = require('node:crypto');
const { writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { Pool } = require('pg');
const { createClient } = require('@supabase/supabase-js');
const {
  createOrganization, createClient: createTenantClient, createSender, createUser,
} = require('../../tests/integration/helpers/tenant-utils.js');
const roles = require('../../config/dev/sweep-roles.json');

function requireLoopback(value, protocols) {
  const url = new URL(value);
  if (url.hostname !== '127.0.0.1' || !protocols.includes(url.protocol) || url.search || url.hash) {
    throw new Error('Portal sender fixtures require the disposable backend');
  }
}

async function seed() {
  const {
    DATABASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
    RUNNER_TEMP, E2E_SWEEP_CREDENTIALS_FILE, GITHUB_ACTIONS, RUNNER_ENVIRONMENT,
  } = process.env;
  if (GITHUB_ACTIONS !== 'true' || RUNNER_ENVIRONMENT !== 'github-hosted' ||
      !RUNNER_TEMP || !SUPABASE_SERVICE_ROLE_KEY ||
      E2E_SWEEP_CREDENTIALS_FILE !== join(RUNNER_TEMP, 'disposable-backend', 'portal-sender.json')) {
    throw new Error('Portal sender fixtures require the hosted backend bindings');
  }
  requireLoopback(DATABASE_URL, ['postgres:', 'postgresql:']);
  requireLoopback(SUPABASE_URL, ['http:']);

  const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, {
      ...init, redirect: 'error', signal: AbortSignal.timeout(10_000),
    }) },
  });
  const pool = new Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5_000, query_timeout: 5_000 });
  const role = 'sender_user';
  try {
    const org = await createOrganization(pool, 'Portal tracking fixture', { locale: 'ar' });
    const client = await createTenantClient(pool, org.id, 'Portal tracking client');
    const accounts = {};
    for (const [key, name] of [[role, 'Tracking Sender'], ['sender_user_other', 'Other Tracking Sender']]) {
      const scopeId = await createSender(pool, client.id, name);
      const email = 'sender-' + randomBytes(12).toString('hex') + '@example.invalid';
      const password = randomBytes(24).toString('base64url') + 'A1!';
      const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
      if (error || !data.user) throw new Error('Generated sender could not be provisioned');
      await createUser(pool, org.id, email, {
        id: data.user.id, fullName: name, userType: role,
        accessScopeType: roles[role].scope, accessScopeId: scopeId,
      });
      const reference = 'TRK' + randomBytes(5).toString('hex').toUpperCase();
      const { rows: [shipment] } = await pool.query(
        `INSERT INTO public.shipments
           (organization_id, client_id, sender_id, service_type, service_level, tracking_number, status)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'delivery', 'standard', $4, 'pending')
         RETURNING tracking_number`,
        [org.id, client.id, scopeId, reference],
      );
      accounts[key] = { email, password, scopeId, shipment };
    }
    await writeFile(E2E_SWEEP_CREDENTIALS_FILE, JSON.stringify(accounts), { mode: 0o600, flag: 'wx' });
  } finally {
    await pool.end();
  }
}

seed().catch(() => {
  console.error('Portal sender fixture setup failed');
  process.exitCode = 1;
});
