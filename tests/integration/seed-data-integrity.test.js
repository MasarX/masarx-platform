const { randomBytes, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Client, Pool } = require('pg');
const { createClient } = require('@supabase/supabase-js');
const { stackEnvironment } = require('../../scripts/ci/nightly-local.cjs');
const { cleanDatabase } = require('../../scripts/deploy/dev-synthetic-fixture.cjs');
const { accountKeys, formatUuid, journeyAccounts, sweepFixtureKeys } = require('../../scripts/deploy/dev-journey-accounts.cjs');
const roles = require('../../config/dev/sweep-roles.json');

const DATABASE_URL = process.env.DATABASE_URL || (['postgresql',":","/","/",'postgres',":",'postgres',"@",'localhost',":",'54322',"/",'postgres'].join(""));
const pool = new Pool({ connectionString: DATABASE_URL });

describe('Seed Data Integrity', () => {
  let client;

  beforeAll(async () => {
    const connection = await pool.connect();
    await connection.query('SELECT 1');
    connection.release();
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    client = await pool.connect();
  });

  afterEach(async () => {
    if (client) {
      client.release();
    }
  });

  it('seeds partitioning_config with expected tables and strategies', async () => {
    const { rows } = await client.query(
      `SELECT table_name, partition_strategy
       FROM partitioning_config
       ORDER BY table_name`
    );

    const tableStrategy = Object.fromEntries(rows.map((row) => [row.table_name, row.partition_strategy]));
    const expected = {
      addresses: 'HASH',
      api_call_log: 'HASH+RANGE',
      decision_log: 'HASH+RANGE',
      geocodes: 'HASH',
      labels: 'HASH',
      shipment_boxes: 'NONE',
      settings_versions: 'HASH',
      shipments: 'HASH',
      webhook_log: 'HASH+RANGE'
    };

    Object.entries(expected).forEach(([tableName, strategy]) => {
      expect(tableStrategy[tableName]).toBe(strategy);
    });
  });

  it('seeds worker_registry with active baseline workers', async () => {
    const { rows } = await client.query(
      `SELECT worker_name, is_active
       FROM worker_registry`
    );

    const workerState = Object.fromEntries(rows.map((row) => [row.worker_name, row.is_active]));
    const expectedWorkers = [
      'outbound_worker',
      'webhook_processor_worker',
      'campaign_enrollment_worker',
      'campaign_dispatcher_worker',
      'alert_aggregation_worker',
      'circuit_breaker_recovery_worker',
      'cache_cleanup_worker'
    ];

    expectedWorkers.forEach((name) => {
      expect(workerState[name]).toBe(true);
    });
  });

  it('seeds schema_registry and settings for webhook ingest policy', async () => {
    const schemaResult = await client.query(
      `SELECT version, is_active
       FROM schema_registry
       WHERE category = 'webhook_ingest_policy'
       ORDER BY version DESC`
    );
    expect(schemaResult.rows.length).toBeGreaterThan(0);

    const activeRows = schemaResult.rows.filter((row) => row.is_active);
    expect(activeRows).toHaveLength(1);
    const maxVersion = Math.max(...schemaResult.rows.map((row) => row.version));
    expect(activeRows[0].version).toBe(maxVersion);

    const settingsResult = await client.query(
      `SELECT cached_value
       FROM settings
       WHERE category = 'webhook_ingest_policy'
         AND scope_type = 'global'`
    );
    expect(settingsResult.rows).toHaveLength(1);
    const policy = settingsResult.rows[0].cached_value;
    expect(policy).toHaveProperty('ack');
    expect(policy.ack).toHaveProperty('mode');
    expect(Number.isInteger(Number(policy.version))).toBe(true);
    expect(Number(policy.version)).toBeGreaterThan(0);

    const allPolicies = await client.query(
      `SELECT cached_value
       FROM settings
       WHERE category = 'webhook_ingest_policy'`
    );
    allPolicies.rows.forEach((row) => {
      expect(row.cached_value).toHaveProperty('version');
    });
  });

  it('seeds mapping_configs with default webhook response templates', async () => {
    const { rows } = await client.query(
      `SELECT mapping_key
       FROM mapping_configs
       WHERE mapping_type = 'webhook_response'`
    );

    const keys = rows.map((row) => row.mapping_key);
    expect(keys).toEqual(expect.arrayContaining(['global::ack_success_v1', 'global::ack_async_v1']));
  });
});

// Use the real enrollment tables only for this session. The shared disposable stack must
// never become an enrolled slot. Only the test adapter maps the slot schema to pg_temp.
async function enrollment(db, slotId) {
  const { inventory } = await import('../../config/ops/images/dev-runtime/migrate.mjs');
  const { seal } = await import('../../config/ops/images/dev-runtime/profile.mjs');
  const ddl = readFileSync(join(__dirname, '../../config/ops/images/dev-runtime/enroll.sql'), 'utf8');
  const tables = ddl.slice(ddl.indexOf('CREATE TABLE'), ddl.indexOf('CREATE ROLE'))
    .replaceAll('CREATE TABLE', 'CREATE TEMP TABLE').replaceAll('masarx_dev_slot.', '');
  await db.query(tables);
  await db.query('CREATE TEMP TABLE cron_pause (singleton boolean)');
  const release = randomBytes(20).toString('hex');
  const ledger = inventory(join(__dirname, '../../supabase/migrations'));
  const { rows: [slot] } = await db.query(`INSERT INTO pg_temp.identity (slot_id, system_identifier)
    SELECT $1, system_identifier::text FROM pg_catalog.pg_control_system() RETURNING system_identifier`, [slotId]);
  await db.query(`INSERT INTO pg_temp.migration_ledger (ordinal, version, file, digest)
    SELECT n, entry->>'version', entry->>'file', entry->>'digest'
    FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS rows(entry, n)`, [JSON.stringify(ledger)]);
  await db.query('INSERT INTO pg_temp.releases (commit_sha, migration_count, inventory) VALUES ($1,$2,$3)',
    [release, ledger.length, seal(ledger)]);
  await db.query('UPDATE pg_temp.state SET current_commit = $1', [release]);
  return { environment: 'dev', synthetic: true, slotId, systemIdentifier: slot.system_identifier, release };
}

// Only this disposable adapter translates the profile origin to the verified loopback
// stack. Exercise the real Auth session, PostgREST policies and Edge PDF renderer.
async function rehearseLabel(db, target, passwords, local, senderId) {
  const { verifyDevSlotLabel } = await import('../../scripts/deploy/dev-slot-label.mjs');
  const { REPOSITORY, readProfile, sha256 } = await import('../../config/ops/images/dev-runtime/profile.mjs');
  const hosts = Object.fromEntries(['console', 'console-v2', 'kong', 'landing', 'portal'].map(k => [k, k + '.example.test']));
  const profile = JSON.stringify({ hosts, anon_key: local.SUPABASE_ANON_KEY });
  const manifest = { kind: 'dev-runtime', schema_version: 1, repository: REPOSITORY, ref: 'refs/heads/main',
    commit: target.release, public_config_sha256: sha256(readProfile(profile).bytes) };
  const inputs = { manifest, profile, attemptId: randomUUID(), passwords };
  const run = () => verifyDevSlotLabel(db, target, inputs);
  const query = db.query;
  const sessions = async () => (await query(`SELECT s.id FROM auth.sessions s
    JOIN public.users u ON u.id = s.user_id WHERE u.access_scope_type = 'sender' AND u.access_scope_id = $1
    ORDER BY s.id`, [senderId])).rows;
  const before = await sessions();
  expect(before.length).toBeGreaterThan(0);
  const request = global.fetch;
  let bearer, draftVersion;
  async function expectRevoked() {
    expect(Boolean(bearer)).toBe(true);
    const denied = await request(new URL('/rest/v1/rpc/ui_me_v1', local.SUPABASE_URL), {
      method: 'POST', headers: { apikey: local.SUPABASE_ANON_KEY, authorization: bearer,
        'content-type': 'application/json', 'content-profile': 'api' },
      body: '{}', redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    expect(denied.status).toBe(401);
    expect((await denied.json()).code).toBe('PT401');
  }
  const gateway = jest.spyOn(global, 'fetch').mockImplementation((input, options) => {
    const url = new URL(input);
    if (url.origin !== 'https://' + hosts.kong || options.redirect !== 'error') throw new Error('Unexpected transport');
    if (url.pathname === '/functions/v1/label-renderer') bearer = options.headers.authorization;
    return request(new URL(url.pathname + url.search, local.SUPABASE_URL), options);
  });
  try {
    let interruptRevoke = true, interruptDelete = true;
    db.query = async (sql, args) => {
      if (interruptRevoke && sql.includes('end_user_sessions_v1')) throw new Error('Interrupted revoke');
      if (interruptDelete && sql.includes('DELETE FROM public.label_design_drafts')) throw new Error('Interrupted removal');
      if (sql.includes('INSERT INTO public.label_design_drafts')) {
        const result = await query(sql + ' RETURNING xmin', args);
        draftVersion = result.rows[0].xmin;
        return result;
      }
      return query(sql, args);
    };
    await expect(run()).rejects.toThrow(/cleanup$/);
    const draft = () => query('SELECT scope_type, scope_id FROM public.label_design_drafts WHERE id = $1', [inputs.attemptId]);
    expect((await draft()).rows).toEqual([{ scope_type: 'sender', scope_id: senderId }]);
    expect(await sessions()).toHaveLength(before.length + 1);
    interruptRevoke = false;
    await expect(run()).rejects.toThrow(/ownership$/);
    expect((await draft()).rowCount).toBe(1);
    expect(await sessions()).toEqual(before);
    await expectRevoked();
    bearer = undefined;
    interruptDelete = false;
    await expect(run()).resolves.toMatchObject({ authenticated: true, cleaned: true, pdfBytes: expect.any(Number) });
    expect((await draft()).rowCount).toBe(0);
    expect(await sessions()).toEqual(before);
    expect((await query('SELECT digest FROM masarx_dev_slot.label_session')).rowCount).toBe(0);
    await expectRevoked();
  } finally {
    db.query = query;
    gateway.mockRestore();
    // Before creator teardown, remove only the unchanged row returned by this test's INSERT.
    if (draftVersion) await query(`DELETE FROM public.label_design_drafts WHERE id = $1 AND xmin = $2::xid
      AND scope_type = 'sender' AND scope_id = $3 AND status = 'draft'`, [inputs.attemptId, draftVersion, senderId]);
  }
}

test('committed DEV sweep logins can sign in with their exact scopes and survive a repeated seed', async () => {
  const { journeyFixture } = await import('../../scripts/deploy/dev-sweep-users.mjs');
  const { seedDevSlotJourneys } = await import('../../scripts/deploy/dev-slot-journeys.mjs');
  const { DATABASE_URL, SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  const local = stackEnvironment({ DB_URL: DATABASE_URL, API_URL: SUPABASE_URL,
    ANON_KEY: SUPABASE_ANON_KEY, SERVICE_ROLE_KEY: SUPABASE_SERVICE_ROLE_KEY });
  const url = new URL(local.DATABASE_URL);
  expect(process.env.TEST_FIXTURE_MUTATION_MODE).toBe('local');
  expect(url.pathname).toBe('/postgres');
  url.username = 'supabase_admin';
  const db = new Client({ connectionString: url.href, connectionTimeoutMillis: 5000, query_timeout: 25000 });
  const slotId = randomUUID();
  const { organizationId, clientId, shipmentKey } = sweepFixtureKeys(slotId);
  const passwords = JSON.stringify(Object.fromEntries(accountKeys.map(key => [key, randomBytes(28).toString('hex') + 'Aa1!'])));
  const accounts = journeyAccounts(slotId, passwords);
  const emails = Object.values(accounts).map(a => a.email);
  const outsider = randomUUID();
  const query = db.query.bind(db);
  let committed = false;
  await db.connect();
  try {
    const target = await enrollment(db, slotId);
    let fail = true;
    db.query = (sql, args) => {
      if (fail && sql.includes('INSERT INTO public.users')) throw new Error('Injected after Auth insert');
      return query(sql.replace('CREATE TABLE IF NOT EXISTS masarx_dev_slot.', 'CREATE TEMP TABLE IF NOT EXISTS ')
        .replaceAll('masarx_dev_slot.', 'pg_temp.'), args);
    };
    const run = () => seedDevSlotJourneys(db, target, passwords);
    await expect(run()).rejects.toThrow(/membership/);
    expect((await query('SELECT 1 FROM public.organizations WHERE id = $1', [organizationId])).rowCount).toBe(0);
    expect((await query('SELECT 1 FROM auth.users WHERE email = ANY($1)', [emails])).rowCount).toBe(0);
    fail = false;

    await query(`INSERT INTO auth.users (id, email, raw_app_meta_data)
      VALUES ($1, $2, '{"fixture":"unrelated"}'::jsonb)`, [outsider, emails.at(-1)]);
    await expect(run()).rejects.toThrow(/ownership/);
    expect((await query('SELECT 1 FROM public.clients WHERE id = $1', [clientId])).rowCount).toBe(0);
    const untouched = await query(`UPDATE auth.users SET email = $3 WHERE id = $1 AND email = $2
      AND encrypted_password IS NULL AND raw_app_meta_data = '{"fixture":"unrelated"}'::jsonb`, [outsider, emails.at(-1), outsider + '@example.invalid']);
    expect(untouched.rowCount).toBe(1);
    const fixture = await run();
    committed = true;
    expect(fixture).toMatchObject({ organizationId, clientId, reference: shipmentKey.toUpperCase() });
    const before = await query('SELECT id, xmin FROM auth.users WHERE email = ANY($1) ORDER BY id', [emails]);
    expect(before.rowCount).toBe(accountKeys.length);
    expect(await run()).toEqual(fixture);
    expect((await query('SELECT id, xmin FROM auth.users WHERE email = ANY($1) ORDER BY id', [emails])).rows).toEqual(before.rows);
    expect((await query(`SELECT 1 FROM auth.users WHERE id = $1 AND encrypted_password IS NULL
      AND raw_app_meta_data = '{"fixture":"unrelated"}'::jsonb`, [outsider])).rowCount).toBe(1);

    for (const [key, account] of Object.entries(accounts)) {
      const client = createClient(local.SUPABASE_URL, local.SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: (input, init) => fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(5000) }) },
      });
      const login = await client.auth.signInWithPassword({ email: account.email, password: account.password });
      expect(Boolean(login.data.session)).toBe(true);
      const { data } = await client.schema('api').rpc('ui_me_v1');
      const role = account.scopeId ? 'sender_user' : key;
      expect(data?.user?.id).toBe(login.data.user.id);
      expect(data.user.user_type).toBe(role);
      expect(data.org.id).toBe(organizationId);
      expect(data.access_scope).toMatchObject({ scope_type: roles[role].scope, scope_id: account.scopeId ?? null });
      expect(data.capabilities).toEqual(expect.arrayContaining(roles[role].required));
      expect(data.capabilities.every(cap => [...roles[role].required, ...roles[role].optional].includes(cap))).toBe(true);
    }
    await rehearseLabel(db, target, passwords, local, fixture.senderId);
    const after = await query('SELECT id, xmin FROM auth.users WHERE email = ANY($1) ORDER BY id', [emails]);
    const changed = { ...JSON.parse(passwords), dispatcher: randomBytes(28).toString('hex') };
    await expect(seedDevSlotJourneys(db, target, JSON.stringify(changed))).rejects.toThrow(/ownership/);
    await expect(run()).resolves.toEqual(fixture);
    expect((await query('SELECT id, xmin FROM auth.users WHERE email = ANY($1) ORDER BY id', [emails])).rows).toEqual(after.rows);
  } finally {
    try {
      await query('DELETE FROM auth.users WHERE id = $1', [outsider]);
      // Only this run's verified tenant and identities, including the onboarding defaults.
      if (committed) {
        const owned = await query(`DELETE FROM public.users WHERE organization_id = $1
          AND email = ANY($2) RETURNING id`, [organizationId, emails]);
        expect(owned.rowCount).toBe(accountKeys.length);
        const removed = await query(`DELETE FROM auth.users WHERE id = ANY($1::uuid[]) AND email = ANY($2)
          AND raw_app_meta_data->>'dev_design_sweep' = ANY($3) RETURNING id`,
        [owned.rows.map(u => u.id), emails, accountKeys]);
        expect(removed.rowCount).toBe(accountKeys.length);
        const { namespace, suffix } = journeyFixture(slotId);
        const other = accounts.sender_user_other.shipment.tracking_number;
        const deleted = await query(`DELETE FROM public.shipments WHERE organization_id = $1 AND client_id = $2
          AND id = $3::uuid AND tracking_number = $4 AND sender_id = $5`,
        [organizationId, clientId, other, other, accounts.sender_user_other.scopeId]);
        expect(deleted.rowCount).toBe(1);
        await cleanDatabase(db, { organizationId, clientId, shipmentId: formatUuid(shipmentKey),
          tag: `${namespace}-${suffix}`, email: emails[0] });
        expect((await query('SELECT 1 FROM public.organizations WHERE id = $1', [organizationId])).rowCount).toBe(0);
      }
    } finally {
      await db.end();
    }
  }
});
