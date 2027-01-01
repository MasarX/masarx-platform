const { randomUUID, createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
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

test('SCIM migration accepts scoped RBAC and rejects the JIT-only schema even without its scope ban', async () => {
  const migration = name => readFileSync(join(__dirname, '../../supabase/migrations', name), 'utf8');
  const scim = migration('20270101034516_enterprise_scim_assignment_eligibility_v1.sql');
  const jit = migration('20261230101924_acc04_jit_access_windows_v1.sql');
  const [guard] = scim.match(/DO \$prerequisites\$[\s\S]*?\$prerequisites\$;/);
  // Recreate the JIT table protections and view on connection-local relations.
  // Other prerequisites stay installed. No shared DDL or test ordering is needed.
  const localize = sql => sql.replace(/\bpublic\.(rbac_user_role_assignments|rbac_effective_assignments_v1)\b/g, 'pg_temp.$1');
  const [writer] = jit.match(/CREATE TRIGGER trg_rbac_user_role_assignments_set_effective_from_v1[^;]+;/);
  const [view] = jit.match(/CREATE VIEW public\.rbac_effective_assignments_v1[^;]+;/);
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(guard);
    await db.query(`
      CREATE TEMP TABLE rbac_user_role_assignments (LIKE public.rbac_user_role_assignments,
        CONSTRAINT rbac_user_role_assignments_unscoped_ck CHECK (scope_node_id IS NULL));
      ${localize(writer)}
      ${localize(view)}
      SAVEPOINT jit_only;
    `);
    await expect(db.query(localize(guard))).rejects.toMatchObject({
      code: 'P0001', message: 'SCIM role integration requires removal of the temporary unscoped constraint',
    });
    await db.query(`
      ROLLBACK TO SAVEPOINT jit_only;
      ALTER TABLE pg_temp.rbac_user_role_assignments DROP CONSTRAINT rbac_user_role_assignments_unscoped_ck;
    `);
    await expect(db.query(localize(guard))).rejects.toMatchObject({
      code: 'P0001', message: 'SCIM role integration requires JIT access windows followed by scoped effective assignments',
    });
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});

async function mutate({ key, operation, id = null, payload }, db = pool) {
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
    const result = typeof first === 'function' ? await first(holder) : await mutate(first, holder);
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

// Change only the assignment. Waiting on this writer proves SCIM locks the
// occupied tuple itself, independently of its group and user locks.
async function postponeGrant(db) {
  const result = await db.query(
    `UPDATE public.rbac_user_role_assignments SET effective_from = now() + interval '1 day'
      WHERE organization_id = $1 AND user_id = $2 AND role_id = $3 AND revoked_at IS NULL`,
    [org, user, role]);
  expect(result.rowCount).toBe(1);
}

test.each(['group.create', 'group.update'])('%s rechecks eligibility after a concurrent edit', async operation => {
  await mutate(group('scim-original'));
  const request = group('scim-conflict');
  if (operation === 'group.update') {
    const empty = group('scim-empty');
    empty.payload.members = [];
    request.id = (await mutate(empty)).body.id;
    request.operation = operation;
    request.payload = { operations: [{ op: 'add', path: 'members', value: [{ value: user }] }] };
  }
  await expect(overlap(postponeGrant, request)).rejects.toMatchObject({ code: '23505' });
  expect(await effects(operation, [request.key])).toEqual({ active: 1, revoked: 0, audits: 0, claims: 0 });
  const { rows } = await pool.query(
    `SELECT g.external_id FROM public.enterprise_scim_groups g
       JOIN public.enterprise_scim_group_members gm ON gm.organization_id = g.organization_id AND gm.group_id = g.id
      WHERE g.organization_id = $1 AND gm.user_id = $2`, [org, user]);
  expect(rows).toEqual([{ external_id: 'scim-original' }]);
});

test('last group deletion cannot revoke a concurrently postponed grant', async () => {
  const { body } = await mutate(group('scim-original'));
  const request = { key: 'scim-remove', operation: 'group.delete', id: body.id, payload: {} };
  const [, result] = await overlap(postponeGrant, request);
  expect(result).toEqual({ status: 204, body: {} });
  expect(await effects(request.operation, [request.key])).toEqual({ active: 1, revoked: 0, audits: 1, claims: 1 });
  const { rows } = await pool.query(
    `SELECT effective_from > now() AS future, metadata->>'idempotency_key' AS key
       FROM public.rbac_user_role_assignments WHERE organization_id = $1 AND user_id = $2 AND role_id = $3`,
    [org, user, role]);
  expect(rows).toEqual([{ future: true, key: 'scim-original' }]);
});
