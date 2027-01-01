const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../../scripts/ops/ci/cloud-pool-db-local');

async function seed(db, age) {
  const org = randomUUID();
  const source = randomUUID();
  const target = randomUUID();
  const binding = randomUUID();
  await db.query(
    "INSERT INTO public.organizations (id, name, slug) VALUES ($1, 'Dispatch fixture', $2)",
    [org, `dispatch-${org}`],
  );
  await db.query(
    `INSERT INTO public.workflow_templates (id, name, version, status, scope_type, scope_id)
     SELECT id, 'dispatch-' || id, 1, 'active', 'tenant', $1 FROM unnest($2::uuid[]) AS id`,
    [org, [source, target]],
  );
  await db.query(
    `SELECT public.upsert_tenant_domain_event_policy($1,
       jsonb_build_object('dispatch.synthetic', jsonb_build_object('workflow_template_id', $2::uuid)))`,
    [org, target],
  );
  await db.query(
    `INSERT INTO public.system_work_noisy_neighbor_policy
       (scope_type, scope_id, queue_key, max_inflight, max_per_minute)
     VALUES ('tenant', $1, 'requests', 1, 1), ('tenant', $1, 'linked_runs', 1, 1)`,
    [org],
  );
  await db.query(
    `INSERT INTO public.domain_events (organization_id, event_type, created_at)
     VALUES ($1, 'dispatch.synthetic', $2)`,
    [org, age],
  );
  await db.query(
    `INSERT INTO public.workflow_run_triggers
       (id, organization_id, scope_type, scope_id, source_workflow_template_id, target_workflow_template_id,
        created_at, updated_at)
     VALUES ($1, $2, 'tenant', $2, $3, $4, $5, $5)`,
    [binding, org, source, target, age],
  );
  // Exercise discovery as well as the lease. The next scan must not duplicate a deferred fire.
  const { rows: [run] } = await db.query(
    "SELECT public.start_workflow_run($1, jsonb_build_object('organization_id', $2::uuid)) AS id",
    [source, org],
  );
  await db.query(
    `UPDATE public.workflow_runs SET workflow_status = 'completed', completed_at = now() WHERE id = $1`,
    [run.id],
  );
  return org;
}

async function tryClaims(db, org) {
  const { rows: [claims] } = await db.query(
    `SELECT public.system_work_try_lock_v1('requests', $1) AS request,
            public.system_work_try_lock_v1('linked_runs', $1) AS fire`,
    [org],
  );
  return claims;
}

async function tick(db) {
  await db.query('SET LOCAL ROLE service_role');
  await db.query("SET LOCAL app.force_worker = 'domain_events_worker'");
  await db.query('SELECT public.run_domain_events_worker()');
  await db.query("SET LOCAL app.force_worker = 'workflow_run_triggers_worker'");
  await db.query('SELECT public.run_workflow_run_triggers_worker()');
  await db.query('RESET ROLE');
}

async function states(db, org) {
  const { rows: [row] } = await db.query(
    `SELECT (SELECT status FROM public.domain_events
              WHERE organization_id = $1 AND event_type = 'dispatch.synthetic') AS request,
            (SELECT fire_status FROM public.workflow_trigger_fires WHERE organization_id = $1) AS fire,
            (SELECT attempts FROM public.workflow_trigger_fires WHERE organization_id = $1) AS attempts`,
    [org],
  );
  return row;
}

test('concurrent claimants skip one busy tenant, then hand off each queue after rollback', async () => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('Missing isolated workflow database');
  assertLoopbackOnly({ DATABASE_URL }, 'SystemWork dispatch fixture');
  const contender = new Client({ connectionString: DATABASE_URL });
  const worker = new Client({ connectionString: DATABASE_URL });
  await contender.connect();
  try {
    await worker.connect();
    try {
      await worker.query('BEGIN');
      await worker.query("SET LOCAL statement_timeout = '5s'");
      await worker.query("SET LOCAL app.organization_onboarding_source = 'provision_demo_accounts_v1'");
      await worker.query(
        `UPDATE public.cron_config SET enabled = true, batch_size = 10
         WHERE worker_name IN ('domain_events_worker', 'workflow_run_triggers_worker')`,
      );
      const busy = await seed(worker, '2000-01-01T00:00:00Z');
      const free = await seed(worker, '2000-01-02T00:00:00Z');

      // No committed test data. The competing session needs only the tenant key.
      await contender.query('BEGIN');
      expect(await tryClaims(contender, busy)).toEqual({ request: true, fire: true });
      await worker.query('SAVEPOINT inline_request');
      await expect(worker.query(
        `INSERT INTO public.domain_events (organization_id, event_type, resource_type, resource_id)
         SELECT $1, 'settings_change.requested', 'settings_version', settings_version_id
         FROM public.settings WHERE category = 'domain_event_policy' AND scope_type = 'tenant' AND scope_hash = $1`,
        [busy],
      )).rejects.toMatchObject({ code: 'PT429', message: 'system_work_requests_busy' });
      await worker.query('ROLLBACK TO inline_request');
      await tick(worker);
      expect(await states(worker, busy)).toEqual({ request: 'pending', fire: 'pending', attempts: 0 });
      const started = { request: 'processing', fire: 'started', attempts: 1 };
      expect(await states(worker, free)).toEqual(started);
      expect(await tryClaims(contender, free)).toEqual({ request: false, fire: false });

      await contender.query('ROLLBACK');
      await tick(worker);
      expect(await states(worker, busy)).toEqual(started);
      expect(await tryClaims(contender, busy)).toEqual({ request: false, fire: false });
      await tick(worker);
      expect(await states(worker, busy)).toEqual(started);
      expect(await states(worker, free)).toEqual(started);
      await worker.query('ROLLBACK');
      expect(await tryClaims(contender, busy)).toEqual({ request: true, fire: true });
    } finally {
      await worker.end();
    }
  } finally {
    await contender.end();
  }
});
