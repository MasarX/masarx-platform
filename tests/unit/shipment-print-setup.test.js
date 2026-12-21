const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { buildSupabaseApiKeys, createEdgeDbJwt } = require('../../scripts/ops/workspace/edge-db-jwt');
const { HOSTED_PORT_MIN } = require('../../scripts/ci-hosted/db-ephemeral.cjs');
const { suite, requested, benchmarkEnvironment, checkedEnvironment, integrationArgs } =
  require('../../scripts/ci-hosted/shipment-print.cjs');
const { resolveRequiredTestToggles } = require('../../scripts/tests/run-integration-cloud');

const selection = ['--runTestsByPath', suite];
const command = ['shipment-print', ...selection];
const hosted = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', RUN_SHIPMENTS_PRINT_BENCHMARK_TEST: 'true' };

test('only the explicit single-suite command opts in', () => {
  expect(requested(command, hosted, 'linux')).toBe(true);
  expect(requested([], {}, 'linux')).toBe(false);
  expect(resolveRequiredTestToggles({ argv: selection, env: {} })).toEqual({});
  for (const argv of [[], selection, command.slice(0, 2), [...command, suite],
    [...command, '--no-runTestsByPath'], ['shipment-print', 'other.test.js', ...selection]]) {
    expect(() => requested(argv, hosted, 'linux')).toThrow();
  }
  for (const value of [undefined, 'false', '1', 'TRUE']) {
    expect(() => requested(command, { ...hosted, RUN_SHIPMENTS_PRINT_BENCHMARK_TEST: value }, 'linux')).toThrow();
  }
});

test.each(['EDGE_DEPLOY_SKIP', 'VERIFY_SKIP_EDGE_DEPLOY', 'EDGE_SKIP_SMOKE', 'EDGE_SMOKE_ALLOW',
  'INTEGRATION_SKIP_FIXTURE_BOOTSTRAP', 'INTEGRATION_SKIP_EDGE_SHARED_SYNC', 'PGTAP_SHARD', 'PGHOSTADDR',
  'DATABASE_URL', 'BENCHMARK_DATABASE_URL_DIRECT', 'SUPABASE_ACCESS_TOKEN'])(
  'rejects %s before setup', key => {
    expect(() => requested(command, { ...hosted, [key]: '1' }, 'linux')).toThrow();
  },
);

describe('disposable shipment print bindings', () => {
  let root;
  let env;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-supabase-'));
    const api = HOSTED_PORT_MIN + 1;
    const db = api + 1;
    const project = 'hosted-' + randomBytes(8).toString('hex');
    fs.mkdirSync(path.join(root, 'supabase'));
    fs.writeFileSync(path.join(root, 'supabase', 'config.toml'), [
      `project_id = "${project}"`, '[api]', 'enabled = true', `port = ${api}`, '[db]', `port = ${db}`,
      '[db.seed]', 'enabled = false', '[edge_runtime]', 'enabled = true', '[storage]', 'enabled = true',
    ].join('\n'));
    const signing = { secret: randomBytes(32).toString('hex'), nowSec: 1 };
    const keys = buildSupabaseApiKeys(signing);
    const url = 'http://127.0.0.1:' + api;
    const database = new URL('postgresql://127.0.0.1:' + db + '/postgres');
    database.username = 'postgres';
    database.password = randomBytes(12).toString('hex');
    env = { ...hosted, WORKSPACE_NAME: project, PRINT_JEST_REPORT: path.join(root, 'integration-jest.json'),
      TEST_FIXTURE_MUTATION_MODE: 'local', ENV_FILE: os.devNull, ENV_FILE_APPEND: '0', ENV_FILE_OVERRIDE: '0',
      DATABASE_URL: database.href, DATABASE_URL_DIRECT: database.href, SUPABASE_URL: url,
      EDGE_SUPABASE_URL: url, EDGE_PUBLIC_SUPABASE_URL: url, EDGE_REQUIRE_DB_JWT: '1',
      SUPABASE_ANON_KEY: keys.anon, SUPABASE_SERVICE_ROLE_KEY: keys.service,
      LABEL_RENDERER_SIGNING_KEY: randomBytes(32).toString('hex'),
      LABEL_RENDERER_DB_JWT: createEdgeDbJwt({ ...signing, role: 'edge_label_renderer_role' }),
      LABEL_RENDERER_GATEWAY_JWT: createEdgeDbJwt({ ...signing, role: 'edge_renderer_gateway_role' }) };
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  test('retains only the allocated endpoints and credentials across every boundary', () => {
    const args = integrationArgs([suite], env.PRINT_JEST_REPORT);
    const stages = { runner: args, fixtures: selection, jest: ['--config', 'config/tooling/jest.config.js', '--runInBand', ...args],
      nested: selection };
    for (const [stage, argv] of Object.entries(stages)) {
      const input = { ...env, PRINT_STAGE: stage, BENCHMARK_DATABASE_URL: 'invalid', PGHOST: 'invalid',
        SUPABASE_ACCESS_TOKEN: 'unused', LABEL_RENDERER_BENCHMARK_AUTH_JWT: 'unused' };
      const clean = checkedEnvironment(input, argv, stage, 'linux');
      expect(clean.DATABASE_URL).toBe(env.DATABASE_URL);
      expect(clean.SUPABASE_URL).toBe(env.SUPABASE_URL);
      for (const key of ['BENCHMARK_DATABASE_URL', 'PGHOST', 'SUPABASE_ACCESS_TOKEN', 'LABEL_RENDERER_BENCHMARK_AUTH_JWT']) {
        expect(clean).not.toHaveProperty(key);
      }
      expect(() => checkedEnvironment({ ...input, PRINT_STAGE: undefined }, argv, stage, 'linux')).toThrow();
      expect(() => checkedEnvironment(input, [...argv, suite], stage, 'linux')).toThrow();
      expect(() => checkedEnvironment({ ...input, SUPABASE_URL: 'https://example.invalid' }, argv, stage, 'linux')).toThrow();
    }
  });

  test('rejects target drift, role substitution and file overrides', () => {
    const wrongPort = new URL(env.DATABASE_URL);
    wrongPort.port = String(HOSTED_PORT_MIN + 3);
    const redirected = env.DATABASE_URL + '?host=example.invalid';
    for (const change of [
      { DEPLOY_ENV: 'dev' }, { RUNNER_ENVIRONMENT: 'self-hosted' }, { WORKSPACE_NAME: 'shared' },
      { DATABASE_URL: wrongPort.href, DATABASE_URL_DIRECT: wrongPort.href },
      { DATABASE_URL: redirected, DATABASE_URL_DIRECT: redirected }, { DATABASE_URL_DIRECT: wrongPort.href },
      { EDGE_SUPABASE_URL: env.SUPABASE_URL + '/other' }, { EDGE_PUBLIC_SUPABASE_URL: 'https://example.invalid' },
      { LABEL_RENDERER_DB_JWT: env.SUPABASE_SERVICE_ROLE_KEY }, { LABEL_RENDERER_GATEWAY_JWT: undefined },
      { TEST_FIXTURE_MUTATION_MODE: 'preview' }, { ENV_FILE_APPEND: '1' }, { ENV_FILE_OVERRIDE: '1' },
    ]) expect(() => benchmarkEnvironment({ ...env, ...change }, 'linux')).toThrow();
  });
});
