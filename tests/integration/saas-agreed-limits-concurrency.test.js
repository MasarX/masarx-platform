const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { cleanupAutoOnboardingArtifacts, setAuthContext, withFixtureAdminContext } = require('./helpers/tenant-utils');

// The six-argument writer used by ui_apply_settings_value_v1 has no billing-specific caller context.
const write = (db, org, policy) => db.query(
  `SELECT * FROM public.upsert_settings_value_v1(
     'saas_entitlements_policy', 'tenant', $1, $2, 1, 'Generic settings edit')`, [org, policy],
);

async function waitForPolicyLock(writer, pid) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const { rows: [lock] } = await writer.query(
      `SELECT locktype FROM pg_locks
       WHERE pid = $1 AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids($1))`, [pid],
    );
    if (lock) {
      // Waiting on the history insert or closeout is already too late: the RPC read a stale policy.
      expect(lock.locktype).toBe('advisory');
      return;
    }
  }
  throw new Error('Billing did not wait for the generic settings writer');
}

test.each(['first override', 'enforcement'])('%s respects a concurrent settings save', async (operation) => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('DATABASE_URL is required for billing concurrency');
  assertLoopbackOnly({ DATABASE_URL }, 'billing concurrency');
  const writer = new Client({ connectionString: DATABASE_URL });
  const billing = new Client({ connectionString: DATABASE_URL });
  const org = randomUUID();
  const actor = randomUUID();
  const first = operation === 'first override';
  const policy = {
    version: 1, enabled: false, enforcement_mode: 'log_only', note: 'concurrent',
    limits: [
      { metric_key: 'shipments.created', period: 'day', max: 7, unit: 'shipment' },
      { metric_key: 'shipments.created', period: 'year', max: 900, is_active: false },
    ],
  };
  let pending;
  await writer.connect();
  try {
    await billing.connect();
    await withFixtureAdminContext(writer, async (db) => {
      await db.query("INSERT INTO public.organizations (id, name, slug) VALUES ($1, 'Concurrent limits', $2)",
        [org, `limits-${org}`]);
      if (!first) await write(db, org, { ...policy, limits: [], note: 'old' });
    });

    await billing.query("BEGIN; SET LOCAL statement_timeout = '10s'");
    await billing.query(
      `INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type)
       VALUES ($1, $2, $3, 'Limits staff', 'super_admin', 'platform')`, [actor, org, `${actor}@example.test`],
    );
    const { rows: [source] } = await billing.query(
      "SELECT scope_type, settings_version_id FROM public.resolve_settings_row('saas_entitlements_policy','tenant',$1)",
      [org],
    );
    expect(source.scope_type).toBe(first ? 'global' : 'tenant');
    await setAuthContext(billing, actor);
    const { rows: [{ pid }] } = await billing.query('SELECT pg_backend_pid() AS pid');
    await billing.query('SAVEPOINT before_save');
    await writer.query("BEGIN; SET LOCAL statement_timeout = '10s'");
    const { rows: [edit] } = await write(writer, org, policy);
    pending = Promise.allSettled([first
      ? billing.query("SELECT api.saas_save_agreed_limits_v1($1, $2, 'first')", [org, {
        version_id: source.settings_version_id, changes: [{ metric_key: 'clients.active', period: 'month', max: 2 }],
      }])
      : billing.query("SELECT api.saas_save_billing_settings_v1(api.saas_admin_overview_v1()->'billing_policy', TRUE)")]);
    await waitForPolicyLock(writer, pid);
    await writer.query('COMMIT');
    const [result] = await pending;
    if (first) {
      expect(result).toMatchObject({ status: 'rejected', reason: { code: '40001', message: 'saas_agreed_limits_stale' } });
      await billing.query('ROLLBACK TO before_save');
    } else {
      if (result.status === 'rejected') throw result.reason;
      // The exclusive enforcement lock must not serialize unrelated settings.
      await writer.query("BEGIN; SET LOCAL lock_timeout = '2s'");
      await writer.query(`SELECT public.upsert_settings_value_v1(
        'webhook_ingest_policy', 'global', NULL, '{"allow_provider_mirror":false}', 1, 'unrelated')`);
      await writer.query('ROLLBACK');
    }
    await billing.query('RESET ROLE');
    const { rows } = await billing.query(
      `SELECT s.cached_value, s.settings_version_id, v.system_actor, v.version,
          (SELECT count(*)::int FROM public.saas_subscription_events
           WHERE organization_id = $1 AND event_type = 'limits.agreed') AS events
       FROM public.settings s JOIN public.settings_versions v ON v.id = s.settings_version_id
       WHERE s.category = 'saas_entitlements_policy' AND s.scope_type = 'tenant' AND s.scope_id = $1`, [org],
    );
    expect(rows).toEqual([{
      cached_value: first ? policy : { ...policy, enforcement_mode: 'hard_fail' },
      settings_version_id: first ? edit.settings_version_id : expect.not.stringMatching(edit.settings_version_id),
      system_actor: first ? null : `saas_save_billing_settings_v1:${actor}`,
      version: edit.settings_version_number + (first ? 0 : 1), events: 0,
    }]);
  } finally {
    try {
      await writer.query('ROLLBACK');
      await pending;
      await billing.query('ROLLBACK');
      await withFixtureAdminContext(writer, async (db) => {
        await cleanupAutoOnboardingArtifacts(db, org);
        await db.query("DELETE FROM public.settings WHERE scope_type = 'tenant' AND scope_id = $1", [org]);
        await db.query("DELETE FROM public.settings_versions WHERE scope_type = 'tenant' AND scope_id = $1", [org]);
        await db.query('DELETE FROM public.domain_events WHERE organization_id = $1', [org]);
        await db.query('DELETE FROM public.decision_log WHERE organization_id = $1', [org]);
        await db.query('DELETE FROM public.organizations WHERE id = $1', [org]);
      });
    } finally {
      await Promise.all([billing.end(), writer.end()]);
    }
  }
});
