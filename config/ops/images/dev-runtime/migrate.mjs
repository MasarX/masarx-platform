import { spawn } from 'node:child_process';
import { createHash, createHmac, pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto';
import {
  cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import pg from 'pg';
import { sweepFixtureKeys } from '../../../../scripts/deploy/dev-journey-accounts.cjs';
import screen from '../../../../scripts/deploy/check-pending-migrations.cjs';
import cron from '../../../../scripts/ci-hosted/cron-pause.cjs';
import diagnostics from '../../../../scripts/ci-hosted/diagnostics.cjs';
import approvals from '../../../../config/deploy/destructive-migrations.json' with { type: 'json' };
import baseline from './migration-baseline.json' with { type: 'json' };
import { COMMIT, LOCK, seal, sha256 } from './profile.mjs';

const proofRole = 'masarx_dev_proof';
const serviceRoles = ['supabase_auth_admin', 'supabase_storage_admin', 'authenticator'];
const cfg = 'masarx_dev_slot';
const bundleSource = 'edge-bundle';
const edgeRoot = '/app/edge-releases';
const migrationDir = 'supabase/migrations';
const migrationLogin = 'supabase_admin';
const connection = `postgresql://${migrationLogin}@db:5432/postgres?sslmode=disable`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const firstReceiptRevision = '20261114121000';
const childOutputChars = 64 * 1024;

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

export function target(env) {
  requireThat(env.PGHOST === 'db' && (env.PGPORT ?? '5432') === '5432' && env.PGDATABASE === 'postgres'
    && env.PGUSER === migrationLogin && /^[a-f0-9]{64}$/.test(env.PGPASSWORD ?? '')
    && env.MASARX_DEPLOY_TARGET === 'dev-runtime', 'Isolated DEV database target refused');
  return { host: 'db', port: 5432, user: migrationLogin, database: 'postgres', password: env.PGPASSWORD,
    application_name: 'masarx-migrate', connectionTimeoutMillis: 5000 };
}

export function inventory(dir) {
  const rows = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.name.endsWith('.sql'))
    .map(entry => {
      const file = entry.name;
      const version = /^(\d{10,14})_[\w.-]+\.sql$/.exec(file)?.[1];
      requireThat(version && entry.isFile(), 'Migration inventory refused');
      return { version, file, digest: sha256(readFileSync(join(dir, file))) };
    }).sort((left, right) => left.version < right.version ? -1 : 1);
  requireThat(rows.length > 0 && new Set(rows.map(row => row.version)).size === rows.length,
    'Migration inventory refused');
  return rows;
}

const isPrefix = (expected, ledger) => expected.length <= ledger.length
  && expected.every((row, index) => row.version === ledger[index].version
    && row.file === ledger[index].file && row.digest === ledger[index].digest);

export function migrationPlan({ expected, ledger, history, state, priorRelease, rollback }) {
  requireThat(!state.in_progress && Boolean(state.current_commit) === (ledger.length > 0),
    'Partial or uninitialized migration state refused');
  requireThat(history.length === ledger.length && history.every((version, index) => version === ledger[index].version),
    'Database migration history does not match the sealed ledger');
  if (priorRelease || expected.length < ledger.length) {
    requireThat(isPrefix(expected, ledger) && rollback?.inventory === seal(expected)
      && rollback?.migration_count === expected.length, 'Unapproved forward-only rollback refused');
    return 'rollback';
  }
  requireThat(isPrefix(ledger, expected), 'Unknown or out-of-order migration history refused');
  return ledger.length === 0 ? 'bootstrap' : expected.length === ledger.length ? 'same' : 'advance';
}

export function pendingScreenOutcome({ plan, previous, risks, receiptGuardPending }) {
  requireThat(!risks.length, 'Pending migration screen refused this release');
  return plan === 'advance' && receiptGuardPending && previous >= firstReceiptRevision
    ? 'verify-receipt' : 'allow';
}

export function buckets(raw) {
  const storage = parse(raw).storage?.buckets;
  requireThat(storage && Object.keys(storage).length > 0, 'Missing Storage buckets');
  return Object.entries(storage).map(([name, settings]) => {
    const limit = /^(\d+)MiB$/.exec(settings.file_size_limit)?.[1];
    const mime = settings.allowed_mime_types;
    requireThat(/^[a-z][a-z0-9-]+$/.test(name) && settings.public === false && limit && Number(limit) <= 50
      && Array.isArray(mime) && mime.length && mime.every(type => /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type)),
    'Canonical Storage bucket policy refused');
    return { name, size: Number(limit) * 2 ** 20, mime };
  });
}

function scram(secret) {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(secret, salt, 4096, 32, 'sha256');
  const key = label => createHmac('sha256', salted).update(label).digest();
  const stored = createHash('sha256').update(key('Client Key')).digest('base64');
  return `SCRAM-SHA-256$4096:${salt.toString('base64')}$${stored}:${key('Server Key').toString('base64')}`;
}

async function setPassword(db, role, password) {
  // Role names are fixed and the verifier contains only SCRAM alphabet characters.
  await db.query(`ALTER ROLE ${role} PASSWORD '${scram(password)}'`);
}

async function getOne(db, sql, params = []) {
  const { rows } = await db.query(sql, params);
  requireThat(rows.length === 1, 'Expected exactly one database identity row');
  return rows[0];
}

async function databaseIdentity(db) {
  const identity = await getOne(db, `SELECT current_database() AS db, current_user AS login,
    current_setting('server_version_num') AS version, system_identifier::text AS cluster
    FROM pg_control_system()`);
  requireThat(identity.db === 'postgres' && identity.login === migrationLogin && /^17\d{4}$/.test(identity.version),
    'Database server identity refused');
  return identity;
}

async function requireFresh(db) {
  const { clean } = await getOne(db, `
    SELECT NOT EXISTS (
      SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f')
        AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
          AND d.objid = c.oid AND d.deptype = 'e')
    ) AND to_regnamespace('api') IS NULL AND to_regnamespace('supabase_migrations') IS NULL
      AND NOT EXISTS (SELECT FROM auth.users)
      AND NOT EXISTS (SELECT FROM storage.objects)
      AND to_regclass('realtime.schema_migrations') IS NULL AS clean`);
  requireThat(clean, 'Uninitialized database contains application state');
}

async function verifyUpstream(db) {
  const { ready } = await getOne(db, `
    SELECT to_regclass('auth.users') IS NOT NULL AND to_regclass('storage.objects') IS NOT NULL
       AND to_regclass('storage.buckets') IS NOT NULL AND to_regnamespace('realtime') IS NOT NULL
       AND current_setting('wal_level') = 'logical'
       AND (SELECT count(*) = 4 FROM pg_available_extensions
         WHERE name IN ('pg_cron', 'pg_net', 'postgis', 'pgtap'))
       AND (SELECT count(*) = 3 FROM pg_roles WHERE rolname IN ('supabase_auth_admin',
         'supabase_storage_admin', 'authenticator') AND rolcanlogin AND NOT rolsuper) AS ready`);
  requireThat(ready, 'Pinned Supabase database initialization incomplete');
}

async function transaction(db, apply) {
  await db.query('BEGIN');
  try {
    const result = await apply();
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

async function enroll(db, identity, env) {
  const slot = env.MASARX_SLOT_ID;
  requireThat(UUID.test(slot ?? '') && env.MASARX_PG_SYSTEM_IDENTIFIER === identity.cluster,
    'Independent database enrollment identity required');
  await requireFresh(db);
  const secret = readFileSync(0, 'utf8').trimEnd();
  requireThat(/^[a-f0-9]{64}$/.test(secret) && secret !== env.PGPASSWORD, 'Dedicated proof password required');
  await transaction(db, async () => {
    await db.query(readFileSync('enroll.sql', 'utf8'));
    await db.query(`INSERT INTO ${cfg}.identity (slot_id, system_identifier) VALUES ($1, $2)`, [slot, identity.cluster]);
    await setPassword(db, proofRole, secret);
  });
}

// A failed child reports a bounded tail of its combined output, redacted with the hosted CI rules.
export function childFailure(command, code, output, env = {}) {
  const error = new Error(`${command} failed (${code})`);
  const secrets = [...diagnostics.environmentSecrets(process.env), ...diagnostics.environmentSecrets(env)];
  const tail = diagnostics.redactAddresses(diagnostics.outputTail(output, secrets, 40, 8192)).trim();
  if (tail) error.outputTail = tail;
  return error;
}

export function run(command, args, options, signal, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, signal, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    // One bounded buffer per stream, so a chunk from one stream never splits a value on the other.
    let stdout = '';
    let out = '';
    let err = '';
    const keep = (text, chunk) => (text + chunk).slice(-childOutputChars);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (input !== undefined) stdout += chunk;
      out = keep(out, chunk);
    });
    child.stderr.on('data', chunk => { err = keep(err, chunk); });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve(stdout)
      : reject(childFailure(command, code, `${out}\n${err}`, options.env)));
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

function errorReason(error) {
  return /^[0-9A-Z]{5}$/.test(error?.code ?? '') ? 'database SQLSTATE ' + error.code : String(error?.message ?? error);
}

// A pause this runner made is recorded before ALTER SYSTEM and cleared only after a verified resume,
// so a killed run, a lost connection or a failed resume leaves a marker that the next run restores.
const cronMarker = `${cfg}.cron_pause`;
const cronMarkerSql = () => readFileSync('cron-pause.sql', 'utf8');
const ownMarker = `${cronMarker} WHERE pause_id = $1`;

async function cronMarkerExists(db) {
  const { exists } = await getOne(db, `SELECT to_regclass('${cronMarker}') IS NOT NULL AS exists`);
  return exists;
}

async function withCronPauseLock(db, action) {
  await db.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [cronMarker]);
  try {
    return await action();
  } finally {
    await db.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [cronMarker]);
  }
}

// The statement trigger serializes marker writes with the ownership check and ALTER SYSTEM.
async function restoreCronMarker(db, marker, wait) {
  const current = await cron.readCronLaunch(db);
  const { pause_id: pauseId, prior_auto_setting: prior, restoring } = marker;
  // Older runners could restore the file without recording that they had started.
  const own = current.auto === 'off' || ((restoring || marker.slot_id === null) && current.auto === prior);
  if (own) {
    // Persist intent before the nontransactional file write. Its result can survive a failed reload.
    if (!restoring) await db.query(`UPDATE ${cronMarker} SET restoring = true WHERE pause_id = $1`, [pauseId]);
    await cron.resumeCronLaunches(db, prior, current.auto, wait);
  } else {
    console.error('pg_cron launch control changed after the migrate pause; leaving it as found');
  }
  await db.query(`DELETE FROM ${ownMarker}`, [pauseId]);
  return own ? 'restored' : 'changed';
}

async function resumeRecordedCron(db, pauseId, wait) {
  await withCronPauseLock(db, async () => {
    const { rows: [marker] } = await db.query(
      `SELECT pause_id, slot_id, prior_auto_setting, restoring FROM ${ownMarker}`, [pauseId]);
    if (marker) await restoreCronMarker(db, marker, wait);
    else console.error('The pg_cron pause marker was removed during migrate; leaving launches as found');
  });
}

export async function recoverCronPause(db, identity, wait, markerSql = cronMarkerSql()) {
  const slot = await getOne(db, `SELECT slot_id, system_identifier FROM ${cfg}.identity`);
  requireThat(UUID.test(slot.slot_id) && slot.system_identifier === identity.cluster, 'Enrolled slot identity refused');
  await verifyProof(db);
  if (!await cronMarkerExists(db)) return slot.slot_id;

  let outcome;
  try {
    outcome = await withCronPauseLock(db, async () => {
      const { ready } = await getOne(db, `SELECT EXISTS (
        SELECT FROM pg_trigger WHERE tgrelid = '${cronMarker}'::regclass AND tgname = 'lock_cron_pause_marker'
      ) AS ready`);
      if (!ready) await db.query(markerSql);
      const { rows: [marker] } = await db.query(
        `SELECT pause_id, slot_id, prior_auto_setting, restoring FROM ${cronMarker}`);
      if (!marker) return;
      requireThat(marker.slot_id === null || marker.slot_id === slot.slot_id,
        'pg_cron pause marker belongs to a different slot');
      return restoreCronMarker(db, marker, wait);
    });
  } catch (error) {
    throw new Error(`pg_cron launches stay paused by an interrupted migrate; restore refused: ${errorReason(error)}`);
  }
  if (outcome === 'restored') console.error('Restored pg_cron launches left paused by an interrupted migrate');
  return slot.slot_id;
}

// Scheduled jobs created by earlier migrations must not launch beside later migration DDL.
// A pause set outside this runner (for example by an operator) is left exactly as found.
export async function withCronPaused(db, slotId, commit, work, wait, markerSql = cronMarkerSql()) {
  let pauseId;
  let result;
  try {
    await withCronPauseLock(db, async () => {
      const prior = await cron.readCronLaunch(db);
      if (prior.setting === 'off') {
        console.error('pg_cron launches were already paused outside migrate; leaving them as found');
        return;
      }
      requireThat(prior.setting === 'on' && (prior.auto === null || prior.auto === 'on'),
        'pg_cron launch control has an unapplied or unsupported setting; reload or reset it before migrating');
      if (!await cronMarkerExists(db)) await db.query(markerSql);
      pauseId = randomUUID();
      await db.query(`INSERT INTO ${cronMarker} (pause_id, slot_id, paused_by, prior_auto_setting)
        VALUES ($1, $2, $3, $4)`, [pauseId, slotId, commit, prior.auto]);
      await cron.pauseCronLaunches(db, wait);
    });
    await cron.waitForCronJobsIdle(db, wait);
    result = await work();
  } catch (error) {
    try {
      if (pauseId) await resumeRecordedCron(db, pauseId, wait);
    } catch (resumeError) {
      // Kept beside the apply error, so neither the SQLSTATE nor the child output tail is lost.
      error.cronResumeRefused = `pg_cron launches stay paused until the next migrate restores them (resume refused: ${errorReason(resumeError)})`;
    }
    throw error;
  }
  try {
    if (pauseId) await resumeRecordedCron(db, pauseId, wait);
  } catch (error) {
    throw new Error(`DEV release recorded, but pg_cron launches stay paused until the next migrate restores them: ${errorReason(error)}`);
  }
  return result;
}

// The release is recorded (ledger, release row, in_progress cleared) before launches resume, so a
// resume that fails after a complete apply is its own failure, restored by the next run, and never
// strands the release behind in_progress. An interrupt during the pause and job drain writes nothing.
export async function applyRelease({ db, slotId, commit, plan, signal, apply, record, wait, markerSql }) {
  const work = async () => {
    signal.throwIfAborted();
    await apply();
    await record();
  };
  if (plan === 'same') return work();
  return withCronPaused(db, slotId, commit, work, wait, markerSql);
}

export async function verifyExecutorReceipt(password, signal, execute = run) {
  const input = [
    'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;',
    // The pinned CLI steps down from supabase_admin with SET SESSION ROLE postgres on migration up.
    'SET LOCAL ROLE postgres;',
    '\\i dev-executor-plan-diagnostic.sql',
    'ROLLBACK;',
    '\\echo :executor_plan_ok',
    '',
  ].join('\n');
  const output = await execute('psql', [
    '--no-psqlrc', '--no-password', '--quiet', '--no-align', '--tuples-only', '--set=ON_ERROR_STOP=1',
  ], {
    env: { PATH: process.env.PATH, PGHOST: 'db', PGPORT: '5432', PGDATABASE: 'postgres',
      PGUSER: migrationLogin, PGPASSWORD: password, PGCONNECT_TIMEOUT: '8' },
  }, signal, input);
  requireThat(output.trim() === 't', 'DEV executor receipt preflight refused this release');
}

async function migrateUpstream(db, password, signal) {
  await transaction(db, async () => {
    for (const role of serviceRoles) await setPassword(db, role, password);
    await db.query('CREATE SCHEMA IF NOT EXISTS _realtime AUTHORIZATION supabase_admin');
  });
  const uri = role => `postgresql://${role}:${password}@db:5432/postgres?sslmode=disable`;
  // Upstream config loaders require service settings even in migration-only mode.
  const startupSecret = randomBytes(32).toString('hex');
  const env = { PATH: process.env.PATH, HOME: '/tmp', DATABASE_URL: uri('supabase_storage_admin'),
    STORAGE_BACKEND: 'file', PGRST_JWT_SECRET: startupSecret };
  await run('/usr/local/lib/upstream-auth/auth', ['migrate'], {
    env: { PATH: process.env.PATH, GOTRUE_DB_DRIVER: 'postgres', GOTRUE_DB_NAMESPACE: 'auth',
      GOTRUE_DB_MIGRATIONS_PATH: '/usr/local/lib/upstream-auth/migrations', GOTRUE_DB_DATABASE_URL: uri('supabase_auth_admin'),
      GOTRUE_JWT_SECRET: startupSecret, API_EXTERNAL_URL: 'https://bootstrap.example.invalid',
      GOTRUE_SITE_URL: 'https://bootstrap.example.invalid' },
  }, signal);
  await run(process.execPath, ['dist/scripts/migrate-call.js'], { cwd: '/usr/local/lib/upstream-storage', env }, signal);
  await run('psql', ['--no-psqlrc', '--no-password', '--quiet', '--single-transaction',
    '--set=ON_ERROR_STOP=1', '--file=realtime-bootstrap.sql'], {
    env: { PATH: process.env.PATH, PGHOST: 'db', PGPORT: '5432', PGDATABASE: 'postgres',
      PGUSER: migrationLogin, PGPASSWORD: password },
  }, signal);
}

async function verifyServiceSchemas(db) {
  const { ready } = await getOne(db, `
    SELECT to_regclass('auth.sessions') IS NOT NULL AND to_regclass('storage.buckets') IS NOT NULL
      AND to_regclass('realtime.messages') IS NOT NULL AND to_regprocedure('realtime.topic()') IS NOT NULL AS ready`);
  requireThat(ready, 'Pinned service schema bootstrap incomplete');
}

async function verifyServiceLogins(options) {
  for (const user of serviceRoles) {
    const service = new pg.Client({ ...options, user });
    try {
      await service.connect();
      const { login } = await getOne(service, 'SELECT current_user AS login');
      requireThat(login === user, 'Service role login refused');
    } finally {
      await service.end();
    }
  }
}

async function verifyProof(db) {
  const { safe } = await getOne(db, `SELECT rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb
    OR rolreplication OR rolbypassrls OR rolinherit) AND rolpassword IS NOT NULL
    AND NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.member = pg_authid.oid) AS safe
    FROM pg_authid WHERE rolname = '${proofRole}'`);
  requireThat(safe, 'Proof role has unexpected privileges');
}

async function history(db) {
  const { exists } = await getOne(db, "SELECT to_regclass('supabase_migrations.schema_migrations') IS NOT NULL AS exists");
  if (!exists) return [];
  const { rows } = await db.query('SELECT version FROM supabase_migrations.schema_migrations ORDER BY version COLLATE "C"');
  return rows.map(row => row.version);
}

function verifyBundle(dir, commit, expectedSeal) {
  const release = JSON.parse(readFileSync(join(dir, 'main/release.json'), 'utf8'));
  requireThat(release.commit === commit && release.inventory === expectedSeal
    && sha256(readFileSync(join(dir, 'functions.json'))) === expectedSeal, 'Edge bundle release binding refused');
  const names = new Set();
  const manifest = readFileSync(join(dir, 'SHA256SUMS'), 'utf8').trim().split('\n');
  for (const row of manifest) {
    const match = /^([a-f0-9]{64})  ((?:main\/(?:index\.ts|edge-dispatcher\.mjs|release\.json)|functions\/[a-z0-9-]+\/index\.ts|functions\/package\.json|functions\.json))$/.exec(row);
    requireThat(match && !names.has(match[2]), 'Edge bundle checksum inventory refused');
    requireThat(lstatSync(join(dir, match[2])).isFile()
      && sha256(readFileSync(join(dir, match[2]))) === 'sha256:' + match[1], 'Edge bundle checksum refused');
    names.add(match[2]);
  }
  const entries = JSON.parse(readFileSync(join(dir, 'functions.json'), 'utf8')).functions
    .filter(row => row.enabled === true && (!row.environments || row.environments.includes('dev')));
  const expected = ['functions.json', 'main/release.json', 'main/index.ts', 'main/edge-dispatcher.mjs', 'functions/package.json',
    ...entries.map(row => `functions/${row.name}/index.ts`)];
  requireThat(entries.length > 0 && names.size === expected.length && expected.every(path => names.has(path)),
    'Incomplete Edge bundle');
  return manifest.join('\n');
}

export function installBundle(root, source, commit, expectedSeal) {
  const manifest = verifyBundle(source, commit, expectedSeal);
  const dest = join(root, commit);
  const verifyExisting = () => {
    requireThat(lstatSync(dest).isDirectory() && verifyBundle(dest, commit, expectedSeal) === manifest,
      'Immutable Edge bundle already exists with different bytes');
  };
  if (existsSync(dest)) {
    verifyExisting();
    return;
  }
  const stage = mkdtempSync(join(root, '.stage-'));
  try {
    const payload = join(stage, 'payload');
    cpSync(source, payload, { recursive: true, errorOnExist: true, force: false });
    requireThat(verifyBundle(payload, commit, expectedSeal) === manifest, 'Staged Edge bundle seal refused');
    renameSync(payload, dest);
    verifyExisting();
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function provisionBuckets(db, policy) {
  for (const { name, size, mime } of policy) {
    await db.query(`INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
      VALUES ($1, $1, false, $2, $3) ON CONFLICT (id) DO UPDATE
      SET name = EXCLUDED.name, public = false, file_size_limit = EXCLUDED.file_size_limit,
        allowed_mime_types = EXCLUDED.allowed_mime_types
      WHERE (buckets.name, buckets.public, buckets.file_size_limit, buckets.allowed_mime_types)
        IS DISTINCT FROM (EXCLUDED.name, false, EXCLUDED.file_size_limit, EXCLUDED.allowed_mime_types)`,
    [name, size, mime]);
  }
}

export async function provisionProof(db, slotId, plan, dir = '.') {
  const { organizationId, clientId } = sweepFixtureKeys(slotId);
  requireThat(organizationId && clientId, 'Synthetic proof binding missing');
  if (plan === 'bootstrap') await db.query(readFileSync(join(dir, 'proof-bootstrap.sql'), 'utf8'));
  await db.query(readFileSync(join(dir, 'proof.sql'), 'utf8'));
  await getOne(db, `UPDATE ${cfg}.identity SET proof_organization_id = $2, proof_client_id = $3
    WHERE slot_id = $1 RETURNING slot_id`, [slotId, organizationId, clientId]);
}

async function migrate(db, slotId, options, env, signal) {
  const commit = env.MASARX_RELEASE_SHA;
  const edge = env.EDGE_FUNCTIONS_SHA256;
  requireThat(COMMIT.test(commit ?? ''), 'Release SHA refused');
  verifyBundle(bundleSource, commit, edge);
  const state = await getOne(db, `SELECT current_commit, in_progress FROM ${cfg}.state`);
  const { rows: ledger } = await db.query(`SELECT version, file, digest FROM ${cfg}.migration_ledger ORDER BY ordinal`);
  const expected = inventory(migrationDir);
  if (state.current_commit) {
    const applied = await getOne(db, `SELECT migration_count, inventory FROM ${cfg}.releases WHERE commit_sha = $1`,
      [state.current_commit]);
    requireThat(applied.migration_count === ledger.length && applied.inventory === seal(ledger), 'Ledger seal refused');
  }
  const { rows: [rollback] } = await db.query(`SELECT r.inventory, r.migration_count
    FROM ${cfg}.rollbacks a JOIN ${cfg}.releases r ON r.commit_sha = a.to_commit
    WHERE a.from_commit = $1 AND a.to_commit = $2`, [state.current_commit, commit]);
  const { priorRelease } = await getOne(db, `SELECT EXISTS (
    SELECT FROM ${cfg}.releases WHERE commit_sha = $1 AND commit_sha <> $2
  ) AS "priorRelease"`, [commit, state.current_commit]);
  const plan = migrationPlan({ expected, ledger, history: await history(db), state, priorRelease, rollback });
  if (plan === 'rollback') {
    await verifyServiceLogins(options);
    await verifyServiceSchemas(db);
    installBundle(edgeRoot, bundleSource, commit, edge);
    return;
  }

  const cutoff = baseline.revision;
  requireThat(seal(expected.filter(row => row.version <= cutoff)) === baseline.inventory_sha256,
    'Historical replay inventory changed');
  const previous = ledger.at(-1)?.version ?? cutoff;
  const screenResult = screen.inspectPendingMigrations(migrationDir, previous, approvals);
  const screenOutcome = pendingScreenOutcome({ plan, previous, ...screenResult });
  const policy = buckets(readFileSync('supabase/config.toml', 'utf8'));
  if (plan === 'bootstrap') await requireFresh(db);
  else await verifyServiceLogins(options);
  if (screenOutcome === 'verify-receipt') await verifyExecutorReceipt(options.password, signal);

  signal.throwIfAborted();
  const apply = async () => {
    // The lock remains live while child processes run. A failed or interrupted run
    // leaves a durable marker for operator review before any further apply.
    await db.query(`UPDATE ${cfg}.state SET in_progress = $1`, [commit]);
    if (plan === 'bootstrap') await migrateUpstream(db, options.password, signal);
    await verifyServiceSchemas(db);
    await verifyServiceLogins(options);
    if (plan === 'same') return;
    await run('supabase', ['migration', 'up', '--db-url', connection, '--workdir', '/app', '--yes'], {
      env: { PATH: process.env.PATH, HOME: '/tmp', PGPASSWORD: options.password, SUPABASE_TELEMETRY_DISABLED: 'true' },
    }, signal);
  };
  const record = async () => {
    const applied = await history(db);
    requireThat(applied.length === expected.length && applied.every((version, i) => version === expected[i].version),
      'Post-apply migration order or completeness refused');
    await transaction(db, async () => {
      await provisionBuckets(db, policy);
      await provisionProof(db, slotId, plan);
      if (expected.length > ledger.length) {
        await db.query(`INSERT INTO ${cfg}.migration_ledger (ordinal, version, file, digest)
          SELECT ordinal, data->>'version', data->>'file', data->>'digest'
          FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS rows(data, ordinal)
          WHERE ordinal > $2`, [JSON.stringify(expected), ledger.length]);
      }
      await db.query(`INSERT INTO ${cfg}.releases (commit_sha, migration_count, inventory) VALUES ($1, $2, $3)
        ON CONFLICT (commit_sha) DO NOTHING`, [commit, expected.length, seal(expected)]);
      const receipt = await getOne(db, `SELECT migration_count, inventory FROM ${cfg}.releases WHERE commit_sha = $1`, [commit]);
      requireThat(receipt.migration_count === expected.length && receipt.inventory === seal(expected), 'Release history refused');
      installBundle(edgeRoot, bundleSource, commit, edge);
      await db.query(`UPDATE ${cfg}.state SET current_commit = $1, in_progress = NULL`, [commit]);
    });
  };
  await applyRelease({ db, slotId, commit, plan, signal, apply, record });
}

export async function main(args, env) {
  requireThat(args.length === 0 || (args.length === 1 && args[0] === 'enroll'), 'Invalid migration command');
  const options = target(env);
  const db = new pg.Client(options);
  const guard = new AbortController();
  db.on('error', error => guard.abort(error));
  const interrupt = () => guard.abort();
  process.once('SIGTERM', interrupt);
  process.once('SIGINT', interrupt);
  try {
    await db.connect();
    const identity = await databaseIdentity(db);
    await verifyUpstream(db);
    const { locked } = await getOne(db, 'SELECT pg_try_advisory_lock($1) AS locked', [LOCK]);
    requireThat(locked, 'Another migration owns the database lock');
    if (args[0] === 'enroll') await enroll(db, identity, env);
    else {
      const slotId = await recoverCronPause(db, identity);
      await migrate(db, slotId, options, env, guard.signal);
    }
    guard.signal.throwIfAborted();
    console.log(args[0] === 'enroll' ? 'Synthetic slot enrolled' : 'DEV release verified');
  } finally {
    await db.end();
    process.removeListener('SIGTERM', interrupt);
    process.removeListener('SIGINT', interrupt);
  }
}

if (process.env.MASARX_RUN_MIGRATION_ENTRYPOINT === '1') {
  main(process.argv.slice(2), process.env).catch(error => {
    console.error('DEV migration refused:', errorReason(error));
    if (error.cronResumeRefused) console.error('DEV migration refused:', error.cronResumeRefused);
    if (error.outputTail) console.error('Last child output (redacted):\n' + error.outputTail);
    process.exitCode = 1;
  });
}
