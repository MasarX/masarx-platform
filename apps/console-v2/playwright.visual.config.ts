import { defineConfig } from '@playwright/test';
import hosted from '../../scripts/ci-hosted/playwright.console-hosted.cjs';
import { runnerDeadline } from '../../scripts/ci-hosted/test-deadlines.cjs';

// Console V2 visual baselines (#683). Run through `node scripts/ci-hosted/tasks.cjs visual-compare`
// (or `visual` to regenerate), which starts this config inside the digest-pinned Playwright image,
// so local, PR, nightly and regeneration runs share one Chromium build and one font set.
// Any pixel difference fails: there is no tolerance, retry or snapshot update on compare runs.
export default defineConfig({
  globalTimeout: runnerDeadline('extended-tests'),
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
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
    timezoneId: 'UTC',
  },
});
