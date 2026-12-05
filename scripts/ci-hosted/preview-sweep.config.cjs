'use strict';

const { defineConfig } = require('@playwright/test');
const { join, resolve } = require('node:path');
const { randomBytes } = require('node:crypto');
const { loopback, ports, origin } = require('./preview-sweep-fixture.cjs');
const { testMatch, projects } = require('./signed-in-journeys.cjs');

const root = resolve(__dirname, '../..');
const { GITHUB_ACTIONS, GITHUB_EVENT_NAME, RUNNER_ENVIRONMENT, RUNNER_TEMP, SWEEP_LOCALE } = process.env;
const consoleJourneys = process.env.SWEEP_CONSOLE_JOURNEYS === '1';
const portalDetail = process.env.SWEEP_PORTAL_DETAIL === '1';
if (GITHUB_ACTIONS !== 'true' || RUNNER_ENVIRONMENT !== 'github-hosted' || !RUNNER_TEMP ||
    !['merge_group', 'push', 'schedule', 'workflow_dispatch'].includes(GITHUB_EVENT_NAME) ||
    !['en', 'ar'].includes(SWEEP_LOCALE)) {
  throw new Error('Preview sweep requires a GitHub-hosted full CI job with an en or ar locale');
}
if (consoleJourneys && portalDetail) {
  throw new Error('Preview sweep modes are mutually exclusive');
}

const fixtureUrl = portalDetail ? process.env.SUPABASE_URL : origin(ports.fixture);
const fixtureKey = portalDetail ? process.env.SUPABASE_ANON_KEY : randomBytes(24).toString('hex');
if (portalDetail) {
  const backend = new URL(fixtureUrl);
  if (backend.protocol !== 'http:' || backend.hostname !== loopback || !backend.port ||
      backend.href !== backend.origin + '/' || !fixtureKey || SWEEP_LOCALE !== 'ar') {
    throw new Error('Shipment detail requires the Arabic disposable backend');
  }
  process.env.E2E_SWEEP_CREDENTIALS_FILE = join(RUNNER_TEMP, 'disposable-backend', 'portal-shipment-detail.json');
  process.env.PORTAL_BASE_URL = origin(ports.portal);
  process.env.E2E_STRICT_ALLOW_EXPLICIT_LOCALHOST = '1';
}
const nextEnv = {
  NEXT_PUBLIC_SUPABASE_URL: fixtureUrl,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: fixtureKey,
  NEXT_PUBLIC_LOCALE: SWEEP_LOCALE,
  MASARX_RPC_RETRIES: '0',
  ...(portalDetail && { NEXT_PUBLIC_AUTH_METHODS: 'password' }),
};
const server = (command, readiness, env) => ({
  command, ...readiness, env, cwd: root, reuseExistingServer: false, timeout: 120_000,
  stdout: 'ignore', stderr: 'ignore',
});
const consoleServer = server(
  'npm run dev --workspace @masarx/console -- --hostname ' + loopback,
  consoleJourneys ? { url: origin(ports.console) + '/operations/routes' } : { port: ports.console },
  nextEnv,
);
const portalServer = server(
  'npm run dev --workspace @masarx/portal -- --hostname ' + loopback,
  consoleJourneys || portalDetail ? { url: origin(ports.portal) + '/signin' } : { port: ports.portal },
  nextEnv,
);
const credentialsFile = join(RUNNER_TEMP, 'console-journey-credentials.json');
if (consoleJourneys) {
  process.env.E2E_SWEEP_CREDENTIALS_FILE = credentialsFile;
  process.env.CONSOLE_BASE_URL = origin(ports.console);
  process.env.PORTAL_BASE_URL = origin(ports.portal);
  process.env.E2E_STRICT_ALLOW_EXPLICIT_LOCALHOST = '1';
}

module.exports = defineConfig({
  testDir: join(root, consoleJourneys || portalDetail ? 'tests/e2e' : 'tests/preview-sweep'),
  ...(consoleJourneys && { testMatch, projects }),
  ...(portalDetail && { testMatch: /(^|[\\\/])sender-shipment-detail\.spec\.ts$/, projects }),
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: 'dot',
  outputDir: join(RUNNER_TEMP, consoleJourneys ? 'console-journey-results' : 'preview-sweep-results'),
  use: {
    browserName: 'chromium', serviceWorkers: 'block',
    proxy: { server: origin(ports.proxy), bypass: loopback },
    trace: 'off', screenshot: 'off', video: 'off',
  },
  webServer: [
    server('node scripts/ci-hosted/deny-egress.cjs', { port: ports.proxy }),
    ...(portalDetail ? [portalServer] : consoleJourneys ? [
      server('node scripts/ci-hosted/preview-sweep-fixture.cjs', { port: ports.fixture }, {
        E2E_SWEEP_CREDENTIALS_FILE: credentialsFile,
      }),
      consoleServer,
      portalServer,
    ] : [
      consoleServer,
      portalServer,
      server('npm run dev --workspace @masarx/console-v2 -- --host ' + loopback + ' --strictPort', { port: ports['console-v2'] }, {
        VITE_SUPABASE_URL: fixtureUrl,
        VITE_SUPABASE_ANON_KEY: fixtureKey,
        VITE_USE_SEED: 'false',
      }),
    ]),
  ],
});
