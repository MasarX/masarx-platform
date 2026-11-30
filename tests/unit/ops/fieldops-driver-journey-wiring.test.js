const { existsSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { parse } = require('yaml');
const { select } = require('../../../scripts/ci-hosted/changes.cjs');

jest.mock('../../../scripts/utils/load-env.js', () => ({ loadEnv: jest.fn() }));

const root = path.resolve(__dirname, '../../..');
const read = (file) => readFileSync(path.join(root, file), 'utf8');

test('the signed-in workflow selects the disposable driver spec', () => {
  const workflow = parse(read('.github/workflows/signed-in-browser.yml'));
  expect(Object.keys(workflow.on)).toEqual(['workflow_call']);
  const journey = workflow.jobs.fieldops.steps.find((step) => step.id === 'journey');
  expect(journey.env.FIELDOPS_HOSTED_JOURNEY).toBe('1');
  expect(journey.run).toMatch(/\btest -c playwright\.fieldops\.config\.ts\b/);

  const env = jest.replaceProperty(process, 'env', { ...journey.env, RUNNER_TEMP: tmpdir() });
  try {
    jest.doMock('@playwright/test', () => ({ defineConfig: (config) => config, devices: {} }));
    jest.doMock('node:path', () => ({ ...path, __esModule: true, default: path }));
    jest.isolateModules(() => {
      const { default: config } = require('../../../playwright.fieldops.config.ts');
      expect(config.testDir).toBe('./tests/fieldops-e2e');
      expect(config.testMatch).toBe('**/fieldops-driver-smoke.spec.ts');
      expect(existsSync(path.join(root, config.testDir, 'fieldops-driver-smoke.spec.ts'))).toBe(true);
      const desktop = config.projects.find(({ name }) => name === 'desktop-light');
      expect(desktop.grepInvert.test('@disposable-backend @scan')).toBe(false);
      expect(config.projects.filter(({ grep, grepInvert }) => {
        const proof = '@disposable-backend @proof';
        return (!grep || grep.test(proof)) && !grepInvert?.test(proof);
      }).map(({ name }) => name)).toEqual(['desktop-light']);
    });
  } finally {
    jest.dontMock('@playwright/test');
    jest.dontMock('node:path');
    env.restore();
  }
});

test('selects the signed-in journey for affected PRs and every merge group', () => {
  expect(select(['docs/guide.md', 'tests/fieldops-e2e/fieldops-driver-smoke.spec.ts']).signed_in_browser).toBe(true);
  expect(select(['scripts/ops/workspace/edge-db-jwt.js']).signed_in_browser).toBe(true);
  expect(select(['docs/guide.md', 'apps/portal/package.json']).signed_in_browser).toBe(false);
  expect(select(['scripts/ops/workspace/edge-db-jwt.js.bak']).signed_in_browser).toBe(false);
  expect(select([], 'merge_group').signed_in_browser).toBe(true);
  expect(select().signed_in_browser).toBe(true);
});

test('pins every signed-in journey selection path', () => {
  const changes = read('scripts/ci-hosted/changes.cjs').replace(/\r\n/g, '\n');
  const inputs = changes.match(/^const signedInBrowserInputs = \[[\s\S]*?^\];$/m)?.[0];
  expect(inputs).toBe(`const signedInBrowserInputs = [
  '.github/actions/ci-workspace-dependencies/',
  '.github/workflows/signed-in-browser.yml',
  '.nvmrc',
  'apps/fieldops/',
  'config/ci/',
  'package.json',
  'package-lock.json',
  'packages/',
  'playwright.fieldops.config.ts',
  'scripts/ci-hosted/',
  'scripts/ci/nightly-local.cjs',
  'scripts/frontend/',
  'scripts/ops/ci/',
  'scripts/ops/mobile/',
  'scripts/ops/workspace/edge-db-jwt.js',
  'supabase/config.toml',
  'supabase/migrations/',
  'tests/fieldops-e2e/',
  'tests/integration/helpers/',
  'tests/utils/',
];`);
});

test('the strict verifier does not call the disposable-only spec', () => {
  expect(read('scripts/ops/verify-mobile-fieldops-strict.cjs')).not.toContain('test:e2e:fieldops');
});
