// Local-only Playwright config for the FieldOps design-capture harness
// (#2151). It captures the design prototype and the FieldOps gallery for
// `scripts/qa/fieldops-v2-pixel-diff.js` and `fieldops-v2-element-diff.js`.
// No CI workflow uses this config. Start both servers first; the preflight
// stops the run and names any server that is down.
//
//   npx playwright test -c scripts/qa/fieldops-design-capture/design-capture.config.ts

import { defineConfig } from "@playwright/test";
import path from "node:path";

import { appUrl } from "./servers.js";

export default defineConfig({
  testDir: __dirname,
  testMatch: /\.capture\.ts$/,
  globalSetup: path.join(__dirname, "preflight.js"),
  timeout: 90_000,
  retries: 0,
  reporter: "list",
  outputDir: path.join(__dirname, "test-results"),
  use: {
    browserName: "chromium",
    baseURL: `${appUrl}/`,
    trace: "off",
  },
});
