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
  'apps/console-v2/.prettierrc.json',
  'apps/console-v2/scripts/check-bundle-size.mjs',
  'config/dev/sweep-recipient-hosted.crt',
  'config/dev/sweep-recipient.crt',
  'packages/api/tsconfig.json',
  'packages/auth/tsconfig.json',
  'packages/config/tsconfig.json',
  'packages/ui/map-worker-asset.json',
  'packages/ui/tsconfig.json',
  'playwright.tenant-invite.config.ts',
  'scripts/edge/vendor-notices/saxes-5.0.1-LICENSE',
  'scripts/edge/verify-shared.js',
  'scripts/ops/db-connect-smoke.js',
  'scripts/ops/fieldops-release-contract.js',
  'scripts/ops/gates/hosted-ui-state.js',
  'scripts/ops/objectives-lint.js',
  'scripts/ops/preview/shared.js',
  'scripts/ops/workspace/bounded-sync-command.js',
  'scripts/ops/workspace/docker-runtime/git-metadata.js',
  'scripts/ops/workspace/preview-ownership.js',
  'scripts/ops/workspace/storage-schema-ready.js',
  'scripts/ops/workspace/supabase-runtime.js',
  'scripts/ops/workspace/trace-log.js',
  'scripts/ops/workspace/with-full-preview-stack.js',
  'scripts/qa/run-load-test.js',
  'scripts/tests/clear-next-cache.js',
  'scripts/tests/stop-port-listeners.js',
  'scripts/utils/cli-args.js',
  'scripts/utils/geocoding-policy.js',
  'scripts/utils/hash-url-target.js',
  'scripts/utils/load-public-env.js',
  'scripts/utils/organization-onboarding.js',
  'scripts/utils/resolve-local-web-server-port.js',
  'scripts/utils/webhook-ingest-policy.js',
  'tests/e2e/fieldops-e2e-detox/.detoxrc.js',
  'tests/e2e/fieldops-e2e-detox/android-window-hierarchy.cjs',
  'tests/e2e/fieldops-e2e-detox/android.init.gradle',
  'tests/e2e/fieldops-e2e-detox/boot-emulator.sh',
  'tests/e2e/fieldops-e2e-detox/gradle-failure.cjs',
  'tests/e2e/fieldops-e2e-detox/hosted-evidence.cjs',
  'tests/e2e/fieldops-e2e-detox/hosted-jest-environment.cjs',
  'tests/e2e/fieldops-e2e-detox/jest.detox.config.js',
  'tests/e2e/fieldops-e2e-detox/run-hosted-detox.sh',
  'tsconfig.base.json',
];

// Run the verdict step on a synthetic PR. `before` and `after` hold file contents at the fork point and the head.
function verdictFor(files, { before = {}, after = {}, comments = [] } = {}) {
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const forkPoint = 'c'.repeat(40);
  const event = { number: 17, base, eventHead: head };
  const api = {
    get: async route => route.startsWith('/compare/') ? { merge_base_commit: { sha: forkPoint } } :
      { number: event.number, state: 'open', head: { sha: head }, changed_files: files.length },
    list: async route => route.endsWith('/files') ? files : comments,
  };
  const trees = { [forkPoint]: before, [head]: after };
  const objects = {
    checkout: () => base,
    fetch: () => {},
    contents: (commit, names) => new Map(names.filter(name => Object.hasOwn(trees[commit], name))
      .map(name => [name, trees[commit][name]])),
  };
  return enforce(event, policy, api, objects);
}

function verdictWithoutReview(filename) {
  return verdictFor([{ filename, status: 'modified' }]);
}

test.each(criticalInputs)('changing %s requires a review verdict', async filename => {
  await expect(verdictWithoutReview(filename)).rejects.toThrow('Missing review verdict');
});

test.each([
  'scripts/tooling/i18n-literal-baseline-preview/synthetic.txt',
  'scripts/tooling/schema-inventory-from-migrations.js',
])('changing %s leaves the path outside the verdict requirement', async filename => {
  await expect(verdictFor([{ filename, status: 'modified' }], {
    before: { [filename]: 'before\n' },
    after: { [filename]: 'after\n' },
  })).resolves.toBe('No critical files changed');
});

const spec = 'apps/example/src/widget.spec.ts';
const sql = 'supabase/tests/pgtap/900_example.sql';
const cases = (...titles) => titles.map(title => `test('${title}', () => {});\n`).join('');
const pgtap = (planned, assertions) => `begin;\nselect plan(${planned});\n` +
  Array.from({ length: assertions }, (_, index) => `select ok(true, 'case ${index}');\n`).join('') + 'rollback;\n';

test.each([
  ['a deleted test file', [{ filename: spec, status: 'removed' }], { before: { [spec]: cases('one', 'two') } },
    spec + ': deleted test file (test cases 2)'],
  ['a test file renamed away from test paths', [{ filename: 'apps/example/src/widget.ts', previous_filename: spec,
    status: 'renamed' }], { before: { [spec]: cases('one') }, after: { 'apps/example/src/widget.ts': cases('one') } },
  spec + ' -> apps/example/src/widget.ts: renamed away from test paths (test cases 1)'],
  ['a moved test file that drops a case', [{ filename: 'tests/unit/widget.spec.ts', previous_filename: spec,
    status: 'renamed' }], { before: { [spec]: cases('one', 'two') }, after: { 'tests/unit/widget.spec.ts': cases('one') } },
  spec + ' -> tests/unit/widget.spec.ts: moved test file without all its cases (test cases 2), test cases 2 -> 1'],
  ['a lowered test case count', [{ filename: spec, status: 'modified' }],
    { before: { [spec]: cases('one', 'two') }, after: { [spec]: cases('one') } }, spec + ': test cases 2 -> 1'],
  ['a commented-out test case', [{ filename: spec, status: 'modified' }],
    { before: { [spec]: cases('one', 'two') }, after: { [spec]: cases('one') + '// ' + cases('two') } },
    spec + ': test cases 2 -> 1'],
  ['a removed assertion inside a kept test', [{ filename: spec, status: 'modified' }],
    { before: { [spec]: "test('one', () => { expect(1).toBe(1); });\n" }, after: { [spec]: cases('one') } },
    spec + ': test assertions 1 -> 0'],
  ['a lowered pgTAP plan', [{ filename: sql, status: 'modified' }],
    { before: { [sql]: pgtap(3, 3) }, after: { [sql]: pgtap(2, 3) } }, sql + ': pgTAP plan 3 -> 2'],
  ['a removed schema-qualified pgTAP assertion with an unchanged plan', [{ filename: sql, status: 'modified' }],
    { before: { [sql]: pgtap(3, 3).replace('select ok(', 'select extensions.ok(') },
      after: { [sql]: pgtap(3, 2) } }, sql + ': pgTAP assertions 3 -> 2'],
  ['an added schema-qualified pgTAP SKIP', [{ filename: sql, status: 'modified' }],
    { before: { [sql]: pgtap(3, 3) }, after: { [sql]: pgtap(3, 3) + "SELECT extensions.SKIP('later', 1);\n" } },
    sql + ': skip or focus markers 0 -> 1'],
  ['an added Playwright testIgnore entry', [{ filename: 'apps/example/playwright.config.ts', status: 'modified' }],
    { before: { 'apps/example/playwright.config.ts': "export default { testIgnore: ['legacy/**'] };\n" },
      after: { 'apps/example/playwright.config.ts': "export default { testIgnore: ['legacy/**', 'flaky/**'] };\n" } },
    'apps/example/playwright.config.ts: test ignore entries 1 -> 2'],
  ['a replacement Playwright testIgnore entry', [{ filename: 'apps/example/playwright.config.ts', status: 'modified' }],
    { before: { 'apps/example/playwright.config.ts': "export default { testIgnore: ['legacy/**'] };\n" },
      after: { 'apps/example/playwright.config.ts': "export default { testIgnore: ['**/*.spec.ts'] };\n" } },
    'apps/example/playwright.config.ts: test ignore entries 1 -> 1'],
  ['an added Jest testPathIgnorePatterns entry', [{ filename: 'apps/example/package.json', status: 'modified' }],
    { before: { 'apps/example/package.json': '{"jest":{}}\n' },
      after: { 'apps/example/package.json': '{"jest":{"testPathIgnorePatterns":["/widget/"]}}\n' } },
    'apps/example/package.json: test ignore entries 0 -> 1'],
])('%s needs a review verdict and names the files and counts', async (_, files, contents, detail) => {
  await expect(verdictFor(files, contents)).rejects.toThrow(
    'Missing review verdict\nTest changes that need the critical-change review:\n- ' + detail);
});

test.each([
  ['.skip', "test.skip('two', () => {});\n"],
  ['.only', "test.only('two', () => {});\n"],
  ['test.fixme', "test.fixme('two', () => {});\n"],
  ['test.todo', "test.todo('two');\n"],
  ['xit', "xit('two', () => {});\n"],
  ['xdescribe', "xdescribe('group', () => {});\n"],
  ['a describe .skip', "describe.skip('group', () => {});\n"],
  ['a Playwright serial group .skip', "test.describe.serial.skip('group', () => {});\n"],
])('adding %s needs a review verdict', async (_, marker) => {
  const files = [{ filename: spec, status: 'modified' }];
  await expect(verdictFor(files, { before: { [spec]: cases('one') }, after: { [spec]: cases('one') + marker } }))
    .rejects.toThrow(spec + ': skip or focus markers 0 -> 1');
});

test('adding focus when removing a skip still needs a verdict', async () => {
  const files = [{ filename: spec, status: 'modified' }];
  await expect(verdictFor(files, {
    before: { [spec]: "test.skip('one', () => {});\n" },
    after: { [spec]: "test.only('one', () => {});\n" },
  })).rejects.toThrow(spec + ': skip or focus markers 1 -> 1');
});

test.each(policy.guardLists)('changing the test guard or quarantine list %s needs a review verdict', async filename => {
  await expect(verdictFor([{ filename, status: 'modified' }]))
    .rejects.toThrow(filename + ': test guard or quarantine list changed');
});

test('a pure move whose cases appear at the new path stays non-critical', async () => {
  const files = [{ filename: 'tests/unit/widget.spec.ts', previous_filename: spec, status: 'renamed' }];
  await expect(verdictFor(files, { before: { [spec]: cases('one', 'two') },
    after: { 'tests/unit/widget.spec.ts': cases('one', 'two') } })).resolves.toBe('No critical files changed');
});

test('a move that keeps the count but replaces a case title needs a review verdict', async () => {
  const files = [{ filename: 'tests/unit/widget.spec.ts', previous_filename: spec, status: 'renamed' }];
  await expect(verdictFor(files, { before: { [spec]: cases('one', 'two') },
    after: { 'tests/unit/widget.spec.ts': cases('one', 'three') } })).rejects.toThrow('moved test file without all its cases');
});

test('adding a test file, a test case and an assertion stays non-critical', async () => {
  const added = 'apps/example/src/other.spec.ts';
  const files = [{ filename: spec, status: 'modified' }, { filename: added, status: 'added' }];
  await expect(verdictFor(files, {
    before: { [spec]: cases('one') },
    after: {
      [spec]: cases('one') + "test('two mentions test.skip in its title', () => { expect(2).toBe(2); });\n",
      [added]: cases('ordinary addition'),
    },
  })).resolves.toBe('No critical files changed');
});

test('adding a JavaScript regex with a quote preserves the cases and assertions that follow it', async () => {
  const original = "test('one', () => { expect(1).toBe(1); });\n";
  const regex = "const quoted = /[']/;\n";
  const files = [{ filename: spec, status: 'modified' }];
  await expect(verdictFor(files, { before: { [spec]: original },
    after: { [spec]: regex + original + cases('two') } })).resolves.toBe('No critical files changed');
});

test.each([
  ['an unknown status', { filename: spec, status: 'unknown' }, 'Invalid PR file inventory'],
  ['an incomplete rename', { filename: spec, status: 'renamed' }, 'Invalid PR file inventory'],
  ['missing file contents', { filename: spec, status: 'modified' }, 'Cannot read text for review verdict: ' + spec],
])('the verdict step fails closed on %s', async (_, file, error) => {
  await expect(verdictFor([file], { before: { [spec]: cases('one') } })).rejects.toThrow(error);
});

// #2178 retires settlement-count-rpc.spec.ts (its cases at :50 and :122) and fieldops-shell.spec.ts:160.
test('the #2178 test retirements need a review verdict', async () => {
  const settlement = 'tests/e2e/fieldops-mobile/regression-guards/settlement-count-rpc.spec.ts';
  const shell = 'tests/e2e/fieldops-mobile/fieldops-shell.spec.ts';
  const helper = 'tests/e2e/fieldops-mobile/helpers/app.ts';
  const shellCases = ['shell renders', 'bottom tab bar', 'clicking each tab', 'hamburger', 'long-press'];
  const files = [
    { filename: settlement, status: 'removed' },
    { filename: shell, status: 'modified' },
    { filename: helper, status: 'modified' },
  ];
  const before = {
    [settlement]: cases('App.tsx source lock', 'calls record_settlement_count_v1') +
      "test.skip(process.env.CI === undefined, 'needs the app');\n",
    [shell]: cases(...shellCases, 'ui_me_v1 load keeps the shell mounted'),
    [helper]: 'export async function openShell(page) {\n  await page.goto("/");\n}\n',
  };
  const after = { [shell]: cases(...shellCases), [helper]: 'export async function openShell(page) {}\n' };
  const comments = [{ id: 1, body: 'Review notes', user: { id: 1 }, created_at: '2026-12-08T00:00:00Z',
    updated_at: '2026-12-08T00:00:00Z' }];
  await expect(verdictFor(files, { before, after, comments })).rejects.toThrow(
    'Missing review verdict\nTest changes that need the critical-change review:\n' +
    '- ' + settlement + ': deleted test file (test cases 2)\n' +
    '- ' + shell + ': test cases 6 -> 5');
});
