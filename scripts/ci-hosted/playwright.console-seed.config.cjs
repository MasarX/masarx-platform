'use strict';
const path = require('node:path');
const { defineConfig } = require('@playwright/test');
const hosted = require('./playwright.console-hosted.cjs');
const { playwrightWebServers, serverCommands } = require('./browser-servers.cjs');
const root = path.resolve(__dirname, '../..');

module.exports = defineConfig({
  globalTimeout: require('./test-deadlines.cjs').runnerDeadline('e2e'),
  timeout: 30_000,
  ...hosted,
  testDir: path.join(root, 'apps/console-v2/tests/e2e'),
  grepInvert: /@live-readiness/,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  webServer: playwrightWebServers([
    hosted.webServer[0],
    { ...hosted.webServer[1], command: serverCommands.consolePreview },
  ]),
  reporter: [['list']],
  outputDir: path.join(root, 'test-results/console-seed'),
});
