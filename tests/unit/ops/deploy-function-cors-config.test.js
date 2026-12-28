const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('yaml');

const root = path.resolve(__dirname, '../../..');
const script = 'scripts/deploy/append-function-cors.mjs';
const variables = {
  API_GATEWAY_CORS_ALLOW_ORIGINS: 'https://console.example.test',
  CONSOLE_WEBHOOK_TESTER_ORIGIN: 'https://console-v2.example.test',
  LABEL_RENDERER_CORS_ALLOW_ORIGINS: 'https://console.example.test,https://portal.example.test',
  LANDING_CORS_ALLOW_ORIGINS: 'https://landing.example.test',
  PORTAL_ORIGIN: 'https://portal.example.test',
  PUBLIC_TRACKING_CORS_ALLOW_ORIGINS: 'https://landing.example.test,https://portal.example.test',
};
const existing = 'EDGE_REQUIRE_DB_JWT=1\n';

function runWriter(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-function-cors-'));
  const file = path.join(dir, 'edge.env');
  try {
    fs.writeFileSync(file, existing);
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ...variables, ...overrides, EDGE_SECRET_FILE: file },
    });
    return { ...result, contents: fs.readFileSync(file, 'utf8') };
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(dir);
  }
}

test('binds each hosted function CORS and callback origin input from GitHub variables and validates before deploying', () => {
  const workflow = yaml.parse(fs.readFileSync(path.join(root, '.github/workflows/main.yml'), 'utf8'));
  const deployJobs = [workflow.jobs.database, workflow.jobs['stg-database']];
  for (const job of deployJobs) {
    const deploy = job.steps.find(step => step.id === 'deploy');
    for (const key of Object.keys(variables).filter(key => !['CONSOLE_WEBHOOK_TESTER_ORIGIN', 'PORTAL_ORIGIN'].includes(key))) {
      expect(deploy.env[key]).toBe('${{ vars.' + key + ' }}');
    }
    expect(deploy.env.CONSOLE_WEBHOOK_TESTER_ORIGIN).toBe(
      "${{ (env.DEPLOY_ENV == 'dev' && vars.CONSOLE_V2_DEV_ORIGIN) || (env.DEPLOY_ENV == 'stg' && vars.CONSOLE_V2_STG_ORIGIN) || (env.DEPLOY_ENV == 'prod' && vars.CONSOLE_V2_PROD_ORIGIN) || '' }}",
    );
    expect(deploy.env.CONSOLE_V2_ALLOWED_ORIGINS).toBe('${{ vars.CONSOLE_V2_ALLOWED_ORIGINS }}');
    expect(deploy.env.CORS_ALLOW_ORIGIN).toBe('${{ vars.CORS_ALLOW_ORIGIN }}');
    expect(deploy.env.PORTAL_ORIGIN).toBe(
      "${{ (env.DEPLOY_ENV == 'dev' && vars.PORTAL_DEV_ORIGIN) || (env.DEPLOY_ENV == 'stg' && vars.PORTAL_STG_ORIGIN) || (env.DEPLOY_ENV == 'prod' && vars.PORTAL_PROD_ORIGIN) || '' }}",
    );
    expect(deploy.env.PORTAL_ALLOWED_ORIGINS).toBe('${{ vars.PORTAL_ALLOWED_ORIGINS }}');
    expect(deploy.run).toContain('export EDGE_SECRET_FILE="$secret_file"');
    expect(deploy.run).toContain('set -euo pipefail');
    const lines = deploy.run.split('\n');
    const validation = lines.indexOf(`node ${script}`);
    expect(validation).toBeGreaterThan(-1);
    expect(validation).toBeLessThan(lines.findIndex(line => line.trimStart().startsWith('"$cli" db push ')));
    expect(validation).toBeLessThan(lines.findIndex(line =>
      line.startsWith('"$cli" secrets set ') && line.endsWith('--env-file "$secret_file"'),
    ));
  }
});

test('appends the primary allowlists to the existing env file and logs counts only', () => {
  const result = runWriter();
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(result.contents).toBe(existing + [
    `API_GATEWAY_CORS_ALLOW_ORIGINS=${variables.API_GATEWAY_CORS_ALLOW_ORIGINS}`,
    `CONSOLE_WEBHOOK_TESTER_ORIGIN=${variables.CONSOLE_WEBHOOK_TESTER_ORIGIN}`,
    `CONSOLE_V2_ORIGIN=${variables.CONSOLE_WEBHOOK_TESTER_ORIGIN}`,
    `LABEL_RENDERER_CORS_ALLOW_ORIGINS=${variables.LABEL_RENDERER_CORS_ALLOW_ORIGINS}`,
    `MARKETING_CORS_ALLOW_ORIGINS=${variables.LANDING_CORS_ALLOW_ORIGINS}`,
    `TENANT_SIGNUP_CORS_ALLOW_ORIGINS=${variables.LANDING_CORS_ALLOW_ORIGINS}`,
    `DRIVER_SIGNUP_CORS_ALLOW_ORIGINS=${variables.LANDING_CORS_ALLOW_ORIGINS}`,
    `PORTAL_ORIGIN=${variables.PORTAL_ORIGIN}`,
    `PUBLIC_TRACKING_CORS_ALLOW_ORIGINS=${variables.PUBLIC_TRACKING_CORS_ALLOW_ORIGINS}`,
    '',
  ].join('\n'));
  expect(result.stdout.trim().split(/\r?\n/)).toEqual(Object.entries(variables).map(
    ([key, value]) => `${key}: ${value.split(',').length} origin(s)`,
  ));
});

test('leaves the webhook origin unset for environments without Console V2', () => {
  const result = runWriter({ DEPLOY_ENV: 'dev', CONSOLE_WEBHOOK_TESTER_ORIGIN: '' });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(result.contents.startsWith(existing)).toBe(true);
  expect(result.contents).not.toMatch(/CONSOLE_(WEBHOOK_TESTER|V2)_ORIGIN/);
  expect(result.contents.split('\n').filter(line => line.includes('=') && !line.split('=')[1])).toEqual([]);
  expect(result.stdout).toContain('CONSOLE_WEBHOOK_TESTER_ORIGIN: 0 origin(s)');
});

test('stops a production deploy that has no Console V2 origin', () => {
  const result = runWriter({ DEPLOY_ENV: 'prod', CONSOLE_WEBHOOK_TESTER_ORIGIN: '' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Set the CONSOLE_WEBHOOK_TESTER_ORIGIN environment variable');
  expect(result.contents).toBe(existing);
});

test.each(['*', 'https://one.example.test,https://two.example.test'])(
  'rejects invalid Console V2 origin configuration %s without appending',
  value => {
    const result = runWriter({ CONSOLE_WEBHOOK_TESTER_ORIGIN: value });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('CONSOLE_WEBHOOK_TESTER_ORIGIN must be');
    expect(result.contents).toBe(existing);
  },
);

test.each([
  ['', 'Set the PUBLIC_TRACKING_CORS_ALLOW_ORIGINS environment variable'],
  ...[
    'http://example.test',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'https://localhost:3000',
    'https://[::1]:3000',
    'https://portal.example.test/path',
    'https://portal.example.test?query',
    'https://user@portal.example.test',
    'https://*.example.test',
    'https://portal.example.test, https://landing.example.test',
    'https://portal.example.test,',
    'https://portal.example.test\nINJECTED=1',
  ].map(value => [value, 'PUBLIC_TRACKING_CORS_ALLOW_ORIGINS must be a comma-separated list']),
])('rejects the invalid configured tracking list %j without appending or printing it', (value, error) => {
  const result = runWriter({ PUBLIC_TRACKING_CORS_ALLOW_ORIGINS: value });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(error);
  if (value) expect(result.stderr).not.toContain(value);
  expect(result.stdout).toBe('');
  expect(result.contents).toBe(existing);
});

test('appends optional UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS when set and rejects invalid values', () => {
  const valid = runWriter({ UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS: 'https://cdn.example.test,https://files.example.test' });
  expect(valid.status).toBe(0);
  expect(valid.contents).toContain('UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS=https://cdn.example.test,https://files.example.test\n');
  expect(valid.stdout).toContain('UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS: 2 origin(s)');

  const invalid = runWriter({ UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS: 'http://cdn.example.test' });
  expect(invalid.status).toBe(1);
  expect(invalid.stderr).toContain('UI_RESOURCE_DOWNLOAD_ALLOWED_ORIGINS must be a comma-separated list');
});

test('appends PORTAL_ORIGIN and optional callback allowlists when set and rejects invalid values', () => {
  const valid = runWriter({
    PORTAL_ORIGIN: 'https://portal.example.test',
    PORTAL_ALLOWED_ORIGINS: 'https://portal-alt.example.test,https://portal-eu.example.test',
    CONSOLE_V2_ALLOWED_ORIGINS: 'https://console-alt.example.test',
  });
  expect(valid.status).toBe(0);
  expect(valid.contents).toContain('PORTAL_ORIGIN=https://portal.example.test\n');
  expect(valid.contents).toContain('PORTAL_ALLOWED_ORIGINS=https://portal-alt.example.test,https://portal-eu.example.test\n');
  expect(valid.contents).toContain('CONSOLE_V2_ALLOWED_ORIGINS=https://console-alt.example.test\n');

  const multiPrimary = runWriter({ PORTAL_ORIGIN: 'https://one.example.test,https://two.example.test' });
  expect(multiPrimary.status).toBe(1);
  expect(multiPrimary.stderr).toContain('PORTAL_ORIGIN must be a single HTTPS origin');
  expect(multiPrimary.contents).toBe(existing);

  for (const [key, value] of [
    ['PORTAL_ALLOWED_ORIGINS', 'http://portal-alt.example.test'],
    ['PORTAL_ALLOWED_ORIGINS', 'https://portal-alt.example.test/auth/callback'],
    ['CONSOLE_V2_ALLOWED_ORIGINS', '*'],
  ]) {
    const invalid = runWriter({ [key]: value });
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain(`${key} must be a comma-separated list`);
    expect(invalid.contents).toBe(existing);
  }
});

test.each([
  ['unset DEPLOY_ENV', { DEPLOY_ENV: '', PORTAL_ORIGIN: '', CORS_ALLOW_ORIGIN: '' }],
  ['dev without portal-dev alias', { DEPLOY_ENV: 'dev', PORTAL_ORIGIN: '', CORS_ALLOW_ORIGIN: 'https://console-dev.example.test' }],
  ['dev with ambiguous portal-dev aliases', { DEPLOY_ENV: 'dev', PORTAL_ORIGIN: '', CORS_ALLOW_ORIGIN: 'https://portal-dev.one.test,https://portal-dev.two.test' }],
  ['stg without PORTAL_STG_ORIGIN', { DEPLOY_ENV: 'stg', PORTAL_ORIGIN: '', CORS_ALLOW_ORIGIN: 'https://portal-dev.example.test' }],
  ['prod without PORTAL_ORIGIN', { DEPLOY_ENV: 'prod', PORTAL_ORIGIN: '', CORS_ALLOW_ORIGIN: 'https://portal-dev.example.test' }],
])('fails closed when PORTAL_ORIGIN is missing for %s', (_label, overrides) => {
  const result = runWriter(overrides);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Set the PORTAL_ORIGIN environment variable');
  expect(result.contents).toBe(existing);
});

test('derives DEV PORTAL_ORIGIN from CORS_ALLOW_ORIGIN when unset, prefers explicit PORTAL_ORIGIN, and refuses malformed explicit values', () => {
  const devAllowlist = 'https://console-dev.example.test,https://portal-dev.example.test,https://masarx-portal.vercel.app';
  const derived = runWriter({
    DEPLOY_ENV: 'dev',
    PORTAL_ORIGIN: '',
    CORS_ALLOW_ORIGIN: devAllowlist,
  });
  expect(derived.status).toBe(0);
  expect(derived.stderr).toBe('');
  expect(derived.contents).toContain('PORTAL_ORIGIN=https://portal-dev.example.test\n');
  expect(derived.stdout).toContain('PORTAL_ORIGIN: 1 origin(s)');

  const explicit = runWriter({
    DEPLOY_ENV: 'dev',
    PORTAL_ORIGIN: 'https://portal-custom.example.test',
    CORS_ALLOW_ORIGIN: devAllowlist,
  });
  expect(explicit.status).toBe(0);
  expect(explicit.contents).toContain('PORTAL_ORIGIN=https://portal-custom.example.test\n');

  const malformedExplicit = runWriter({
    DEPLOY_ENV: 'dev',
    PORTAL_ORIGIN: 'http://portal-dev.example.test',
    CORS_ALLOW_ORIGIN: devAllowlist,
  });
  expect(malformedExplicit.status).toBe(1);
  expect(malformedExplicit.stderr).toContain('PORTAL_ORIGIN must be a comma-separated list');
  expect(malformedExplicit.contents).toBe(existing);
});
