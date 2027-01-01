const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const supabase = require('../ops/workspace/supabase-api');
const { primarySessionPoolerHost } = require('../utils/supabase-pooler');
const { buildSupabaseProjectUrl } = require('../ops/workspace/preview-project');
const { decodeJwtPayload } = require('../utils/jwt');
const { stagingTarget } = require('./stg-database.cjs');

const insertSyntheticShipment = `INSERT INTO public.shipments
  (id, organization_id, client_id, tracking_number, sender_id, recipient_id, service_type, status)
  SELECT id, organization_id, client_id, tracking_number, sender_id, recipient_id, 'delivery', 'pending' FROM shipment_fixture`;

const requestTimeoutMs = 30_000;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const fixtureDomain = '@example.invalid';
const randomUuidPattern = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
// The label probe reuses one marked tenant, so onboarding seeds and deletes its settings once rather than on
// every deploy; those settings writes were most of the DEV audit growth (#1534).
const devLabelFixture = Object.freeze({
  prefix: 'dev-label-probe', marker: 'dev_label_probe', tenant: 'dev-label-probe-tenant',
});
// Console V2 used this marker before it switched to the persistent sweep dispatcher.
const devConsoleFixture = Object.freeze({ prefix: 'dev-console-v2-probe', marker: 'dev_console_v2_probe' });

class FixtureError extends Error {
  constructor(code, stage) {
    super('DEV synthetic fixture failed');
    this.code = code;
    this.stage = stage;
  }
}

function requireFixture(condition, code, stage) {
  if (!condition) throw new FixtureError(code, stage);
}

function mask(value, code) {
  requireFixture(typeof value === 'string' && /^[\x21-\x7e]+$/.test(value), code);
  console.log(`::add-mask::${value.replaceAll('%', '%25')}`);
}

function request(url, headers, method, body) {
  return fetch(url, {
    method,
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(requestTimeoutMs),
  });
}

async function jsonRequest(url, headers, code, method = 'GET', body) {
  try {
    const response = await request(url, headers, method, body);
    if (response.ok && method !== 'DELETE') return await response.json();
    await response.body?.cancel();
    if (response.ok) return;
  } catch {
    // Provider errors can contain credentials, hosts, or fixture values.
  }
  throw new FixtureError(code);
}

async function transaction(db, work) {
  await db.query('BEGIN');
  try {
    await db.query("SET LOCAL statement_timeout = '20s'");
    const result = await work();
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

// Finds the persistent tenant and its client by their marker slug and creates whichever is missing.
async function useTenant(db, fixture, slug, code) {
  const { rows = [] } = await db.query(`SELECT o.id AS "organizationId", c.id AS "clientId"
    FROM public.organizations o
    LEFT JOIN public.clients c ON c.organization_id = o.id AND c.slug = o.slug AND c.name = o.name
    WHERE o.slug = $1 AND o.name = $1`, [slug]);
  requireFixture(rows.length <= 1, code);
  const [found] = rows;
  if (found) {
    requireFixture(uuid.test(found.organizationId), code);
    fixture.organizationId = found.organizationId;
  } else {
    await db.query('INSERT INTO public.organizations (id, name, slug) VALUES ($1, $2, $2)', [fixture.organizationId, slug]);
  }
  if (found?.clientId) {
    requireFixture(uuid.test(found.clientId), code);
    fixture.clientId = found.clientId;
  } else {
    await db.query('INSERT INTO public.clients (id, organization_id, name, slug) VALUES ($1, $2, $3, $3)',
      [fixture.clientId, fixture.organizationId, slug]);
  }
}

async function seedDatabase(db, fixture, userId, { seedUser, seedExtra, tenant, exit }) {
  await transaction(db, async () => {
    if (tenant) await useTenant(db, fixture, tenant, exit.fixture);
    const { organizationId, clientId, shipmentId, tag, tracking } = fixture;
    if (!tenant) {
      await db.query('INSERT INTO public.organizations (id, name, slug) VALUES ($1, $2, $2)', [organizationId, tag]);
      await db.query('INSERT INTO public.clients (id, organization_id, name, slug) VALUES ($1, $2, $3, $3)',
        [clientId, organizationId, tag]);
    }
    await seedUser(db, fixture, userId);
    await db.query(`WITH shipment_fixture (id, organization_id, client_id, tracking_number, sender_id, recipient_id) AS (
      VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, NULL::uuid, NULL::uuid)
    ) ${insertSyntheticShipment}`, [shipmentId, organizationId, clientId, tracking]);
    await seedExtra?.(db, fixture, userId);
  });
}

// Deletes the rows one run owns. A persistent tenant keeps its client, onboarding settings and roles.
async function deleteRows(db, owned) {
  for (const [table, [where, params]] of Object.entries(owned)) {
    await db.query(`DELETE FROM public.${table} WHERE ${where}`, params);
  }
}

async function cleanFixtureRows(db, fixture, extraRows, remove, tenant) {
  const { organizationId, clientId, shipmentId, tag, email } = fixture;
  const runRows = {
    ...extraRows?.(fixture),
    shipments: ['id = $1 AND organization_id = $2 AND client_id = $3', [shipmentId, organizationId, clientId]],
    // Role assignments cascade with the user.
    users: ['organization_id = $1 AND email = $2', [organizationId, email]],
    settings_resolution_log: ['organization_id = $1', [organizationId]],
    decision_log: ['organization_id = $1', [organizationId]],
  };
  if (tenant) {
    if (remove) await deleteRows(db, runRows);
    return runRows;
  }
  // Onboarding creates default senders, source configuration and settings under the new tenant.
  const { rows } = await db.query(`SELECT id FROM public.senders WHERE client_id = $1
    UNION ALL SELECT id FROM public.webhook_sources WHERE organization_id = $2`, [clientId, organizationId]);
  const scopeIds = [organizationId, clientId, ...rows.map(({ id }) => id)].filter(Boolean);
  const owned = {
    ...runRows,
    settings_cache: ['settings_scope_id = ANY($1::uuid[])', [scopeIds]],
    settings: ['scope_id = ANY($1::uuid[])', [scopeIds]],
    settings_versions: ['scope_id = ANY($1::uuid[])', [scopeIds]],
    senders: ['client_id = $1', [clientId]],
    api_route_packs: ["scope_type = 'tenant' AND scope_id = $1", [organizationId]],
    webhook_sources: ['organization_id = $1', [organizationId]],
    providers: ['organization_id = $1', [organizationId]],
    mapping_configs: ['organization_id = $1', [organizationId]],
    clients: ['id = $1 AND organization_id = $2 AND slug = $3', [clientId, organizationId, tag]],
    organizations: ['id = $1 AND slug = $2', [organizationId, tag]],
  };
  if (remove) await deleteRows(db, owned);
  return owned;
}

async function cleanDatabase(db, fixture, extraRows, tenant) {
  return transaction(db, async () => {
    const { rowCount } = await db.query('SELECT 1 FROM public.organizations WHERE id = $1 AND slug = $2 FOR UPDATE',
      [fixture.organizationId, tenant ?? fixture.tag]);
    return cleanFixtureRows(db, fixture, extraRows, rowCount === 1, tenant);
  });
}

async function verifyDatabase(db, organizationId, owned, code, tenant) {
  const tenantRows = ['organization_id = $1', [organizationId]];
  // A persistent tenant keeps its roles and reference data between runs.
  const verified = tenant ? owned : {
    ...owned,
    rbac_roles: tenantRows,
    rbac_role_permissions: tenantRows,
    rbac_user_role_assignments: tenantRows,
    canonical_cities: tenantRows,
    canonical_districts: tenantRows,
  };
  for (const [table, [where, params]] of Object.entries(verified)) {
    const remaining = await db.query(`SELECT 1 FROM public.${table} WHERE ${where} LIMIT 1`, params);
    requireFixture(remaining.rowCount === 0, code);
  }
}

async function cleanup(db, fixture, authUsers, authHeaders, verifiedUserId, { marker, extraRows, exit, tenant }) {
  const errors = [];
  let owned;
  try {
    owned = await cleanDatabase(db, fixture, extraRows, tenant);
  } catch {
    errors.push(exit.cleanupDatabase);
  }
  try {
    let userId = verifiedUserId;
    if (!userId) {
      // A lost create response can still leave a committed Auth user.
      const { rows } = await db.query(`SELECT id FROM auth.users WHERE email = $1
        AND raw_app_meta_data->>$2::text = $3`, [fixture.email, marker, fixture.tag]);
      requireFixture(rows.length <= 1, exit.cleanupAuth);
      userId = rows[0]?.id;
    }
    if (userId) {
      requireFixture(uuid.test(userId), exit.cleanupAuth);
      await jsonRequest(`${authUsers}/${userId}`, authHeaders, exit.cleanupAuth, 'DELETE');
    }
  } catch {
    errors.push(exit.cleanupAuth);
  }
  try {
    requireFixture(owned, exit.cleanupVerify);
    const { rowCount } = await db.query('SELECT 1 FROM auth.users WHERE email = $1', [fixture.email]);
    requireFixture(rowCount === 0, exit.cleanupVerify);
    await verifyDatabase(db, fixture.organizationId, owned, exit.cleanupVerify, tenant);
  } catch {
    errors.push(exit.cleanupVerify);
  }
  return errors;
}

function isStagingDeployRef(env) {
  const isCandidateTag = Boolean(env.STG_RELEASE_REF_PATTERN && env.GITHUB_REF?.match(env.STG_RELEASE_REF_PATTERN));
  const isContinuousMain = env.DEPLOY_CONTINUOUS_STG === 'true' && env.GITHUB_REF === 'refs/heads/main';
  const isManualMain = env.GITHUB_EVENT_NAME === 'workflow_dispatch'
    && env.GITHUB_REF === 'refs/heads/main'
    && env.GITHUB_WORKFLOW_REF === `${env.GITHUB_REPOSITORY}/.github/workflows/main.yml@refs/heads/main`;
  return env.DEPLOY_ENV === 'stg' && env.DEPLOY_TARGET_ENV === 'stg'
    && ['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)
    && (isCandidateTag || isContinuousMain || isManualMain);
}

function verifyFixtureSession(session, userId, exitCode) {
  mask(session?.access_token, exitCode);
  mask(session?.refresh_token, exitCode);
  const claims = decodeJwtPayload(session.access_token);
  requireFixture(uuid.test(userId) && claims?.role === 'authenticated' && claims.sub === userId, exitCode);
  return session;
}

function isDevFixtureRef(env) {
  return env.DEPLOY_ENV === 'dev' && (!env.DEPLOY_TARGET_ENV || env.DEPLOY_TARGET_ENV === 'dev')
    && env.GITHUB_REF === 'refs/heads/main';
}

function sweepTimeout(env, profile, exit) {
  const value = env.DEV_FIXTURE_TIMEOUT_MINUTES;
  requireFixture(isDevFixtureRef(env) && [devLabelFixture, devConsoleFixture].includes(profile)
    && /^[1-9][0-9]*$/.test(value) && Number(value) <= 360, exit.configuration);
  return Number(value);
}

async function fixtureConnection(env, exit, { allowStaging, devSweep } = {}) {
  const projectRef = env.SUPABASE_PROJECT_REF;
  const allowedRef = isDevFixtureRef(env)
    || (allowStaging === true && isStagingDeployRef(env));
  requireFixture(env.GITHUB_ACTIONS === 'true' && allowedRef
    && /^[a-f0-9]{40}$/.test(env.GITHUB_SHA || '') && supabase.isCanonicalSupabaseProjectRef(projectRef)
    && env.GITHUB_STEP_SUMMARY && !env.SUPABASE_MGMT_URL, exit.configuration);
  if (allowStaging === true && env.DEPLOY_ENV === 'stg') {
    await stagingTarget(env).catch(() => { throw new FixtureError(exit.configuration); });
  }
  mask(env.SUPABASE_ACCESS_TOKEN, exit.configuration);
  mask(env.SUPABASE_DB_PASSWORD, exit.configuration);
  mask(projectRef, exit.configuration);

  const projectUrl = buildSupabaseProjectUrl(projectRef);
  const management = `${supabase.getSupabaseMgmtUrl()}/v1/projects/${projectRef}`;
  const managementHeaders = { authorization: `Bearer ${env.SUPABASE_ACCESS_TOKEN}` };
  if (devSweep) {
    // Verify the resolved project independently of the GitHub environment.
    const secrets = await jsonRequest(`${management}/secrets`, managementHeaders, exit.configuration);
    const markers = Array.isArray(secrets) ? secrets.filter(secret => secret?.name === 'EDGE_ENVIRONMENT') : [];
    requireFixture(markers.length === 1
      && markers[0].value === createHash('sha256').update('dev').digest('hex'), exit.configuration);
  }
  const keys = await jsonRequest(`${management}/api-keys?reveal=true`, managementHeaders, exit.credentials);
  requireFixture(Array.isArray(keys), exit.credentials);
  const keyFor = (role) => {
    const matches = keys.filter((key) => key?.name === role);
    requireFixture(matches.length === 1, exit.credentials);
    const key = matches[0].api_key;
    mask(key, exit.credentials);
    const claims = decodeJwtPayload(key);
    requireFixture(claims?.role === role && claims.ref === projectRef, exit.credentials);
    return key;
  };
  const anonKey = keyFor('anon');
  const serviceKey = keyFor('service_role');
  const poolers = await jsonRequest(`${management}/config/database/pooler`, managementHeaders, exit.database)
    .catch(() => { throw new FixtureError(exit.database, 'pooler-api'); });
  const poolerHost = primarySessionPoolerHost(poolers);
  requireFixture(poolerHost, exit.database, 'pooler-config');
  const { Client } = require('pg');
  const db = new Client({
    host: poolerHost, port: 5432, database: 'postgres', user: `postgres.${projectRef}`,
    password: env.SUPABASE_DB_PASSWORD, connectionTimeoutMillis: 8000, query_timeout: 25_000,
    ssl: { ca: readFileSync(join(__dirname, '../../config/certs/supabase-prod-ca-2021.crt')), rejectUnauthorized: true },
  });
  // A closed idle connection is also reported by the next query, where the stage can be logged safely.
  db.on('error', () => {});

  const authUsers = `${projectUrl}/auth/v1/admin/users`;
  const authHeaders = { apikey: serviceKey, authorization: `Bearer ${serviceKey}` };
  return { db, projectUrl, anonKey, authUsers, authHeaders };
}

function connect(db, exit) {
  return db.connect().catch(() => { throw new FixtureError(exit.database, 'pooler-connect'); });
}

async function cleanStaleTenant(db, { organizationId, tag, userId, cutoff }, extraRows, exit) {
  return transaction(db, async () => {
    const email = tag + fixtureDomain;
    // Seed commits the tenant and its children together. Recover their exact scope, and
    // stop before deletion if the tenant now contains a different client, shipment or user.
    const { rows } = await db.query(`SELECT c.id AS "clientId", s.id AS "shipmentId"
      FROM public.organizations o
      LEFT JOIN public.clients c ON c.organization_id = o.id AND c.slug = o.slug AND c.name = o.name
      LEFT JOIN public.shipments s ON s.organization_id = o.id AND s.client_id = c.id
        AND s.tracking_number = upper(replace(s.id::text, '-', ''))
      WHERE o.id = $1 AND o.slug = $2 AND o.name = $2 AND o.created_at < $3::timestamptz
        AND NOT EXISTS (SELECT 1 FROM public.clients other
          WHERE other.organization_id = o.id AND other.id IS DISTINCT FROM c.id)
        AND NOT EXISTS (SELECT 1 FROM public.shipments other
          WHERE other.organization_id = o.id AND (other.id, other.client_id) IS DISTINCT FROM (s.id, c.id))
        AND NOT EXISTS (SELECT 1 FROM public.users other WHERE other.organization_id = o.id
          AND (other.email <> $4 OR other.full_name <> $2 OR ($5::uuid IS NOT NULL AND other.id <> $5)))
      FOR UPDATE OF o`, [organizationId, tag, cutoff, email, userId]);
    requireFixture(rows.length === 1, exit.cleanupDatabase);
    const fixture = { organizationId, tag, email, ...rows[0] };
    const owned = await cleanFixtureRows(db, fixture, extraRows, true);
    await verifyDatabase(db, organizationId, owned, exit.cleanupVerify);
  });
}

function staleLabelRows({ organizationId, clientId, shipmentId, tag }) {
  return {
    label_design_drafts: ["organization_id = $1 AND scope_type = 'tenant' AND scope_id = $1 AND draft_name = $2",
      [organizationId, tag]],
    shipment_boxes: [`shipment_id = $1 AND client_id = $2 AND organization_id = $3
      AND barcode = upper(replace($1::uuid::text, '-', '')) || ':1'`, [shipmentId, clientId, organizationId]],
  };
}

// Removes rows that failed runs left in the persistent tenant, so their Auth accounts can be swept below.
// Every condition names the tenant and the run's marker shape, and rows younger than the timeout stay.
async function cleanStaleRuns(db, { prefix, tenant }, timeout, exit) {
  const emailPattern = `^${prefix}-${randomUuidPattern}${fixtureDomain.replace('.', '[.]')}$`;
  return transaction(db, async () => {
    const { rows = [] } = await db.query(`SELECT o.id AS "organizationId",
        (statement_timestamp() - make_interval(mins => $2::integer))::text AS cutoff
      FROM public.organizations o WHERE o.slug = $1 AND o.name = $1 FOR NO KEY UPDATE OF o`, [tenant, timeout]);
    requireFixture(rows.length <= 1, exit.cleanupDatabase);
    if (!rows.length) return 0;
    const [{ organizationId, cutoff }] = rows;
    const shipments = `SELECT id FROM public.shipments WHERE organization_id = $1 AND created_at < $2::timestamptz
      AND tracking_number = upper(replace(id::text, '-', ''))`;
    const users = `SELECT u.id FROM public.users u WHERE u.organization_id = $1 AND u.email ~ $3
      AND u.full_name = split_part(u.email, '@', 1)
      AND NOT EXISTS (SELECT 1 FROM auth.users a WHERE a.email = u.email AND a.created_at >= $2::timestamptz)`;
    const params = [organizationId, cutoff, emailPattern];
    await db.query(`DELETE FROM public.label_design_drafts WHERE organization_id = $1 AND scope_type = 'tenant'
      AND scope_id = $1 AND created_at < $2::timestamptz AND created_by IN (${users})`, params);
    await db.query(`DELETE FROM public.shipment_boxes WHERE organization_id = $1 AND shipment_id IN (${shipments})
      AND barcode = upper(replace(shipment_id::text, '-', '')) || ':1'`, params.slice(0, 2));
    const { rowCount: runs } = await db.query(`DELETE FROM public.shipments WHERE organization_id = $1
      AND id IN (${shipments})`, params.slice(0, 2));
    await db.query(`DELETE FROM public.users WHERE organization_id = $1 AND id IN (${users})`, params);
    return runs ?? 0;
  });
}

async function sweepStaleFixtures({ db, authUsers, authHeaders }, profile, timeout, exit) {
  const { marker, prefix } = profile;
  const tagPattern = `^${prefix}-${randomUuidPattern}`;
  // Keep both halves in the join so a fresh or unmarked counterpart blocks the cleanup.
  try {
    const runs = profile.tenant ? await cleanStaleRuns(db, profile, timeout, exit) : undefined;
    const { rows } = await db.query(`WITH fixture_orgs AS (
        SELECT id, slug, name, created_at FROM public.organizations WHERE slug ~ $2
      ), fixture_accounts AS (
        SELECT id, email, raw_app_meta_data->>$1::text AS tag, created_at FROM auth.users WHERE email ~ $5
      ), expiry AS (
        SELECT statement_timestamp() - make_interval(mins => $3::integer) AS cutoff
      )
      SELECT COALESCE(o.slug, a.tag) AS tag, o.id AS "organizationId", a.id AS "userId", cutoff::text
      FROM fixture_orgs o FULL JOIN fixture_accounts a ON a.email = o.slug || $4::text
      CROSS JOIN expiry
      WHERE (o.id IS NULL OR (o.name = o.slug AND o.created_at < cutoff))
        AND (a.id IS NULL OR (a.tag = split_part(a.email, '@', 1) AND a.created_at < cutoff))`,
    [marker, tagPattern + '$', timeout, fixtureDomain, tagPattern + fixtureDomain.replace('.', '[.]') + '$']);

    let tenants = 0;
    let accounts = 0;
    for (const fixture of rows) {
      const { organizationId, userId, tag, cutoff } = fixture;
      if (organizationId) {
        await cleanStaleTenant(db, fixture, profile === devLabelFixture ? staleLabelRows : undefined, exit);
        tenants += 1;
      }
      if (userId) {
        // Only remove the account if its marker and age still match and it has no application user.
        const { rowCount } = await db.query(`SELECT 1 FROM auth.users a WHERE a.id = $1 AND a.email = $2
          AND a.raw_app_meta_data->>$3::text = $4 AND a.created_at < $5::timestamptz
          AND NOT EXISTS (SELECT 1 FROM public.users WHERE id = a.id OR email = a.email)`,
        [userId, tag + fixtureDomain, marker, tag, cutoff]);
        requireFixture(rowCount === 1 && uuid.test(userId), exit.cleanupAuth);
        await jsonRequest(`${authUsers}/${userId}`, authHeaders, exit.cleanupAuth, 'DELETE');
        const remaining = await db.query('SELECT 1 FROM auth.users WHERE id = $1', [userId]);
        requireFixture(remaining.rowCount === 0, exit.cleanupVerify);
        accounts += 1;
      }
    }
    console.log(`DEV_FIXTURE_SWEEP tenants=${tenants} accounts=${accounts}${runs === undefined ? '' : ` runs=${runs}`}`);
  } catch (error) {
    if (error instanceof FixtureError) throw error;
    throw new FixtureError(exit.database, 'stale-fixture-sweep');
  }
}

async function sweepDevFixtures(env, profile, exit) {
  const timeout = sweepTimeout(env, profile, exit);
  const connection = await fixtureConnection(env, exit, { devSweep: true });
  let sweepCompleted = false;
  try {
    await connect(connection.db, exit);
    await sweepStaleFixtures(connection, profile, timeout, exit);
    sweepCompleted = true;
  } finally {
    try {
      await connection.db.end();
    } catch {
      if (sweepCompleted) throw new FixtureError(exit.databaseClose ?? exit.database);
    }
  }
}

async function withDevFixture(env, options, use) {
  const { prefix, marker, appMetadata, exit, allowStaging, sweep, tenant } = options;
  const timeout = sweep && sweepTimeout(env, sweep, exit);
  requireFixture(!sweep || (prefix === sweep.prefix && marker === sweep.marker && tenant === sweep.tenant),
    exit.configuration);
  // A persistent tenant is swept by its marker, so it is only used together with the DEV sweep.
  requireFixture(!tenant || sweep, exit.configuration);
  const connection = await fixtureConnection(env, exit, { allowStaging, devSweep: Boolean(sweep) });
  const { db, projectUrl, anonKey, authUsers, authHeaders } = connection;
  const tag = `${prefix}-${randomUUID()}`;
  const shipmentId = randomUUID();
  const fixture = {
    tag, email: tag + fixtureDomain, organizationId: randomUUID(), clientId: randomUUID(), shipmentId,
    tracking: shipmentId.replaceAll('-', '').toUpperCase(), boxId: randomUUID(), draftId: randomUUID(),
  };
  const { email } = fixture;
  const password = `${randomBytes(32).toString('base64url')}aA0!`;
  mask(email, exit.fixture);
  mask(password, exit.fixture);
  const credentials = { email, password };
  let stage = exit.database;
  let createAttempted = false;
  let usingFixture = false;
  let userId;
  let result;
  let error;
  let cleanupErrors = [];
  try {
    await connect(db, exit);
    if (sweep) await sweepStaleFixtures(connection, sweep, timeout, exit);
    stage = exit.authCreate;
    createAttempted = true;
    const created = await jsonRequest(authUsers, authHeaders, stage, 'POST', {
      ...credentials, email_confirm: true, app_metadata: { ...appMetadata, [marker]: tag },
    });
    const user = created?.user ?? created;
    requireFixture(uuid.test(user?.id) && user.email === email && user.role === 'authenticated'
      && user.app_metadata?.[marker] === tag, stage);
    userId = user.id;

    stage = exit.fixture;
    await seedDatabase(db, fixture, userId, options);
    usingFixture = true;
    const signIn = async (readSession = () => jsonRequest(
      `${projectUrl}/auth/v1/token?grant_type=password`, { apikey: anonKey }, exit.signIn, 'POST', credentials,
    )) => {
      try {
        return verifyFixtureSession(await readSession(), userId, exit.signIn);
      } catch {
        throw new FixtureError(exit.signIn);
      }
    };
    result = await use({ ...fixture, credentials, projectUrl, anonKey, signIn });
  } catch (failure) {
    error = failure instanceof FixtureError || usingFixture ? failure : new FixtureError(stage);
  } finally {
    try {
      if (createAttempted) cleanupErrors = await cleanup(db, fixture, authUsers, authHeaders, userId, options);
    } finally {
      try {
        await db.end();
      } catch (failure) {
        if (error === undefined && !cleanupErrors.length) {
          throw exit.databaseClose ? new FixtureError(exit.databaseClose) : failure;
        }
      }
    }
  }
  return { result, error, cleanupErrors, cleaned: createAttempted && cleanupErrors.length === 0 };
}

module.exports = {
  FixtureError, cleanDatabase, devConsoleFixture, devLabelFixture, insertSyntheticShipment, isStagingDeployRef, mask, requireFixture,
  request, sweepDevFixtures, transaction, verifyFixtureSession, withDevFixture,
};
