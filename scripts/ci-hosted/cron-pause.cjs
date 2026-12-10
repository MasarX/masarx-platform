'use strict';
const { setTimeout: delay } = require('node:timers/promises');

// Migration replays pause pg_cron launches so no scheduled job runs beside later migration DDL (#62).
// Hosted CI and the DEV migrate image share these statements and checks.
const PAUSE_CRON_LAUNCHES = "ALTER SYSTEM SET cron.launch_active_jobs = 'off'";
const RESET_CRON_LAUNCHES = 'ALTER SYSTEM RESET cron.launch_active_jobs';
const SET_CRON_LAUNCHES_ON = "ALTER SYSTEM SET cron.launch_active_jobs = 'on'";
const ATTEMPTS = 20;
const INTERVAL_MS = 250;
const JOB_IDLE_ATTEMPTS = 240;

function boolSetting(value) {
  if (value === null || value === undefined) return null;
  if (/^(?:on|true|yes|1)$/i.test(value)) return 'on';
  if (/^(?:off|false|no|0)$/i.test(value)) return 'off';
  return String(value);
}

// The one bounded settings poll: hosted CI and the DEV migrate image wait through it, never their own loop.
async function pollUntil(check, failure, wait = delay, attempts = ATTEMPTS) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const result = await check();
    if (result) return result;
    if (attempt < attempts - 1) await wait(INTERVAL_MS);
  }
  throw new Error(failure);
}

async function waitForCronLaunch(db, expected, wait = delay) {
  await pollUntil(async () => {
    const result = await db.query("SELECT setting, context FROM pg_settings WHERE name = 'cron.launch_active_jobs'");
    const setting = result.rows[0];
    if (setting?.context !== 'sighup') throw new Error('Missing reloadable pg_cron launch control');
    return setting.setting === expected;
  }, `pg_cron did not acknowledge the launch ${expected === 'off' ? 'pause' : 'resume'}`, wait);
}

const waitForCronPause = (db, wait = delay) => waitForCronLaunch(db, 'off', wait);

// The effective setting plus the postgresql.auto.conf entry, so a resume can restore exactly what was there.
async function readCronLaunch(db) {
  const { rows: [row] } = await db.query(`SELECT s.setting, s.context, (SELECT f.setting FROM pg_file_settings f
    WHERE f.name = s.name AND f.sourcefile LIKE '%/postgresql.auto.conf' ORDER BY f.seqno DESC LIMIT 1) AS auto
    FROM pg_settings s WHERE s.name = 'cron.launch_active_jobs'`);
  if (row?.context !== 'sighup') throw new Error('Missing reloadable pg_cron launch control');
  return { setting: boolSetting(row.setting), auto: boolSetting(row.auto) };
}

async function reloadAndWait(db, expected, wait) {
  const { rows: [row] } = await db.query('SELECT pg_reload_conf() AS reloaded');
  if (row?.reloaded !== true) throw new Error('pg_cron launch control reload refused');
  await waitForCronLaunch(db, expected, wait);
}

// The launch pause stops new launches only; wait for jobs that were already running to finish.
async function waitForCronJobsIdle(db, wait = delay, attempts = JOB_IDLE_ATTEMPTS) {
  await pollUntil(async () => {
    const { rows: [row] } = await db.query(`SELECT count(*)::int AS running FROM pg_stat_activity
      WHERE pid <> pg_backend_pid() AND (backend_type = 'pg_cron' OR application_name = 'pg_cron')`);
    return row?.running === 0;
  }, 'pg_cron jobs were still running after the launch pause', wait, attempts);
}

async function pauseCronLaunches(db, wait = delay) {
  await db.query(PAUSE_CRON_LAUNCHES);
  await reloadAndWait(db, 'off', wait);
}

// `prior` is the postgresql.auto.conf entry recorded before the pause: none (null) or an explicit 'on'.
async function resumeCronLaunches(db, prior, currentAuto, wait = delay) {
  if (prior !== null && prior !== 'on') throw new Error('Recorded pg_cron launch control refused');
  if (currentAuto !== prior) {
    await db.query(prior === null ? RESET_CRON_LAUNCHES : SET_CRON_LAUNCHES_ON);
  }
  // Recovery can arrive after the file was restored but before that setting took effect.
  await reloadAndWait(db, 'on', wait);
}

module.exports = {
  PAUSE_CRON_LAUNCHES, RESET_CRON_LAUNCHES, pollUntil, waitForCronLaunch, waitForCronPause, readCronLaunch,
  waitForCronJobsIdle, pauseCronLaunches, resumeCronLaunches,
};
