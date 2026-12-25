'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { assertDisposableCiEnvironment, assertDisposableCiDatabaseTarget, HOSTED_PORT_MIN,
  DISPOSABLE_VOLUME_PATTERN } = require('./db-ephemeral.cjs');

const suite = 'tests/integration/label/shipments-print-cloud-benchmark.test.js';
const selection = ['--runTestsByPath', suite];

function sameArguments(actual, expected) {
  return actual.length === expected.length && expected.every((arg, index) => actual[index] === arg);
}

function assertSetup(env, platform) {
  assertDisposableCiEnvironment(env, platform);
  if (env.RUN_SHIPMENTS_PRINT_BENCHMARK_TEST !== 'true'
      || !['quick', 'candidate', 'final'].includes(env.SHIPMENTS_PRINT_BENCHMARK_PROFILE || 'quick')) {
    throw new Error('Shipment print requires explicit opt-in and a supported profile');
  }
  for (const key of ['EDGE_DEPLOY_SKIP', 'VERIFY_SKIP_EDGE_DEPLOY', 'EDGE_SKIP_SMOKE', 'EDGE_SMOKE_ALLOW',
    'INTEGRATION_SKIP_FIXTURE_BOOTSTRAP', 'INTEGRATION_SKIP_EDGE_SHARED_SYNC']) {
    if (env[key] && !['0', 'false'].includes(env[key])) throw new Error('Shipment print refuses ' + key);
  }
}

function requested(argv, env, platform = process.platform) {
  if (argv[0] !== 'shipment-print' && !argv.includes(suite) && env.RUN_SHIPMENTS_PRINT_BENCHMARK_TEST !== 'true') return false;
  if (!sameArguments(argv, ['shipment-print', ...selection]) || env.PGTAP_SHARD
      || env.NIGHTLY_DOCKER_NETWORK || env.LOAD_PERFORMANCE_REQUESTED === 'true'
      || env.DATABASE_REPLAY_REQUESTED === 'true') {
    throw new Error('Shipment print requires its own job selecting exactly ' + suite);
  }
  assertSetup(env, platform);
  for (const key of Object.keys(env)) {
    if (env[key] && /^(?:PG(?:HOST|HOSTADDR|SERVICE|SERVICEFILE|PORT|DATABASE|OPTIONS|_CONN_STRING)|(?:SYNCED_|BENCHMARK_)?(?:DB|DATABASE)_URL(?:_DIRECT|_POOLER)?|(?:PREVIEW_|EDGE_)?SUPABASE_(?:URL|PROJECT_ID|ACCESS_TOKEN|DB_PASSWORD)|EDGE_PUBLIC_SUPABASE_URL)$/.test(key)) {
      throw new Error('Shipment print cannot inherit ' + key);
    }
  }
  return true;
}

// Only the stack owner supplies the allocated ports, project and freshly issued credentials.
// Rebuild the child environment instead of inheriting alternate DSNs, proxies or cloud keys.
function benchmarkEnvironment(env, platform = process.platform) {
  assertSetup(env, platform);
  const report = env.PRINT_JEST_REPORT || '';
  const root = path.dirname(report);
  if (!path.isAbsolute(report) || path.basename(report) !== 'integration-jest.json'
      || !/^hosted-supabase-[a-zA-Z0-9]{6}$/.test(path.basename(root))) {
    throw new Error('Missing hosted shipment print workspace');
  }
  // Check the stack owner's generated configuration at every process boundary.
  const config = require('smol-toml').parse(fs.readFileSync(path.join(root, 'supabase', 'config.toml'), 'utf8'));
  const dbPort = config.db?.port;
  const apiPort = config.api?.port;
  // Loaded here because ci-gate reads this file from a checkout that holds only scripts/ci-hosted.
  const { stackEnvironment } = require('../ci/nightly-local.cjs');
  const { getJwtRole } = require('../utils/jwt.js');
  const local = stackEnvironment({ DB_URL: env.DATABASE_URL, API_URL: env.SUPABASE_URL,
    ANON_KEY: env.SUPABASE_ANON_KEY, SERVICE_ROLE_KEY: env.SUPABASE_SERVICE_ROLE_KEY });
  assertDisposableCiDatabaseTarget(local.DATABASE_URL, dbPort, env, platform);
  const db = new URL(local.DATABASE_URL);
  if (config.project_id !== env.WORKSPACE_NAME || config.db?.seed?.enabled !== false
      || config.edge_runtime?.enabled !== true || config.storage?.enabled !== true || config.api?.enabled !== true
      || !DISPOSABLE_VOLUME_PATTERN.test('supabase_db_' + env.WORKSPACE_NAME)
      || !env.WORKSPACE_NAME.startsWith('hosted-') || env.TEST_FIXTURE_MUTATION_MODE !== 'local'
      || db.hostname !== '127.0.0.1' || db.pathname !== '/postgres' || db.hash || !db.password
      || local.DATABASE_URL_DIRECT !== env.DATABASE_URL_DIRECT
      || !Number.isInteger(apiPort) || apiPort <= HOSTED_PORT_MIN || apiPort >= dbPort
      || local.SUPABASE_URL !== 'http://127.0.0.1:' + apiPort
      || env.EDGE_SUPABASE_URL !== local.SUPABASE_URL || env.EDGE_PUBLIC_SUPABASE_URL !== local.SUPABASE_URL
      || env.ENV_FILE !== os.devNull || env.ENV_FILE_APPEND !== '0' || env.ENV_FILE_OVERRIDE !== '0'
      || env.EDGE_REQUIRE_DB_JWT !== '1' || !/^[a-f0-9]{64}$/.test(env.LABEL_RENDERER_SIGNING_KEY)
      || getJwtRole(local.SUPABASE_ANON_KEY) !== 'anon' || getJwtRole(local.SUPABASE_SERVICE_ROLE_KEY) !== 'service_role'
      || getJwtRole(env.LABEL_RENDERER_DB_JWT) !== 'edge_label_renderer_role'
      || getJwtRole(env.LABEL_RENDERER_GATEWAY_JWT) !== 'edge_renderer_gateway_role') {
    throw new Error('Shipment print requires the verified disposable integration stack');
  }
  const keys = ['PATH', 'HOME', 'GITHUB_ACTIONS', 'RUNNER_ENVIRONMENT', 'WORKSPACE_NAME',
    'PRINT_JEST_REPORT', 'RUN_SHIPMENTS_PRINT_BENCHMARK_TEST',
    'EDGE_SUPABASE_URL', 'EDGE_PUBLIC_SUPABASE_URL', 'EDGE_REQUIRE_DB_JWT', 'LABEL_RENDERER_SIGNING_KEY',
    'LABEL_RENDERER_DB_JWT', 'LABEL_RENDERER_GATEWAY_JWT', 'TEST_FIXTURE_MUTATION_MODE',
    'ENV_FILE', 'ENV_FILE_APPEND', 'ENV_FILE_OVERRIDE'];
  return { ...Object.fromEntries(keys.map(key => [key, env[key]])), ...local,
    SHIPMENTS_PRINT_BENCHMARK_PROFILE: env.SHIPMENTS_PRINT_BENCHMARK_PROFILE || 'quick',
    CI: 'true', DEPLOY_ENV: 'ci', DB_SMOKE_SYNC_DB_PASSWORD: '0', INTEGRATION_AUTO_ENABLE_TEST_TOGGLES: '0',
    INTEGRATION_JEST_RUN_IN_BAND: '1', INTEGRATION_JEST_SUITE_PROGRESS: '1', JEST_RETRY_TIMES: '0' };
}

function integrationArgs(selected, raw) {
  return ['--json', '--outputFile=' + raw, '--reporters=' + require.resolve('./jest-file-wall.cjs'),
    '--reporters=default', '--reporters=<rootDir>/config/tooling/jest.qa.reporter.js', '--runTestsByPath', ...selected];
}

function checkedEnvironment(env, argv, stage, platform = process.platform) {
  const expected = ['nested', 'fixtures'].includes(stage) ? selection : integrationArgs([suite], env.PRINT_JEST_REPORT);
  if (stage === 'jest') expected.unshift('--config', 'config/tooling/jest.config.js', '--runInBand');
  if (env.PRINT_STAGE !== stage || !env.PRINT_JEST_REPORT || !sameArguments(argv, expected)) {
    throw new Error('Shipment print requires the hosted runner selecting exactly ' + suite);
  }
  return benchmarkEnvironment(env, platform);
}

module.exports = { suite, requested, benchmarkEnvironment, integrationArgs, checkedEnvironment };
