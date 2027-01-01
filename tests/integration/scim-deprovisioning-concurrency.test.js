const { randomUUID, createHash } = require('node:crypto');
const { Pool } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { assertDatabaseUrl, cleanupAutoOnboardingArtifacts, createOrganization, createUser,
  withFixtureAdminContext } = require('./helpers/tenant-utils');

const DATABASE_URL = assertDatabaseUrl('SCIM concurrency');
assertLoopbackOnly({ DATABASE_URL }, 'SCIM concurrency');
const pool = new Pool({ connectionString: DATABASE_URL, max: 2, connectionTimeoutMillis: 5000 });
let org, user, role, mapping;

beforeEach(async () => {
  org = null;
  await withFixtureAdminContext(pool, async db => {
    ({ id: org } = await createOrganization(db, 'SCIM concurrency'));
    user = await createUser(db, org, `scim-${randomUUID()}@example.test`, { provisionRbac: false });
    const { rows: [row] } = await db.query(
      `WITH role AS (
         INSERT INTO public.rbac_roles (organization_id, key, name) VALUES ($1, 'scim_test', 'SCIM') RETURNING id
       ), mapping AS (
         INSERT INTO public.enterprise_scim_users (organization_id, user_id, external_id)
         VALUES ($1, $2, 'scim-test') RETURNING id
       ) SELECT role.id AS role, mapping.id AS mapping FROM role, mapping`, [org, user]);
    ({ role, mapping } = row);
  });
});

afterEach(async () => {
  if (!org) return;
  await withFixtureAdminContext(pool, async db => {
    await cleanupAutoOnboardingArtifacts(db, org);
    await db.query('DELETE FROM public.enterprise_scim_groups WHERE organization_id = $1', [org]);
    await db.query('DELETE FROM public.users WHERE id = $1 AND organization_id = $2', [user, org]);
    await db.query('DELETE FROM public.organizations WHERE id = $1', [org]);
  });
});
afterAll(() => pool.end());

async function mutate({ key, operation, id = null, payload }, db = pool) {
  if (typeof operation === 'function') return operation(db);
  const digest = createHash('sha256').update(JSON.stringify([operation, id, payload])).digest('hex');
  const { rows } = await db.query(
    'SELECT public.enterprise_scim_mutate_v1($1, NULL, $2, $3, $4, $5, $6) AS result',
    [org, key, digest, operation, id, payload]);
  return rows[0].result;
}

const group = key => ({
  key, operation: 'group.create',
  payload: { external_id: key, display_name: key, role_key: 'scim_test', members: [{ value: user }] },
});

// Do not release the first transaction until PostgreSQL confirms the second is blocked on it.
async function overlap(first, second) {
  const holder = await pool.connect();
  let waiter, pending;
  try {
    waiter = await pool.connect();
    await holder.query('BEGIN');
    const result = await mutate(first, holder);
    pending = Promise.allSettled([mutate(second, waiter)]);
    const deadline = performance.now() + 5000;
    let blocked = false;
    while (!blocked && performance.now() < deadline) {
      const { rows } = await holder.query('SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked',
        [waiter.processID]);
      blocked = rows[0].blocked;
    }
    expect(blocked).toBe(true);
    await holder.query('COMMIT');
    const [outcome] = await pending;
    if (outcome.status === 'rejected') throw outcome.reason;
    return [result, outcome.value];
  } finally {
    holder.release(true); // Disconnect also rolls back any incomplete transaction, unblocking the waiter.
    await pending;
    waiter?.release();
  }
}

async function effects(operation, keys) {
  const { rows } = await pool.query(
    `SELECT count(*) FILTER (WHERE revoked_at IS NULL)::int AS active,
            count(*) FILTER (WHERE revoked_at IS NOT NULL)::int AS revoked,
       (SELECT count(*)::int FROM public.enterprise_scim_audit
         WHERE organization_id = $1 AND operation = $4 AND idempotency_key = ANY($5)) AS audits,
       (SELECT count(*)::int FROM public.enterprise_scim_idempotency
         WHERE organization_id = $1 AND idempotency_key = ANY($5)) AS claims
     FROM public.rbac_user_role_assignments WHERE organization_id = $1 AND user_id = $2 AND role_id = $3`,
    [org, user, role, operation, keys]);
  return rows[0];
}

test('same-key concurrent retries commit one group, assignment, audit and claim', async () => {
  const request = group('scim-retry');
  const [first, second] = await overlap(request, request);
  expect(first.status).toBe(201);
  expect(second).toEqual(first);
  const groups = await pool.query('SELECT id FROM public.enterprise_scim_groups WHERE organization_id = $1 AND external_id = $2',
    [org, request.payload.external_id]);
  expect(groups.rows).toEqual([{ id: first.body.id }]);
  expect(await effects(request.operation, [request.key])).toEqual({ active: 1, revoked: 0, audits: 1, claims: 1 });
});

async function issueToken() {
  const digest = createHash('sha256').update(randomUUID()).digest('hex');
  const { rows: [row] } = await pool.query(
    "SELECT public.enterprise_scim_create_token_v1($1, $2, 'scim_Concurrent', 'Test') AS token", [org, digest]);
  return { token: row.token, digest };
}

async function apiGroup(key) {
  const { token } = await issueToken();
  const payload = { ...group(key).payload, members: [{ value: mapping }] };
  const requestDigest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const operation = async db => {
    const { rows } = await db.query(
      "SELECT api.enterprise_scim_mutate_v1($1, $2, $3, $4, 'group.create', NULL, $5) AS result",
      [org, token, key, requestDigest, payload]);
    return rows[0].result;
  };
  return { operation };
}

test('concurrent API retries share the committed mapping receipt and one grant', async () => {
  const key = 'scim-api-retry';
  const create = await apiGroup(key);
  const [first, second] = await overlap(create, create);
  expect(first.status).toBe(201);
  expect(first.body.members).toEqual([{ value: mapping, display: expect.any(String) }]);
  expect(second).toEqual(first);
  expect(await effects('group.create', [key])).toEqual({ active: 1, revoked: 0, audits: 1, claims: 1 });
});

test('API rechecks a mapped member promoted to platform while waiting for its user lock', async () => {
  const key = 'scim-api-scope';
  const create = await apiGroup(key);
  const promote = db => db.query(
    "UPDATE public.users SET access_scope_type = 'platform' WHERE organization_id = $1 AND id = $2", [org, user]);
  await expect(overlap({ operation: promote }, create)).rejects.toMatchObject({ code: '22023' });
  expect(await effects('group.create', [key])).toEqual({ active: 0, revoked: 0, audits: 0, claims: 0 });
  const { rows } = await pool.query('SELECT id FROM public.enterprise_scim_groups WHERE organization_id = $1', [org]);
  expect(rows).toEqual([]);
});

test('rotation waiting behind revocation cannot mint a token or write a rotation audit', async () => {
  const { token, digest } = await issueToken();
  const next = createHash('sha256').update(randomUUID()).digest('hex');
  const revoke = db => db.query(
    'UPDATE public.enterprise_scim_tokens SET revoked_at = now() WHERE organization_id = $1 AND id = $2', [org, token]);
  const rotate = db => db.query(
    "SELECT * FROM api.enterprise_scim_rotate_token_v1($1, $2, 'scim_Replacement')", [digest, next]);
  const [revocation, rotation] = await overlap({ operation: revoke }, { operation: rotate });
  expect(revocation.rowCount).toBe(1);
  expect(rotation.rows).toEqual([]);
  const { rows } = await pool.query(
    `SELECT (SELECT count(*)::int FROM public.enterprise_scim_tokens WHERE organization_id = $1) AS tokens,
            (SELECT count(*)::int FROM public.enterprise_scim_audit
              WHERE organization_id = $1 AND operation = 'token.rotate') AS audits`, [org]);
  expect(rows).toEqual([{ tokens: 1, audits: 0 }]);
});

test('replayed user.delete returns 204 and deprovisions once', async () => {
  await mutate(group('scim-before-delete'));
  const request = { key: 'scim-delete', operation: 'user.delete', id: mapping, payload: { reason: 'user_deleted' } };
  expect(await mutate(request)).toEqual({ status: 204, body: {} });
  expect(await mutate(request)).toEqual({ status: 204, body: {} });
  const { rows } = await pool.query(
    `SELECT u.status, su.active FROM public.users u JOIN public.enterprise_scim_users su ON su.user_id = u.id
      WHERE u.organization_id = $1 AND u.id = $2 AND su.id = $3`, [org, user, mapping]);
  expect(rows).toEqual([{ status: 'suspended', active: false }]);
  expect(await effects(request.operation, [request.key])).toEqual({ active: 0, revoked: 1, audits: 1, claims: 1 });
});

test('overlapping removal of the last two same-role memberships revokes the live assignment', async () => {
  const groups = await Promise.all(['scim-one', 'scim-two'].map(key => mutate(group(key))));
  const deletes = groups.map(({ status, body }) => {
    expect(status).toBe(201);
    expect(body.id).toEqual(expect.any(String));
    return { key: `delete-${body.id}`, operation: 'group.delete', id: body.id, payload: { reason: 'group_deleted' } };
  });
  const read = () => effects('group.delete', deletes.map(request => request.key));
  expect(await read()).toEqual({ active: 1, revoked: 0, audits: 0, claims: 0 });
  expect((await overlap(...deletes)).map(result => result.status)).toEqual([204, 204]);
  expect(await read()).toEqual({ active: 0, revoked: 1, audits: 2, claims: 2 });
  const members = await pool.query('SELECT 1 FROM public.enterprise_scim_group_members WHERE organization_id = $1 AND user_id = $2',
    [org, user]);
  expect(members.rows).toHaveLength(0);
});
