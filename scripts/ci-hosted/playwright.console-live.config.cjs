'use strict';

const { defineConfig } = require('@playwright/test');
const path = require('node:path');
const hosted = require('./playwright.console-hosted.cjs');
const { describeCase } = require('./console-v2-readiness-report.cjs');
const root = path.resolve(__dirname, '../..');

module.exports = defineConfig({
  globalTimeout: require('./test-deadlines.cjs').runnerDeadline('signed-in-browser'),
  testDir: path.join(root, 'apps/console-v2/tests/e2e'),
  grep: /@live-readiness/,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 12_000 },
  use: hosted.use,
  webServer: [
    hosted.webServer[0],
    {
      command: 'npm run preview -- --host 127.0.0.1 --strictPort',
      cwd: path.join(root, 'apps/console-v2'),
      url: hosted.use.baseURL,
      reuseExistingServer: false,
      stderr: 'ignore',
    },
  ],
  reporter: [[require.resolve('./dev-e2e-reporter.cjs'), {
    title: 'Console V2 live-readiness',
    specs: ['console.e2e.spec.ts', 'console.label-designer.e2e.spec.ts', 'console.lifecycle-edge.e2e.spec.ts', 'console.operations.e2e.spec.ts'],
    reportPath: path.join(process.env.RUNNER_TEMP, 'console-v2-readiness.json'),
    summaryPath: process.env.GITHUB_STEP_SUMMARY,
    rejectSkipped: true,
    casePrefix: 'CONSOLE_V2_CASE',
    describeCase,
  }]],
  outputDir: path.join(process.env.RUNNER_TEMP, 'console-v2-readiness-results'),
});
