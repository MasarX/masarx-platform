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

// Fixed times for the one-match card, so the journey can assert exact Arabic text. Synthetic test data only.
const PROMISED_DELIVERY_DATE = '2026-12-20';
const PROMISED_WINDOW = ['2026-12-20T11:00:00Z', '2026-12-20T15:00:00Z'];
const LAST_EVENT_AT = '2026-12-07T09:30:00Z';
// Shipments that share one generated carrier reference, so one identifier lookup matches several rows. The carrier
// reference is not unique per client; the tracking number and client reference are.
const MANY_MATCH_COUNT = 2;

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
           (organization_id, client_id, sender_id, service_type, service_level, tracking_number, status,
            promised_delivery_date, promised_window_start_at, promised_window_end_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'delivery', 'standard', $4, 'pending',
                 $5::date, $6::timestamptz, $7::timestamptz)
         RETURNING id, tracking_number`,
        [org.id, client.id, scopeId, reference, PROMISED_DELIVERY_DATE, ...PROMISED_WINDOW],
      );
      accounts[key] = { email, password, scopeId, shipment };
      if (key !== role) continue;

      await pool.query(
        `INSERT INTO public.shipment_actions
           (organization_id, client_id, shipment_id, action_type, action_category, canonical_status, timestamp)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'status_change', 'operational', 'pending', $4::timestamptz)`,
        [org.id, client.id, shipment.id, LAST_EVENT_AT],
      );
      const identifier = 'CRN' + randomBytes(5).toString('hex').toUpperCase();
      const trackingNumbers = [];
      for (let index = 0; index < MANY_MATCH_COUNT; index += 1) {
        const { rows: [match] } = await pool.query(
          `INSERT INTO public.shipments
             (organization_id, client_id, sender_id, service_type, service_level, tracking_number, status,
              carrier_reference_number)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'delivery', 'standard', $4, 'pending', $5)
           RETURNING tracking_number`,
          [org.id, client.id, scopeId, 'TRK' + randomBytes(5).toString('hex').toUpperCase(), identifier],
        );
        trackingNumbers.push(match.tracking_number);
      }
      if (new Set([reference, ...trackingNumbers]).size !== MANY_MATCH_COUNT + 1) {
        throw new Error('Generated tracking numbers collided');
      }
      accounts[key].many = { identifier, trackingNumbers };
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
