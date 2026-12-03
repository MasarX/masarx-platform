'use strict';
const { execFileSync } = require('node:child_process');

const gates = ['database', 'typecheck', 'unit', 'ui', 'build_console', 'build_portal', 'build_landing', 'e2e'];
const state = (value, journeys = Object.fromEntries(Object.keys(journeyInputs).map(gate => [gate, value]))) => ({
  ...Object.fromEntries(gates.map(gate => [gate, value])),
  ...journeys,
});
const cdPaths = new Set([
  '.github/workflows/deploy.yml',
  '.github/workflows/release-on-tag.yml',
  'tests/unit/ops/dev-db-dry-run-workflow.test.js',
  'tests/unit/ops/release-tag-types.test.js',
  'tests/unit/ops/release-workflow.test.js',
]);
const sharedInputs = [
  /^(?:\.github|scripts\/ci-hosted|config|packages)\/|(?:^|\/)\.yarn\//,
  /(?:^|\/)(?:[^/]*manifest[^/]*\.(?:jsonc?|ya?ml|toml|xml)|(?:package|project|deno|composer)\.jsonc?|[^/]+\.webmanifest)$/i,
  /(?:^|\/)(?:[^/]+\.lock(?:\.[^/]+)?|(?:[^/]+-)?lock\.[^/]+|bun\.lockb|npm-shrinkwrap\.json|pnpm-workspace\.ya?ml)$/i,
  /(?:^|\/)(?:\.npmrc|\.yarnrc(?:\.[^/]+)?|\.pnpmfile\.[^/]+|\.gitattributes|cargo\.toml|pyproject\.toml|requirements[^/]*\.txt|gemfile|go\.(?:mod|sum))$/i,
];
// The persisted-state legs all use the disposable Supabase stack.
const disposableBackendInputs = [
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
];
const signedInBrowserInputs = [
  ...disposableBackendInputs,
  '.github/actions/ci-workspace-dependencies/',
  '.github/workflows/signed-in-browser.yml',
  'playwright.fieldops.config.ts',
  'tsconfig.json',
  'tests/e2e/utils/',
  'apps/console/',
  'apps/portal/',
  'apps/shared/',
];
const fieldopsInputs = [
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
];
const fieldopsDriverInputs = [
  ...signedInBrowserInputs,
  'apps/console-v2/',
  '.github/actions/ci-chromium/',
  'scripts/ci-hosted/console-v2-readiness-fixture.cjs',
  'scripts/ci-hosted/console-v2-readiness-report.cjs',
  'scripts/ci-hosted/deny-egress.cjs',
  'scripts/ci-hosted/dev-e2e-reporter.cjs',
  'scripts/ci-hosted/playwright.console-hosted.cjs',
  'scripts/ci-hosted/playwright.console-live.config.cjs',
  'scripts/edge/functions-registry.js',
  'scripts/edge/sync-shared.js',
  ...fieldopsInputs,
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
];
const fieldopsAndroidWritesInputs = [
  ...disposableBackendInputs,
  ...fieldopsInputs,
  '.github/workflows/fieldops-android-detox.yml',
  'apps/console/package.json',
  'apps/portal/package.json',
  'tests/e2e/fieldops-e2e-detox/',
];
const fieldopsAndroidDetoxInputs = [
  '.github/workflows/fieldops-android-ci.yml',
  '.github/workflows/fieldops-android-detox.yml',
  '.github/workflows/public-ci.yml',
  '.nvmrc',
  'apps/fieldops/',
  'config/ci/',
  'package.json',
  'package-lock.json',
  'packages/',
  'scripts/ci-hosted/',
  'scripts/ci/nightly-local.cjs',
  'scripts/ops/ci/',
  'scripts/ops/mobile/',
  'scripts/ops/workspace/edge-db-jwt.js',
  'supabase/config.toml',
  'supabase/migrations/',
  'tests/e2e/fieldops-e2e-detox/',
  'tests/integration/helpers/',
  'tests/utils/',
];

const journeyInputs = {
  signed_in_browser: fieldopsDriverInputs,
  fieldops_android_detox: fieldopsAndroidDetoxInputs,
  fieldops_android_detox_writes: fieldopsAndroidWritesInputs,
};

const touches = (files, inputs) => files.some(file => inputs.some(input =>
  input.endsWith('/') ? file.startsWith(input) : file === input));

function select(files, event = 'pull_request') {
  if (!files || event !== 'pull_request') return state(true);
  const journeys = Object.fromEntries(Object.entries(journeyInputs)
    .map(([gate, inputs]) => [gate, touches(files, inputs)]));
  const cdFiles = files.filter(file => cdPaths.has(file)).length;
  const cdOnly = cdFiles > 0 && cdFiles === files.length;
  const affected = state(false, journeys);
  affected.database = cdFiles > 0 && !cdOnly;
  for (const file of files) {
    if (sharedInputs.some(pattern => pattern.test(file))) return { ...state(true, journeys), database: !cdOnly };
    if (file.startsWith('supabase/')) affected.database = affected.unit = true;
    else if (file.startsWith('apps/')) {
      const [, app] = file.split('/');
      affected.typecheck = affected.unit = affected.ui = true;
      if (app === 'console' || app === 'portal') affected[`build_${app}`] = true;
      else if (app === 'landing') affected.build_landing = affected.e2e = true;
      else if (app === 'fieldops') {
        // FieldOps has no hosted build target.
        affected.build_console = affected.build_portal = affected.build_landing = true;
      } else return state(true, journeys);
    } else if (file === 'scripts/frontend/design-speed-budgets.cjs') {
      affected.unit = affected.build_console = affected.build_portal = affected.e2e = true;
    } else if (file.startsWith('tests/speed-e2e/')) {
      affected.build_console = affected.build_portal = true;
    } else if (/^docs\/marketing\/(?:landing-v2|brand)\/|^scripts\/frontend\/(?:build|serve)-landing\.js$/.test(file)) {
      affected.unit = affected.build_landing = affected.e2e = true;
    } else if (/^scripts\/qa\/verify-dev-edge-(?:startup|smoke)\.cjs$/.test(file)) affected.unit = true;
    else if (/^tests\/unit\/app-[^/]+\.test\.tsx$/.test(file)) affected.unit = affected.ui = true;
    else if (/^(?:tests\/unit|docs)\//.test(file) || /^[^/]+\.md$/i.test(file)) affected.unit = true;
    else if (file.startsWith('tests/ui/')) affected.unit = affected.ui = true;
    else if (file.startsWith('tests/preview-sweep/')) affected.ui = true;
    else if (/^tests\/landing-e2e\/|^playwright\.landing\.config\.ts$/.test(file)) affected.unit = affected.e2e = true;
    else return state(true, journeys);
  }
  return affected;
}

function selectPreviewSweep(files, event = 'pull_request') {
  if (!files || event !== 'pull_request') return true;
  return files.some(file => sharedInputs.some(pattern => pattern.test(file))
    || (!/^(?:apps\/(?:fieldops|landing)|tests\/ui)\//.test(file) && select([file]).ui));
}

function changedPaths(base, read = execFileSync) {
  if (!/^[a-f0-9]{40}$/.test(base || '')) throw new Error('Invalid change-selection base');
  const raw = read('git', ['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'], {
    maxBuffer: 4 * 1024 * 1024, timeout: 30000,
  });
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  if (text && !text.endsWith('\0')) throw new Error('Incomplete changed path list');
  return text ? text.slice(0, -1).split('\0') : [];
}

if (require.main === module) {
  let files;
  try { files = changedPaths(process.argv[2]); }
  catch { console.error('Changed paths unavailable; running every job.'); }
  for (const [gate, enabled] of Object.entries(select(files, process.env.GITHUB_EVENT_NAME))) {
    console.log(`${gate}=${enabled}`);
  }
  console.log('preview_sweep=' + selectPreviewSweep(files, process.env.GITHUB_EVENT_NAME));
}
module.exports = { changedPaths, journeyInputs, select, selectPreviewSweep };
