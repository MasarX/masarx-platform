const { createHash, randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { loadEnv } = require('../../scripts/utils/load-env');

loadEnv();

const {
  cleanupAutoOnboardingArtifacts,
  setAuthContext,
  withFixtureAdminContext,
} = require('./helpers/tenant-utils');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL must be defined for idempotency tests');

// CI often runs multiple workflows concurrently against the same shared DB.
// Keep connection usage bounded to avoid pooler "max clients reached" flake.
const maxPool = Number(process.env.TEST_DB_POOL_MAX || '4');
// The scan test uses three sessions for the writer, retry and departure.
const pool = new Pool({ connectionString: DATABASE_URL, max: Math.max(maxPool, 3) });

afterAll(async () => { await pool.end(); });

describe('Workflow start idempotency', () => {
  test('starting same template+context concurrently yields single run', async () => {
    const { rows: tplRows } = await pool.query(
      `SELECT id FROM workflow_templates WHERE name = 'manual_review_v1' LIMIT 1`
    );
    expect(tplRows).toHaveLength(1);
    const templateId = tplRows[0].id;

    // Stable idempotency key to collide on the same logical run
    const idem = 'idem-' + Date.now();
    const ctx = {
      organization_id: '00000000-0000-0000-0000-000000000000',
      resource_type: 'idempotency_test',
      resource_id: idem,
      idempotency_key: idem,
    };

    // Launch N concurrent starts (bounded by pool max to avoid exhausting pooler session mode).
    const concurrency = Math.min(8, maxPool);
    const results = await Promise.all(
      Array.from({ length: concurrency }, () =>
        pool.query('SELECT start_workflow_run($1::uuid, $2::jsonb) AS run_id', [
          templateId,
          JSON.stringify(ctx),
        ])
      )
    );

    const runIds = results.map((r) => r.rows[0].run_id);
    // All calls should resolve to the same run id (or at worst a single unique value)
    const unique = Array.from(new Set(runIds));
    expect(unique).toHaveLength(1);

    // Verify only one workflow_run row exists for the idempotency key
    const { rows: countRows } = await pool.query(
      `SELECT COUNT(*)::int AS cnt
         FROM workflow_runs
        WHERE idempotency_key = $1`,
      [idem]
    );
    expect(countRows[0].cnt).toBe(1);
  });

  test('parallel starts with one key give each organization exactly one run of its own', async () => {
    const { rows: [template] } = await pool.query(
      "SELECT id FROM workflow_templates WHERE name = 'manual_review_v1' AND scope_type = 'global' LIMIT 1",
    );
    const organizations = [randomUUID(), randomUUID()];
    const key = `parallel-${randomUUID()}`;
    await withFixtureAdminContext(pool, (db) => db.query(
      `INSERT INTO public.organizations (id, name, slug)
       SELECT id, 'Parallel starts', 'parallel-starts-' || id FROM unnest($1::uuid[]) AS id`,
      [organizations],
    ));

    // The organizations alternate, so starts of both meet on every connection of the pool. Between them the server starts for no
    // organization. Each one is spelled in different ways.
    const spellings = [[organizations[0], ` ${organizations[0].toUpperCase()} `], [organizations[1], organizations[1].toUpperCase()], ['', '  ']];
    const starts = Array.from({ length: 24 }, (_, index) => ({ owner: index % 3, spelling: spellings[index % 3][Math.floor(index / 3) % 2] }));
    const started = await Promise.all(starts.map(async ({ owner, spelling }) => {
      const { rows: [{ run_id: runId }] } = await pool.query(
        'SELECT start_workflow_run($1::uuid, $2::jsonb) AS run_id',
        [template.id, JSON.stringify({ organization_id: spelling, idempotency_key: key })],
      );
      return { organizationId: organizations[owner] ?? null, runId };
    }));

    const { rows: runs } = await pool.query(
      `SELECT r.id, r.context->>'organization_id' AS organization_id,
              (SELECT count(*) = count(DISTINCT s.sequence_order) AND count(*) > 0
                 FROM workflow_run_steps s WHERE s.workflow_run_id = r.id) AS steps_once
         FROM workflow_runs r WHERE r.workflow_template_id = $1 AND r.idempotency_key = $2`,
      [template.id, key],
    );
    expect(runs.map((run) => String(run.organization_id)).sort()).toEqual([...organizations, 'null'].sort());
    expect(runs.every((run) => run.steps_once)).toBe(true);
    const runOf = Object.fromEntries(runs.map((run) => [run.organization_id, run.id]));
    for (const { organizationId, runId } of started) expect(runId).toBe(runOf[organizationId]);
  });
});

async function expectReceiptWait(observer, waiter, holder) {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const { rows: [state] } = await observer.query(
      `SELECT $2::int = ANY(pg_blocking_pids($1)) AND EXISTS (
         SELECT 1 FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND NOT granted
       ) AS waiting`,
      [waiter.processID, holder.processID],
    );
    if (state.waiting) return;
  }
  throw new Error('The scan transaction did not wait on the expected receipt lock');
}

async function withRouteScanSessions(run) {
  const organizationId = randomUUID();
  const actorId = randomUUID();
  const routeId = randomUUID();
  const deviceId = randomUUID();
  const scan = {
    organization_id: organizationId,
    route_run_id: routeId,
    scan_type: 'load',
    barcode: 'CONCURRENT-PARCEL',
    device_id: deviceId,
  };
  const sessions = [];
  const pending = [];
  const start = (query) => {
    pending.push(query);
    // Observe an early rejection while the coordinator is checking the wait.
    query.catch(() => {});
    return query;
  };

  await withFixtureAdminContext(pool, async (db) => {
    await db.query(
      "INSERT INTO public.organizations (id, name, slug) VALUES ($1, 'Concurrent scans', $2)",
      [organizationId, `scan-test-${organizationId}`],
    );
    await db.query(
      `INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
       VALUES ($1, $2, $3, 'Test Operator', 'super_admin', 'active', 'platform')`,
      [actorId, organizationId, `scan-test-${actorId}@example.com`],
    );
    await db.query("INSERT INTO public.route_runs (id, organization_id, status) VALUES ($1, $2, 'planned')", [routeId, organizationId]);
    await db.query(
      `INSERT INTO public.user_devices (id, organization_id, user_id, device_platform, device_identifier_sha256)
       VALUES ($1, $2, $3, 'scanner', $4)`,
      [deviceId, organizationId, actorId, createHash('sha256').update(deviceId).digest('hex')],
    );
  });

  try {
    for (let i = 0; i < 3; i += 1) sessions.push(await pool.connect());
    const [coordinator, first, retry] = sessions;
    const begin = async (db) => {
      await db.query('BEGIN');
      await db.query("SET LOCAL statement_timeout = '10s'");
      if (db !== coordinator) await setAuthContext(db, actorId);
    };

    const { rows: keys } = await coordinator.query(
      `SELECT input.key, hashtextextended('record_scan_event_v1:' || $1::text || ':' || input.key, 0) AS lock_id
       FROM unnest($2::text[]) AS input(key)
       ORDER BY lock_id`,
      [organizationId, ['batch-a', 'batch-b', 'load-retry']],
    );
    await run({ coordinator, first, retry, begin, start, scan, keys, routeId });
  } finally {
    await Promise.allSettled(sessions.map((db) => db.query('ROLLBACK')));
    await Promise.allSettled(pending);
    sessions.forEach((db) => db.release());
    await withFixtureAdminContext(pool, async (db) => {
      await cleanupAutoOnboardingArtifacts(db, organizationId);
      await db.query("DELETE FROM public.settings WHERE scope_type = 'tenant' AND scope_id = $1", [organizationId]);
      await db.query("DELETE FROM public.settings_versions WHERE scope_type = 'tenant' AND scope_id = $1", [organizationId]);
      await db.query('DELETE FROM public.domain_events WHERE organization_id = $1', [organizationId]);
      await db.query('DELETE FROM public.decision_log WHERE organization_id = $1', [organizationId]);
      await db.query('DELETE FROM public.scan_events WHERE organization_id = $1', [organizationId]);
      await db.query('DELETE FROM public.scan_event_dedupe WHERE organization_id = $1', [organizationId]);
      await db.query('DELETE FROM public.route_runs WHERE id = $1', [routeId]);
      await db.query('DELETE FROM public.user_devices WHERE id = $1', [deviceId]);
      await db.query('DELETE FROM public.users WHERE id = $1', [actorId]);
      await db.query('DELETE FROM public.organizations WHERE id = $1', [organizationId]);
    });
  }
}

test('overlapping scan batches acquire the same ordered locks and retain their input order', async () => {
  await withRouteScanSessions(async ({ coordinator, first, retry, begin, start, scan, keys }) => {
    await begin(coordinator);
    await begin(first);
    await begin(retry);
    const load = { ...scan, idempotency_key: ` ${keys[0].key} ` };
    const pickup = { ...scan, scan_type: 'pickup', idempotency_key: keys[1].key };
    await coordinator.query('SELECT pg_advisory_xact_lock($1)', [keys[0].lock_id]);
    const reverse = start(first.query(
      'SELECT * FROM api.record_scan_events_batch_v1($1::jsonb) ORDER BY item_index',
      [JSON.stringify([pickup, load])],
    ));
    await expectReceiptWait(coordinator, first, coordinator);
    const { rows: [higherKey] } = await coordinator.query(
      'SELECT pg_try_advisory_xact_lock($1) AS available',
      [keys[1].lock_id],
    );
    expect(higherKey.available).toBe(true);
    const forward = start(retry.query(
      'SELECT * FROM public.record_scan_events_batch_v1($1::jsonb) ORDER BY item_index',
      [JSON.stringify([load, pickup])],
    ));
    await expectReceiptWait(coordinator, retry, coordinator);
    await coordinator.query('COMMIT');
    const reverseRows = (await reverse).rows;
    await first.query('COMMIT');
    const forwardRows = (await forward).rows;
    await retry.query('COMMIT');
    expect(reverseRows.map(({ item_index }) => item_index)).toEqual([1, 2]);
    expect(forwardRows.map(({ item_index }) => item_index)).toEqual([1, 2]);
    expect(reverseRows.map(({ scan_event_id }) => scan_event_id))
      .toEqual(forwardRows.map(({ scan_event_id }) => scan_event_id).reverse());
    expect([...reverseRows, ...forwardRows].filter(({ created }) => created)).toHaveLength(2);
  });
});

test('a load retry waiting on an uncommitted receipt can return it after departure', async () => {
  await withRouteScanSessions(async ({ coordinator, first, retry, begin, start, scan, keys, routeId }) => {
    await begin(coordinator);
    await begin(first);
    await begin(retry);
    const originalScan = { ...scan, idempotency_key: keys[2].key };
    const record = 'SELECT * FROM public.record_scan_event_v1($1::jsonb)';
    const { rows: [original] } = await first.query(record, [originalScan]);
    expect(original.created).toBe(true);
    // Queue departure ahead of the retry using the same key the first write holds.
    const departureGate = start(coordinator.query('SELECT pg_advisory_xact_lock($1)', [keys[2].lock_id]));
    await expectReceiptWait(first, coordinator, first);
    const pendingRetry = start(retry.query(record, [originalScan]));
    await expectReceiptWait(first, retry, coordinator);
    await first.query('COMMIT');
    await departureGate;
    await coordinator.query("UPDATE public.route_runs SET status = 'in_progress', started_at = now() WHERE id = $1", [routeId]);
    await coordinator.query('COMMIT');
    expect((await pendingRetry).rows).toEqual([{ scan_event_id: original.scan_event_id, created: false }]);
    await expect(retry.query(record, [{ ...scan, idempotency_key: 'fresh-after-departure' }]))
      .rejects.toMatchObject({ code: '23514', message: 'route_load_not_planned' });
  });
});
