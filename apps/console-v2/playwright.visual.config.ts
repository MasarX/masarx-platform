import { defineConfig } from '@playwright/test';
import hosted from '../../scripts/ci-hosted/playwright.console-hosted.cjs';

const verifyBase = process.env.VERIFY_BASE;

export default defineConfig({
  ...hosted,
  testDir: './tests/visual',
  outputDir: './test-results/visual',
  snapshotPathTemplate: '{testDir}/{testFilePath}-snapshots/{arg}{ext}',
  forbidOnly: true,
  retries: 0,
  updateSnapshots: 'none',
  workers: 2,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
    toHaveScreenshot: { animations: 'disabled', caret: 'hide' },
  },
  reporter: [['list']],
  use: {
    ...hosted.use,
    baseURL: verifyBase || hosted.use.baseURL,
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
    timezoneId: 'UTC',
  },
  // Nightly's wrapper owns the app server. Keep the browser behind the same egress guard.
  webServer: verifyBase ? hosted.webServer.slice(0, 1) : hosted.webServer,
});
