'use strict';

const path = require('node:path');
const { defineConfig } = require('@playwright/test');

const root = path.resolve(__dirname, '../..');
const consoleOrigin = 'http://127.0.0.1:3001'; // objectives:allow LOCALHOST Justification: disposable Console server.
const portalOrigin = 'http://127.0.0.1:3002'; // objectives:allow LOCALHOST Justification: disposable Portal server.
const egressGuard = 'http://127.0.0.1:3334'; // objectives:allow LOCALHOST Justification: deny non-loopback browser traffic.
const consoleSpec = '**/console-shipment-amend-cancel.spec.ts';
const portalSpec = '**/portal-shipment-amend-cancel.spec.ts';

function appServer(app, url) {
  return {
    command: 'npm run start -- --hostname 127.0.0.1',
    cwd: path.join(root, 'apps', app),
    url,
    reuseExistingServer: false,
    timeout: 180_000,
    env: { DATABASE_URL: '', DATABASE_URL_DIRECT: '', SUPABASE_SERVICE_ROLE_KEY: '' },
  };
}

module.exports = defineConfig({
  testDir: path.join(root, 'tests/e2e'),
  outputDir: path.join(root, 'test-results/shipment-changes'),
  expect: { timeout: 10_000 },
  timeout: 60_000,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  reporter: [['list']],
  use: {
    browserName: 'chromium',
    serviceWorkers: 'block',
    proxy: { server: egressGuard, bypass: '127.0.0.1,localhost,[::1]' },
    trace: { mode: 'retain-on-failure', snapshots: false, screenshots: false, sources: false },
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'console', testMatch: consoleSpec, use: { baseURL: consoleOrigin } },
    { name: 'portal-amend', testMatch: portalSpec, grep: /amends a shipment/, use: { baseURL: portalOrigin } },
    {
      name: 'portal-cancel', testMatch: portalSpec, grep: /soft-cancels an eligible shipment/,
      repeatEach: 10, use: { baseURL: portalOrigin },
    },
  ],
  webServer: [
    { command: 'node scripts/ci-hosted/deny-egress.cjs', url: egressGuard + '/healthz',
      cwd: root, reuseExistingServer: false, timeout: 10_000 },
    appServer('console', consoleOrigin),
    appServer('portal', portalOrigin),
  ],
});
