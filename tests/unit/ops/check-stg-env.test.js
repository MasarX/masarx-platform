const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');
const { checkStagingEnv } = require('../../../scripts/deploy/check-stg-env.cjs');

const root = resolve(__dirname, '../../..');
const ref = 'a'.repeat(20);
const consoleV2 = 'https://console-v2.example.test';
const consoleOrigin = 'https://console.example.test';
const portal = 'https://portal.example.test';
const allApps = [consoleV2, consoleOrigin, portal].join(',');
const generated = () => randomBytes(16).toString('hex');
const secretNames = [
  'SUPABASE_ACCESS_TOKEN', 'SUPABASE_DB_PASSWORD', 'SUPABASE_JWT_SECRET', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_CONSOLE_V2_API_TOKEN', 'CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID', 'VERCEL_TOKEN', 'VERCEL_ORG_ID',
  'VERCEL_PROJECT_ID_CONSOLE', 'VERCEL_PROJECT_ID_PORTAL', 'MARKETING_TURNSTILE_SECRET_KEY', 'MARKETING_IP_HASH_SALT',
  'STG_CONSOLE_HEALTH_BYPASS', 'STG_PORTAL_HEALTH_BYPASS',
];
const valid = {
  DEPLOY_TARGET_ENV: 'stg',
  SUPABASE_PROJECT_REF: ref,
  NEXT_PUBLIC_SUPABASE_URL: `https://${ref}.supabase.co`,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: generated(),
  CLOUDFLARE_WORKER_CONSOLE_V2: 'fixture-console-v2',
  CLOUDFLARE_PAGES_PROJECT_LANDING: 'fixture-landing',
  LANDING_TURNSTILE_SITE_KEY: generated(),
  CONSOLE_V2_STG_ORIGIN: consoleV2,
  PORTAL_STG_ORIGIN: portal,
  CORS_ALLOW_ORIGIN: allApps,
  API_GATEWAY_CORS_ALLOW_ORIGINS: allApps,
  LABEL_RENDERER_CORS_ALLOW_ORIGINS: allApps,
  LANDING_CORS_ALLOW_ORIGINS: 'https://landing.example.test',
  PUBLIC_TRACKING_CORS_ALLOW_ORIGINS: 'https://landing.example.test',
  STG_BACKUP_POOLER_HOST: 'aws-0-eu-central-1.pooler.supabase.com',
  STG_BACKUP_PASSPHRASE: randomBytes(32).toString('hex'),
  ...Object.fromEntries(secretNames.map(name => [name, generated()])),
};
const appLists = ['CORS_ALLOW_ORIGIN', 'API_GATEWAY_CORS_ALLOW_ORIGINS', 'LABEL_RENDERER_CORS_ALLOW_ORIGINS'];
const problems = async overrides => (await checkStagingEnv({ ...valid, ...overrides })).problems;

test('accepts complete settings and reports the stable origins it could not check', async () => {
  expect(await checkStagingEnv(valid)).toEqual({ problems: [], unchecked: ['CONSOLE_STG_ORIGIN'] });
  expect(await checkStagingEnv({
    ...valid,
    CONSOLE_STG_ORIGIN: consoleOrigin,
    CONSOLE_V2_ALLOWED_ORIGINS: 'https://console-alt.example.test',
    PORTAL_ALLOWED_ORIGINS: 'https://portal-alt.example.test',
  })).toEqual({ problems: [], unchecked: [] });
});

test.each(Object.keys(valid))('reports %s when it is unset, empty or blank', async name => {
  for (const value of [undefined, '', ' \n']) expect(await problems({ [name]: value })).toContain(`${name}: missing`);
});

test('reports every missing setting in one run', async () => {
  const { problems: found } = await checkStagingEnv({});
  expect(found.sort()).toEqual(Object.keys(valid).map(name => `${name}: missing`).sort());
});

test.each([
  ['DEPLOY_TARGET_ENV', ['dev', 'prod', 'STG', 'stg ']],
  ['SUPABASE_PROJECT_REF', ['a'.repeat(19), 'A'.repeat(20), `${ref}\n`]],
  ['NEXT_PUBLIC_SUPABASE_URL', [`https://${'b'.repeat(20)}.supabase.co`, `http://${ref}.supabase.co`,
    `https://${ref}.supabase.co.example.test`, `https://${ref}.supabase.co/rest`]],
  ['CLOUDFLARE_WORKER_CONSOLE_V2', ['Console', '1console', 'console_v2', 'a'.repeat(64)]],
  ['CLOUDFLARE_PAGES_PROJECT_LANDING', ['Landing', 'landing.example']],
  ['SUPABASE_ACCESS_TOKEN', ['two words', 'trailing\n']],
  ['STG_CONSOLE_HEALTH_BYPASS', ['two words']],
  ['STG_BACKUP_POOLER_HOST', ['db.example.test', 'aws-0-eu-central-1.pooler.supabase.com.example.test',
    'aws-0-eu-central-1.pooler.supabase.com:5432']],
  ['STG_BACKUP_PASSPHRASE', ['a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)]],
  ['CONSOLE_V2_STG_ORIGIN', [`${consoleV2}/`, `${consoleV2}:8443`, 'http://console-v2.example.test', `${consoleV2},${portal}`,
    'https://localhost', '*']],
  ['PORTAL_STG_ORIGIN', [`${portal}/login`, `${portal}:8443`, 'http://portal.example.test', `${portal},${consoleV2}`, '*']],
  ['PORTAL_ALLOWED_ORIGINS', ['http://portal-alt.example.test', `${portal}/auth/callback`, '*']],
  ['CONSOLE_V2_ALLOWED_ORIGINS', ['http://console-alt.example.test', 'https://localhost:3000', '*']],
])('reports a malformed %s', async (name, values) => {
  for (const value of values) expect(await problems({ [name]: value })).toContain(`${name}: malformed`);
});

test.each([...appLists, 'LANDING_CORS_ALLOW_ORIGINS', 'PUBLIC_TRACKING_CORS_ALLOW_ORIGINS'])(
  'refuses wildcards, local addresses and inexact entries in %s', async name => {
    for (const entry of ['*', 'https://*.example.test', 'http://localhost:3000', 'https://localhost', 'https://127.0.0.1',
      'https://[::1]', 'http://portal.example.test', `${portal}/`, '', ` ${portal}`]) {
      expect(await problems({ [name]: `${allApps},${entry}` })).toEqual([`${name}: malformed`]);
    }
  },
);

test.each(appLists)('requires each configured staging origin in %s', async name => {
  const stable = { CONSOLE_STG_ORIGIN: consoleOrigin };
  expect(await problems({ ...stable, [name]: 'https://other.example.test' })).toEqual([
    `${name}: does not include CONSOLE_V2_STG_ORIGIN`,
    `${name}: does not include PORTAL_STG_ORIGIN`,
    `${name}: does not include CONSOLE_STG_ORIGIN`,
  ]);
  expect(await problems({ ...stable, [name]: `${consoleV2},${consoleOrigin}` })).toEqual([`${name}: does not include PORTAL_STG_ORIGIN`]);
});

test('the command exits by result and never prints a value', () => {
  const run = overrides => spawnSync(process.execPath, ['scripts/deploy/check-stg-env.cjs'], {
    cwd: root, encoding: 'utf8', timeout: 7000, windowsHide: true, env: { PATH: process.env.PATH, ...valid, ...overrides },
  });
  const passed = run({});
  expect(passed).toMatchObject({ status: 0, stderr: '' });
  expect(passed.stdout).toMatch(/stg_env_check=pass\n$/);

  const marker = `leak-${generated()}`;
  const broken = Object.fromEntries(Object.keys(valid).map(name => [name, `${marker} ${name}`]));
  const failed = run(broken);
  expect(failed.status).toBe(1);
  expect(failed.stdout).toMatch(/stg_env_check=fail\n$/);
  expect(failed.stderr).toContain('STG_BACKUP_PASSPHRASE: malformed');
  for (const { stdout, stderr } of [passed, failed]) {
    expect(stdout + stderr).not.toContain(marker);
    for (const name of [...secretNames, 'STG_BACKUP_PASSPHRASE']) expect(stdout + stderr).not.toContain(valid[name]);
  }
});

test('covers every setting that the staging workflow guards require', async () => {
  const { jobs } = parse(readFileSync(resolve(root, '.github/workflows/main.yml'), 'utf8'));
  const guards = Object.values(jobs).filter(job => (job.environment?.name ?? job.environment) === 'stg')
    .flatMap(job => job.steps ?? []).filter(step => step.id === 'guard' || step.id === 'turnstile-config')
    .map(step => JSON.stringify(step.env));
  const names = new Set(guards.flatMap(env => [...env.matchAll(/(?:vars|secrets)\.([A-Z0-9_]+)/g)].map(match => match[1])));
  expect(names.size).toBeGreaterThan(10);
  const { problems: found } = await checkStagingEnv({});
  expect(found).toEqual(expect.arrayContaining([...names].map(name => `${name}: missing`)));
});
