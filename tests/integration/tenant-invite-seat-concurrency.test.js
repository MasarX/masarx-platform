const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');

test.each(['replay', 'competitor', 'cleanup'])('a concurrent invite %s waits for the last seat', async scenario => {
  const { DATABASE_URL } = process.env;
  assertLoopbackOnly({ DATABASE_URL }, 'tenant invite seat race');
  const writer = new Client({ connectionString: DATABASE_URL });
  const reader = new Client({ connectionString: DATABASE_URL });
  const actor = randomUUID();
  const key = randomUUID();
  const login = randomUUID();
  const reserve = 'SELECT api.tenant_user_invite_reserve_v1($1) AS receipt';
  let pending;
  await writer.connect();
  try {
    await reader.connect();
    const { rows: [org] } = await reader.query('SELECT id FROM public.organizations WHERE slug = $1',
      [getIntegrationFixtureProfile().organizations.alpha.slug]);
    for (const client of [writer, reader]) {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '6s'");
      await client.query("SELECT set_config('request.jwt.claim.role', 'service_role', true)");
    }
    // Only the competing transaction needs the hard cap. Roll back all policy changes.
    await reader.query(
      `INSERT INTO public.saas_subscriptions(organization_id,plan_version_id,status,billing_interval,
         period_anchor,current_period_start,current_period_end)
       SELECT $1,id,'active','month',now(),now(),now()+interval '1 month' FROM public.saas_plan_versions
       ORDER BY id LIMIT 1 ON CONFLICT (organization_id) DO UPDATE SET status = 'active'`, [org.id],
    );
    await reader.query(
      `SELECT public.upsert_settings_value_v1('saas_entitlements_policy','tenant',$1,
         jsonb_build_object('version',1,'enabled',true,'enforcement_mode','hard_fail','limits',jsonb_build_array(
           jsonb_build_object('metric_key','users.active','period','month','max',
             public.saas_entitlement_usage_v1($1,'users.active')+1))),
         'test:invite-seats',1,'One remaining seat')`, [org.id],
    );
    // A platform inviter consumes no tenant seat and can reserve without sending mail.
    await writer.query(
      `INSERT INTO public.users(id,organization_id,email,full_name,user_type,status,access_scope_type)
       VALUES ($1,$2,$3,'Invite fixture','super_admin','active','platform')`, [actor, org.id, actor + '@example.test'],
    );
    const args = {
      organization_id: org.id, actor_user_id: actor, email: key + '@example.test', idempotency_key: key,
      role_key: 'account_manager', user_type: 'account_manager', access_scope_type: 'tenant', send_invite_email: false,
    };
    const { rows: [{ receipt }] } = await writer.query(reserve, [args]);
    expect(receipt).toMatchObject({ ok: true, idempotent: false, status: 'reserved' });
    const other = { ...args, email: randomUUID() + '@example.test', idempotency_key: randomUUID() };
    if (scenario === 'cleanup') {
      const { rows: [created] } = await writer.query(
        `INSERT INTO auth.users(id,email,updated_at,raw_app_meta_data)
         VALUES ($1,$2,clock_timestamp(),jsonb_build_object('invite_reservation_id',$3::text))
         RETURNING updated_at::text AS version`, [login, args.email, receipt.reservation_id],
      );
      await writer.query('COMMIT');
      await writer.query('BEGIN');
      await writer.query("SET LOCAL statement_timeout = '6s'");
      await writer.query("SELECT set_config('request.jwt.claim.role', 'service_role', true)");
      const rollback = { ...args, reservation_id: receipt.reservation_id, auth_user_id: login,
        created_auth_version: created.version, release_code: 'apply_failure' };
      const compensate = 'SELECT api.tenant_user_invite_rollback_v1($1) AS result';
      await writer.query('SAVEPOINT before_cleanup');
      expect((await writer.query(compensate, [rollback])).rows[0].result.cleanup_complete).toBe(true);
      expect((await writer.query('SELECT id FROM auth.users WHERE id = $1', [login])).rowCount).toBe(0);
      await writer.query('ROLLBACK TO SAVEPOINT before_cleanup');
      expect((await writer.query('SELECT id FROM auth.users WHERE id = $1', [login])).rowCount).toBe(1);
      expect((await writer.query(compensate, [rollback])).rows[0].result)
        .toMatchObject({ status: 'released', cleanup_complete: true, idempotent: false });
      expect((await writer.query(compensate, [rollback])).rows[0].result.idempotent).toBe(true);
      // Pause before commit. Another session still sees the login but must not obtain a hold.
      expect((await reader.query('SELECT id FROM auth.users WHERE id = $1', [login])).rowCount).toBe(1);
      other.email = args.email;
    }
    pending = Promise.allSettled([reader.query(reserve, [scenario === 'replay' ? args : other])]);
    let blocked = false;
    for (let attempt = 0; attempt < 100 && !blocked; attempt += 1) {
      const { rows: [lock] } = await writer.query(
        'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked', [reader.processID],
      );
      blocked = lock.blocked;
    }
    expect(blocked).toBe(true);
    await writer.query('COMMIT');
    const [outcome] = await pending;
    if (outcome.status === 'rejected') throw outcome.reason;
    if (scenario === 'cleanup') {
      const retry = outcome.value.rows[0].receipt;
      expect(retry).toMatchObject({ ok: true, status: 'reserved', idempotent: false });
      expect(retry.reservation_id).not.toBe(receipt.reservation_id);
      expect((await reader.query('SELECT id FROM auth.users WHERE id = $1', [login])).rowCount).toBe(0);
      await expect(reader.query('SELECT api.tenant_user_invite_apply_v1($1)',
        [{ ...other, reservation_id: retry.reservation_id, auth_user_id: login }]))
        .rejects.toMatchObject({ code: '42501', message: 'tenant_user_invite:identity_unavailable' });
      return;
    }
    expect(outcome.value.rows[0].receipt).toMatchObject(scenario === 'replay'
      ? { ok: true, idempotent: true, reservation_id: receipt.reservation_id }
      : { ok: false, code: 'seat_limit_reached' });
  } finally {
    try {
      await writer.query('ROLLBACK');
      await pending;
      await reader.query('ROLLBACK');
      await writer.query('DELETE FROM public.tenant_user_invite_seat_reservations WHERE actor_user_id = $1', [actor]);
      await writer.query('DELETE FROM auth.users WHERE id = $1 AND email = $2', [login, key + '@example.test']);
      await writer.query('DELETE FROM public.users WHERE id = $1', [actor]);
    } finally {
      await Promise.all([reader.end(), writer.end()]);
    }
  }
});
