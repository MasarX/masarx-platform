import path from 'node:path';

import { defineConfig } from '@playwright/test';

import { apps } from './tests/journey-e2e/apps';

// Runs one shipment through the built apps and a disposable backend, in the language JOURNEY_LOCALE names.
// docs/guides/TESTING_GUIDE.md lists the builds and settings it needs.
const { JOURNEY_LOCALE, JOURNEY_FIELDOPS_DIR, JOURNEY_LANDING_DIR, SUPABASE_URL } = process.env;
if (JOURNEY_LOCALE !== 'en' && JOURNEY_LOCALE !== 'ar') throw new Error('JOURNEY_LOCALE must be en or ar');
if (!JOURNEY_FIELDOPS_DIR || !JOURNEY_LANDING_DIR || !SUPABASE_URL) {
  throw new Error('The journey needs JOURNEY_FIELDOPS_DIR, JOURNEY_LANDING_DIR and SUPABASE_URL');
}
const trackingEndpoint = process.env.JOURNEY_TRACKING_ENDPOINT
  || new URL('/functions/v1/public-shipment-tracking', SUPABASE_URL).href;
const host = '127.0.0.1';
const port = (url: string) => new URL(url).port;
// Map tiles and any other outside request stop here, so a run depends only on our own apps.
const egressGuard = `http://${host}:3334`;
const noServerSecrets = { DATABASE_URL: '', DATABASE_URL_DIRECT: '', SUPABASE_SERVICE_ROLE_KEY: '' };
const server = { reuseExistingServer: !process.env.CI, timeout: 120_000 };

export default defineConfig({
  globalTimeout: require('./scripts/ci-hosted/test-deadlines.cjs').runnerDeadline('signed-in-browser'),
  testDir: './tests/journey-e2e',
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  outputDir: process.env.PLAYWRIGHT_TEST_OUTPUT_DIR?.trim() || 'test-results/journey',
  use: {
    browserName: 'chromium',
    serviceWorkers: 'block',
    proxy: { server: egressGuard, bypass: '127.0.0.1,localhost,[::1]' },
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    trace: 'off',
    video: 'off',
    screenshot: 'only-on-failure',
    launchOptions: {
      executablePath: process.env.JOURNEY_CHROMIUM || undefined,
      args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    },
  },
  webServer: [
    {
      ...server,
      command: 'node scripts/ci-hosted/deny-egress.cjs',
      cwd: __dirname,
      url: `${egressGuard}/healthz`,
      env: noServerSecrets,
    },
    {
      ...server,
      command: `npm run start -- --hostname ${host}`,
      cwd: path.join(__dirname, 'apps/portal'),
      url: apps.portal,
      env: { ...noServerSecrets, LANDING_SITE_URL: apps.landing },
    },
    {
      ...server,
      command: `npm run preview -- --host ${host} --port ${port(apps.console)} --strictPort`,
      cwd: path.join(__dirname, 'apps/console-v2'),
      url: apps.console,
      env: noServerSecrets,
    },
    {
      ...server,
      command: `node scripts/frontend/serve-landing.js --skip-build --out ${JSON.stringify(JOURNEY_FIELDOPS_DIR)} --port ${port(apps.driver)}`,
      cwd: __dirname,
      url: apps.driver,
      env: { ...noServerSecrets, LANDING_HOST: host },
    },
    {
      ...server,
      command: `node scripts/frontend/serve-landing.js --out ${JSON.stringify(JOURNEY_LANDING_DIR)}`,
      cwd: __dirname,
      url: apps.landing,
      env: {
        ...noServerSecrets,
        LANDING_HOST: host,
        LANDING_PORT: port(apps.landing),
        LANDING_SITE_URL: apps.landing,
        LANDING_APP_URL: apps.portal,
        LANDING_ENABLE_INTAKE_MOCKS: '1',
        LANDING_CONTACT_ENDPOINT: '/__landing-contact',
        LANDING_TENANT_SIGNUP_ENDPOINT: new URL('/functions/v1/tenant-signup-intake', SUPABASE_URL).href,
        LANDING_PORTAL_URL: apps.portal,
        LANDING_TRACKING_ENDPOINT: trackingEndpoint,
        // Cloudflare's public always-pass test key.
        LANDING_TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
      },
    },
  ],
});
