const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { enforce, readPolicy } = require('../../../scripts/ci-hosted/review-verdict.cjs');
const policy = readPolicy(require('../../../config/ci/critical-paths.json'));

test('the CI review verdict self-check passes with synthetic PRs and Git trees', () => {
  const helper = path.resolve(__dirname, '../../../scripts/ci-hosted/review-verdict.cjs');
  const output = execFileSync(process.execPath, [helper, '--self-check'], { encoding: 'utf8' });
  expect(output.trim()).toBe('Review verdict self-checks passed');
});

const criticalInputs = [
  'config/dev/console-v2-readout.json',
  'config/dev/sweep-roles.json',
  'config/docs/ssot-critical-docs.json',
  'config/ops/online-index-phases.json',
  'config/tooling/jest.shared.js',
  'scripts/edge/fixtures/label-renderer-preview/index.ts',
  'scripts/frontend/landing-shared-tokens.js',
  'scripts/frontend/prepare-map-worker.js',
  'scripts/ops/mobile/fieldops-android-ci.sh',
  'scripts/ops/mobile/fieldops-expo-peer-resolver.cjs',
  'scripts/ops/mobile/fieldops-play-internal.cjs',
  'scripts/ops/mobile/run-fieldops-expo.js',
  'scripts/ops/pr-validation-focused-common.js',
  'scripts/ops/pr-validation-focused-isolation.js',
  'scripts/ops/pr-validation-focused-policy.js',
  'scripts/ops/vercel/fieldops-dev-hosting.js',
  'scripts/ops/workspace/docker-runtime/redaction.js',
  'scripts/ops/workspace/preview-project.js',
  'scripts/qa/verify-dev-edge-smoke.cjs',
  'scripts/qa/verify-dev-edge-startup.cjs',
  'scripts/tests/bootstrap/lib/integration-fixtures.js',
  'scripts/tests/bootstrap/online-index-fixtures.js',
  'scripts/tests/bootstrap/online-index-fixtures.test.js',
  'scripts/tests/run-integration-cloud.js',
  'scripts/tooling/i18n-literal-baseline/synthetic.txt',
  'scripts/tooling/i18n-literal-baseline/apps/example/src/nested/literal-example.tsx.txt',
  'scripts/tooling/i18n-literal-guard.js',
  'scripts/utils/jwt.js',
  'scripts/utils/pg-pool-guard.js',
  'scripts/utils/production-mutation-guard.js',
  'scripts/utils/resolve-db-url.js',
];

function verdictWithoutReview(filename) {
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const event = { number: 17, base, eventHead: head };
  const api = {
    get: async () => ({ number: event.number, state: 'open', head: { sha: head }, changed_files: 1 }),
    list: async route => route.endsWith('/files') ? [{ filename, status: 'modified' }] : [],
  };
  return enforce(event, policy, api, { checkout: () => base });
}

test.each(criticalInputs)('changing %s requires a review verdict', async filename => {
  await expect(verdictWithoutReview(filename)).rejects.toThrow('Missing review verdict');
});

test.each([
  'scripts/tooling/i18n-literal-baseline-preview/synthetic.txt',
  'scripts/tooling/schema-inventory-from-migrations.js',
])('changing %s leaves the path outside the verdict requirement', async filename => {
  await expect(verdictWithoutReview(filename)).resolves.toBe('No critical files changed');
});
