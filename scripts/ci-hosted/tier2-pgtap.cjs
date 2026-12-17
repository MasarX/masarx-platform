'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { sanitize, environmentSecrets } = require('./diagnostics.cjs');
const { git } = require('./target-policy.cjs');

const PGTAP_DIR = 'supabase/tests/pgtap';
const PGTAP_PREFIX = `${PGTAP_DIR}/`;
const MIGRATIONS_PREFIX = 'supabase/migrations/';
const SHA_RE = /^[a-f0-9]{40}$/;
const ZERO_SHA = '0'.repeat(40);
const TAP_FILE_RE = /^[a-zA-Z0-9_.-]+\.sql$/i;

// Fast, deterministic global schema, registry, grant, definer and RLS invariants.
// Every file here is verified against supabase/tests/pgtap/ and scripts/ci-hosted/pgtap-timings.json.
const GLOBAL_INVARIANT_FILES = Object.freeze([
  '003_verify_rls_policies.sql',
  '003a_verify_rls_service_only.sql',
  '015b_view_grants_lockdown.sql',
  '045a_definer_execute_allowlist.sql',
  '045b_public_function_execute.sql',
  '090_api_view_dependency_rls_guard.sql',
  '0yz_rls_user_facing_tables.sql',
  '0zc_direct_query_contract_grants.sql',
  '0zz_ui_read_scope_failclosed_v1.sql',
  'zzw42_public_views_security_invoker.sql',
]);

const RUNNER_PATHS = new Set([
  'scripts/ci-hosted/pgtap.cjs',
  'scripts/ci-hosted/tier2-pgtap.cjs',
  'scripts/ci-hosted/db-ephemeral.cjs',
  'scripts/ci-hosted/backend.cjs',
  'scripts/ci-hosted/images.cjs',
  'scripts/ci-hosted/partition-lookback.sql',
  'scripts/tests/run-pgtap-cloud.js',
  'config/ci/hosted-supabase-images.json',
  'supabase/config.toml',
]);

// Only completed conclusions where the guard actually ran qualify as a verified prior base.
const QUALIFYING_RUN_CONCLUSIONS = new Set(['success', 'failure', 'timed_out']);
const ACTIONS_RUNS_PER_PAGE = 10;

const DEFAULT_JOB_TIMEOUT_MINUTES = 10;
const LOG_CAPTURE_MARGIN_MS = 60_000;

function normalizePath(filePath) {
  return String(filePath || '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
}

function readExistingPgtapFiles(root = process.cwd()) {
  const dir = path.join(root, PGTAP_DIR);
  if (!fs.existsSync(dir)) return new Set();
  return new Set(
    fs.readdirSync(dir).filter(name => TAP_FILE_RE.test(name)),
  );
}

function verifiedGlobalInvariants(existingFiles) {
  const missing = GLOBAL_INVARIANT_FILES.filter(file => !existingFiles.has(file));
  if (missing.length) {
    throw new Error(`Missing Tier 2 global invariant pgTAP file(s): ${missing.join(', ')}`);
  }
  return [...GLOBAL_INVARIANT_FILES].sort();
}

function selectTier2Pgtap(entries, { existingFiles = readExistingPgtapFiles(), fallbackReason = '' } = {}) {
  const available = existingFiles instanceof Set ? existingFiles : new Set(existingFiles);
  if (fallbackReason || !Array.isArray(entries)) {
    const files = verifiedGlobalInvariants(available);
    return {
      run: files.length > 0,
      files,
      reason: fallbackReason || 'unavailable-diff-fallback',
      migrationChanged: false,
      runnerChanged: false,
      changedPgtap: [],
    };
  }

  let migrationChanged = false;
  let runnerChanged = false;
  const changedPgtap = new Set();

  for (const [rawStatus, rawFile] of entries) {
    const status = String(rawStatus || '').trim().charAt(0).toUpperCase();
    const filePath = normalizePath(rawFile);
    if (!filePath) continue;

    if (filePath.startsWith(MIGRATIONS_PREFIX)) {
      migrationChanged = true;
    } else if (RUNNER_PATHS.has(filePath)) {
      runnerChanged = true;
    } else if (filePath.startsWith(PGTAP_PREFIX)) {
      if (status === 'D') continue;
      const relative = filePath.slice(PGTAP_PREFIX.length);
      if (relative.includes('/') || !TAP_FILE_RE.test(relative)) continue;
      if (available.has(relative)) changedPgtap.add(relative);
    }
  }

  const selected = new Set(changedPgtap);
  if (migrationChanged || runnerChanged) {
    for (const file of verifiedGlobalInvariants(available)) selected.add(file);
  }

  const files = [...selected].sort();
  const reasons = [];
  if (migrationChanged) reasons.push('migrations');
  if (runnerChanged) reasons.push('pgtap-runner');
  if (changedPgtap.size) reasons.push('pgtap-tests');

  return {
    run: files.length > 0,
    files,
    reason: reasons.length ? reasons.join('+') : 'no-db-changes',
    migrationChanged,
    runnerChanged,
    changedPgtap: [...changedPgtap].sort(),
  };
}

function parseNameStatusZ(raw) {
  const fields = String(raw || '').split('\0').filter(Boolean);
  if (fields.length % 2 !== 0) throw new Error('Malformed git diff --name-status -z output');
  const entries = [];
  for (let i = 0; i < fields.length; i += 2) {
    entries.push([fields[i], fields[i + 1]]);
  }
  return entries;
}

function isCommitPresent(sha, read) {
  try {
    read(['cat-file', '-e', `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

function isAncestor(ancestor, descendant, read) {
  try {
    read(['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

async function fetchLastCompletedMainGuardSha({
  env = process.env,
  fetchImpl = globalThis.fetch,
  workflowFile = 'main-fast-guard.yml',
  headSha = '',
  perPage = ACTIONS_RUNS_PER_PAGE,
} = {}) {
  const inGithubActions = String(env.GITHUB_ACTIONS || '').trim().toLowerCase() === 'true';
  const token = String(env.GITHUB_TOKEN || '').trim();
  const repo = String(env.GITHUB_REPOSITORY || '').trim();
  const currentRunId = String(env.GITHUB_RUN_ID || '').trim();
  if (!token || !/^[\w.-]+\/[\w.-]+$/.test(repo) || typeof fetchImpl !== 'function') {
    if (inGithubActions) {
      return { status: 'error', reason: 'missing-github-context' };
    }
    return { status: 'skipped' };
  }

  const pageSize = Number.isInteger(perPage) && perPage > 0 ? perPage : ACTIONS_RUNS_PER_PAGE;
  const apiBase = String(env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const url = `${apiBase}/repos/${repo}/actions/workflows/${workflowFile}/runs?branch=main&event=push&status=completed&per_page=${pageSize}`;
  let response;
  try {
    response = await fetchImpl(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    const reason = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      ? 'request-timeout'
      : 'network-error';
    return { status: 'error', reason };
  }

  if (!response || !response.ok) {
    return { status: 'error', reason: `http-${response?.status || 'unknown'}` };
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return { status: 'error', reason: 'invalid-json' };
  }

  if (!payload || !Array.isArray(payload.workflow_runs)) {
    return { status: 'error', reason: 'invalid-payload' };
  }

  const runs = payload.workflow_runs;
  if (runs.length === 0) {
    return { status: 'empty' };
  }

  let sawNonQualifying = false;
  for (const item of runs) {
    if (currentRunId && String(item?.id || '') === currentRunId) continue;
    const sha = String(item?.head_sha || '').trim();
    if (sha && sha === headSha) continue;

    const conclusion = typeof item?.conclusion === 'string' ? item.conclusion.trim() : '';
    if (!QUALIFYING_RUN_CONCLUSIONS.has(conclusion)) {
      sawNonQualifying = true;
      continue;
    }

    if (SHA_RE.test(sha) && sha !== ZERO_SHA) {
      return { status: 'found', sha };
    }
    sawNonQualifying = true;
  }

  if (!sawNonQualifying && runs.length < pageSize) {
    return { status: 'empty' };
  }
  return { status: 'exhausted' };
}

function ensureReachableCommit(sha, headSha, read) {
  if (!SHA_RE.test(sha || '') || sha === ZERO_SHA) return false;
  if (isCommitPresent(sha, read)) return isAncestor(sha, headSha, read);
  try {
    if (read(['rev-parse', '--is-shallow-repository']).trim() === 'true') {
      // Bounded deepen covers multi-commit pushes and cancelled-run bursts without unshallowing full history.
      read(['fetch', '--no-tags', '--filter=blob:none', '--deepen=50', 'origin', headSha]);
    }
  } catch {
    return false;
  }
  return isCommitPresent(sha, read) && isAncestor(sha, headSha, read);
}

async function resolvePushSelection({
  before = '',
  head = 'HEAD',
  env = process.env,
  read = git,
  existingFiles = readExistingPgtapFiles(),
  fetchImpl = globalThis.fetch,
  lastCompletedSha,
} = {}) {
  let headSha;
  try {
    headSha = read(['rev-parse', '--verify', `${head}^{commit}`]).trim();
  } catch {
    return {
      ...selectTier2Pgtap(null, { existingFiles, fallbackReason: 'unresolvable-head-sha' }),
      baseSha: null,
      headSha: null,
      baseSource: 'fallback',
    };
  }

  const normalizedBefore = String(before || '').trim();
  const validBefore = SHA_RE.test(normalizedBefore) && normalizedBefore !== ZERO_SHA ? normalizedBefore : '';

  let priorSha = null;
  if (lastCompletedSha !== undefined) {
    priorSha = lastCompletedSha;
  } else {
    const lookup = await fetchLastCompletedMainGuardSha({ env, fetchImpl, headSha });
    if (lookup.status === 'found') {
      priorSha = lookup.sha;
    } else if (lookup.status === 'exhausted') {
      return {
        ...selectTier2Pgtap(null, { existingFiles, fallbackReason: 'cancelled-run-burst-exhausted' }),
        baseSha: null,
        headSha,
        baseSource: 'fallback',
      };
    } else if (lookup.status !== 'empty' && lookup.status !== 'skipped') {
      return {
        ...selectTier2Pgtap(null, { existingFiles, fallbackReason: 'actions-lookup-failed' }),
        baseSha: null,
        headSha,
        baseSource: 'fallback',
      };
    }
  }

  let baseSha = '';
  let baseSource = 'before';

  if (validBefore && ensureReachableCommit(validBefore, headSha, read)) {
    baseSha = validBefore;
  }

  if (priorSha && SHA_RE.test(priorSha) && priorSha !== ZERO_SHA && priorSha !== headSha) {
    if (priorSha === baseSha) {
      baseSource = 'before';
    } else if (ensureReachableCommit(priorSha, headSha, read)) {
      // Only widen across cancelled runs; never narrow a push range.
      if (!baseSha || isAncestor(priorSha, baseSha, read)) {
        baseSha = priorSha;
        baseSource = 'last-completed-run';
      }
    } else {
      return {
        ...selectTier2Pgtap(null, { existingFiles, fallbackReason: 'unreachable-last-completed-sha' }),
        baseSha: null,
        headSha,
        baseSource: 'fallback',
      };
    }
  }

  if (!baseSha) {
    const fallbackReason = validBefore ? 'unreachable-before-sha' : 'missing-or-zero-before-sha';
    return {
      ...selectTier2Pgtap(null, { existingFiles, fallbackReason }),
      baseSha: null,
      headSha,
      baseSource: 'fallback',
    };
  }

  if (baseSha === headSha) {
    return {
      ...selectTier2Pgtap(null, { existingFiles, fallbackReason: 'empty-range-base-equals-head' }),
      baseSha,
      headSha,
      baseSource: 'fallback',
    };
  }

  let rawDiff;
  try {
    rawDiff = read(['diff', '--no-renames', '--name-status', '-z', baseSha, headSha]);
  } catch {
    return {
      ...selectTier2Pgtap(null, { existingFiles, fallbackReason: 'git-diff-failed' }),
      baseSha,
      headSha,
      baseSource: 'fallback',
    };
  }

  const entries = parseNameStatusZ(rawDiff);
  return {
    ...selectTier2Pgtap(entries, { existingFiles }),
    baseSha,
    headSha,
    baseSource,
  };
}

function parseSelectedFiles(raw, existingFiles = readExistingPgtapFiles()) {
  const available = existingFiles instanceof Set ? existingFiles : new Set(existingFiles);
  const tokens = String(raw || '')
    .split(/[\r\n,]+/)
    .map(entry => entry.trim())
    .filter(Boolean);
  if (!tokens.length) throw new Error('PGTAP_ONLY_FILES must list at least one pgTAP file');
  const unique = [];
  const seen = new Set();
  for (const token of tokens) {
    if (!TAP_FILE_RE.test(token)) throw new Error(`Invalid pgTAP filename: ${token}`);
    if (!available.has(token)) throw new Error(`Missing pgTAP file: ${token}`);
    if (!seen.has(token)) {
      seen.add(token);
      unique.push(token);
    }
  }
  return unique.sort();
}

function tier2Deadline(startedAt, jobStartedAt, timeoutMinutes = DEFAULT_JOB_TIMEOUT_MINUTES) {
  const minutes = Number(timeoutMinutes);
  const budgetMs = (Number.isFinite(minutes) && minutes > 1 ? minutes : DEFAULT_JOB_TIMEOUT_MINUTES) * 60_000;
  const localDeadline = startedAt + budgetMs - LOG_CAPTURE_MARGIN_MS;
  const jobStartedAtMs = Number(jobStartedAt) * 1000;
  if (!Number.isSafeInteger(jobStartedAtMs) || jobStartedAtMs <= 0) return localDeadline;
  return Math.min(localDeadline, jobStartedAtMs + budgetMs - LOG_CAPTURE_MARGIN_MS);
}

function writeGithubOutput(selection, outputPath = process.env.GITHUB_OUTPUT) {
  const lines = [
    `run=${selection.run}`,
    `files=${selection.files.join(',')}`,
    `count=${selection.files.length}`,
    `reason=${selection.reason}`,
  ];
  if (outputPath) {
    fs.appendFileSync(outputPath, `${lines.join('\n')}\n`);
  }
  return lines.join('\n');
}

async function runTargetedPgtap(envInput = process.env) {
  const {
    completePins,
    configureHostedDatabase,
    configureHostedEphemeralTuning,
    disableHostedAutovacuum,
    diskFloor,
    hostedStackPorts,
    imageGuard,
    installHostedCli,
    isDisposableHostedCi,
    migrationInventory,
    migrationProgress,
    verifyHostedDatabaseInit,
    writeHostedStackConfig,
  } = require('./backend.cjs');
  const { shardEnvironment, shardResults } = require('./pgtap.cjs');
  const { prepareImages } = require('./images.cjs');
  const { install } = require('./tasks.cjs');
  const { run, stage, writeReport } = require('./process.cjs');
  const { captureDatabaseLog } = require('./stack-diagnostics.cjs');

  const root = process.cwd();
  const selected = parseSelectedFiles(envInput.PGTAP_ONLY_FILES, readExistingPgtapFiles(root));
  const pins = JSON.parse(fs.readFileSync(path.join(root, 'config/ci/hosted-supabase-images.json'), 'utf8'));
  if (!completePins(pins)) throw new Error('PIN_NEEDED: hosted service image digest set incomplete');
  const databasePin = pins.find(pin => pin.role === 'database');

  const local = require('../ops/ci/cloud-pool-db-local.js');
  const { major } = local.readSupabaseConfig();
  const lane = local.loadLaneConfig();
  if (String(major) !== String(lane.psqlClientMajor)) throw new Error('Postgres/psql major mismatch');
  local.assertLoopbackOnly(envInput, 'tier2 targeted pgTAP environment');

  const source = path.join(root, 'supabase/migrations');
  const migrationFiles = fs.readdirSync(source).filter(name => name.endsWith('.sql')).sort();
  const versions = migrationInventory(migrationFiles);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tier2-pgtap-'));
  fs.chmodSync(temp, 0o700);
  const bin = path.join(temp, 'bin');
  fs.mkdirSync(bin);
  const project = `hosted-${crypto.randomBytes(8).toString('hex')}`;
  const databaseContainer = `supabase_db_${project}`;
  const cli = path.join(bin, 'supabase');
  const env = {
    ...envInput,
    ENV_FILE: os.devNull,
    ENV_FILE_OVERRIDE: '0',
    ENV_FILE_APPEND: '0',
    QA_RUN_ID: '',
    NX_DAEMON: 'false',
    PATH: `${bin}${path.delimiter}${envInput.PATH || ''}`,
  };

  fs.mkdirSync('ci-reports', { recursive: true });
  const logFile = 'ci-reports/tier2-pgtap.log';
  const summary = {
    stages: [],
    sha: env.GITHUB_SHA || 'unknown',
    mode: 'tier2-targeted-pgtap',
    selected,
    migrations: 0,
    pgtap: 'NOT_RUN',
    ok: false,
  };
  const checked = (command, args, commandEnv, timeout, options = {}) =>
    run(command, args, { env: commandEnv, timeout, logFile, ...options });
  const timed = (name, action) => stage(summary, name, action);

  let started = false;
  let guard;
  let cliEnv = env;
  let dockerRoot;
  const hostedLinux = isDisposableHostedCi(env);

  try {
    await checked('docker', ['info', '--format', '{{.ServerVersion}}'], env);
    dockerRoot = (await checked('docker', ['info', '--format', '{{.DockerRootDir}}'], env, undefined, { quiet: true })).trim();
    diskFloor(dockerRoot);
    if (env.DOCKER_HOST && !env.DOCKER_HOST.startsWith('unix://')) {
      throw new Error('Digest-pinned startup requires the hosted Unix Docker daemon');
    }

    const [depsResult, imagesResult, cliResult] = await Promise.allSettled([
      timed('npm-install', () =>
        install(
          (command, args) => checked(command, args, env, undefined, { logPrefix: '[npm] ' }),
          env.WORKSPACE_CACHE_HIT === 'true',
        )),
      timed('image-pulls', () =>
        prepareImages(pins, {
          env,
          checked,
          timed: (name, action) => stage(summary, name, action),
          summary,
          dockerRoot,
          logFile,
          checkDisk: () => diskFloor(dockerRoot),
          cacheRoot: env.RUNNER_TEMP || undefined,
        })),
      timed('cli-download', () => installHostedCli(checked, env, temp, bin)),
    ]);
    for (const outcome of [imagesResult, depsResult, cliResult]) {
      if (outcome.status === 'rejected') throw outcome.reason;
    }

    diskFloor(dockerRoot);
    guard = await imageGuard(pins, path.join(temp, 'runtime-image-pins.json'), env, databaseContainer);
    cliEnv = guard.env;
    env.SUPABASE_CLI_BIN = cli;

    summary.stackPorts = await hostedStackPorts();
    const { apiPort, dbPort } = summary.stackPorts;
    writeHostedStackConfig(temp, project, summary.stackPorts, major, [
      'site_url = "http://127.0.0.1:3001"',
    ]);

    started = true;
    await timed('stack-start', () =>
      checked(cli, ['start', '--debug', '--workdir', temp, '-x', lane.exclude.join(',')], cliEnv, 5 * 60_000));
    if (hostedLinux) {
      summary.databasePid1 = await timed('database-init', () =>
        verifyHostedDatabaseInit(checked, env, databaseContainer));
    }

    const status = JSON.parse(await checked(cli, ['status', '--workdir', temp, '-o', 'json'], cliEnv, undefined, {
      quiet: true,
      printQuietFailure: false,
    }));
    if (!status.DB_URL?.trim()) throw new Error('Local stack did not provide DB_URL');
    if (new URL(status.DB_URL).port !== String(dbPort)) throw new Error('Local stack reported an unexpected database port');
    Object.assign(env, {
      DATABASE_URL: status.DB_URL,
      DATABASE_URL_DIRECT: status.DB_URL,
      WORKSPACE_NAME: project,
    });
    local.assertLoopbackOnly(env, 'tier2 local stack');

    const { Client } = require('pg');
    const withDatabase = async action => {
      const db = new Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 15_000, query_timeout: 15_000 });
      await db.connect();
      try { return await action(db); } finally { await db.end(); }
    };
    const stackPsql = (database, user, timeout, args, options) => checked('docker', [
      'exec', databaseContainer, 'sh', '-ec',
      'PGPASSWORD="$POSTGRES_PASSWORD" exec psql "$@"', 'sh',
      '--host=127.0.0.1', `--username=${user}`, `--dbname=${database}`,
      '--no-psqlrc', '--no-password', '--quiet', '--tuples-only', '--no-align', '--set=ON_ERROR_STOP=1',
      ...args,
    ], env, timeout, { quiet: true, ...options });
    const stackAdmin = (...commands) => stackPsql('postgres', 'supabase_admin', 15_000, commands.flatMap(command => ['-c', command]));

    await withDatabase(async db => {
      summary.autovacuum = await timed('autovacuum-off', () =>
        disableHostedAutovacuum(status.DB_URL, dbPort, stackAdmin, db));
      if (hostedLinux) {
        summary.ephemeralTuning = await timed('ephemeral-tuning', () =>
          configureHostedEphemeralTuning(status.DB_URL, dbPort, stackAdmin, db, { env }));
      }
      await timed('cron-pause', () => configureHostedDatabase(stackAdmin, db, false));
    });

    const target = path.join(temp, 'supabase', 'migrations');
    fs.rmdirSync(target);
    fs.symlinkSync(source, target, 'dir');
    diskFloor(dockerRoot);

    const progress = migrationProgress(migrationFiles, summary);
    await timed('migrations', () =>
      checked(cli, ['migration', 'up', '--local', '--workdir', temp], cliEnv, 8 * 60_000, {
        onLine: progress.line,
        idleMs: 3 * 60_000,
        idleMessage: () => `No migration completed for 3 minutes; in progress: ${summary.currentMigration || '(connecting)'}`,
      }));

    const applied = (await stackAdmin('SELECT version FROM supabase_migrations.schema_migrations ORDER BY version'))
      .trim().split(/\s+/).filter(Boolean);
    summary.migrations = applied.length;
    summary.migrationTotal = versions.length;
    if (JSON.stringify(applied) !== JSON.stringify(versions)) {
      throw new Error('Applied migration stamps do not match the complete source inventory');
    }

    summary.cron = JSON.parse(await stackAdmin(`SELECT json_build_object(
      'launch', current_setting('cron.launch_active_jobs'), 'logRun', current_setting('cron.log_run'),
      'runs', (SELECT count(*) FROM cron.job_run_details WHERE database = current_database()))`));
    if (summary.cron.launch !== 'off' || summary.cron.logRun !== 'on' || summary.cron.runs !== 0) {
      throw new Error('pg_cron launch isolation failed during migration replay');
    }

    await timed('partition-lookback', () =>
      withDatabase(db => db.query(fs.readFileSync(path.join(__dirname, 'partition-lookback.sql'), 'utf8'))));

    if (selected.includes('0zz_label_renderer_url_policy_v1.sql')) {
      await stackAdmin(`DO $fixture$
        BEGIN
          EXECUTE format('ALTER DATABASE %I SET app.local_label_renderer_url = %L', current_database(),
            concat('http', '://', concat_ws('.', 127, 0, 0, 1), ':${apiPort}/functions/v1/label-renderer'));
        END
      $fixture$`);
    }

    local.writePsqlWrapper(bin, databasePin.runtimeId);
    const testEnv = shardEnvironment(env, local.loadBackendLocalPgtapEnv(), project, dbPort, selected);
    delete testEnv.PGTAP_SHARD;
    diskFloor(dockerRoot);

    summary.pgtap = 'running';
    await timed('targeted-pgtap', () => {
      const deadline = tier2Deadline(Date.now(), env.JOB_STARTED_AT, env.TIER2_PGTAP_JOB_TIMEOUT_MINUTES);
      const remainingMs = deadline - Date.now();
      if (remainingMs < 1) throw new Error('Tier 2 targeted pgTAP exceeded its execution deadline');
      return checked(process.execPath, ['scripts/ci-hosted/pgtap.cjs'], testEnv, remainingMs);
    });

    const rows = JSON.parse(fs.readFileSync('ci-reports/pgtap-files.json', 'utf8'));
    if (JSON.stringify(rows.map(row => row.file)) !== JSON.stringify(selected) || rows.some(row => row.status !== 'passed')) {
      throw new Error('Incomplete or failed Tier 2 targeted pgTAP results');
    }
    summary.pgtap = 'passed';
    summary.ok = true;
    Object.assign(summary, shardResults(selected, rows));
    console.log(`PASS: Tier 2 targeted pgTAP executed ${rows.length}/${selected.length} file(s): ${selected.join(', ')}`);
  } catch (error) {
    summary.ok = false;
    if (summary.pgtap === 'running') summary.pgtap = 'failed';
    summary.failure = sanitize(error.message, environmentSecrets(env));
    throw error;
  } finally {
    if (started && !summary.ok) {
      await captureDatabaseLog({ project, env, logFile: 'ci-reports/postgres-server.log' });
    }
    if (started && hostedLinux) {
      console.log('Stack stop delegated to GitHub-hosted VM teardown');
    } else if (started) {
      try { await timed('stack-stop', () => checked(cli, ['stop', '--workdir', temp, '--no-backup'], cliEnv, 120_000)); }
      catch (stopError) { console.error(sanitize(stopError.message, environmentSecrets(env))); }
    }
    if (guard) {
      guard.child.kill('SIGTERM');
      await new Promise(resolve => {
        const timer = setTimeout(() => { guard.child.kill('SIGKILL'); resolve(); }, 3000);
        guard.child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    fs.rmSync(temp, { recursive: true, force: true });
    writeReport('ci-reports/tier2-pgtap.json', summary);
  }
}

async function main() {
  const command = process.argv[2];
  if (command === 'select') {
    const before = process.argv[3] ?? process.env.BEFORE ?? '';
    const selection = await resolvePushSelection({ before, env: process.env });
    writeGithubOutput(selection);
    if (selection.run) {
      console.log(
        `Tier 2 targeted pgTAP: run=true (${selection.files.length} file(s), reason=${selection.reason}, base=${selection.baseSource}): ${selection.files.join(', ')}`,
      );
    } else {
      console.log(`Tier 2 targeted pgTAP: run=false (reason=${selection.reason}, base=${selection.baseSource}); skipping DB setup.`);
    }
    return;
  }
  if (command === 'run') {
    await runTargetedPgtap(process.env);
    return;
  }
  throw new Error('Usage: node scripts/ci-hosted/tier2-pgtap.cjs <select [before-sha] | run>');
}

if (require.main === module) {
  main().catch(error => {
    console.error(sanitize(error.message));
    process.exitCode = 1;
  });
}

module.exports = {
  GLOBAL_INVARIANT_FILES,
  PGTAP_DIR,
  PGTAP_PREFIX,
  MIGRATIONS_PREFIX,
  RUNNER_PATHS,
  QUALIFYING_RUN_CONCLUSIONS,
  ACTIONS_RUNS_PER_PAGE,
  selectTier2Pgtap,
  parseNameStatusZ,
  ensureReachableCommit,
  resolvePushSelection,
  fetchLastCompletedMainGuardSha,
  parseSelectedFiles,
  tier2Deadline,
  writeGithubOutput,
  readExistingPgtapFiles,
  runTargetedPgtap,
};
