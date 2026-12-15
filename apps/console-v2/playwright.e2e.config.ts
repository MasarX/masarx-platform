import { defineConfig, devices } from '@playwright/test';
import { runnerDeadline } from '../../scripts/ci-hosted/test-deadlines.cjs';

// E2E happy-path config — Phase G / G4.
//
// Purpose
//   Covers common operator workflows, including capability gates, RPC names
//   in success toasts, and the resulting DOM state.
//
// The default server builds and serves Console V2 in seed mode. Set
// VERIFY_BASE to use an already-running server instead.
//
// Local seed smoke:
//   npm run test:e2e:console

// Live readiness proof
//   Run npm run test:e2e:console:live only against VITE_USE_SEED=false with
//   E2E_CONSOLE_LIVE=1, real Supabase env, and live auth credentials.
//   For local backend-backed debugging, prefer:
//     npm run test:e2e:console:live:local -- --grep "Story 02" --project=chromium
//   Against a running server, the local helper loads .env.local, enables live
//   mode, and selects the local auth manifest when present. Browser or Chrome
//   live clicked proof is still required before marking readiness.

const externalBaseURL = process.env.VERIFY_BASE?.trim();
const baseURL = externalBaseURL || 'http://127.0.0.1:5175';

export default defineConfig({
  globalTimeout: runnerDeadline('e2e'),
  timeout: 30_000,
  testDir: './tests/e2e',
  // Keep the stories serial because seed mode uses shared, mutable fixtures.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  // Single project — Chromium desktop. The shell layout is responsive, but
  // the happy-path stories are mouse-first and Desktop Chrome is the canonical
  // target. Fewer projects = lower flake budget for the happy-path gate.
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report-e2e' }]],
  use: {
    baseURL,
    trace: 'retain-on-failure',
    video: 'retain-on-failure',
    viewport: { width: 1440, height: 900 },
  },
  webServer: externalBaseURL
    ? undefined
    : {
        command: 'npm run preview:e2e',
        url: `${baseURL}/`,
        reuseExistingServer: false,
        env: process.env.E2E_CONSOLE_LIVE === '1'
          ? undefined
          : { VITE_USE_SEED: 'true', VITE_SUPABASE_URL: '', VITE_SUPABASE_ANON_KEY: '' },
      },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
