'use strict';

const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { createClient } = require('@supabase/supabase-js');
const { Pool } = require('pg');
const { connection, fixtureDirectory } = require('./fieldops-fixture.cjs');
const {
  createOrganization, createClient: createTenantClient, createSender, createUser,
} = require('../../tests/integration/helpers/tenant-utils.js');

const role = 'sender_user';
const { scope } = require('../../config/dev/sweep-roles.json')[role];

async function seed(db, admin) {
  const org = await createOrganization(db, 'Sender detail fixture', { locale: 'ar' });
  const client = await createTenantClient(db, org.id, 'Sender detail client');
  const accounts = {};
  for (const [key, name] of [[role, 'Detail Sender'], ['sender_user_other', 'Other Detail Sender']]) {
    const scopeId = await createSender(db, client.id, name);
    const email = randomBytes(12).toString('hex') + '@example.invalid';
    const password = randomBytes(24).toString('base64url') + 'A1!';
    const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    assert(!error && data.user);
    await createUser(db, org.id, email, {
      id: data.user.id, fullName: name, userType: role, accessScopeType: scope, accessScopeId: scopeId,
    });
    const { rows: [shipment] } = await db.query(
      `INSERT INTO public.shipments
         (organization_id, client_id, sender_id, service_type, service_level, tracking_number, status)
       VALUES ($1, $2, $3, 'delivery', 'standard', $4, $5)
       RETURNING id, tracking_number`,
      [org.id, client.id, scopeId, 'POD-' + randomBytes(5).toString('hex').toUpperCase(),
        key === role ? 'delivered' : 'pending'],
    );
    accounts[key] = { email, password, scopeId, shipment };
  }

  const owned = accounts[role].shipment;
  const timeline = ['Fixture delivery confirmed', 'Fixture shipment received'];
  const { rows: actions } = await db.query(
    `INSERT INTO public.shipment_actions
       (organization_id, client_id, shipment_id, action_type, action_category, notes, timestamp)
     VALUES ($1, $2, $3, 'note', 'timeline', $4, now() - interval '1 hour'),
            ($1, $2, $3, 'note', 'timeline', $5, now())
     RETURNING id, notes`,
    [org.id, client.id, owned.id, timeline[1], timeline[0]],
  );
  const delivery = actions.find(action => action.notes === timeline[0]);
  assert(delivery);

  const bucket = 'fieldops-evidence';
  const mimeType = 'image/png';
  const fileName = 'proof-' + owned.tracking_number + '.png';
  const storageKey = org.id + '/proof/' + fileName;
  const contents = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgSFgAAAFkAQGueDeHAAAAAElFTkSuQmCC',
    'base64',
  );
  const sha256 = createHash('sha256').update(contents).digest('hex');
  const { error: uploadError } = await admin.storage.from(bucket).upload(storageKey, contents, {
    contentType: mimeType,
  });
  assert(!uploadError);
  const { rows: [artifact] } = await db.query(
    `INSERT INTO public.artifacts (organization_id, storage_bucket, storage_key, mime_type, size_bytes, sha256)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [org.id, bucket, storageKey, mimeType, contents.length, sha256],
  );
  await db.query(
    `INSERT INTO public.artifact_links (organization_id, artifact_id, resource_type, resource_id, relation_type)
     VALUES ($1, $2, 'shipment_action', $3, 'pod')`,
    [org.id, artifact.id, delivery.id],
  );

  return {
    ...accounts,
    detail: {
      ownId: owned.id, otherId: accounts.sender_user_other.shipment.id, timeline,
      proof: { id: artifact.id, bucket, storageKey, fileName, mimeType, size: contents.length, sha256 },
    },
  };
}

async function main() {
  const file = join(fixtureDirectory(), 'portal-shipment-detail.json');
  const { DATABASE_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = connection();
  const db = new Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000, query_timeout: 5000 });
  try {
    const admin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: (input, init) => fetch(input, {
        ...init, redirect: 'error', signal: AbortSignal.timeout(10_000),
      }) },
    });
    const fixture = await seed(db, admin);
    await writeFile(file, JSON.stringify(fixture), { mode: 0o600, flag: 'wx' });
  } finally {
    await db.end();
  }
}

main().catch(() => {
  console.error('Portal shipment detail fixture setup failed');
  process.exitCode = 1;
});
