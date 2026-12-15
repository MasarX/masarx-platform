import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

// Dedicated Playwright configuration for the FieldOps mobile web suite.
//
// Serves the Expo web export inside an iPhone 15 Pro viewport.
// FIELDOPS_MOBILE_BASE_URL can point to an already-running server.

const repoRoot = path.resolve(__dirname, "..", "..", "..");
const externalBaseURL = process.env.FIELDOPS_MOBILE_BASE_URL?.trim();
const host = "127.0.0.1";
const port = 8081;
const baseURL = externalBaseURL || `http://${host}:${port}`;
const exportDir = "dist/mobile-e2e";
const WEB_SERVER_TIMEOUT_MS = Number.parseInt(
  process.env.FIELDOPS_MOBILE_WEB_SERVER_TIMEOUT_MS ?? "",
  10,
);
const webServerTimeout = Number.isFinite(WEB_SERVER_TIMEOUT_MS) && WEB_SERVER_TIMEOUT_MS > 0
  ? WEB_SERVER_TIMEOUT_MS
  : 180_000;

// iPhone 15 Pro physical viewport: width 430, height 932 (logical CSS px)
const MOBILE_VIEWPORT = { width: 430, height: 932 };

export default defineConfig({
  globalTimeout: require('../../../scripts/ci-hosted/test-deadlines.cjs').runnerDeadline('extended-tests'),
  timeout: 30_000,
  testDir: __dirname,
  testMatch: /[\\\/]fieldops-mobile[\\\/].*\.spec\.ts$/,
  workers: 1,
  retries: 0,
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "playwright-report" }],
  ],
  outputDir: "test-results",
  use: {
    baseURL,
    viewport: MOBILE_VIEWPORT,
    deviceScaleFactor: 3,
    // isMobile emulation requires a browser that supports it (WebKit). The
    // per-project overrides below opt into mobile emulation for WebKit only.
    hasTouch: true,
    // Mobile user agent closer to an iPhone so react-native-web picks mobile
    // code paths where possible (not strictly required but good hygiene).
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    trace: "retain-on-failure",
    video: "retain-on-failure",
    screenshot: "only-on-failure",
    // Permissions for camera-enabled scan flows. --use-fake-device keeps the
    // CI headless runner from prompting for hardware.
    permissions: ["camera"],
    launchOptions: {
      args: [
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
      ],
    },
  },
  webServer: externalBaseURL
    ? undefined
    : {
        command:
          `node scripts/ops/mobile/run-fieldops-expo.js export --platform web --output-dir ${exportDir} && ` +
          `node scripts/frontend/serve-landing.js --skip-build --out apps/fieldops/${exportDir}`,
        cwd: repoRoot,
        env: { EXPO_NO_TELEMETRY: "1", LANDING_HOST: host, LANDING_PORT: String(port) },
        // The server returns 200 for the export's index after Expo finishes.
        url: `${baseURL}/`,
        // This startup budget includes the one-time export.
        timeout: webServerTimeout,
        reuseExistingServer: false,
      },
  projects: [
    {
      // Chromium running under mobile emulation. The built-in "iPhone 15 Pro"
      // device descriptor defaults to WebKit, which is not installed on every
      // Windows workstation — so we override defaultBrowserType to chromium
      // while keeping the viewport / user agent from the device preset.
      name: "mobile-chromium",
      use: {
        ...devices["iPhone 15 Pro"],
        defaultBrowserType: "chromium",
        viewport: MOBILE_VIEWPORT,
        isMobile: false, // Chromium cannot emulate touch+mobile flag simultaneously on Windows.
      },
    },
    // WebKit is optional: the Playwright WebKit build is unavailable on some
    // Windows setups. Enable with FIELDOPS_MOBILE_ENABLE_WEBKIT=1 to run it.
    ...(String(process.env.FIELDOPS_MOBILE_ENABLE_WEBKIT ?? "").trim() === "1"
      ? [
          {
            name: "mobile-webkit",
            use: {
              ...devices["iPhone 15 Pro"],
              viewport: MOBILE_VIEWPORT,
            },
          },
        ]
      : []),
  ],
});
