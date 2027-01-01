const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  hostedUrlProblem, isHostedRelease, validatePublicBuildConfig, validatePublicKey, verifyPrebuilt,
} = require('../../../scripts/ops/vercel/validate-build');

const jwt = role => [
  Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
  Buffer.from(JSON.stringify({ role })).toString('base64url'),
  'synthetic-signature',
].join('.');

test('accepts only public Supabase key types without exposing rejected values', () => {
  expect(() => validatePublicKey(jwt('anon'))).not.toThrow();
  expect(() => validatePublicKey('sb_publishable_synthetic')).not.toThrow();
  for (const key of ['', 'sb_publishable_', 'sb_secret_synthetic', jwt('service_role'), jwt('authenticated'), 'invalid.jwt.value']) {
    expect(() => validatePublicKey(key)).toThrow(/^NEXT_PUBLIC_SUPABASE_ANON_KEY must be an anon JWT or sb_publishable_ key$/);
  }
});

const projectRef = 'a'.repeat(20);
const managedUrl = ref => ['https:', '', [ref, 'supabase', 'co'].join('.')].join('/');
const refJwt = (role, ref) => [{ alg: 'HS256' }, { role, ref }]
  .map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).concat('synthetic-signature').join('.');
const hostedEnv = {
  DEPLOY_ENV: 'prod', NEXT_PUBLIC_SUPABASE_URL: managedUrl(projectRef), NEXT_PUBLIC_SUPABASE_ANON_KEY: refJwt('anon', projectRef),
};

test('treats only staging and production builds as hosted releases', () => {
  for (const env of [
    { DEPLOY_ENV: 'stg' }, { DEPLOY_ENV: 'prod' }, { VERCEL_ENV: 'production' },
    { FIELDOPS_BUILD_PROFILE: 'stg' }, { FIELDOPS_BUILD_PROFILE: 'production' },
  ]) expect(isHostedRelease(env)).toBe(true);
  for (const env of [{}, { DEPLOY_ENV: 'dev' }, { DEPLOY_ENV: 'ci' }, { VERCEL_ENV: 'preview' }, { FIELDOPS_BUILD_PROFILE: 'development' }]) {
    expect(isHostedRelease(env)).toBe(false);
  }
});

test.each([
  ['', 'is required'], ['not a url', 'absolute HTTPS URL'], ['http://api.masarx.com', 'absolute HTTPS URL'],
  ['https://user:pass@api.masarx.com', 'without credentials'], ['https://localhost:54321', 'local or placeholder'],
  ['https://127.0.0.1', 'local or placeholder'], ['https://[::1]', 'local or placeholder'], ['https://kong', 'local or placeholder'],
  ['https://db.internal', 'local or placeholder'], ['https://api.example.invalid', 'local or placeholder'],
  ['https://example.com.', 'local or placeholder'], [managedUrl('example'), 'local or placeholder'],
])('refuses %s as a hosted address', (value, reason) => {
  expect(hostedUrlProblem(value)).toContain(reason);
});

test('accepts complete hosted settings and synthetic settings outside releases', () => {
  expect(() => validatePublicBuildConfig(hostedEnv)).not.toThrow();
  expect(() => validatePublicBuildConfig({ ...hostedEnv, NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_synthetic' })).not.toThrow();
  expect(() => validatePublicBuildConfig({
    DEPLOY_ENV: 'dev', NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'c1'.repeat(32),
  })).not.toThrow();
  expect(() => validatePublicBuildConfig({})).not.toThrow();
});

test.each([
  ['a missing URL', { NEXT_PUBLIC_SUPABASE_URL: '' }, 'NEXT_PUBLIC_SUPABASE_URL is required'],
  ['a missing key', { NEXT_PUBLIC_SUPABASE_ANON_KEY: ' ' }, 'NEXT_PUBLIC_SUPABASE_ANON_KEY is required'],
  ['a loopback URL', { NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321' }, 'NEXT_PUBLIC_SUPABASE_URL must be an absolute HTTPS URL'],
  ['a placeholder key', { NEXT_PUBLIC_SUPABASE_ANON_KEY: 'dummy-anon-key' }, 'must be an anon JWT'],
  ['a key from another project', { NEXT_PUBLIC_SUPABASE_ANON_KEY: refJwt('anon', 'b'.repeat(20)) }, 'belongs to a different project'],
  ['another target project', { SUPABASE_PROJECT_REF: 'b'.repeat(20) }, 'does not match SUPABASE_PROJECT_REF'],
  ['a local optional URL', { EXTRA_URL: 'https://localhost' }, 'EXTRA_URL must not use a local'],
])('refuses a hosted build with %s without printing values', (_label, change, reason) => {
  const env = { ...hostedEnv, ...change };
  let message;
  try { validatePublicBuildConfig(env, { optionalUrls: ['EXTRA_URL'] }); } catch (error) { ({ message } = error); }
  expect(message).toContain(reason);
  for (const value of Object.values(env).filter(value => value.trim().length > 5)) expect(message).not.toContain(value);
});

test.each(['sb_secret_synthetic', refJwt('service_role', projectRef)])('never lets a privileged key into a public build (%#)', key => {
  for (const DEPLOY_ENV of ['prod', 'dev', undefined]) {
    expect(() => validatePublicBuildConfig({ ...hostedEnv, DEPLOY_ENV, NEXT_PUBLIC_SUPABASE_ANON_KEY: key }))
      .toThrow('NEXT_PUBLIC_SUPABASE_ANON_KEY must not hold a secret or privileged key');
  }
});

test.each(['console', 'portal'])('%s stops a production build that points at a local backend', app => {
  const run = phase => spawnSync(process.execPath, ['-e', `
    require('./scripts/frontend/prepare-map-worker').prepareMapWorker = () => {};
    require('./apps/${app}/next.config.js')('${phase}', {}).catch(error => { console.error(error.message); process.exit(7); });
  `], {
    cwd: path.resolve(__dirname, '../../..'), encoding: 'utf8',
    env: { ...process.env, ...hostedEnv, NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321' },
  });
  const build = run('phase-production-build');
  expect(build.stderr).toContain('NEXT_PUBLIC_SUPABASE_URL must be an absolute HTTPS URL');
  expect(build.status).toBe(7);
  const server = run('phase-production-server');
  expect(server.status).toBe(7);
  expect(server.stderr).toContain('NEXT_PUBLIC_SUPABASE_URL must be an absolute HTTPS URL');
}, 30_000);

test('Console V2 refuses builds that would ship demo data or no backend', () => {
  const live = {
    VITE_USE_SEED: 'false', VITE_SUPABASE_URL: managedUrl(projectRef), VITE_SUPABASE_ANON_KEY: 'sb_publishable_synthetic',
  };
  const cases = [
    [{ DEPLOY_ENV: 'prod', ...live }, 'ok'],
    [{ DEPLOY_ENV: 'prod', ...live, VITE_USE_SEED: '' }, 'must build with VITE_USE_SEED=false'],
    [{ DEPLOY_ENV: 'prod', ...live, VITE_AUTH_REDIRECT_URL: 'http://localhost:5175' }, 'VITE_AUTH_REDIRECT_URL must be'],
    [{ ...live, VITE_SUPABASE_URL: '' }, 'VITE_SUPABASE_URL is required'],
    [{ ...live, VITE_SUPABASE_ANON_KEY: '' }, 'VITE_SUPABASE_ANON_KEY is required'],
    [{ ...live, VITE_SUPABASE_URL: 'http://127.0.0.1:54321', VITE_SUPABASE_ANON_KEY: 'c1'.repeat(32) }, 'ok'],
    [{ VITE_USE_SEED: 'true' }, 'ok'],
    [{ VITE_USE_SEED: 'true', VITE_SUPABASE_ANON_KEY: 'sb_secret_synthetic' }, 'must not hold a secret'],
    [{ VITE_SUPABASE_ANON_KEY: jwt('service_role') }, 'must not hold a secret'],
  ];
  expectConsoleV2Builds(cases);
}, 60_000);

test('Console V2 staging and production builds ignore local env files', () => {
  const file = [
    'VITE_USE_SEED=false', `VITE_SUPABASE_URL=${managedUrl(projectRef)}`, 'VITE_SUPABASE_ANON_KEY=sb_publishable_local',
  ].join('\n');
  const exported = {
    VITE_USE_SEED: 'false', VITE_SUPABASE_URL: managedUrl(projectRef), VITE_SUPABASE_ANON_KEY: 'sb_publishable_synthetic',
  };
  expectConsoleV2Builds([
    [{}, 'ok'],
    [{ DEPLOY_ENV: 'stg', VITE_USE_SEED: 'false' }, 'VITE_SUPABASE_ANON_KEY is required'],
    [{ DEPLOY_ENV: 'prod', VITE_USE_SEED: 'false' }, 'VITE_SUPABASE_URL is required'],
    // Vite loads the files again for import.meta.env unless envDir is false.
    [{ DEPLOY_ENV: 'prod', ...exported }, 'ok envDir=false'],
  ], { '.env': file, '.env.local': file, '.env.production.local': file });
}, 60_000);

// Loads a copy of the real config, so that env files can sit next to it without touching the checkout.
function expectConsoleV2Builds(cases, envFiles = {}) {
  const repo = path.resolve(__dirname, '../../..');
  const source = path.join(repo, 'apps/console-v2');
  const app = path.join(root, 'apps/console-v2');
  for (const name of ['node_modules', 'packages', 'scripts']) fs.symlinkSync(path.join(repo, name), path.join(root, name), 'junction');
  fs.mkdirSync(path.join(app, 'node_modules'), { recursive: true });
  const rumHelper = 'apps/shared/rum-build.cjs';
  fs.mkdirSync(path.join(root, 'apps/shared'));
  fs.copyFileSync(path.join(repo, rumHelper), path.join(root, rumHelper));
  write('apps/console-v2/src/routes/__root.tsx');
  write('apps/console-v2/src/routes/index.tsx');
  write('apps/console-v2/src/routes/shipments/$shipmentId.tsx');
  for (const name of fs.readdirSync(source).filter(name => name === 'package.json' || name.endsWith('.ts'))) {
    fs.copyFileSync(path.join(source, name), path.join(app, name));
  }
  for (const [name, content] of Object.entries(envFiles)) fs.writeFileSync(path.join(app, name), content);
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith('VITE_') || ['DEPLOY_ENV', 'VERCEL_ENV', 'FIELDOPS_BUILD_PROFILE'].includes(name)) delete env[name];
  }
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createRequire } from 'node:module';
    import { pathToFileURL } from 'node:url';
    const vite = await import(pathToFileURL(createRequire(${JSON.stringify(path.join(source, 'package.json'))}).resolve('vite')));
    const base = { ...process.env };
    const results = [];
    for (const change of ${JSON.stringify(cases.map(([change]) => change))}) {
      process.env = { ...base, ...change };
      try {
        const { config } = await vite.loadConfigFromFile({ command: 'build', mode: 'production' }, ${JSON.stringify(path.join(app, 'vite.config.ts'))}, undefined, 'silent');
        results.push({
          status: 'ok envDir=' + config.envDir,
          routes: JSON.parse(config.define['import.meta.env.VITE_RUM_ROUTES']),
        });
      } catch (error) { results.push({ status: error.message }); }
    }
    console.log('RESULT' + JSON.stringify(results));
  `], { cwd: app, encoding: 'utf8', env });
  expect(result.status).toBe(0);
  const results = JSON.parse(result.stdout.match(/RESULT(.*)/)?.[1] ?? '[]');
  expect(results).toHaveLength(cases.length);
  cases.forEach(([, expected], index) => {
    expect(results[index].status).toContain(expected);
    if (expected.startsWith('ok')) expect(results[index].routes).toBe('/\n/shipments/[id]');
  });
}

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'prebuilt-validation-')); });
afterEach(() => {
  expect(path.resolve(root).startsWith(path.join(os.tmpdir(), 'prebuilt-validation-'))).toBe(true);
  fs.rmSync(root, { recursive: true, force: true });
});
function write(file, content = '') {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}
function config(filePathMap) {
  write('.vercel/output/functions/api/sample.func/.vc-config.json', JSON.stringify({ filePathMap }));
}

test('resolves map values against the deployment root, including hoisted dependencies', () => {
  write('node_modules/synthetic/helper.js');
  config({ 'different/destination.js': 'node_modules/synthetic/helper.js' });
  expect(verifyPrebuilt(root)).toEqual({ functions: 1, files: 1 });
});

test('checks every function and bounds missing-file diagnostics to five paths', () => {
  write('present.js');
  config({ present: 'present.js' });
  const missing = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`dest-${i}`, `missing-${i}.js`]));
  write('.vercel/output/functions/other.func/.vc-config.json', JSON.stringify({ filePathMap: missing }));
  expect(() => verifyPrebuilt(root)).toThrow('Missing prebuilt files (first 5):\nmissing-0.js\nmissing-1.js\nmissing-2.js\nmissing-3.js\nmissing-4.js');
  try { verifyPrebuilt(root); } catch (error) { expect(error.message).not.toContain('missing-5.js'); }
});

test('follows function aliases without traversing bundled dependency directories', () => {
  write('present.js');
  config({ present: 'present.js' });
  const functions = path.join(root, '.vercel/output/functions');
  fs.symlinkSync(path.join(functions, 'api/sample.func'), path.join(functions, 'alias.func'), 'junction');
  expect(verifyPrebuilt(root)).toEqual({ functions: 2, files: 1 });
});

test('fails closed on absent output, empty maps and escaping sources', () => {
  expect(() => verifyPrebuilt(root)).toThrow('Prebuilt functions directory is missing');
  config({});
  expect(() => verifyPrebuilt(root)).toThrow('No prebuilt file maps found');
  config({ invalid: '../outside.js' });
  expect(() => verifyPrebuilt(root)).toThrow('Prebuilt file map escapes the deployment root');
  fs.mkdirSync(path.join(root, 'directory'));
  config({ directory: 'directory' });
  expect(verifyPrebuilt(root)).toEqual({ functions: 1, files: 1 });
});
