import { defineConfig } from "@playwright/test";
import path from "node:path";
import { readDisposableInviteCallback } from "./apps/shared/tenant-user-invite-origin";
import { requireLoopbackTestUrl } from "./tests/e2e/utils/tenant-user-invite-mail";

const testTimeouts = require("./config/ci/test-runner-timeouts.json") as typeof import("./config/ci/test-runner-timeouts.json");

const callback = readDisposableInviteCallback();
const temp = process.env.RUNNER_TEMP;
if (!callback || !temp) throw new Error("Tenant invite tests require the disposable hosted CI job");
const consoleOrigin = requireLoopbackTestUrl(callback.origin, "Console");
if (consoleOrigin.protocol !== "http:" || !consoleOrigin.port) throw new Error("Hosted Console requires an explicit HTTP loopback port");
const consoleHost = consoleOrigin.hostname.replace(/^\[|\]$/g, "");
const egressGuard = "http://127.0.0.1:3334";
const noDatabase = { DATABASE_URL: "", DATABASE_URL_DIRECT: "" };

export default defineConfig({
  testDir: "./tests/e2e",
  outputDir: path.join(temp, "tenant-invite-results"),
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: testTimeouts.browserMs,
  reporter: "list",
  use: {
    baseURL: consoleOrigin.origin,
    browserName: "chromium",
    serviceWorkers: "block",
    proxy: { server: egressGuard, bypass: "127.0.0.1,localhost,[::1]" },
    trace: "off",
    screenshot: "off",
    video: "off",
  },
  projects: [{ name: "console", testMatch: /security\/tenant-user-invite-takeover\.spec\.ts/ }],
  webServer: [
    {
      command: "node scripts/ci-hosted/deny-egress.cjs",
      url: `${egressGuard}/healthz`,
      reuseExistingServer: false,
      timeout: 10_000,
      env: { ...noDatabase, SUPABASE_SERVICE_ROLE_KEY: "" },
    },
    {
      command: `npm run start -- --hostname ${consoleHost} --port ${consoleOrigin.port}`,
      cwd: path.join(__dirname, "apps/console"),
      url: consoleOrigin.origin,
      reuseExistingServer: false,
      timeout: 30_000,
      env: { ...noDatabase, CONSOLE_BASE_URL: consoleOrigin.origin, NEXT_PUBLIC_APP_BASE_PATH: "/" },
      stdout: "ignore",
      stderr: "ignore",
    },
  ],
});
