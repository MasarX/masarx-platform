const { existsSync, readFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { parse } = require('yaml');
const { journeyInputs, select } = require('../../../scripts/ci-hosted/changes.cjs');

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

test('uploads masked Portal evidence and the checkpoint trace after a browser failure', () => {
  const workflow = parse(read('.github/workflows/signed-in-browser.yml'));
  const upload = workflow.jobs.fieldops.steps.find((step) => step.name === 'Upload Portal sender journey evidence');
  expect(upload.if).toContain("steps.portal-journeys.outcome == 'failure'");
  expect(upload.with.path.trim().split('\n')).toEqual([
    '${{ runner.temp }}/portal-journey-results/*/sender_user-portal-tracking-*.png',
    '${{ runner.temp }}/portal-journey-results/*/sender_user-portal-tracking-*.json',
    '${{ runner.temp }}/portal-journey-results/*/portal-tracking-failure.png',
    '${{ runner.temp }}/portal-journey-results/*/portal-tracking-failure.json',
  ]);
});

test('selects the signed-in journey for affected PRs and every merge group', () => {
  expect(select(['docs/guide.md', 'tests/fieldops-e2e/fieldops-driver-smoke.spec.ts']).signed_in_browser).toBe(true);
  expect(select(['scripts/ops/workspace/edge-db-jwt.js']).signed_in_browser).toBe(true);
  expect(select(['docs/guide.md', 'apps/portal/package.json']).signed_in_browser).toBe(true);
  expect(select(['tests/e2e/portal-tracking-flow.spec.ts']).signed_in_browser).toBe(true);
  expect(select(['docs/guide.md']).signed_in_browser).toBe(false);
  expect(select(['scripts/ops/workspace/edge-db-jwt.js.bak']).signed_in_browser).toBe(false);
  expect(select([], 'merge_group').signed_in_browser).toBe(true);
  expect(select().signed_in_browser).toBe(true);
});

test('pins every signed-in driver journey selection path', () => {
  expect(journeyInputs.signed_in_browser).toEqual([
    '.github/workflows/public-ci.yml',
    '.nvmrc',
    '.npmrc',
    'apps/console-v2/package.json',
    'config/ci/cloud-pool-db-local.json',
    'config/ci/deploy-cli-contract.json',
    'config/ci/hosted-integration-images.json',
    'config/ci/hosted-supabase-images.json',
    'config/ci/nightly-target.json',
    'config/edge/',
    'deno.lock',
    'package.json',
    'package-lock.json',
    'packages/',
    'scripts/ci/nightly-local.cjs',
    'scripts/ci-hosted/backend.cjs',
    'scripts/ci-hosted/changes.cjs',
    'scripts/ci-hosted/diagnostics.cjs',
    'scripts/ci-hosted/disposable-backend.cjs',
    'scripts/ci-hosted/docker-images.cjs',
    'scripts/ci-hosted/images.cjs',
    'scripts/ci-hosted/integration.cjs',
    'scripts/ci-hosted/integration-timings.json',
    'scripts/ci-hosted/jest.cjs',
    'scripts/ci-hosted/pgtap.cjs',
    'scripts/ci-hosted/pgtap-exceptions.cjs',
    'scripts/ci-hosted/pgtap-timings.json',
    'scripts/ci-hosted/process.cjs',
    'scripts/ci-hosted/stack-diagnostics.cjs',
    'scripts/ci-hosted/target-policy.cjs',
    'scripts/ci-hosted/tasks.cjs',
    'scripts/ops/ci/cloud-pool-db-local.js',
    'scripts/ops/ci/require-cli-version.js',
    'scripts/ops/ci/supabase-cli-asset.js',
    'scripts/ops/db-connect-smoke.js',
    'scripts/ops/workspace/edge-db-jwt.js',
    'scripts/ops/workspace/preview-supabase-config.js',
    'scripts/ops/workspace/supabase-api.js',
    'scripts/ops/workspace/trace-log.js',
    'scripts/tests/bootstrap/lib/integration-fixtures.js',
    'scripts/utils/',
    'supabase/config.toml',
    'supabase/functions/',
    'supabase/migrations/',
    'tests/fixtures/builders/hosts.js',
    'tests/fixtures/carrier/vendor-account.synthetic.json',
    'tests/integration/helpers/',
    'tests/utils/',
    'tsconfig.base.json',
    '.github/actions/ci-workspace-dependencies/',
    '.github/workflows/signed-in-browser.yml',
    'playwright.fieldops.config.ts',
    'tsconfig.json',
    'tests/e2e/utils/',
    'tests/e2e/portal-tracking-flow.spec.ts',
    'scripts/ci-hosted/portal-sender-fixture.cjs',
    'scripts/ci-hosted/preview-sweep.config.cjs',
    'scripts/ci-hosted/preview-sweep-fixture.cjs',
    'scripts/ci-hosted/signed-in-journeys.cjs',
    'apps/console/',
    'apps/portal/',
    'apps/shared/',
    'apps/fieldops/',
    'config/ci/fieldops-android.json',
    'config/ci/mobile-fieldops-release-env-contract.json',
    'scripts/ci-hosted/fieldops-case-evidence.cjs',
    'scripts/ci-hosted/fieldops-fixture.cjs',
    'scripts/frontend/prepare-map-worker.js',
    'scripts/ops/ci/github-api.js',
    'scripts/ops/fieldops-release-contract.js',
    'scripts/ops/mobile/',
    'scripts/ops/workspace/bounded-sync-command.js',
    'scripts/ops/workspace/docker-runtime/git-metadata.js',
    'config/ci/deploy-surfaces.json',
    'config/dev/sweep-roles.json',
    'scripts/frontend/serve-landing.js',
    'scripts/ops/ci/release-verify-preview.js',
    'scripts/ops/ci/deploy-surface-registry.js',
    'scripts/ops/ci/stage-contract.js',
    'scripts/ops/preview/shared.js',
    'scripts/ops/vercel/fieldops-dev-hosting.js',
    'scripts/ops/workspace/with-full-preview-stack.js',
    'tests/fieldops-e2e/',
  ]);
});

test('pins every Android persisted-writes selection path', () => {
  expect(journeyInputs.fieldops_android_detox_writes).toEqual([
    '.github/workflows/public-ci.yml',
    '.nvmrc',
    '.npmrc',
    'apps/console-v2/package.json',
    'config/ci/cloud-pool-db-local.json',
    'config/ci/deploy-cli-contract.json',
    'config/ci/hosted-integration-images.json',
    'config/ci/hosted-supabase-images.json',
    'config/ci/nightly-target.json',
    'config/edge/',
    'deno.lock',
    'package.json',
    'package-lock.json',
    'packages/',
    'scripts/ci/nightly-local.cjs',
    'scripts/ci-hosted/backend.cjs',
    'scripts/ci-hosted/changes.cjs',
    'scripts/ci-hosted/diagnostics.cjs',
    'scripts/ci-hosted/disposable-backend.cjs',
    'scripts/ci-hosted/docker-images.cjs',
    'scripts/ci-hosted/images.cjs',
    'scripts/ci-hosted/integration.cjs',
    'scripts/ci-hosted/integration-timings.json',
    'scripts/ci-hosted/jest.cjs',
    'scripts/ci-hosted/pgtap.cjs',
    'scripts/ci-hosted/pgtap-exceptions.cjs',
    'scripts/ci-hosted/pgtap-timings.json',
    'scripts/ci-hosted/process.cjs',
    'scripts/ci-hosted/stack-diagnostics.cjs',
    'scripts/ci-hosted/target-policy.cjs',
    'scripts/ci-hosted/tasks.cjs',
    'scripts/ops/ci/cloud-pool-db-local.js',
    'scripts/ops/ci/require-cli-version.js',
    'scripts/ops/ci/supabase-cli-asset.js',
    'scripts/ops/db-connect-smoke.js',
    'scripts/ops/workspace/edge-db-jwt.js',
    'scripts/ops/workspace/preview-supabase-config.js',
    'scripts/ops/workspace/supabase-api.js',
    'scripts/ops/workspace/trace-log.js',
    'scripts/tests/bootstrap/lib/integration-fixtures.js',
    'scripts/utils/',
    'supabase/config.toml',
    'supabase/functions/',
    'supabase/migrations/',
    'tests/fixtures/builders/hosts.js',
    'tests/fixtures/carrier/vendor-account.synthetic.json',
    'tests/integration/helpers/',
    'tests/utils/',
    'tsconfig.base.json',
    'apps/fieldops/',
    'config/ci/fieldops-android.json',
    'config/ci/mobile-fieldops-release-env-contract.json',
    'scripts/ci-hosted/fieldops-case-evidence.cjs',
    'scripts/ci-hosted/fieldops-fixture.cjs',
    'scripts/frontend/prepare-map-worker.js',
    'scripts/ops/ci/github-api.js',
    'scripts/ops/fieldops-release-contract.js',
    'scripts/ops/mobile/',
    'scripts/ops/workspace/bounded-sync-command.js',
    'scripts/ops/workspace/docker-runtime/git-metadata.js',
    '.github/workflows/fieldops-android-detox.yml',
    'apps/console/package.json',
    'apps/portal/package.json',
    'tests/e2e/fieldops-e2e-detox/',
  ]);
});

test('the strict verifier does not call the disposable-only spec', () => {
  expect(read('scripts/ops/verify-mobile-fieldops-strict.cjs')).not.toContain('test:e2e:fieldops');
});
