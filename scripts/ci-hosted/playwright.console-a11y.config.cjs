'use strict';
const path = require('node:path');
const { defineConfig } = require('@playwright/test');
const root = path.resolve(__dirname, '../..');
const hosted = require('./playwright.console-hosted.cjs');
const { playwrightWebServers } = require('./browser-servers.cjs');
// The CI step sets the evidence folder; its upload fails when the JSON report is missing.
if (!process.env.A11Y_EVIDENCE_DIR) throw new Error('A11Y_EVIDENCE_DIR is required');
const evidenceDir = path.resolve(root, process.env.A11Y_EVIDENCE_DIR);
// Console V2 axe suite against a job-owned seed-mode dev server; external network is denied.
module.exports = defineConfig({
  globalTimeout: require('./test-deadlines.cjs').runnerDeadline('e2e'),
  ...hosted,
  webServer: playwrightWebServers(hosted.webServer),
  testDir: path.join(root, 'apps/console-v2/tests/a11y'),
  forbidOnly: true,
  retries: 0,
  workers: 2,
  timeout: 60000,
  expect: { timeout: 15000 },
  projects: [{ name: 'console-a11y' }],
  // The hosted runner sets PLAYWRIGHT_JSON_OUTPUT_NAME to reconcile terminal test IDs.
  reporter: [['list'], ['json', { outputFile: path.join(evidenceDir, 'results.json') }], ...(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME ? [['json']] : [])],
  outputDir: path.join(root, 'test-results/console-a11y'),
});
