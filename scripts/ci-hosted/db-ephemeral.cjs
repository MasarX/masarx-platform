'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { imagePattern } = require('./database-replay.cjs');

const HOSTED_PORT_MIN = 15420;
const HOSTED_PORT_MAX = 15431;
const DEFAULT_SHM_BASE = '/dev/shm';
const DEFAULT_TMPFS_MIN_FREE_BYTES = 2 * 2 ** 30;
// Pre-created /dev/shm volumes are restricted strictly to #958 replay-restore volumes
// (hosted-* and journey-*), because Supabase CLI 2.116.0 treats a pre-existing DB volume
// as a restored backup and skips cold-start SetupLocalDatabase / seed.sql.
const DISPOSABLE_VOLUME_PATTERN = /^supabase_db_(?:hosted|journey)-[a-f0-9]{16}$/;
// Hosted CI workflows do not always set DEPLOY_ENV, so '' is permitted here.
// Production, DEV and staging isolation rests on the combined Linux + GitHub-hosted runner +
// loopback host + allocated port (15420-15431) + no libpq host/service override checks.
const ALLOWED_CI_DEPLOY_ENVS = new Set(['', 'ci']);

// Non-durable tuning strictly for throwaway GitHub-hosted CI Postgres instances.
// Every parameter here is SIGHUP or USERSET in PostgreSQL 17, so ALTER SYSTEM + pg_reload_conf()
// takes effect immediately without a restart and persists across intra-job supabase stop/start.
const EPHEMERAL_TUNING = Object.freeze({
  fsync: 'off',
  synchronous_commit: 'off',
  full_page_writes: 'off',
  checkpoint_timeout: '30min',
  wal_init_zero: 'off',
});

function isDisposableHostedCi(env = process.env, platform = process.platform) {
  return platform === 'linux'
    && env?.GITHUB_ACTIONS === 'true'
    && env?.RUNNER_ENVIRONMENT === 'github-hosted';
}

function assertDisposableLoopbackTarget(databaseUrl, dbPort, label = 'Disposable CI database') {
  const target = new URL(databaseUrl);
  const port = Number(target.port);
  if (!['postgres:', 'postgresql:'].includes(target.protocol)
    || !['127.0.0.1', 'localhost'].includes(target.hostname)
    || port < HOSTED_PORT_MIN || port > HOSTED_PORT_MAX || port !== dbPort
    || ['host', 'hostaddr', 'service', 'servicefile'].some(key => target.searchParams.has(key))) {
    throw new Error(`${label} requires the disposable CI loopback database on its allocated port`);
  }
}

function assertDisposableCiEnvironment(env = process.env, platform = process.platform) {
  if (platform !== 'linux') {
    throw new Error('Ephemeral CI database acceleration requires Linux');
  }
  if (env?.GITHUB_ACTIONS !== 'true' || env?.RUNNER_ENVIRONMENT !== 'github-hosted') {
    throw new Error('Ephemeral CI database acceleration is restricted to GitHub-hosted CI runners');
  }
  const deployEnv = String(env?.DEPLOY_ENV ?? '').trim().toLowerCase();
  if (!ALLOWED_CI_DEPLOY_ENVS.has(deployEnv)) {
    throw new Error(`Refusing ephemeral database tuning for non-CI DEPLOY_ENV=${deployEnv}`);
  }
}

function assertDisposableCiDatabaseTarget(databaseUrl, dbPort, env = process.env, platform = process.platform) {
  assertDisposableCiEnvironment(env, platform);
  assertDisposableLoopbackTarget(databaseUrl, dbPort, 'Ephemeral CI database tuning');
}

async function configureHostedEphemeralTuning(
  databaseUrl,
  dbPort,
  admin,
  db,
  { env = process.env, platform = process.platform, wait = delay } = {},
) {
  assertDisposableCiDatabaseTarget(databaseUrl, dbPort, env, platform);
  const commands = Object.entries(EPHEMERAL_TUNING).map(([key, value]) => `ALTER SYSTEM SET ${key} = '${value}'`);
  const reloaded = await admin(...commands, 'SELECT pg_reload_conf()');
  if (reloaded.trim() !== 't') {
    throw new Error('Could not reload ephemeral tuning configuration for the disposable CI database');
  }
  const selectFields = Object.keys(EPHEMERAL_TUNING)
    .map(key => `'${key}', current_setting('${key}')`)
    .join(', ');
  const query = `SELECT json_build_object(${selectFields}) AS settings`;
  for (let attempt = 0; attempt < 20; attempt++) {
    const result = await db.query(query);
    const settings = result.rows[0]?.settings;
    if (settings && Object.entries(EPHEMERAL_TUNING).every(([key, value]) => settings[key] === value)) {
      return settings;
    }
    if (attempt < 19) await wait(250);
  }
  throw new Error('Disposable CI database did not report expected ephemeral tuning settings after reload');
}

function assertShmChildPath(shmDir, shmBase = DEFAULT_SHM_BASE) {
  const normalizedBase = path.resolve(shmBase);
  const normalizedDir = path.resolve(shmDir);
  if (!path.isAbsolute(shmDir) || !normalizedDir.startsWith(`${normalizedBase}${path.sep}`)) {
    throw new Error(`RAM-backed tmpfs volume directory must live under ${normalizedBase}`);
  }
  return normalizedDir;
}

function tmpfsVolumeCreateArgs({ volume, project, shmDir, shmBase = DEFAULT_SHM_BASE }) {
  if (!DISPOSABLE_VOLUME_PATTERN.test(volume) || volume !== `supabase_db_${project}`) {
    throw new Error('RAM-backed tmpfs volume requires a disposable CI database volume name');
  }
  const normalizedDir = assertShmChildPath(shmDir, shmBase);
  return [
    'volume', 'create',
    '--driver', 'local',
    '--opt', 'type=none',
    '--opt', 'o=bind',
    '--opt', `device=${normalizedDir}`,
    '--label', `com.supabase.cli.project=${project}`,
    '--label', 'com.masarx.ci.tmpfs=true',
    volume,
  ];
}

async function cleanupHostedTmpfsDir({
  shmDir,
  image,
  checked,
  env = process.env,
  shmBase = DEFAULT_SHM_BASE,
  fsImpl = fs,
  warn = message => console.warn(message),
}) {
  const normalizedDir = assertShmChildPath(shmDir, shmBase);
  try {
    fsImpl.rmSync(normalizedDir, { recursive: true, force: true });
    return { removed: true, method: 'direct' };
  } catch (directError) {
    if (typeof checked === 'function' && imagePattern.test(image || '')) {
      try {
        await checked('docker', [
          'run', '--rm', '--network=none', '--pull=never', '--user=0', '--entrypoint=/bin/sh',
          '--mount', `type=bind,src=${normalizedDir},dst=/shm-cleanup`,
          image, '-ec', 'find /shm-cleanup -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +',
        ], env, 30_000, { quiet: true });
        fsImpl.rmSync(normalizedDir, { recursive: true, force: true });
        return { removed: true, method: 'container' };
      } catch (containerError) {
        warn(`Hosted tmpfs cleanup failed for ${normalizedDir}: ${containerError.message}`);
        return { removed: false, method: 'container', error: containerError.message };
      }
    }
    warn(`Hosted tmpfs cleanup could not remove ${normalizedDir}: ${directError.message}`);
    return { removed: false, method: 'direct', error: directError.message };
  }
}

async function prepareHostedTmpfsVolume({
  checked,
  env = process.env,
  volume,
  project,
  image,
  shmBase = DEFAULT_SHM_BASE,
  minFreeBytes = DEFAULT_TMPFS_MIN_FREE_BYTES,
  platform = process.platform,
  fsImpl = fs,
  warn = message => console.warn(message),
}) {
  if (!isDisposableHostedCi(env, platform)) {
    return { enabled: false, reason: 'non-hosted-linux', cleanup: async () => ({ removed: true, method: 'noop' }) };
  }
  const deployEnv = String(env?.DEPLOY_ENV ?? '').trim().toLowerCase();
  if (!ALLOWED_CI_DEPLOY_ENVS.has(deployEnv)) {
    throw new Error(`Refusing tmpfs database volume for non-CI DEPLOY_ENV=${deployEnv}`);
  }
  if (!DISPOSABLE_VOLUME_PATTERN.test(volume) || volume !== `supabase_db_${project}`) {
    throw new Error('RAM-backed tmpfs volume requires a disposable CI database volume name');
  }
  let stat;
  try {
    stat = fsImpl.statSync(shmBase);
  } catch {
    return { enabled: false, reason: 'shm-unavailable', cleanup: async () => ({ removed: true, method: 'noop' }) };
  }
  if (!stat.isDirectory()) {
    return { enabled: false, reason: 'shm-not-directory', cleanup: async () => ({ removed: true, method: 'noop' }) };
  }
  let freeBytes;
  try {
    const fsStat = fsImpl.statfsSync(shmBase);
    freeBytes = Number(fsStat.bavail) * Number(fsStat.bsize);
  } catch {
    return { enabled: false, reason: 'shm-statfs-unavailable', cleanup: async () => ({ removed: true, method: 'noop' }) };
  }
  if (!Number.isFinite(freeBytes) || freeBytes < minFreeBytes) {
    return { enabled: false, reason: `shm-low-memory:${Math.floor(freeBytes || 0)}`, cleanup: async () => ({ removed: true, method: 'noop' }) };
  }
  const shmDir = fsImpl.mkdtempSync(path.join(shmBase, `masarx-pgdata-${project}-`));
  fsImpl.chmodSync(shmDir, 0o700);
  const args = tmpfsVolumeCreateArgs({ volume, project, shmDir, shmBase });
  try {
    await checked('docker', args, env, 15_000, { quiet: true });
  } catch (error) {
    await cleanupHostedTmpfsDir({ shmDir, image, checked, env, shmBase, fsImpl, warn });
    throw error;
  }
  const cleanup = () => cleanupHostedTmpfsDir({ shmDir, image, checked, env, shmBase, fsImpl, warn });
  return { enabled: true, volume, shmDir, freeBytes, cleanup };
}

module.exports = {
  HOSTED_PORT_MIN,
  HOSTED_PORT_MAX,
  DEFAULT_SHM_BASE,
  DEFAULT_TMPFS_MIN_FREE_BYTES,
  DISPOSABLE_VOLUME_PATTERN,
  EPHEMERAL_TUNING,
  isDisposableHostedCi,
  assertDisposableLoopbackTarget,
  assertDisposableCiEnvironment,
  assertDisposableCiDatabaseTarget,
  configureHostedEphemeralTuning,
  tmpfsVolumeCreateArgs,
  cleanupHostedTmpfsDir,
  prepareHostedTmpfsVolume,
};
