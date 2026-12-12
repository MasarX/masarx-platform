'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { shardOption, suiteRuntimeMs } = require('./jest.cjs');
const { pgtapDeadline } = require('./pgtap.cjs');
const { environmentSecrets, sanitize } = require('./diagnostics.cjs');
const { RESET_CRON_LAUNCHES } = require('./cron-pause.cjs');
const timing = require('./integration-timings.json');
const inventoryRoot = 'tests/integration';
const exceptionFile = 'config/ci/hosted-integration-exceptions.json';
const hostedQaShard = 1;
const hostedQaScripts = {
  'test:edge-smoke': 'scripts/qa/smoke-edge.js',
  'test:edge-smoke:cloud': 'scripts/qa/smoke-edge.js',
  'test:qa:cases': 'scripts/qa/run-qa-cases.js',
  'test:qa:cases:cloud': 'scripts/qa/run-qa-cases.js',
};

function rendererInvocationEnvironment(jwtSecret) {
  const { createEdgeDbJwt } = require('../ops/workspace/edge-db-jwt.js');
  return {
    LABEL_RENDERER_SIGNING_KEY: randomBytes(32).toString('hex'),
    LABEL_RENDERER_GATEWAY_JWT: createEdgeDbJwt({
      secret: jwtSecret, role: 'edge_renderer_gateway_role', ttlSec: 3600,
    }),
  };
}

function integrationEdgeEnvironment(apiPort) {
  const { buildEdgeDbJwtBundle } = require('../ops/workspace/edge-db-jwt.js');
  if (!Number.isInteger(apiPort) || apiPort < 1024 || apiPort > 65535) throw new Error('Invalid local API port');
  const jwtSecret = randomBytes(32).toString('hex');
  const salt = randomBytes(32).toString('hex');
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  const origins = [...new Set([apiPort, 3333, 3001])]
    .flatMap(port => [`http://127.0.0.1:${port}`, `http://localhost:${port}`]).join(',');
  const dbJwts = Object.fromEntries(Object.entries(buildEdgeDbJwtBundle({ secret: jwtSecret, ttlSec: 3600 }))
    .map(([name, value]) => [name.toUpperCase(), value]));
  return { jwtSecret, vars: {
    PUBLIC_EDGE_LOCAL_QA_ENABLED: '1',
    PUBLIC_EDGE_LOCAL_CORS_ALLOW_ORIGINS: origins,
    PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS: origins,
    EDGE_SUPABASE_URL: apiUrl,
    EDGE_PUBLIC_SUPABASE_URL: apiUrl,
    MARKETING_IP_HASH_SALT: salt,
    TENANT_SIGNUP_IP_HASH_SALT: salt,
    DRIVER_SIGNUP_IP_HASH_SALT: salt,
    PUBLIC_TRACKING_IP_HASH_SALT: salt,
    MARKETING_TURNSTILE_SECRET_KEY: require('../../supabase/functions/_shared/turnstile-local-test.mjs').LOCAL_MARKETING_TURNSTILE_TEST_SECRET,
    EDGE_REQUIRE_DB_JWT: '1',
    EDGE_INTERNAL_CALLER_ROLES: 'edge_api_gateway_role,edge_webhook_role,edge_api_caller_role,service_role',
    ...rendererInvocationEnvironment(jwtSecret),
    ...dbJwts,
  } };
}

function integrationFunctionConfig(only) {
  const { loadRegistry, planDeploy } = require('../edge/functions-registry.js');
  // The disposable stack exercises the same public entry points as local development.
  const functions = planDeploy(loadRegistry(), 'dev').noVerifyJwt;
  return functions.filter(({ name }) => !only || name === only).flatMap(({ name }) => {
    if (!/^[a-z0-9_-]+$/.test(name)) throw new Error('Invalid hosted Edge function name');
    return ['[functions.' + name + ']', 'verify_jwt = false'];
  });
}

function integrationShards(inventory, { jobs, seconds, fallbackSeconds, sample } = timing) {
  const weight = file => seconds[file] ?? fallbackSeconds;
  const { late_start_seconds: lateStart = 0, integration_factor: factor = 1 } = sample?.stress ?? {};
  if (!Number.isFinite(lateStart) || lateStart < 0 || !Number.isFinite(factor) || factor < 1) {
    throw new Error('Invalid integration stress timing');
  }
  // The deadline helper needs a positive job timestamp. Only elapsed time matters here.
  const jobStartSeconds = 1;
  const shards = jobs.map(({ baseSeconds, overheadSeconds }, index) => {
    const stageStartMs = (jobStartSeconds + baseSeconds + lateStart) * 1000;
    const remainingSeconds = (pgtapDeadline(stageStartMs, jobStartSeconds) - stageStartMs) / 1000;
    const capacity = remainingSeconds * 0.85 / factor;
    if (!Number.isFinite(baseSeconds) || baseSeconds < 0 || !(capacity > 0)
      || !Number.isFinite(overheadSeconds) || overheadSeconds < 0 || overheadSeconds > capacity) {
      throw new Error(`Invalid integration timing or insufficient headroom for shard ${index + 1}`);
    }
    return { load: overheadSeconds, capacity, files: [] };
  });
  if (!shards.length) throw new Error('Missing integration shard timings');
  const cost = (shard, fileSeconds) => (shard.load + fileSeconds) / shard.capacity;
  for (const file of [...inventory].sort().sort((a, b) => weight(b) - weight(a))) {
    const fileSeconds = weight(file);
    if (!Number.isFinite(fileSeconds) || fileSeconds <= 0) throw new Error('Invalid integration timing for ' + file);
    const shard = shards.reduce((best, row) => cost(row, fileSeconds) < cost(best, fileSeconds) ? row : best);
    if (shard.load + fileSeconds > shard.capacity) {
      throw new Error('Cannot place ' + file + ' with 15% integration shard headroom');
    }
    shard.files.push(file);
    shard.load += fileSeconds;
  }
  return shards.map(shard => shard.files.sort());
}

function integrationInventory() {
  return fs.readdirSync(inventoryRoot, { recursive: true, withFileTypes: true })
    .filter(entry => !entry.isDirectory() && entry.name.endsWith('.test.js'))
    .map(entry => path.join(entry.parentPath, entry.name).split(path.sep).join('/')).sort();
}

function integrationCoverage(shards, inventory, entries, today = new Date().toISOString().slice(0, 10)) {
  if (!Array.isArray(entries)) throw new Error('Integration exceptions must be a list');
  const expected = new Set(inventory);
  const exceptions = new Map();
  const errors = [];
  for (const entry of entries) {
    const knownFailure = entry?.kind === 'known-failure';
    const expiry = typeof entry?.expires === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(entry.expires)
      ? new Date(entry.expires + 'T00:00:00Z') : null;
    if (!expected.has(entry?.file) || exceptions.has(entry.file)
      || ![entry.runner, entry.reason].every(value => typeof value === 'string' && value.trim())
      || (entry.maxSkipped !== undefined && (!Number.isSafeInteger(entry.maxSkipped) || entry.maxSkipped < 0))
      || (entry.kind !== undefined && !knownFailure)
      || (knownFailure ? !expiry || Number.isNaN(+expiry) || expiry.toISOString().slice(0, 10) !== entry.expires
        || entry.expires > '2026-12-08' || entry.maxSkipped !== undefined : entry.expires !== undefined)
      || typeof entry.issue !== 'string' || !/^#[1-9]\d*$/.test(entry.issue)) {
      errors.push(`Invalid or duplicate integration exception: ${entry?.file ?? 'missing file'}`);
    } else if (knownFailure && entry.expires < today) {
      errors.push('Expired integration exception: ' + entry.file + ' (' + entry.issue + ')');
    } else {
      exceptions.set(entry.file, entry);
    }
  }
  const seen = new Set();
  const skipped = [];
  const knownFailures = [];
  let ran = 0;
  for (const shard of shards) {
    if (!Array.isArray(shard.integrationFiles) || !shard.integrationFiles.length) {
      errors.push(`Incomplete integration report for shard ${shard.shard}`);
      continue;
    }
    if (shard.integration !== 'passed') errors.push(`Integration shard ${shard.shard} failed`);
    for (const row of shard.integrationFiles) {
      if (!expected.has(row?.file) || seen.has(row.file)) {
        errors.push(`Unexpected or duplicate integration file: ${row?.file ?? 'missing file'}`);
        continue;
      }
      seen.add(row.file);
      const exception = exceptions.get(row.file);
      if (![row.passed, row.failed, row.skipped].every(value => Number.isSafeInteger(value) && value >= 0)
        || row.passed + row.failed + row.skipped === 0) {
        errors.push('Malformed integration result: ' + row.file);
      } else if (row.failed > 0) {
        ran++;
        if (exception?.kind === 'known-failure' && row.skipped === 0) {
          knownFailures.push(row.file + ' (' + exception.issue + ', expires ' + exception.expires + ')');
        } else {
          errors.push('Unlisted integration failure or skipped assertions: ' + row.file);
        }
      } else if (exception?.kind === 'known-failure') {
        errors.push('Stale integration exception: ' + row.file);
      } else if (row.passed > 0) {
        ran++;
        if (row.skipped === 0 && exception) {
          errors.push(`Stale integration exception: ${row.file}`);
        } else if (row.skipped > 0 && (exception?.maxSkipped === undefined || row.skipped > exception.maxSkipped)) {
          errors.push(`Unexpected skipped assertions: ${row.file} (${row.skipped})`);
        }
      } else if (exception && exception.maxSkipped === undefined) {
        skipped.push(`${row.file} (${exception.issue})`);
      } else {
        errors.push(`Fully skipped without a numbered runner exception: ${row.file}`);
      }
    }
  }
  for (const file of expected) if (!seen.has(file)) errors.push(`Missing integration file: ${file}`);
  return { ok: expected.size > 0 && errors.length === 0, expected: expected.size, seen: seen.size, ran, skipped, knownFailures, errors };
}

async function restoreIntegrationDatabase(admin, wait = delay) {
  const reloaded = await admin('ALTER SYSTEM RESET autovacuum', RESET_CRON_LAUNCHES, 'SELECT pg_reload_conf()');
  if (reloaded.trim() !== 't') throw new Error('Could not reload the integration database configuration');
  for (let attempt = 0; attempt < 20; attempt++) {
    const settings = JSON.parse(await admin(`SELECT json_build_object(
      'autovacuum', current_setting('autovacuum'), 'cron', current_setting('cron.launch_active_jobs'))`));
    if (settings.autovacuum === 'on' && settings.cron === 'on') return settings;
    if (attempt < 19) await wait(250);
  }
  throw new Error('Integration database did not restore autovacuum and pg_cron launches');
}

function integrationShardFiles(shard, inventory = integrationInventory()) {
  const files = integrationShards(inventory);
  if (shard === 'build' && files.at(-1)?.length) return files.at(-1);
  if (!shardOption(shard)) throw new Error('Missing integration shard');
  const [index, count] = shard.split('/').map(Number);
  if (files.length !== count + 1 || !files[index - 1]?.length) throw new Error('Invalid hosted integration shard inventory');
  return files[index - 1];
}

async function seedSmokeWebhook(client, authToken) {
  const { createOrganization, createClient, createSender, createMappingConfig, createWebhookSource,
    withFixtureAdminContext } = require('../../tests/integration/helpers/tenant-utils.js');
  const key = `edge-smoke-${randomUUID()}`;
  await withFixtureAdminContext(client, async db => {
    const organization = await createOrganization(db, 'Synthetic Edge smoke organization', { slug: key });
    const customer = await createClient(db, organization.id, 'Synthetic Edge smoke client', { slug: key });
    const senderId = await createSender(db, customer.id, 'Synthetic Edge smoke sender');
    const mappingConfigId = await createMappingConfig(db, 'webhook_inbound', key);
    await createWebhookSource(db, { organizationId: organization.id, senderId, mappingConfigId,
      providerType: 'provider', sourceIdentifier: key, authToken });
  });
}

async function runHostedQa(env, withDatabase, checked, remaining, log = console.log) {
  const { stackEnvironment } = require('../ci/nightly-local.cjs');
  const local = stackEnvironment({ DB_URL: env.DATABASE_URL, API_URL: env.SUPABASE_URL,
    ANON_KEY: env.SUPABASE_ANON_KEY, SERVICE_ROLE_KEY: env.SUPABASE_SERVICE_ROLE_KEY });
  const { API_CALLER_DB_JWT, LABEL_RENDERER_DB_JWT, LABEL_RENDERER_GATEWAY_JWT, LABEL_RENDERER_SIGNING_KEY } = env;
  const edgeCredentials = { API_CALLER_DB_JWT, LABEL_RENDERER_DB_JWT, LABEL_RENDERER_GATEWAY_JWT, LABEL_RENDERER_SIGNING_KEY };
  if (!Object.values(edgeCredentials).every(value => typeof value === 'string' && /^\S+$/.test(value))) {
    throw new Error('Missing disposable Edge smoke credentials');
  }

  const common = { PATH: env.PATH, HOME: env.HOME, CI: 'true', ENV_FILE: os.devNull,
    ENV_FILE_APPEND: '0', ENV_FILE_OVERRIDE: '0', NPM_CONFIG_USERCONFIG: os.devNull,
    NPM_CONFIG_IGNORE_SCRIPTS: 'true', NPM_CONFIG_UPDATE_NOTIFIER: 'false' };
  const qa = { DATABASE_URL: local.DATABASE_URL, PGSSLMODE: 'disable', QA_CASES_REQUIRED: '1' };
  const smoke = { ...edgeCredentials, SUPABASE_URL: local.SUPABASE_URL, SUPABASE_ANON_KEY: local.SUPABASE_ANON_KEY,
    RUN_LOCAL_EDGE_TESTS: 'true', EDGE_SMOKE_REQUIRED: '1', EDGE_REQUIRE_DB_JWT: '1', EDGE_SMOKE_RETRIES: '1',
    CONSOLE_WEBHOOK_TESTER_ORIGIN: new URL(local.SUPABASE_URL).origin,
    LABEL_DESIGNER_ORIGIN: new URL(local.SUPABASE_URL).origin, WEBHOOK_SMOKE_TOKEN: randomBytes(24).toString('hex') };
  const password = decodeURIComponent(new URL(qa.DATABASE_URL).password);
  for (const secret of new Set([...environmentSecrets(smoke), qa.DATABASE_URL, password].filter(Boolean))) {
    log(`::add-mask::${secret.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`);
  }
  await withDatabase(client => seedSmokeWebhook(client, smoke.WEBHOOK_SMOKE_TOKEN));
  for (const script of Object.keys(hostedQaScripts)) {
    const inputs = script.startsWith('test:edge-smoke') ? smoke : { ...qa, QA_RUN_KEY: script };
    await checked('npm', ['run', script], { ...common, ...inputs }, remaining(), { logPrefix: `[${script}] ` });
  }
}

async function runIntegration(selected, env, checked, remaining, raw) {
  const testEnv = {
    ...env,
    NEXT_PUBLIC_SUPABASE_URL: env.SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: env.SUPABASE_ANON_KEY,
    TEST_FIXTURE_MUTATION_MODE: 'local',
    RUN_EDGE_E2E: 'true',
    RUN_LOCAL_EDGE_TESTS: 'true',
    RUN_API_GATEWAY_HTTP_TESTS: 'true',
    RUN_WEBHOOK_HTTP_TESTS: 'true',
    RUN_LABELS_WEBHOOK_TESTS: 'true',
    RUN_LIVE_3PL_TESTS: 'false',
    RUN_LIVE_COMMS_TESTS: 'false',
    RUN_LIVE_GEOCODING_TESTS: 'false',
    RUN_LIVE_PITCH_TESTS: 'false',
    RUN_LIVE_WEBHOOK_TESTS: 'true',
    RUN_SHIPMENTS_PRINT_BENCHMARK_TEST: 'false',
    API_CALLER_GUARDED_EGRESS_PROOF_LANE: '',
    INTEGRATION_SKIP_EDGE_SHARED_SYNC: '1',
    INTEGRATION_AUTO_ENABLE_TEST_TOGGLES: '0',
    INTEGRATION_SKIP_FIXTURE_BOOTSTRAP: '0',
    INTEGRATION_JEST_TEST_PATH_IGNORE: '',
    INTEGRATION_JEST_RUN_IN_BAND: '1',
    INTEGRATION_JEST_SUITE_PROGRESS: '1',
    JEST_RETRY_TIMES: '0',
  };
  let failure;
  let activeSuite = null;
  const suites = new Set(selected);
  const onLine = line => {
    const match = /^(START|END) integration suite (.+)$/.exec(line);
    if (!match || !suites.has(match[2])) return;
    if (match[1] === 'START') activeSuite = match[2];
    else if (activeSuite === match[2]) activeSuite = null;
  };
  try {
    await checked(process.execPath, ['scripts/tests/run-integration-cloud.js', '--json', '--outputFile=' + raw, '--runTestsByPath', ...selected],
      testEnv, remaining(), { onLine });
  } catch (error) {
    if (error.failure?.timeout || error.failure?.signal) {
      const reason = error.failure.timeout ? 'at its deadline' : `on ${error.failure.signal}`;
      const suite = activeSuite ? `Running suite: ${activeSuite}.` : 'No running suite was recorded.';
      error.message = `Integration stage stopped ${reason} (${error.message}). ${suite}`;
      error.failure.integrationSuite = activeSuite;
      throw error;
    }
    failure = error;
  }
  try {
    const report = JSON.parse(fs.readFileSync(raw, 'utf8'));
    if (report.wasInterrupted !== false || !Array.isArray(report.testResults) || !report.testResults.length) {
      throw new Error('Integration Jest reported no complete results');
    }
    const secrets = environmentSecrets(testEnv);
    const files = report.testResults.map(suite => ({
      file: path.relative(process.cwd(), suite.name).split(path.sep).join('/'),
      passed: suite.assertionResults.filter(test => test.status === 'passed').length,
      failed: Math.max(suite.assertionResults.filter(test => test.status === 'failed').length,
        Number(suite.status === 'failed' || Boolean(suite.failureMessage || suite.testExecError || suite.message))),
      skipped: suite.assertionResults.filter(test => ['pending', 'todo', 'skipped', 'disabled'].includes(test.status)).length,
      durationMs: suiteRuntimeMs(suite),
      cases: suite.assertionResults
        .filter(test => ['passed', 'failed'].includes(test.status) && typeof test.fullName === 'string'
          && Number.isFinite(test.duration) && test.duration >= 0)
        .map(test => ({ name: sanitize(test.fullName, secrets), status: test.status, durationMs: test.duration })),
    }));
    const failed = files.filter(file => file.failed > 0).length;
    // Only a completed Jest report can explain exit 1. Startup and timeout errors still fail the shard.
    if (report.snapshot?.failure || report.snapshot?.unchecked
      || report.numFailedTestSuites !== failed || report.success !== (failed === 0)
      || (failed ? failure?.failure?.exitCode !== 1 || failure.failure.timeout || failure.failure.signal : failure)) {
      throw new Error('Integration Jest exit does not match the reported suites');
    }
    return files;
  } catch (error) {
    throw failure ?? error;
  }
}

module.exports = { rendererInvocationEnvironment, integrationEdgeEnvironment, integrationFunctionConfig, integrationInventory, integrationShards, integrationShardFiles,
  integrationCoverage, exceptionFile, restoreIntegrationDatabase, runIntegration, hostedQaShard, hostedQaScripts, runHostedQa };
