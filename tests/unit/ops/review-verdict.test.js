const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { classifyChanges, inventoryChanges, enforce, matchesCriticalPath, readPolicy } = require('../../../scripts/ci-hosted/review-verdict.cjs');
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
  'CODEOWNERS',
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
  'tests/unit/ops/nightly-full.test.js',
  'tests/unit/ops/review-verdict.test.js',
  'tests/unit/ops/review-verdict-paths.json',
  'tests/unit/ops/suite-coverage.test.js',
  'tests/unit/ops/ui-flake-quarantine.test.js',
  'tests/unit/ops/workspace-tia.test.js',
  'tests/unit/ops/nightly-workflow.test.js',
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
  return verdictFor([{ filename, status: 'modified' }], {
    before: { [filename]: 'before\n' },
    after: { [filename]: 'after\n' },
  });
}

test.each(criticalInputs)('changing %s requires a review verdict', async filename => {
  expect(matchesCriticalPath(policy, filename)).toBe(true);
  await expect(verdictWithoutReview(filename)).rejects.toThrow('Missing review verdict');
});

test.each([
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
  'tooling/delivery/ci_slot.py',
])('changing %s leaves the path outside the verdict requirement', async filename => {
  expect(matchesCriticalPath(policy, filename)).toBe(false);
  await expect(verdictWithoutReview(filename)).resolves.toBe('No critical files changed');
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
  ['fit', "fit('two', () => {});"],
  ['fdescribe', "fdescribe('group', () => {});"],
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

const brand = 'tests/unit/brand-celebration.test.tsx';
const palette = rows => `test.each([${rows}] as const)("palette %s", mode => {});`;
const both = palette('"light", "dark"');

function moveBrand(filename, after = both) {
  return verdictFor([{ filename, previous_filename: brand, status: 'renamed' }],
    { before: { [brand]: both }, after: { [filename]: after } });
}

test('a move within tests that loses discovery needs review', async () => {
  await expect(moveBrand('tests/unit/brand-celebration.tsx')).rejects.toThrow('renamed away from test paths');
});

test('a discoverable move keeps reordered parameterized cases', async () => {
  await expect(moveBrand('tests/unit/moved.test.tsx', palette('"dark", "light"')))
    .resolves.toBe('No critical files changed');
});

test('a move cannot replace a parameterized case with a duplicate', async () => {
  await expect(moveBrand('tests/unit/moved.test.tsx', palette('"light", "light"')))
    .rejects.toThrow('moved test file without all its cases');
});

test.each([
  ['test.each', both, palette('"light"')],
  ['it.each', "it.each([[1, 2], [3, 4]])('pair', fn)", "it.each([[1, 2]])('pair', fn)"],
  ['describe.each', "describe.each([{a: 1, b: 2}, {a: 2}])('suite', fn)", "describe.each([{a: 2}])('suite', fn)"],
])('removing a row from %s needs review', async (_, before, after) => {
  await expect(verdictFor([{ filename: brand, status: 'modified' }],
    { before: { [brand]: before }, after: { [brand]: after } })).rejects.toThrow('test cases 2 -> 1');
});

test.each([
  ["'legacy'", "'legacy|widget'"],
  ['/legacy/', '/legacy|widget/'],
  ['[/[a,b]/]', '[/[a,b]/i]'],
])('changing testIgnore from %s needs review', async (before, after) => {
  const filename = 'apps/example/playwright.config.ts';
  const config = value => ({ [filename]: `export default { testIgnore: ${value} };` });
  await expect(verdictFor([{ filename, status: 'modified' }], { before: config(before), after: config(after) }))
    .rejects.toThrow('test ignore entries 1 -> 1');
});

test('path-only callers can classify plain paths and REST file records without Git reads', () => {
  expect(classifyChanges(['docs/example.md'], policy).critical.length).toBe(0);
  expect(classifyChanges([{ filename: spec, status: 'removed' }], policy).critical[0]).toBe(spec);
  expect(classifyChanges(['package.json'], policy).manifests[0]).toBe('package.json');
  expect(classifyChanges(['supabase/config.toml'], policy).critical[0]).toBe('supabase/config.toml');
});

test('the content inventory compares both trees', () => {
  const inventory = inventoryChanges([{ filename: brand, status: 'modified' }], policy);
  const objects = { contents: commit => new Map([[brand, commit === 'before' ? both : palette('"light"')]]) };
  expect(classifyChanges(inventory, policy, objects, 'before', 'after').critical[0]).toBe(brand);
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
