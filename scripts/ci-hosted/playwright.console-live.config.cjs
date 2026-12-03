'use strict';

const { defineConfig } = require('@playwright/test');
const path = require('node:path');
const hosted = require('./playwright.console-hosted.cjs');
const root = path.resolve(__dirname, '../..');

module.exports = defineConfig({
  testDir: path.join(root, 'apps/console-v2/tests/e2e'),
  grep: /@live-readiness/,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 12_000 },
  use: { ...hosted.use, navigationTimeout: 0, actionTimeout: 0 },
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
    specs: ['console.e2e.spec.ts', 'console.label-designer.e2e.spec.ts', 'console.lifecycle-edge.e2e.spec.ts'],
    reportPath: path.join(process.env.RUNNER_TEMP, 'console-v2-readiness.json'),
    summaryPath: process.env.GITHUB_STEP_SUMMARY,
    rejectSkipped: true,
    describeCase: ({ spec, title, line, outcome, error }) => ({
      spec, title, line, outcome,
      failureLine: Number(
        error?.stack?.split(spec + ':')[1]?.match(/^\d+(?=:)/)?.[0],
      ) || null,
    }),
  }]],
  outputDir: path.join(process.env.RUNNER_TEMP, 'console-v2-readiness-results'),
});
