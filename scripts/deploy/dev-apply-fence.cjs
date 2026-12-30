'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { appendFileSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const { waitForCronJobsIdle } = require('../ci-hosted/cron-pause.cjs');
const { readLinkedSessionPoolerHost, sessionPoolerUrl } = require('../utils/supabase-pooler');

const LOCK_TIMEOUT = '3s';
const recoveryPrefix = 'resume_apply_';
const fenceKey = "hashtextextended('dev-database-apply', 0)";
const relay = "worker_name = 'outbound_wake_relay'";
const owned = 'username = current_user AND database = current_database()';

// Commit a self-removing recovery job with the pause. Even a lost runner releases
// the session lock. The recovery job then runs exactly the same cleanup as finally.
async function acquireFence(db) {
  const name = recoveryPrefix + randomUUID();
  await db.query('BEGIN');
  const { rows: [state] } = await db.query(`SELECT
      pg_try_advisory_lock(${fenceKey}) AS acquired,
      to_regclass('cron.job') IS NOT NULL AS cron,
      to_regclass('public.cron_config') IS NOT NULL AS workers`);
  if (!state.acquired) throw new Error('apply busy');
  // Without pg_cron there are no scheduled jobs to fence. Leave any shared
  // worker setting untouched because no recovery scheduler exists to restore it.
  if (!state.cron) {
    await db.query('COMMIT');
    return { count: 0, wake: false, restore: null };
  }
  const { rows } = await db.query(`SELECT jobid, starts_with(jobname, '${recoveryPrefix}') AS recovery
    FROM cron.job WHERE ${owned} AND active ORDER BY jobid`);
  if (rows.some(row => row.recovery)) throw new Error('previous recovery pending');
  const ids = rows.map(({ jobid }) => BigInt(jobid).toString());
  await db.query(`SELECT cron.alter_job(id, active := false)
    FROM unnest($1::bigint[]) WITH ORDINALITY AS jobs(id, position) ORDER BY position`, [ids]);
  const wake = state.workers && (await db.query(`UPDATE public.cron_config SET enabled = false
    WHERE ${relay} AND enabled`)).rowCount === 1;
  const restore = `DO $resume$
    DECLARE job bigint;
    BEGIN
      IF NOT pg_try_advisory_xact_lock(${fenceKey}) OR NOT EXISTS (
        SELECT FROM cron.job WHERE ${owned} AND jobname = '${name}'
      ) THEN RETURN; END IF;
      SET LOCAL lock_timeout = '${LOCK_TIMEOUT}';
      FOR job IN SELECT jobid FROM cron.job WHERE ${owned}
          AND jobid = ANY(ARRAY[${ids.join(',')}]::bigint[]) AND NOT active ORDER BY jobid
      LOOP
        PERFORM cron.alter_job(job, active := true);
      END LOOP;
      ${wake ? `UPDATE public.cron_config SET enabled = true WHERE ${relay} AND NOT enabled;` : ''}
      PERFORM cron.unschedule('${name}');
    END $resume$`;
  await db.query("SELECT cron.schedule($1, '* * * * *', $2)", [name, restore]);
  await db.query('COMMIT');
  return { count: ids.length, wake, restore, name, ids };
}

// Observe the wait while it exists. After 55P03 or 40P01 the blocking edge is gone.
// The pinned CLI identifies its connection as @effect/sql-pg, ignoring PGAPPNAME.
async function blockers(db) {
  const { rows } = await db.query(`SELECT DISTINCT waiter.pid AS waiting, blocker.pid, blocker.query_id, blocker.query_start
    FROM pg_stat_activity waiter
    CROSS JOIN LATERAL unnest(pg_blocking_pids(waiter.pid)) AS blocked_by(pid)
    JOIN pg_stat_activity blocker ON blocker.pid = blocked_by.pid
    WHERE waiter.datname = current_database() AND waiter.usename = current_user
      AND waiter.application_name = '@effect/sql-pg' AND waiter.wait_event_type = 'Lock'`);
  return rows.map(row => `waiting PID ${row.waiting}, blocker PID ${row.pid}, query ID ${row.query_id ?? 'unavailable'}, query started ${row.query_start?.toISOString() ?? 'unknown'}`);
}

async function observe(db, push, report, controller) {
  const seen = new Set();
  const result = push(controller.signal);
  try {
    const complete = result.then(() => true);
    while (!await Promise.race([complete, delay(200, false)])) {
      for (const line of await blockers(db)) {
        if (!seen.has(line)) report(line);
        seen.add(line);
      }
    }
    controller.signal.throwIfAborted();
    return await result;
  } finally {
    controller.abort();
    await result;
  }
}

async function restore(db, fence) {
  if (!fence) await db.query('ROLLBACK');
  if (fence?.restore) {
    await db.query(fence.restore);
    const { rows: [state] } = await db.query(`SELECT
      EXISTS (SELECT FROM cron.job WHERE ${owned} AND (jobname = $1 OR (jobid = ANY($2::bigint[]) AND NOT active))) AS pending,
      ${fence.wake ? `EXISTS (SELECT FROM public.cron_config WHERE ${relay} AND enabled)` : 'true'} AS resumed`,
    [fence.name, fence.ids]);
    if (state.pending || !state.resumed) throw new Error('restore unverified');
  }
  await db.query(`SELECT pg_advisory_unlock(${fenceKey})`);
}

async function withFence(db, push, report, prepare = null, waitIdle = waitForCronJobsIdle, beforePush = null) {
  let stage = 'pause';
  let fence;
  const controller = new AbortController();
  const stop = () => controller.abort();
  db.on('error', stop);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    await db.query(`SET lock_timeout = '${LOCK_TIMEOUT}'; SET statement_timeout = '15s'`);
    fence = await acquireFence(db);
    report(`Paused ${fence.count} scheduled jobs. Outbound wake ${fence.wake ? 'paused' : 'unchanged'}.`);
    stage = 'drain';
    await waitIdle(db);
    if (fence.restore) {
      const { rows: [state] } = await db.query(`SELECT
        EXISTS (SELECT FROM cron.job WHERE ${owned} AND active AND jobname IS DISTINCT FROM $1) AS running,
        to_regclass('public.outbound_calls') IS NOT NULL AS outbound`, [fence.name]);
      if (state.running) throw new Error('cron still active');
      if (state.outbound && (await db.query(`SELECT 1 FROM public.outbound_calls
        WHERE status = 'in_progress_edge' AND lease_expires_at > now() LIMIT 1`)).rowCount) {
        report('An Edge worker still holds a lease. Apply stopped before push.');
        throw new Error('active lease');
      }
    }
    controller.signal.throwIfAborted();
    if (beforePush) await beforePush();
    controller.signal.throwIfAborted();
    if (prepare) {
      stage = 'repair';
      await prepare();
      controller.signal.throwIfAborted();
    }
    stage = 'push';
    report('Migration push starting.');
    const status = await observe(db, push, report, controller);
    report(`Migration push exited with status ${status}.`);
    return status;
  } catch (error) {
    const code = /^[A-Z0-9]{5}$/.test(error.code) ? ' SQLSTATE ' + error.code : '';
    report(`Failed during ${stage}.${code}`);
    throw error;
  } finally {
    try {
      await restore(db, fence);
      report('Fence cleanup verified.');
    } catch (error) {
      report('Fence cleanup unverified. Check the scheduled recovery before rearming.');
      throw error;
    } finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
      await db.end();
    }
  }
}

function pushOnce(cli, url, password, signal, spawnProcess = spawn) {
  // The pinned CLI ignores PGOPTIONS. Supply only non-secret connection settings in argv.
  url.password = '';
  url.searchParams.set('options', '-c lock_timeout=' + LOCK_TIMEOUT);
  return new Promise((resolve, reject) => {
    const child = spawnProcess(cli, ['db', 'push', '--db-url', url.href, '--yes'], {
      env: { ...process.env, PGPASSWORD: password }, stdio: 'inherit',
    });
    const cancel = () => child.kill('SIGTERM');
    signal.addEventListener('abort', cancel, { once: true });
    child.once('error', reject);
    child.once('close', code => {
      signal.removeEventListener('abort', cancel);
      resolve(code ?? 1);
    });
  });
}

function recordAttempt() {
  const output = process.env.GITHUB_OUTPUT;
  if (!output) throw new Error('GITHUB_OUTPUT is required to record the database push attempt.');
  appendFileSync(output, 'attempted=true\n');
}

async function main() {
  const { DEPLOY_ENV, SUPABASE_PROJECT_REF: ref, SUPABASE_DB_PASSWORD: password, GITHUB_STEP_SUMMARY } = process.env;
  if (DEPLOY_ENV !== 'dev' || !password || !GITHUB_STEP_SUMMARY || !process.env.GITHUB_OUTPUT) throw new Error('invalid target');
  const url = new URL(sessionPoolerUrl(readLinkedSessionPoolerHost(ref), ref, password));
  const { Client } = require('pg');
  const db = new Client({ connectionString: url.href, connectionTimeoutMillis: 8000, query_timeout: 20000 });
  const report = line => {
    console.log('DEV apply: ' + line);
    appendFileSync(GITHUB_STEP_SUMMARY, '- DEV apply: ' + line + '\n');
  };
  try {
    await db.connect();
  } catch (error) {
    report('Could not connect to the linked database. Push did not start.');
    throw error;
  }
  const prepare = process.env.DEV_MIGRATION_REPAIR === '1'
    ? async () => require('./repair-dev-failed-migration.cjs').repair()
    : null;
  return withFence(db, signal => pushOnce(process.argv[2], url, password, signal), report, prepare, waitForCronJobsIdle, recordAttempt);
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }).catch(() => {
    console.error('::error::DEV database apply fence failed.');
    process.exitCode = 1;
  });
}
module.exports = { withFence, acquireFence, pushOnce, recordAttempt };
