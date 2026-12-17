const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { enforce, matchesCriticalPath, readPolicy } = require('../../../scripts/ci-hosted/review-verdict.cjs');
const policy = readPolicy(require('../../../config/ci/critical-paths.json'));

test('the CI review verdict self-check passes with synthetic PRs and Git trees', () => {
  const helper = path.resolve(__dirname, '../../../scripts/ci-hosted/review-verdict.cjs');
  const output = execFileSync(process.execPath, [helper, '--self-check'], { encoding: 'utf8' });
  expect(output.trim()).toBe('Review verdict self-checks passed');
});

// Keep matcher examples separate from executable gate dependencies.
const examples = require('./review-verdict-paths.json');
const criticalInputs = [
  ...examples.critical,
  // production
  'apps/fieldops/app.config.ts',
  'apps/fieldops/eas.json',
  'config/certs/supabase-prod-ca-2021.crt',
  'config/edge/functions.json',
  'scripts/deploy/require-ci-gate.sh',
  'supabase/config.toml',
  // secrets
  'apps/console-v2/src/lib/external-intake-token-handoff.ts',
  'apps/console-v2/src/modules/integrations/secret-redaction.ts',
  'apps/fieldops/src/mobile-jwt.ts',
  // realData
  'apps/console/app/api/shipments/route.ts',
  'apps/console/proxy.ts',
  'apps/portal/proxy.ts',
  'apps/shared/security-middleware.ts',
  'packages/api/src/server.ts',
  'packages/auth/src/session.ts',
  'packages/config/schemas/access-policy.ts',
  'supabase/functions/shipments/index.ts',
  'supabase/migrations/20260101000000_example.sql',
  // safetyRules
  'apps/fieldops/src/mobile-v2-pod-policy.ts',
  'apps/fieldops/src/mobile-v2-pre-shift-gate-screen.tsx',
  'apps/fieldops/src/vision-pod-policy.ts',
  // releaseGates
  '.github/workflows/public-ci.yml',
  '.github/workflows/dev-container-images.yml',
  '.github/workflows/nightly.yml',
  'AGENTS.md',
  'CODEOWNERS',
  'DELIVERY.md',
  'apps/console-v2/vitest.config.ts',
  'apps/console-v2/src/test/setup.ts',
  'config/ci/critical-paths.json',
  'eslint.config.mjs',
  'config/tooling/eslint.fieldops.js',
  'config/tooling/eslint-plugin-fieldops/index.js',
  'config/ci/file-cost-policy.json',
  'config/ci/ci-cost-gaps.json',
  'config/deploy/destructive-migrations.json',
  'config/docs/ssot-critical-docs.json',
  'config/tooling/jest.bootstrap.js',
  'config/tooling/jest.config.js',
  'config/tooling/jest.config.unit.js',
  'config/tooling/jest.runtime-env-isolation.js',
  'config/tooling/jest.shared.js',
  'playwright.config.ts',
  'playwright.tenant-invite.config.ts',
  'scripts/ci-hosted/review-verdict.cjs',
  'scripts/edge/deploy-frozen-edge.cjs',
  'scripts/edge/prepare-frozen-lock-fixture.sh',
  'scripts/edge/verify-frozen-lock.cjs',
  'scripts/edge/verify-label-renderer-preview.cjs',
  'scripts/edge/verify-shared.js',
  'scripts/ops/ci/ui-flake-quarantine.js',
  'scripts/ops/fieldops-release-contract.js',
  'scripts/ops/gates/hosted-ui-state.js',
  'scripts/ops/mobile/fieldops-android-ci.sh',
  'scripts/ops/mobile/fieldops-play-internal.cjs',
  'scripts/ops/objectives-lint.js',
  'scripts/ops/pr-validation-focused-common.js',
  'scripts/ops/pr-validation-focused-isolation.js',
  'scripts/ops/pr-validation-focused-policy.js',
  'scripts/ops/vercel/validate-build.js',
  'scripts/qa/verify-dev-edge-smoke.cjs',
  'scripts/qa/verify-dev-edge-startup.cjs',
  'scripts/tests/bootstrap/online-index-fixtures.test.js',
  'scripts/tests/run-integration-cloud.js',
  'scripts/tests/run-pgtap-cloud.js',
  'scripts/tooling/check-structure.js',
  'scripts/tooling/docs-ssot-lint.js',
  'scripts/tooling/i18n-literal-baseline/synthetic.txt',
  'scripts/tooling/i18n-literal-baseline/apps/example/src/nested/literal-example.tsx.txt',
  'scripts/tooling/i18n-literal-guard.js',
  'scripts/tooling/lint-frontend.js',
  'scripts/tooling/lint-npm-scripts.js',
  'scripts/tooling/validate-api-ingress-worker.js',
  'tests/e2e/fieldops-e2e-detox/.detoxrc.js',
  'tests/e2e/fieldops-e2e-detox/jest.detox.config.js',
  'tests/unit/ops/e2e-zero-waitfortimeout.test.js',
  'tests/unit/ops/edge-frozen-lock.test.js',
  'tests/unit/ops/hosted-jest-failure-summary.test.js',
  'tests/unit/ops/hosted-ci-timing.test.js',
  'tests/unit/ops/hosted-pgtap-shard-balance.test.js',
  'tests/unit/ops/hosted-workflow-budget.test.js',
  'tests/unit/ops/main-fast-guard-workflow.test.js',
  'tests/unit/ops/nightly-full-hosted-dispatch.test.js',
  'tests/unit/ops/nightly-full-hosted-shards.test.js',
  'tests/unit/ops/nightly-full.fixture.js',
  'tests/unit/ops/nightly-full.test.js',
  'tests/unit/ops/review-verdict.test.js',
  'tests/unit/ops/review-verdict-paths.json',
  'tests/unit/ops/suite-coverage.test.js',
  'tests/unit/ops/ui-flake-quarantine.test.js',
  'tests/unit/ops/workspace-tia.test.js',
  'tests/unit/ops/nightly-workflow.test.js',
  'tests/unit/ops/public-ci-workflow-evidence.test.js',
  'tests/unit/ops/public-ci-workflow-gates.test.js',
  'tests/unit/ops/public-ci-workflow.fixture.js',
  'tests/unit/ops/public-ci-workflow.test.js',
  'tests/unit/ops/unit-layer-purity.test.js',
  'tests/unit/ops/workflow-timeout-limits.test.js',
  'tooling/delivery/delivery_github.py',
  'tooling/delivery/refresh_pr_ci.py',
  // hostNetworkFirewall
  'apps/console-v2/src/lib/hosted-redirect.ts',
  'apps/console/next.config.js',
  'apps/fieldops/plugins/with-fieldops-android-cleartext.js',
  'apps/portal/next.config.js',
  'apps/shared/security-headers.js',
  'apps/shared/tenant-user-invite-origin.js',
  'scripts/ops/shared/api-ingress-public-host.js',
  'scripts/ops/verify-api-caller-guarded-egress-proxy.js',
  'supabase/templates/recovery.html',
  'tooling/apps/api-ingress-worker/src/index.ts',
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

test('CODEOWNERS opening comment aligns with the main ruleset and critical-change review rule', () => {
  const codeownersPath = path.resolve(__dirname, '../../../CODEOWNERS');
  const lines = fs.readFileSync(codeownersPath, 'utf8').split(/\r?\n/);
  const headerLines = [];
  for (const line of lines) {
    if (!line.startsWith('#')) break;
    headerLines.push(line);
  }
  const header = headerLines.join('\n');

  expect(header).not.toMatch(/need a code-owner approval/i);
  expect(header).toMatch(/assign code ownership/i);
  expect(header).toContain('require_code_owner_review: false');
  expect(header).toContain('required_approving_review_count: 0');
  expect(header).toContain('AGENTS.md#critical-changes-the-only-changes-that-get-a-review');
  expect(header).toContain('DELIVERY.md#branching-and-merging');
  expect(header).toContain('ci-gate');
  expect(lines).toContain('/CODEOWNERS                           @MasarX/platform-ops');
});

test.each(criticalInputs)('changing %s requires a review verdict', async filename => {
  expect(matchesCriticalPath(policy, filename)).toBe(true);
  await expect(verdictWithoutReview(filename)).rejects.toThrow('Missing review verdict');
});

test.each([
  'docs/guides/TESTING_GUIDE.md',
  // UI components (server is the exposure boundary per r56 §3)
  'apps/fieldops/App.tsx',
  'apps/console-v2/src/shell/UserMenuDrawer.tsx',
  'apps/console-v2/src/modules/integrations/credentials.tsx',
  'apps/console/app/security/token-rotation/page.tsx',
  'packages/ui/src/access-policy-editor.tsx',
  'packages/ui/src/access-policy-page.tsx',
  // Non-gate build/formatter/test-helper configs
  'tsconfig.base.json',
  'apps/console-v2/.prettierrc.json',
  'apps/console-v2/vite.config.ts',
  'apps/fieldops/babel.config.js',
  'config/tooling/jest.worker-url-transformer.js',
  'tests/ui/setup.ts',
  // Ordinary edits to UI, feature and fixture tests
  'tests/ui/portal-shipment-list.test.tsx',
  'tests/unit/shipment-create-schema.test.ts',
  'tests/unit/ops/recurring-shipment-template-bootstrap.test.js',
  // DEV/local/QA/internal tooling scripts (outside public ingress & CI-executed scripts)
  ...examples.ordinary,
  'tooling/delivery/pr_hour.py',
])('changing %s leaves the path outside the verdict requirement', async filename => {
  expect(matchesCriticalPath(policy, filename)).toBe(false);
  await expect(verdictWithoutReview(filename)).resolves.toBe('No critical files changed');
});
