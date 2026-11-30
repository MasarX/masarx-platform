'use strict';

const { defineConfig } = require('@playwright/test');
const { join, resolve } = require('node:path');

const root = resolve(__dirname, '../..');
const temp = process.env.RUNNER_TEMP;
if (!temp) throw new Error('FieldOps journey requires a runner temporary directory');
const loopback = '127.0.0.1';
const port = 8081;
const baseURL = `http://${loopback}:${port}`;
const web = join(temp, 'disposable-backend', 'fieldops-web');
const viewports = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };

module.exports = defineConfig({
  testDir: join(root, 'tests/fieldops-e2e'),
  testMatch: '**/fieldops-driver-smoke.spec.ts',
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: 'dot',
  outputDir: join(temp, 'fieldops-journey-results'),
  projects: Object.entries(viewports).flatMap(([size, viewport]) =>
    ['light', 'dark'].map(colorScheme => ({
      name: `${size}-${colorScheme}`,
      ...(size !== 'desktop' || colorScheme !== 'light' ? { grepInvert: /@scan/ } : {}),
      use: { viewport, colorScheme, hasTouch: size === 'phone' },
    }))),
  use: { baseURL, browserName: 'chromium', serviceWorkers: 'block', trace: 'off', video: 'off', screenshot: 'off' },
  webServer: {
    command: `node scripts/frontend/serve-landing.js --skip-build --out ${JSON.stringify(web)} --port ${port}`,
    cwd: root,
    env: { LANDING_HOST: loopback },
    url: baseURL,
    reuseExistingServer: false,
    timeout: 30_000,
    stdout: 'ignore',
    stderr: 'ignore',
  },
});
