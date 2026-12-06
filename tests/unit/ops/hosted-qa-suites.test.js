jest.mock('../../../supabase/functions/_shared/turnstile-local-test.mjs', () => ({
  LOCAL_MARKETING_TURNSTILE_TEST_SECRET: jest.requireActual('node:crypto').randomBytes(24).toString('hex'),
}));

jest.mock('../../integration/helpers/tenant-utils.js', () => ({
  withFixtureAdminContext: jest.fn((client, fn) => fn(client)),
  createOrganization: jest.fn(async () => ({ id: 'org' })),
  createClient: jest.fn(async () => ({ id: 'client' })),
  createSender: jest.fn(async () => 'sender'),
  createMappingConfig: jest.fn(async () => 'mapping'),
  createWebhookSource: jest.fn(async () => {}),
}));

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { parse } = require('yaml');
const { hostedQaShard, integrationEdgeEnvironment, runHostedQa } = require('../../../scripts/ci-hosted/integration.cjs');
const { coverageErrors, hostedQaCoverage } = require('../../../scripts/ci-hosted/suite-coverage.cjs');
const quarantine = require('../../../config/ci/test-suite-quarantine.json');
const manifest = require('../../../package.json');
const fixtures = require('../../integration/helpers/tenant-utils.js');

const workflow = () => parse(fs.readFileSync('.github/workflows/public-ci.yml', 'utf8'));
const entries = Object.keys(manifest.scripts).filter(name => /^test:(?:edge-smoke|qa:cases)/.test(name));
const fixtureValue = () => randomBytes(24).toString('hex');
const db = new URL('postgresql://127.0.0.1:15422/postgres');
db.username = 'postgres';
db.password = fixtureValue();
const runtime = {
  ...integrationEdgeEnvironment(15421).vars,
  SUPABASE_URL: 'http://127.0.0.1:15421',
  SUPABASE_ANON_KEY: fixtureValue(),
  SUPABASE_SERVICE_ROLE_KEY: fixtureValue(),
  DATABASE_URL: db.href,
};

test('registers all aliases with the gated pgTAP producer and removes their quarantine selectors', () => {
  const ci = workflow();
  expect(ci.permissions).toEqual({ contents: 'read' });
  const covered = hostedQaCoverage(ci, manifest.scripts);
  const discovered = entries.map(name => 'package.json#' + name);
  expect(new Set(covered)).toEqual(new Set(discovered));
  expect(coverageErrors(discovered, new Set(covered), [], '2000-01-01')).toEqual([]);
  expect(quarantine.flatMap(row => row.match).some(glob =>
    discovered.some(entry => path.posix.matchesGlob(entry, glob)))).toBe(false);

  const backend = fs.readFileSync('scripts/ci-hosted/backend.cjs', 'utf8');
  const active = backend.indexOf('await timed(\'integration-database-activate\'');
  const smoke = backend.indexOf("await timed('edge-smoke-and-qa-cases', () => runHostedQa(env, withDatabase, checked, remaining))");
  const restore = backend.indexOf('await timed(\'integration-database-restore\'');
  expect(active).toBeGreaterThan(-1);
  expect(smoke).toBeGreaterThan(active);
  expect(restore).toBeGreaterThan(smoke);
  expect(backend.slice(active, smoke)).toContain("if (Number(shard.split('/')[0]) === hostedQaShard)");

  expect(() => hostedQaCoverage(ci, { ...manifest.scripts, 'test:qa:cases:cloud': 'node other.js' })).toThrow('Incorrect hosted');
  const matrix = ci.jobs['database-pgtap'].strategy.matrix;
  matrix.shard = matrix.shard.filter(index => index !== hostedQaShard);
  expect(() => hostedQaCoverage(ci, manifest.scripts)).toThrow('CI matrix omits');
});

test('runs every command with isolated credentials and masks them before seeding the webhook', async () => {
  const client = {};
  const mask = jest.fn();
  const withDatabase = jest.fn(async action => action(client));
  const checked = jest.fn();
  const remaining = () => 12_000;
  const ambient = fixtureValue();
  await runHostedQa({ ...runtime, EDGE_SMOKE_ALLOW: '1', QA_RUN_ID: ambient, NODE_OPTIONS: ambient,
    DATABASE_URL_POOLER: 'postgresql://external.example.test/postgres', EXTERNAL_API_KEY: ambient },
    withDatabase, checked, remaining, mask);

  expect(withDatabase).toHaveBeenCalledTimes(1);
  const [, source] = fixtures.createWebhookSource.mock.calls.at(-1);
  expect(source).toEqual(expect.objectContaining({ organizationId: 'org', senderId: 'sender', mappingConfigId: 'mapping' }));
  expect(source.authToken).toMatch(/^[0-9a-f]{48}$/);
  const secretValues = [source.authToken, runtime.DATABASE_URL, db.password, runtime.SUPABASE_ANON_KEY,
    runtime.API_CALLER_DB_JWT, runtime.LABEL_RENDERER_DB_JWT, runtime.LABEL_RENDERER_GATEWAY_JWT, runtime.LABEL_RENDERER_SIGNING_KEY];
  for (const value of secretValues) expect(mask).toHaveBeenCalledWith('::add-mask::' + value);
  expect(mask.mock.invocationCallOrder.at(-1)).toBeLessThan(withDatabase.mock.invocationCallOrder[0]);

  expect(checked.mock.calls.map(([, , , timeout]) => timeout)).toEqual(entries.map(remaining));
  expect(new Set(checked.mock.calls.map(([, [, script]]) => script))).toEqual(new Set(entries));
  for (const [command, [verb, script], env, , options] of checked.mock.calls) {
    expect([command, verb]).toEqual(['npm', 'run']);
    expect(options).toEqual({ logPrefix: '[' + script + '] ' });
    expect(env).toMatchObject({ ENV_FILE: os.devNull, ENV_FILE_APPEND: '0', ENV_FILE_OVERRIDE: '0',
      NPM_CONFIG_IGNORE_SCRIPTS: 'true', NPM_CONFIG_USERCONFIG: os.devNull });
    for (const name of ['SUPABASE_SERVICE_ROLE_KEY', 'EDGE_SMOKE_ALLOW', 'QA_RUN_ID', 'NODE_OPTIONS', 'DATABASE_URL_POOLER', 'EXTERNAL_API_KEY']) {
      expect(env).not.toHaveProperty(name);
    }
    if (script.startsWith('test:edge-smoke')) {
      expect(env).toMatchObject({ SUPABASE_URL: runtime.SUPABASE_URL, API_CALLER_DB_JWT: runtime.API_CALLER_DB_JWT,
        WEBHOOK_SMOKE_TOKEN: source.authToken, LABEL_RENDERER_SIGNING_KEY: runtime.LABEL_RENDERER_SIGNING_KEY,
        LABEL_RENDERER_GATEWAY_JWT: runtime.LABEL_RENDERER_GATEWAY_JWT, RUN_LOCAL_EDGE_TESTS: 'true',
        EDGE_SMOKE_REQUIRED: '1', EDGE_REQUIRE_DB_JWT: '1', EDGE_SMOKE_RETRIES: '1' });
      expect(env).not.toHaveProperty('DATABASE_URL');
    } else {
      expect(env).toMatchObject({ DATABASE_URL: runtime.DATABASE_URL, PGSSLMODE: 'disable', QA_CASES_REQUIRED: '1', QA_RUN_KEY: script });
      expect(env).not.toHaveProperty('WEBHOOK_SMOKE_TOKEN');
    }
  }
});

test.each([
  ['external SUPABASE_URL', { SUPABASE_URL: 'https://external.example.test' }],
  ['external DATABASE_URL', { DATABASE_URL: 'postgresql://external.example.test/postgres' }],
  ['external DATABASE_URL host query', { DATABASE_URL: db.href + '?host=external.example.test' }],
  ['empty LABEL_RENDERER_SIGNING_KEY', { LABEL_RENDERER_SIGNING_KEY: '' }],
])('rejects invalid disposable binding (%s) before masking, seeding or running', async (_label, overrides) => {
  const operation = jest.fn();
  await expect(runHostedQa({ ...runtime, ...overrides }, operation, operation, operation, operation)).rejects.toThrow();
  expect(operation).not.toHaveBeenCalled();
});
