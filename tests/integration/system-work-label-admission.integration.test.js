const { randomUUID } = require('node:crypto');
const { Client } = require('pg');
const { assertLoopbackOnly } = require('../../scripts/ops/ci/cloud-pool-db-local');
const { getIntegrationFixtureProfile } = require('./helpers/integration-fixtures');
const { upsertSettings } = require('../utils/policies');

async function seedJobs(db, org, template, ids) {
  await db.query(`INSERT INTO public.label_template_specs
    (id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs)
    VALUES ($1, $2, 'budget-' || $1::uuid, 1, 'tenant', $2, '{}', '[]')`, [template, org]);
  await db.query(`INSERT INTO public.label_jobs (id, organization_id, template_id, template_version,
    template_snapshot, label_type, target_type, target_id, idempotency_key, requested_source, scheduled_at)
    SELECT job, $1, $2, 1, '{}', public.default_label_type_for_target_type('route_run'),
      'route_run', gen_random_uuid(), job::text, 'label_budget_fixture', now() - interval '1 hour' + n * interval '1 second'
    FROM unnest($3::uuid[]) WITH ORDINALITY AS jobs(job, n)`, [org, template, ids]);
}

// Keep the policy private to the observing transaction. Allow one new
// in-flight lease above any baseline fixture activity, and two per minute.
async function beginObserver(db, org) {
  await db.query('BEGIN');
  await db.query(`INSERT INTO public.system_work_noisy_neighbor_policy
    (scope_type, scope_id, queue_key, max_inflight, max_per_minute)
    SELECT 'tenant', $1, 'labels', count(*)::int + 1, 2 FROM public.label_jobs
    WHERE organization_id = $1 AND status = 'in_progress'
      AND (lease_expires_at IS NULL OR lease_expires_at > clock_timestamp())`, [org]);
}

const target = 'SELECT job_id FROM public.lease_label_jobs_by_ids_compact($1::uuid[], 120, 1)';
const single = 'SELECT (public.lease_label_job($1, 120, $2, true)).id';

test('label workers skip locked jobs, isolate busy tenants and see committed leases before spending credit', async () => {
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error('Disposable DATABASE_URL required');
  assertLoopbackOnly({ DATABASE_URL }, 'Label admission fixture');
  const clients = [];
  const template = randomUUID();
  const locked = randomUUID();
  const next = randomUUID();
  const last = randomUUID();
  const excess = randomUUID();
  const ids = [locked, next, last, excess];
  const quiet = randomUUID();
  const other = randomUUID();
  const healthy = randomUUID();
  const printing = randomUUID();
  try {
    for (let i = 0; i < 2; i += 1) {
      const db = new Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
      await db.connect();
      clients.push(db);
      await db.query("SET lock_timeout = '1s'");
    }
    const [worker, observer] = clients;
    const { slug } = getIntegrationFixtureProfile().organizations.alpha;
    const { rows: [{ id: org }] } = await worker.query('SELECT id FROM public.organizations WHERE slug = $1', [slug]);
    // Only the random template and jobs need to be visible to both connections.
    await worker.query('BEGIN');
    await seedJobs(worker, org, template, ids);
    await worker.query('COMMIT');

    await worker.query('BEGIN');
    await worker.query('SELECT id FROM public.label_jobs WHERE organization_id = $1 AND id = $2 FOR UPDATE', [org, locked]);
    await beginObserver(observer, org);
    expect((await observer.query(target, [[locked, next]])).rows).toEqual([{ job_id: next }]);
    // An actual claim in the other session now holds the tenant lock, even
    // for a different row already owned by this worker.
    expect((await worker.query(single, [org, locked])).rows).toEqual([{ id: null }]);
    await observer.query('ROLLBACK');

    expect((await worker.query(single, [org, locked])).rows).toEqual([{ id: locked }]);
    await beginObserver(observer, org);
    await observer.query("SET LOCAL app.organization_onboarding_source = 'provision_demo_accounts_v1'");
    await observer.query(`INSERT INTO public.organizations (id, name, slug)
      VALUES ($1, 'Quiet label fixture', 'quiet-label-' || $1::uuid)`, [quiet]);
    // The worker still holds a row lock on the other tenant's copy of
    // "locked". SKIP LOCKED must not hide it from the ambiguity check.
    await upsertSettings('label_print_policy', 'tenant', quiet, {
      version: 1, max_labels_per_bundle: 400, default_expires_seconds: 900, print_sync_worker_grace_seconds: 600,
    }, 'Label budget synchronous print fixture', observer);
    await seedJobs(observer, quiet, randomUUID(), [locked, printing, healthy, other]);
    await observer.query(`UPDATE public.label_jobs SET requested_source = 'label_print_sync:' || $2::uuid
      WHERE organization_id = $1 AND id = $2`, [quiet, printing]);
    expect((await observer.query('SELECT id FROM public.lease_label_jobs($1, 120, 1)', [quiet])).rows)
      .toEqual([{ id: healthy }]);
    expect((await observer.query(`SELECT status, attempts FROM public.label_jobs
      WHERE organization_id = $1 AND id = $2`, [quiet, locked])).rows).toEqual([{ status: 'pending', attempts: 0 }]);
    await observer.query(`UPDATE public.label_jobs SET scheduled_at = now() - interval '1 minute'
      WHERE organization_id = $1 AND id = $2`, [quiet, other]);
    expect((await observer.query(target, [[next, other]])).rows).toEqual([{ job_id: other }]);
    expect((await observer.query(single, [quiet, null])).rows).toEqual([{ id: null }]);
    expect((await observer.query(target, [[printing]])).rows).toEqual([{ job_id: printing }]);
    expect((await observer.query(single, [org, last])).rows).toEqual([{ id: null }]);
    await worker.query('COMMIT');

    // The lock is free, but the just-committed lease now occupies the slot.
    expect((await observer.query(target, [[next]])).rows).toEqual([]);
    const finish = `UPDATE public.label_jobs SET status = 'succeeded', lease_expires_at = NULL
      WHERE organization_id = $1 AND id = $2`;
    await observer.query(finish, [org, locked]);
    expect((await observer.query(target, [[next]])).rows).toEqual([{ job_id: next }]);
    await observer.query(finish, [org, next]);
    expect((await observer.query(single, [org, last])).rows).toEqual([{ id: last }]);
    await observer.query(finish, [org, last]);
    expect((await observer.query(target, [[excess]])).rows).toEqual([]);
    expect((await observer.query(`SELECT sum(units)::int AS units FROM public.system_work_charges
      WHERE organization_id = $1 AND queue_key = 'labels'`, [org])).rows).toEqual([{ units: 2 }]);
  } finally {
    try {
      await Promise.all(clients.map((db) => db.query('ROLLBACK')));
      if (clients.length) {
        await clients[0].query('DELETE FROM public.label_jobs WHERE template_id = $1 AND id = ANY($2::uuid[])',
          [template, ids]);
        await clients[0].query('DELETE FROM public.label_template_specs WHERE id = $1', [template]);
      }
    } finally {
      await Promise.all(clients.map((db) => db.end()));
    }
  }
});
