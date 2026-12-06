const fs = require("node:fs");
const path = require("node:path");
const { createRequire } = require("node:module");
const vm = require("node:vm");
const ts = require("typescript");

const repoRoot = path.resolve(__dirname, "../../..");
const consoleConfig = "apps/console-v2/playwright.e2e.config.ts";
const consoleCommand = "npm run preview:e2e";

function evaluateConfig(relativePath, env = {}) {
  const filename = path.join(repoRoot, relativePath);
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} };
  const requireFromConfig = createRequire(filename);
  vm.runInNewContext(code, {
    __dirname: path.dirname(filename),
    module,
    exports: module.exports,
    process: { env },
    require: (name) => name === "@playwright/test"
      ? { defineConfig: (config) => config, devices: {} }
      : requireFromConfig(name),
  }, { filename });
  return module.exports.default ?? module.exports;
}

describe.each([
  {
    name: "Console V2",
    file: consoleConfig,
    externalUrlEnv: "VERIFY_BASE",
    command: /^npm run preview:e2e$/,
  },
  {
    name: "FieldOps mobile",
    file: "tests/e2e/fieldops-mobile/playwright.config.ts",
    externalUrlEnv: "FIELDOPS_MOBILE_BASE_URL",
    command: /^node scripts\/ops\/mobile\/run-fieldops-expo\.js export --platform web --output-dir (\S+) && node scripts\/frontend\/serve-landing\.js --skip-build --out apps\/fieldops\/\1$/,
  },
])("$name E2E config", ({ file, externalUrlEnv, command }) => {
  test.each([["local", {}], ["CI", { CI: "true" }]])(
    "uses a prebuilt server with an HTTP readiness check and default test budgets in %s",
    (_mode, env) => {
      const config = evaluateConfig(file, env);

      expect(config.retries).toBe(0);
      expect(config.timeout).toBeUndefined();
      expect(config.expect?.timeout).toBeUndefined();
      expect(config.webServer).toMatchObject({
        command: expect.stringMatching(command),
        url: `${config.use.baseURL}/`,
        reuseExistingServer: false,
      });
      expect(new URL(config.webServer.url).origin).toBe(config.use.baseURL);
      expect(config.use.trace).toBe("retain-on-failure");
    },
  );

  test("uses the supplied server without starting a local one", () => {
    const externalBaseURL = "https://browser.example.test";
    const config = evaluateConfig(file, { CI: "true", [externalUrlEnv]: externalBaseURL });
    expect(config.use.baseURL).toBe(externalBaseURL);
    expect(config.webServer).toBeUndefined();
  });
});

test("workspace and hosted Console V2 seed E2E use the same Vite build and preview", () => {
  const { scripts } = require("../../../apps/console-v2/package.json");
  const config = evaluateConfig("scripts/ci-hosted/playwright.console-seed.config.cjs");

  expect(scripts["preview:e2e"]).toMatch(/^vite build && npm run preview -- /);
  expect(scripts.preview).toMatch(/^vite preview\b/);
  expect(config.webServer[1]).toMatchObject({ command: consoleCommand, url: config.use.baseURL });
  expect(config.retries).toBe(0);
  expect(config.timeout).toBeUndefined();
  expect(config.expect?.timeout).toBeUndefined();
});
