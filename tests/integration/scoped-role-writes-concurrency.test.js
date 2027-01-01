const { randomUUID } = require('node:crypto');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const {
  assertDatabaseUrl, pool, withFixtureAdminContext, createOrganization, createUser,
  setAuthContext, cleanupAutoOnboardingArtifacts,
} = require('./helpers/tenant-utils');

assertLoopbackOnly({ DATABASE_URL: assertDatabaseUrl('scoped role writes') }, 'scoped role writes');

const role = randomUUID();
const scope = randomUUID();
const sibling = randomUUID();
let org, actor, target;

// Use a committed disposable tenant so both connections see the same identities,
// role and hierarchy. Only the first grant is in flight when the second RPC starts.
beforeAll(async () => {
  await withFixtureAdminContext(pool, async db => {
    ({ id: org } = await createOrganization(db, 'Scoped role races'));
    actor = await createUser(db, org, `${randomUUID()}@example.test`, { provisionRbac: false });
    target = await createUser(db, org, `${randomUUID()}@example.test`, { provisionRbac: false });
    await db.query(`INSERT INTO public.organization_memberships (organization_id,user_id,role_key)
                    VALUES ($1,$2,'org_admin'),($1,$3,'member')`, [org, actor, target]);
    await db.query(`INSERT INTO public.rbac_roles (id,organization_id,key,name)
                    VALUES ($1,$2,'scope_race','Scope race')`, [role, org]);
    await db.query(`INSERT INTO public.hierarchy_nodes (id,organization_id,node_type,node_key,label_en,label_ar,source_table,source_id)
                    VALUES ($1,$3,'branch','first','First','أول',NULL,NULL),($2,$3,'branch','next','Next','تال',NULL,NULL),
                           (gen_random_uuid(),$3,'user','actor','Admin','مدير','users',$4),
                           (gen_random_uuid(),$3,'user','target','Member','عضو','users',$5)`, [scope, sibling, org, actor, target]);
    await db.query(`INSERT INTO public.hierarchy_edges (parent_node_id,child_node_id)
                    SELECT b.id,u.id FROM public.hierarchy_nodes b CROSS JOIN public.hierarchy_nodes u
                     WHERE b.id = ANY($1::uuid[]) AND u.organization_id = $2 AND u.source_table = 'users'`, [[scope, sibling], org]);
  });
});

afterAll(async () => {
  try {
    if (org) await withFixtureAdminContext(pool, async db => {
      await cleanupAutoOnboardingArtifacts(db, org);
      await db.query('DELETE FROM public.domain_events WHERE organization_id=$1', [org]);
      await db.query('DELETE FROM public.rbac_user_role_assignments WHERE organization_id=$1', [org]);
      await db.query('DELETE FROM public.hierarchy_nodes WHERE organization_id=$1', [org]);
      await db.query('DELETE FROM public.users WHERE organization_id=$1', [org]);
      await db.query('DELETE FROM public.decision_log WHERE organization_id=$1', [org]);
      await db.query('DELETE FROM public.organizations WHERE id=$1', [org]);
    });
  } finally {
    await pool.end();
  }
});

async function overlap(first, second) {
  const holder = await pool.connect();
  let waiter, pending;
  try {
    await holder.query('BEGIN');
    await setAuthContext(holder, actor);
    const result = await first(holder);
    waiter = await pool.connect();
    await waiter.query('BEGIN');
    await setAuthContext(waiter, actor);
    pending = Promise.allSettled([second(waiter)]);
    // Observe the dependency in PostgreSQL rather than guessing at interleaving.
    const deadline = performance.now() + 5000;
    let blocked = false;
    while (!blocked && performance.now() < deadline) {
      const { rows } = await holder.query('SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked', [waiter.processID]);
      blocked = rows[0].blocked;
    }
    expect(blocked).toBe(true);
    await holder.query('COMMIT');
    const [outcome] = await pending;
    if (outcome.status === 'fulfilled') await waiter.query('COMMIT');
    return [result, outcome];
  } finally {
    holder.release(true);
    await pending;
    waiter?.release(true);
  }
}

const grantById = async db => (await db.query('SELECT api.rbac_grant_role_v1($1) AS receipt',
  [{ user_id: target, role_id: role, scope_node_id: scope }])).rows[0].receipt;
const grantByKey = node => async db => (await db.query('SELECT api.grant_user_role_v1($1) AS receipt',
  [{ target_user_id: target, role_key: 'scope_race', scope_node_id: node }])).rows[0].receipt;

test('a tuple revoke sees an in-flight grant, and overlapping grants recheck the newly occupied slot', async () => {
  const [original, revoke] = await overlap(grantById, async db =>
    (await db.query('SELECT api.revoke_user_role_v1($1) AS receipt',
      [{ target_user_id: target, role_key: 'scope_race', scope_node_id: scope }])).rows[0].receipt);
  expect(original).toMatchObject({ action: 'granted', scope_node_id: scope });
  expect(revoke).toMatchObject({ status: 'fulfilled', value: {
    action: 'revoked', scope_node_id: scope, rbac_user_role_assignment_id: original.rbac_user_role_assignment_id,
  } });

  const [replacement, retry] = await overlap(grantByKey(scope), grantById);
  expect(replacement.action).toBe('granted');
  expect(replacement.rbac_user_role_assignment_id).not.toBe(original.rbac_user_role_assignment_id);
  expect(retry).toMatchObject({ status: 'fulfilled', value: {
    action: 'noop', scope_node_id: scope, rbac_user_role_assignment_id: replacement.rbac_user_role_assignment_id,
  } });

  const [, conflict] = await overlap(grantById, grantByKey(sibling));
  expect(conflict).toMatchObject({ status: 'rejected', reason: { code: '42501' } });
  const { rows } = await pool.query(`SELECT id,scope_node_id FROM public.rbac_user_role_assignments
    WHERE organization_id=$1 AND user_id=$2 AND role_id=$3 AND revoked_at IS NULL`, [org, target, role]);
  expect(rows).toEqual([{ id: replacement.rbac_user_role_assignment_id, scope_node_id: scope }]);
});
