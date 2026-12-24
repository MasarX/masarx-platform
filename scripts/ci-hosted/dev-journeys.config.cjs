'use strict';

const { defineConfig } = require('@playwright/test');
const { join } = require('node:path');
const { projects, specs, testMatch, describeCase } = require('./signed-in-journeys.cjs');

const { RUNNER_TEMP, GITHUB_STEP_SUMMARY } = process.env;

module.exports = defineConfig({
  globalTimeout: require('./test-deadlines.cjs').runnerDeadline('signed-in-browser'),
  testDir: join(__dirname, '../../tests/e2e'),
  testMatch,
  projects,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  outputDir: join(RUNNER_TEMP, 'dev-journey-results'),
  reporter: [['./dev-e2e-reporter.cjs', {
    specs,
    reportPath: join(RUNNER_TEMP, 'dev-journey-report.json'),
    summaryPath: GITHUB_STEP_SUMMARY,
    rejectSkipped: true,
    describeCase,
    environment: process.env.DEPLOY_ENV === 'stg' ? 'Staging' : 'DEV',
  }]],
  use: {
    browserName: 'chromium', serviceWorkers: 'block',
    ...(process.env.E2E_PREVIEW_COOKIE_FILE && { storageState: process.env.E2E_PREVIEW_COOKIE_FILE }),
    trace: 'off', screenshot: 'off', video: 'off',
  },
});
