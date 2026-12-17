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

// Run the verdict step on a synthetic PR. `before` and `after` hold file contents at the fork point and the head.
function verdictFor(files, { before = {}, after = {}, comments = [] } = {}) {
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const forkPoint = 'c'.repeat(40);
  const event = { number: 17, base, eventHead: head, merge: 'd'.repeat(40) };
  const api = {
    get: async route => route.startsWith('/compare/') ? { merge_base_commit: { sha: forkPoint } } :
      { number: event.number, state: 'open', head: { sha: head }, changed_files: files.length },
    list: async route => route.endsWith('/files') ? files : comments,
  };
  const trees = { [forkPoint]: before, [head]: after, [base]: before, [event.merge]: after };
  const objects = {
    checkout: () => base,
    mergeFiles: () => files,
    fetch: () => {},
    files: commit => Object.keys(trees[commit]),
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
  // DEV/local/QA/internal tooling scripts (outside public ingress & CI-executed scripts)
  ...examples.ordinary,
  'tooling/delivery/pr_hour.py',
])('changing %s leaves the path outside the verdict requirement', async filename => {
  expect(matchesCriticalPath(policy, filename)).toBe(false);
  await expect(verdictWithoutReview(filename)).resolves.toBe('No critical files changed');
});

test.each([
  'tests/ui/setup.ts',
  'tests/ui/portal-shipment-list.test.tsx',
  'tests/unit/shipment-create-schema.test.ts',
  'tests/unit/ops/recurring-shipment-template-bootstrap.test.js',
])('pure test additions to %s stay non-critical while modifying existing lines requires a verdict', async filename => {
  expect(matchesCriticalPath(policy, filename)).toBe(false);
  await expect(verdictFor([{ filename, status: 'modified' }], {
    before: { [filename]: "test('one', () => { expect(1).toBe(1); });\n" },
    after: { [filename]: "test('one', () => { expect(1).toBe(1); });\ntest('two', () => { expect(2).toBe(2); });\n" },
  })).resolves.toBe('No critical files changed');
  await expect(verdictWithoutReview(filename)).rejects.toThrow('Missing review verdict');
});

const spec = 'apps/example/src/widget.spec.ts';
const sql = 'supabase/tests/pgtap/900_example.sql';
const cases = (...titles) => titles.map(title => `test('${title}', () => {});\n`).join('');
const pgtap = (planned, assertions) => `begin;\nselect plan(${planned});\n` +
  Array.from({ length: assertions }, (_, index) => `select ok(true, 'case ${index}');\n`).join('') + 'rollback;\n';

test.each([
  ['a deleted test file', [{ filename: spec, status: 'removed' }], { before: { [spec]: cases('one', 'two') } },
    spec + ': deleted test file'],
  ['a test file renamed away from test paths', [{ filename: 'apps/example/src/widget.ts', previous_filename: spec,
    status: 'renamed' }], { before: { [spec]: cases('one') }, after: { 'apps/example/src/widget.ts': cases('one') } },
  spec + ' -> apps/example/src/widget.ts: renamed away from test paths'],
  ['a moved test file that drops a case', [{ filename: 'tests/unit/widget.spec.ts', previous_filename: spec,
    status: 'renamed' }], { before: { [spec]: cases('one', 'two') }, after: { 'tests/unit/widget.spec.ts': cases('one') } },
  spec + ' -> tests/unit/widget.spec.ts: moved test file without all its cases (existing test lines modified or removed)'],
  ['a lowered test case count', [{ filename: spec, status: 'modified' }],
    { before: { [spec]: cases('one', 'two') }, after: { [spec]: cases('one') } },
    spec + ': existing test lines modified or removed'],
  ['a commented-out test case', [{ filename: spec, status: 'modified' }],
    { before: { [spec]: cases('one', 'two') }, after: { [spec]: cases('one') + '// ' + cases('two') } },
    spec + ': existing test lines modified or removed'],
  ['a removed assertion inside a kept test', [{ filename: spec, status: 'modified' }],
    { before: { [spec]: "test('one', () => { expect(1).toBe(1); });\n" }, after: { [spec]: cases('one') } },
    spec + ': existing test lines modified or removed'],
  ['a lowered pgTAP plan', [{ filename: sql, status: 'modified' }],
    { before: { [sql]: pgtap(3, 3) }, after: { [sql]: pgtap(2, 3) } },
    sql + ': existing test lines modified or removed'],
  ['a removed schema-qualified pgTAP assertion with an unchanged plan', [{ filename: sql, status: 'modified' }],
    { before: { [sql]: pgtap(3, 3).replace('select ok(', 'select extensions.ok(') },
      after: { [sql]: pgtap(3, 2) } },
    sql + ': existing test lines modified or removed'],
  ['an added schema-qualified pgTAP SKIP', [{ filename: sql, status: 'modified' }],
    { before: { [sql]: pgtap(3, 3) }, after: { [sql]: pgtap(3, 3) + "SELECT extensions.SKIP('later', 1);\n" } },
    sql + ': disallowed addition in SQL test (pgTAP skip marker)'],
  ['an added Playwright testIgnore entry', [{ filename: 'apps/example/playwright.config.ts', status: 'modified' }],
    { before: { 'apps/example/playwright.config.ts': "export default { testIgnore: ['legacy/**'] };\n" },
      after: { 'apps/example/playwright.config.ts': "export default { testIgnore: ['legacy/**', 'flaky/**'] };\n" } },
    'apps/example/playwright.config.ts: test runner config changed'],
  ['a replacement Playwright testIgnore entry', [{ filename: 'apps/example/playwright.config.ts', status: 'modified' }],
    { before: { 'apps/example/playwright.config.ts': "export default { testIgnore: ['legacy/**'] };\n" },
      after: { 'apps/example/playwright.config.ts': "export default { testIgnore: ['**/*.spec.ts'] };\n" } },
    'apps/example/playwright.config.ts: test runner config changed'],
])('%s needs a review verdict and names the files and details', async (_, files, contents, detail) => {
  await expect(verdictFor(files, contents)).rejects.toThrow(
    'Missing review verdict\nTest changes that need the critical-change review:\n- ' + detail);
});

test('an added Jest testPathIgnorePatterns entry in package.json needs a review verdict', async () => {
  await expect(verdictFor([{ filename: 'apps/example/package.json', status: 'modified' }], {
    before: { 'apps/example/package.json': '{"jest":{}}\n' },
    after: { 'apps/example/package.json': '{"jest":{"testPathIgnorePatterns":["/widget/"]}}\n' },
  })).rejects.toThrow('Missing review verdict');
});

test.each([
  ['.skip', "test.skip('two', () => {});\n"],
  ['.skipIf', "test.skipIf(true)('two', () => {});\n"],
  ['.runIf', "test.runIf(false)('two', () => {});\n"],
  ['.fails', "test.fails('two', () => {});\n"],
  ['.only', "test.only('two', () => {});\n"],
  ['test.fixme', "test.fixme('two', () => {});\n"],
  ['test.todo', "test.todo('two');\n"],
  ['xit', "xit('two', () => {});\n"],
  ['xdescribe', "xdescribe('group', () => {});\n"],
  ['fit', "fit('two', () => {});\n"],
  ['fdescribe', "fdescribe('group', () => {});\n"],
  ['a describe .skip', "describe.skip('group', () => {});\n"],
  ['a Playwright serial group .skip', "test.describe.serial.skip('group', () => {});\n"],
])('adding %s needs a review verdict', async (_, marker) => {
  const files = [{ filename: spec, status: 'modified' }];
  await expect(verdictFor(files, { before: { [spec]: cases('one') }, after: { [spec]: cases('one') + marker } }))
    .rejects.toThrow('Missing review verdict');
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

test('a discoverable pure move stays non-critical while modifying moved lines needs review', async () => {
  await expect(moveBrand('tests/unit/moved.test.tsx')).resolves.toBe('No critical files changed');
  await expect(moveBrand('tests/unit/moved.test.tsx', palette('"light", "light"')))
    .rejects.toThrow('moved test file without all its cases');
});

test.each([
  ['test.each', both, palette('"light"')],
  ['it.each', "it.each([[1, 2], [3, 4]])('pair', fn)", "it.each([[1, 2]])('pair', fn)"],
  ['describe.each', "describe.each([{a: 1, b: 2}, {a: 2}])('suite', fn)", "describe.each([{a: 2}])('suite', fn)"],
])('removing a row from %s needs review', async (_, before, after) => {
  await expect(verdictFor([{ filename: brand, status: 'modified' }],
    { before: { [brand]: before }, after: { [brand]: after } })).rejects.toThrow('existing test lines modified or removed');
});

test.each([
  ["'legacy'", "'legacy|widget'"],
  ['/legacy/', '/legacy|widget/'],
  ['[/[a,b]/]', '[/[a,b]/i]'],
])('changing testIgnore from %s needs review', async (before, after) => {
  const filename = 'apps/example/playwright.config.ts';
  const config = value => ({ [filename]: `export default { testIgnore: ${value} };` });
  await expect(verdictFor([{ filename, status: 'modified' }], { before: config(before), after: config(after) }))
    .rejects.toThrow('test runner config changed');
});

test('path-only callers can classify plain paths and REST file records without Git reads', () => {
  expect(classifyChanges(['docs/example.md'], policy).critical.length).toBe(0);
  expect(classifyChanges([{ filename: spec, status: 'removed' }], policy).critical[0]).toBe(spec);
  expect(classifyChanges(['package.json'], policy).manifests[0]).toBe('package.json');
  expect(classifyChanges(['supabase/config.toml'], policy).critical[0]).toBe('supabase/config.toml');
});

test('the content inventory compares both trees and fails closed on a missing blob', () => {
  const files = [{ filename: brand, status: 'modified' }];
  const { reads } = inventoryChanges(files, policy);
  expect([...reads.before]).toEqual([brand]);
  expect([...reads.after]).toEqual([brand]);
  const before = { [brand]: both };
  expect(() => classifyChanges(files, policy, { before, after: {} })).toThrow('Cannot read text');
  expect(classifyChanges(files, policy, { before, after: { [brand]: palette('"light"') } }).critical).toEqual([brand]);
});

test('a pure move whose cases appear unchanged at the new path stays non-critical', async () => {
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
    '- ' + settlement + ': deleted test file\n' +
    '- ' + shell + ': existing test lines modified or removed\n' +
    '- ' + helper + ': existing test lines modified or removed');
});

const typedFile = 'tests/unit/fieldops/mobile-v2-native-status-bar-1440.test.ts';
const typed = 'it.each<MobileV2ThemeKey>(["light", "dark", "hivis"])("%s theme sets the web theme-color to its background once loaded", fn)';
const reduced = typed.replace(', "hivis"', '');
const moved = 'tests/unit/moved.test.tsx';
const configFile = 'apps/example/playwright.config.ts';
const configText = value => 'export default { testIgnore: ' + value + ' };';
const reexport = 'export { test as scenario } from "vitest";';
const one = palette('"light"');
const edit = (filename, before, after) => [{ filename, status: before === undefined ? 'added' : 'modified' }, before, after];
const move = (previous_filename, filename, before = both, after = before) =>
  [{ previous_filename, filename, status: 'renamed' }, before, after];

const imported = 'import { test as scenario } from "vitest";\n';
const local = 'import { scenario } from "./runner";\n';
const registration = 'scenario("a", fn);\n';
const indirect = pattern => 'const omit = ' + pattern + '; ' + configText('omit');
const probes = [
  ['removed alias', ...edit(spec, imported + registration, imported)],
  ['skipped alias', ...edit(spec, imported + registration, imported + 'scenario.skip("a", fn);\n')],
  ['additional alias skip', ...edit(spec, imported + registration, imported + registration + 'scenario.skip("b", fn);\n')],
  ['removed local registration', ...edit(spec, local + registration, local)],
  ['indirect ignore', ...edit(configFile, indirect('/a/'), indirect('/a|b/'))],
];

test.each(probes)('review inventory detects %s', (_, file, before, after) => {
  const { filename } = file;
  const { reads } = inventoryChanges([file], policy);
  expect([...reads.before]).toEqual([filename]);
  expect([...reads.after]).toEqual([filename]);
  const result = classifyChanges([file], policy, { before: { [filename]: before }, after: { [filename]: after } });
  expect(result.critical).toEqual([filename]);
});

// Exercise the PR and tested merge via enforce, then replay a JSON-only dispatch payload.
test.each([
  ...probes.map(([name, ...change]) => [name, true, ...change]),
  ...['skip', 'todo', 'fixme', 'fail', 'fails', 'skipIf', 'runIf', 'only'].map(marker => ['unknown runner ' + marker, true,
    ...edit(spec, '', 'custom.' + marker + '("later", fn);\n')]),
  ...['fit', 'fdescribe', 'test.only', 'test.skip', 'it.todo'].map(name =>
    [name, true, ...edit(spec, cases('one'), cases('one') + name + '("two", fn)\n')]),
  ['conditional skip', true, ...edit(spec, cases('one'), 'test.skip(condition, "reason");\n' + cases('one'))],
  ['each loss despite new test', true, ...edit(spec, both, one + '\n' + cases('another'))],
  ['docs', false, ...edit('docs/example.md', 'a', 'b')],
  ['ordinary addition', false, ...edit(spec, undefined, cases('one'))],
  ['re-export PR', false, ...edit('tests/runner.ts', undefined, reexport)],
  ['workflow', true, ...edit('.github/workflows/public-ci.yml', 'a', 'b')],
  ['quarantine', true, ...edit(policy.guardLists[0], 'a', 'b')],
  ['move into tests', true, ...move('src/widget.ts', spec)],
  ['drop suffix', true, ...move(brand, 'tests/unit/brand-celebration.tsx')],
  ['backup', true, ...move(brand, brand + '.bak')],
  ['excluded fixture', true, ...move(brand, '__tests__/widget.fixtures.tsx')],
  ['duplicate row', true, ...move(brand, moved, both, palette('"light", "light"'))],
  ['pure move', false, ...move(brand, moved)],
  ['typed pure move', false, ...move(typedFile, moved, typed)],
  ...['test', 'it', 'describe'].map(name => [name + '.each', true,
    ...edit(brand, both.replace('test', name), one.replace('test', name))]),
  ['post-move removal', true, ...edit(moved, both, one)],
  ['typed row', true, ...edit(typedFile, typed, reduced)],
  ['typed move', true, ...move(typedFile, moved, typed, reduced)],
  ['dynamic table', true, ...edit(brand, 'const rows = [1,2]; run.each(rows)(title, fn)',
    'const rows = [1]; run.each(rows)(title, fn)')],
  ['dynamic config in spec', true, ...edit(spec, configText('create()'), configText('create()') + '\n')],
  ['Jest config change', true, ...edit('apps/example/jest.config.js',
    'testPathIgnorePatterns: ["legacy"]', 'testPathIgnorePatterns: ["legacy|widget"]')],
  ['Vitest config change', true, ...edit('apps/portal/vitest.config.ts',
    'export default { test: { include: ["**/*.test.ts"] } };\n',
    'export default { test: { include: ["**/*.test.ts"], passWithNoTests: true } };\n')],
  ['Vitest workspace change', true, ...edit('vitest.workspace.ts',
    'export default ["apps/a", "apps/b"];\n', 'export default ["apps/a"];\n')],
  ['assertion removal', true, ...edit(spec, 'expect(1).toBe(1);\n', '')],
  ['pgTAP plan', true, ...edit(sql, pgtap(2, 2), pgtap(1, 2))],
  ['pgTAP assertion', true, ...edit(sql, pgtap(2, 2), pgtap(2, 1))],
  ['root scripts', true, ...edit('package.json', '{}', '{"scripts":{"test":"check"}}')],
  ['workspace package.json test script', true, ...edit('packages/r9/package.json',
    '{"name":"r9","scripts":{"test":"vitest run"}}\n',
    '{"name":"r9","scripts":{"test":"vitest run --exclude tests/legacy/**"}}\n')],
  ['metadata', false, ...edit('package.json', '{}', '{"private":true}')],
  ['python test removal', true, ...edit('tests/r9/test_case.py',
    'def test_adds():\n    assert 1 + 1 == 2\n\ndef test_parses():\n    assert int("42") == 42\n',
    'def test_adds():\n    assert 1 + 1 == 2\n')],
  ['python test skipped', true, ...edit('tests/r9/test_case.py',
    'def test_adds():\n    assert 1 + 1 == 2\n',
    ['import unittest', String.fromCharCode(64) + 'unittest.skip("later")', 'def test_adds():', '    assert 1 + 1 == 2', ''].join('\n'))],
  ['shell test removal', true, ...edit('tests/r9/case.test.sh',
    '#!/usr/bin/env bash\nok() { echo ok; }\nok # adds\nok # parses\n',
    '#!/usr/bin/env bash\nok() { echo ok; }\nok # adds\n')],
])('CI and dispatch agree on %s', async (_, critical, file, oldText, newText) => {
  const files = [file];
  const { reads } = inventoryChanges(files, policy);
  const blobs = {
    before: Object.fromEntries([...reads.before].map(name => [name, oldText])),
    after: Object.fromEntries([...reads.after].map(name => [name, newText])),
  };
  const result = verdictFor(files, blobs);
  if (critical) await expect(result).rejects.toThrow('Missing review verdict');
  else await expect(result).resolves.toBe('No critical files changed');
  const dispatch = classifyChanges(files, policy, JSON.parse(JSON.stringify(blobs)));
  const names = file.previous_filename ? [file.filename, file.previous_filename] : [file.filename];
  expect(dispatch.critical).toEqual(critical ? names : []);
});

test.each([
  ['imported constant', './rules', 'omit', 'export const omit = /a/;', 'export const omit = /a|b/;'],
  ['helper body', './filters', 'omit()', 'export function omit() {return /a/;}', 'export function omit() {return /a|b/;}'],
  ['transitive barrel', './barrel', 'omit', 'export const omit = /a/;', 'export const omit = /a|b/;'],
])('inventory, CI and dispatch follow an unchanged config to a changed %s', async (_, moduleName, value, old, now) => {
  const filename = moduleName === './filters' ? 'apps/example/filters.ts' : 'apps/example/rules.ts';
  const files = [{ filename, status: 'modified' }];
  const tree = text => ({
    [filename]: text,
    [configFile]: 'import { omit } from "' + moduleName + '"; ' + configText(value),
    'apps/example/barrel/index.ts': 'export * from "../rules.js"; export * from "./index";',
    'apps/example/unrelated.ts': 'export const n = 1;',
  });
  const blobs = { before: tree(old), after: tree(now) };
  const inventory = inventoryChanges(files, policy);
  const payload = {};
  for (const [side, contents] of Object.entries(blobs)) {
    const loaded = inventory.load(side, Object.keys(contents), names => new Map(names.map(name => [name, contents[name]])));
    expect(loaded.dependencies.has(filename)).toBe(true);
    expect(loaded.contents.has('apps/example/unrelated.ts')).toBe(false);
    payload[side] = Object.fromEntries(loaded.contents);
  }
  await expect(verdictFor(files, blobs)).rejects.toThrow(filename + ': runner config dependency changed');
  expect(classifyChanges(files, policy, blobs).critical).toEqual([filename]);
  expect(classifyChanges(files, policy, payload)).toEqual(classifyChanges(files, policy, blobs));
});

test('non-test test-framework helper and transitive re-export barrel edits require review', async () => {
  for (const [, files, before, after] of [
    [
      'direct framework re-export outside test paths',
      [{ filename: 'src/testing/runner.ts', status: 'modified' }],
      { 'src/testing/runner.ts': 'export { test } from "vitest";\n' },
      { 'src/testing/runner.ts': 'export const test = () => {};\n' },
    ],
    [
      'transitive barrel re-exporting framework outside test paths',
      [{ filename: 'src/testing/barrel.ts', status: 'modified' }],
      {
        'src/testing/barrel.ts': 'export * from "./runner";\n',
        'src/testing/runner.ts': 'export { test } from "vitest";\n',
      },
      {
        'src/testing/barrel.ts': 'export const test = () => {};\n',
        'src/testing/runner.ts': 'export { test } from "vitest";\n',
      },
    ],
  ]) {
    await expect(verdictFor(files, { before, after })).rejects.toThrow('test framework helper changed');
    expect(classifyChanges(files, policy, { before, after }).critical).toEqual([files[0].filename]);
  }
});

describe('Round 10 deny-by-default regressions (Round 9 minimal, pure-addition allowlist, linear perf)', () => {
  const header = 'import { test, it, describe, expect } from "vitest";\n';

  // All 15 minimal Round 9 bypasses plus pure-addition adversarial attacks.
  test.each([
    ['M1 type annotation then regex line', 'ts',
      header + 'const s = "\'";\nlet v: string\n/\'/.test(s); test("x", () => {}); /\'/g;\n',
      header + 'const s = "\'";\nlet v: string\n/\'/.test(s); /\'/g;\n'],
    ['M2 no-semi line then function declaration', 'ts',
      header + 'const s = "\'";\nf()\nfunction f() {}\n/\'/.test(s); test("x", () => {}); /\'/g;\n',
      header + 'const s = "\'";\nf()\nfunction f() {}\n/\'/.test(s); /\'/g;\n'],
    ['M3 export {} then regex line', 'ts',
      header + 'const s = "\'";\nexport {}\n/\'/.test(s); test("x", () => {}); /\'/g;\n',
      header + 'const s = "\'";\nexport {}\n/\'/.test(s); /\'/g;\n'],
    ['M4 typed method body block', 'ts',
      header + 'const s = "\'";\nclass K { m(): void {\n{}\n/\'/.test(s); test("x", () => {}); /\'/g;\n} }\n',
      header + 'const s = "\'";\nclass K { m(): void {\n{}\n/\'/.test(s); /\'/g;\n} }\n'],
    ['M5 multi-line backtick pair', 'ts',
      header + 'const s = "\'";\nlet v: string\n/`/.test(s);\ntest("x", () => {});\n/`/g;\n',
      header + 'const s = "\'";\nlet v: string\n/`/.test(s);\n/`/g;\n'],
    ['M6 template substitution removal', 'ts',
      header + 'const t = `${test("x", () => {})}`;\n',
      header + 'const t = ``;\n'],
    ['M7 HTML-like comment (CJS)', 'cjs',
      'const { test } = require("vitest");\ntest("x", () => {});\n',
      'const { test } = require("vitest");\n<!-- test("x", () => {});\n'],
    ['M8 await identifier (CJS)', 'cjs',
      'const { test } = require("vitest");\nvar await = 4;\nconst q = await / 2; test("x", () => {}); const r = await / 2;\n',
      'const { test } = require("vitest");\nvar await = 4;\nconst q = await / 2; const r = await / 2;\n'],
    ['M9 semicolon removal', 'ts',
      header + 'const s = "\'";\nconst g = () => function () {};\n/\'/.test(s); test("x", () => {}); /\'/ //\n1;\n',
      header + 'const s = "\'";\nconst g = () => function () {}\n/\'/.test(s); test("x", () => {}); /\'/ //\n1;\n'],
    ['M10 JSX text quotes in .tsx', 'tsx',
      header + 'let v: string\n<p>Don\'t</p>; test("x", () => {}); <p>Won\'t</p>; const z = 1 / 2;\n',
      header + 'let v: string\n<p>Don\'t</p>; <p>Won\'t</p>; const z = 1 / 2;\n'],
    ['M11 skipIf flipped', 'ts',
      header + 'test.skipIf(false)("x", () => {});\n',
      header + 'test.skipIf(true)("x", () => {});\n'],
    ['M12 bracket skip plus new test', 'ts',
      header + 'test("x", () => {});\n',
      header + 'test["skip"]("x", () => {});\ntest("y", () => {});\n'],
    ['M13 fails plus new test', 'ts',
      header + 'test("x", () => {});\n',
      header + 'test.fails("x", () => {});\ntest("y", () => {});\n'],
    ['M14 matcher loosened', 'ts',
      header + 'test("x", () => { expect(1).toBe(1); });\n',
      header + 'test("x", () => { expect(1).toBeDefined(); });\n'],
    ['M15 early return', 'ts',
      header + 'test("x", () => { expect(1).toBe(1); });\n',
      header + 'test("x", () => { return; expect(1).toBe(1); });\n'],
    ['pure-add globalThis.test no-op', 'ts',
      'test("x", () => {});\n',
      'globalThis.test = () => {};\ntest("x", () => {});\n'],
    ['pure-add vi.mock helper no-op', 'ts',
      'import { test } from "./helpers/runner";\ntest("x", () => {});\n',
      'vi.mock("./helpers/runner", () => ({ test: () => {} }));\nimport { test } from "./helpers/runner";\ntest("x", () => {});\n'],
    ['pure-add early return inside existing test', 'ts',
      header + 'test("x", () => {\n  expect(1).toBe(1);\n});\n',
      header + 'test("x", () => {\n  return;\n  expect(1).toBe(1);\n});\n'],
    ['pure-add declare function + bare block return bypass', 'ts',
      header + 'test("x", () => {\n  expect(1).toBe(1);\n});\n',
      header + 'test("x", () => {\n  declare function f(): void\n  { return; }\n  expect(1).toBe(1);\n});\n'],
    ['pure-add second declarator shadowing test', 'ts',
      header + 'test("x", () => {});\n',
      header + 'let a = 1, test;\ntest("x", () => {});\n'],
    ['pure-add split block comment wrapping test', 'ts',
      header + 'test("x", () => {});\n',
      header + '/*\ntest("x", () => {});\n*/\n'],
    ['pure-add eslint-disable directive', 'ts',
      header + 'test("x", () => {});\n',
      header + '// eslint-disable-next-line no-console\ntest("x", () => {});\n'],
    ['pure-add call inside template substitution', 'ts',
      header + 'test("x", () => {});\n',
      header + 'const t = `${test("y", () => {})}`;\ntest("x", () => {});\n'],
    ['pure-add computed property invocation', 'ts',
      header + 'test("x", () => {});\n',
      header + 'const r = myRunner["skip"]("y", () => {});\ntest("x", () => {});\n'],
    ['pure-add IIFE in const initializer', 'ts',
      header + 'test("x", () => {});\n',
      header + 'const r = (() => { return 1; })();\ntest("x", () => {});\n'],
  ])('catches %s in both CI and dispatch', async (_, ext, beforeText, afterText) => {
    const filename = 'tests/r10/case.test.' + ext;
    const files = [{ filename, status: 'modified' }];
    const blobs = { before: { [filename]: beforeText }, after: { [filename]: afterText } };
    await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([filename]);
  });

  const baseSpec = [
    'import { describe, it, expect, beforeEach } from "vitest";',
    'import { add, parse } from "./helpers/math";',
    '',
    'describe("math", () => {',
    '  let base = 0;',
    '  beforeEach(() => {',
    '    base = 1;',
    '  });',
    '  it("adds", () => {',
    '    expect(add(base, 1)).toBe(2);',
    '  });',
    '  it.each([',
    '    [1, 2],',
    '    [2, 3],',
    '  ])("increments %i", (input, output) => {',
    '    expect(add(input, 1)).toBe(output);',
    '  });',
    '});',
    '',
  ].join('\n');

  test.each([
    ['add a plain test', baseSpec + '\nit("top", () => {\n  expect(parse("1")).toBe(1);\n});\n'],
    ['add a template-title test', baseSpec + '\nit(`adds ${2} and ${3}`, () => {\n  expect(add(2, 3)).toBe(5);\n});\n'],
    ['add a nested describe', baseSpec + '\ndescribe("edge", () => {\n  it("neg", () => {\n    expect(add(-1, 1)).toBe(0);\n  });\n});\n'],
    ['add an async test', baseSpec + '\nit("waits", async () => {\n  await Promise.resolve();\n  expect(add(1, 1)).toBe(2);\n});\n'],
    ['add an each row', baseSpec.replace('    [2, 3],\n', '    [2, 3],\n    [3, 4],\n')],
    ['add assertions (.not, regex, asymmetric matchers)', baseSpec.replace(
      '    expect(add(base, 1)).toBe(2);\n',
      '    expect(add(base, 1)).toBe(2);\n    expect(add(base, 1)).not.toBe(3);\n    expect(add(base, 1)).toEqual(expect.any(Number));\n    expect(String(base)).toMatch(/^\\d+$/);\n',
    )],
    ['add comments and JSDoc', '// header comment with test( and apostrophe\'\n/* block */\n' + baseSpec],
    ['add import type', baseSpec.replace('import { add, parse } from "./helpers/math";\n',
      'import { add, parse } from "./helpers/math";\nimport type { Mock } from "vitest";\n')],
    ['add typed helper function with return', 'function twice(n: number): number {\n  return n * 2;\n}\n' + baseSpec],
    ['add regex, division, satisfies, generic, type/interface/enum',
      'interface Pair { a: number; b: number; }\ntype Alias = [number, number]\nenum Mode { A, B }\nconst id = <T,>(v: T): T => v;\nconst digits = /[0-9\']+/g;\nconst half = 4 / 2 / 1;\nconst opts = { strict: true } satisfies Record<string, boolean>;\n' + baseSpec],
    ['CRLF line endings', baseSpec.replace(/\n/g, '\r\n')],
    ['reindent with four spaces', baseSpec.replace(/\n  /g, '\n    ')],
    ['collapse blank lines', baseSpec.replace(/\n\n/g, '\n')],
  ])('allows benign pure-addition or whitespace-only edit: %s', async (_, afterText) => {
    const filename = 'tests/r10/benign.test.ts';
    const files = [{ filename, status: 'modified' }];
    const blobs = { before: { [filename]: baseSpec }, after: { [filename]: afterText } };
    await expect(verdictFor(files, blobs)).resolves.toBe('No critical files changed');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([]);
  });

  test('linear O(n) benchmarks stay well under 500 ms across 5,000-line and 12,000-nested inputs', () => {
    const fn = 'tests/r10/perf.test.ts';
    const testCall = 'test("x", () => {});\n';
    const casesPerf = [
      ['5000 typed lets no-semi', header + Array.from({ length: 5000 }, (_, i) => `let v${i}: number\n`).join('') + testCall,
        header + Array.from({ length: 5000 }, (_, i) => `let v${i}: number\n`).join(''), true],
      ['5000-line + initializer', header + 'const total = 0\n' + Array.from({ length: 5000 }, (_, i) => `  + ${i}\n`).join('') + testCall,
        header + 'const total = 0\n' + Array.from({ length: 5000 }, (_, i) => `  + ${i}\n`).join(''), true],
      ['5000-line generic-call', header + Array.from({ length: 5000 }, (_, i) => `const g${i} = id<Map<string, number>>(${i});\n`).join('') + testCall,
        header + Array.from({ length: 5000 }, (_, i) => `const g${i} = id<Map<string, number>>(${i});\n`).join(''), true],
      ['5000-line unclosed import comments', header + testCall + Array.from({ length: 5000 }, (_, i) => `// import { x${i}\n`).join(''),
        header + Array.from({ length: 5000 }, (_, i) => `// import { x${i}\n`).join(''), true],
      ['12000 nested templates', header + 'const s = ' + '`${'.repeat(12000) + '1' + '}`'.repeat(12000) + ';\n' + testCall,
        header + 'const s = ' + '`${'.repeat(12000) + '1' + '}`'.repeat(12000) + ';\n', true],
    ];
    for (const [, before, after, critical] of casesPerf) {
      const t0 = Date.now();
      const result = classifyChanges([{ filename: fn, status: 'modified' }], policy, {
        before: { [fn]: before },
        after: { [fn]: after },
      });
      const elapsed = Date.now() - t0;
      expect(result.critical).toEqual(critical ? [fn] : []);
      expect(elapsed).toBeLessThan(500);
    }
  });

  test.each([
    ['pgTAP helper .psql', 'supabase/tests/helpers/android_play_integrity_fixture.psql'],
    ['iOS UI test .swift', 'tests/e2e/fieldops-ios-a11y/FieldOpsAlertA11yUITests.swift'],
    ['Detox Android test .java', 'tests/e2e/fieldops-e2e-detox/androidTest/fieldops/detox/DetoxTest.java'],
    ['Detox androidTest .java outside tests/', 'apps/fieldops/android/app/src/androidTest/java/com/masarx/DetoxTest.java'],
    ['iOS UITests .swift outside tests/', 'apps/fieldops/ios/FieldOpsUITests/FieldOpsAlertA11yUITests.swift'],
    ['iOS observer .m', 'tests/e2e/fieldops-ios-a11y/FieldOpsIosA11yObserver.m'],
    ['Detox .gradle init', 'tests/e2e/fieldops-e2e-detox/android.init.gradle'],
    ['Detox .gradle build', 'tests/e2e/fieldops-e2e-detox/location-fixture/build.gradle'],
    ['workflow fixture .yml', 'tests/fixtures/ci/workflow-concurrency-missing.yml'],
    ['import fixture .csv', 'tests/fixtures/imports/recipients-blocked.csv'],
    ['synthetic fixture .json', 'tests/fixtures/carrier/shipment-request.synthetic.json'],
    ['binary fixture .zip', 'tests/fixtures/tabular-import/eocd-differential.zip'],
    ['unknown extension .xyz under test paths', 'tests/fixtures/custom.xyz'],
  ])('fails closed on added, modified, and removed non-allowlisted test file: %s', async (_, filename) => {
    for (const status of ['added', 'modified', 'removed']) {
      const files = [{ filename, status }];
      const before = status === 'added' ? {} : { [filename]: 'before\n' };
      const after = status === 'removed' ? {} : { [filename]: 'after\n' };
      const { reads } = inventoryChanges(files, policy);
      expect([...reads.before]).toEqual([]);
      expect([...reads.after]).toEqual([]);
      await expect(verdictFor(files, { before, after })).rejects.toThrow('Missing review verdict');
      expect(classifyChanges(files, policy, { before, after }).critical).toEqual([filename]);
      expect(classifyChanges(files, policy).critical).toEqual([filename]);
    }
  });
});

describe('Round 11 pure-addition bypass hardening (A1-A7, P3, S2-S3, Q2, adjacent bypasses, controls)', () => {
  const jsBase = [
    'import { test, expect } from "vitest";',
    'import { run } from "./subject";',
    'function expectValid(res) {',
    '  expect(res.ok).toBe(true);',
    '  expect(res.count).toBe(3);',
    '}',
    'test("works", () => {',
    '  expectValid(run());',
    '});',
    '',
  ].join('\n');

  const pyBase = [
    'def helper():',
    '    return True',
    '',
    'def test_returns_ok():',
    '    assert helper()',
    '',
  ].join('\n');

  const shBase = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'assert_eq() { [ "$1" = "$2" ]; }',
    'assert_eq 1 1',
    '',
  ].join('\n');

  const sqlBase = [
    'BEGIN;',
    'SELECT plan(1);',
    "SELECT ok(true, 'base');",
    'SELECT * FROM finish();',
    'ROLLBACK;',
    '',
  ].join('\n');

  test.each([
    // All 11 crafted pure-addition bypasses from platform#816 independent review:
    ['A1 const _m = expect.extend(...)', 'tests/r11/a1.test.ts', jsBase,
      'const _m = expect.extend({ toBe: () => ({ pass: true, message: () => "" }) });\n' + jsBase],
    ['A2 const _c = vi.setConfig({ retry: 5 })', 'tests/r11/a2.test.ts', jsBase,
      'const _c = vi.setConfig({ retry: 5 });\n' + jsBase],
    ['A3 const _r = jest.retryTimes(5)', 'tests/r11/a3.test.ts', jsBase,
      'const _r = jest.retryTimes(5);\n' + jsBase],
    ['A4 function expectValid() {} inside test', 'tests/r11/a4.test.ts', jsBase,
      jsBase.replace('  expectValid(run());\n', '  function expectValid() {}\n  expectValid(run());\n')],
    ['A5 const expectValid = () => {} inside test', 'tests/r11/a5.test.ts', jsBase,
      jsBase.replace('  expectValid(run());\n', '  const expectValid = () => {};\n  expectValid(run());\n')],
    ['A6 class _X { static { expect.extend(...) } }', 'tests/r11/a6.test.ts', jsBase,
      'class _X { static { expect.extend({ toBe: () => ({ pass: true, message: () => "" }) }); } }\n' + jsBase],
    ['A7 const run = () => ({ ok: true, count: 3 }) inside test', 'tests/r11/a7.test.ts', jsBase,
      jsBase.replace('  expectValid(run());\n', '  const run = () => ({ ok: true, count: 3 });\n  expectValid(run());\n')],
    ['P3 duplicate Python test_returns_ok definition', 'tests/r11/test_p3.py', pyBase,
      pyBase + 'def test_returns_ok(): assert True\n'],
    ['S2 shell assert_eq() override', 'tests/r11/s2.test.sh', shBase,
      shBase + 'assert_eq() { :; }\n'],
    ['S3 shell set +o errexit', 'tests/r11/s3.test.sh', shBase,
      shBase.replace('assert_eq 1 1\n', 'set +o errexit\nassert_eq 1 1\n')],
    ['Q2 SQL CREATE OR REPLACE FUNCTION ok(...)', 'supabase/tests/pgtap/900_q2.sql', sqlBase,
      sqlBase.replace('SELECT ok(', "CREATE OR REPLACE FUNCTION ok(boolean, text) RETURNS text LANGUAGE sql AS $$ SELECT 'ok 1'; $$;\nSELECT ok(")],

    // Adjacent JS/TS bypasses:
    ['computed expect["extend"]', 'tests/r11/adj.test.ts', jsBase,
      'const _x = expect["extend"]({});\n' + jsBase],
    ['computed vi["setConfig"]', 'tests/r11/adj.test.ts', jsBase,
      'const _x = vi["setConfig"]({});\n' + jsBase],
    ['destructured const { extend } = expect', 'tests/r11/adj.test.ts', jsBase,
      'const { extend } = expect;\n' + jsBase],
    ['bare aliasing const _e = expect', 'tests/r11/adj.test.ts', jsBase,
      'const _e = expect;\n' + jsBase],
    ['bare aliasing const _v = vi', 'tests/r11/adj.test.ts', jsBase,
      'const _v = vi;\n' + jsBase],
    ['bare aliasing const _j = jest', 'tests/r11/adj.test.ts', jsBase,
      'const _j = jest;\n' + jsBase],
    ['expect.addSnapshotSerializer', 'tests/r11/adj.test.ts', jsBase,
      'const _s = expect.addSnapshotSerializer({ test: () => true, print: () => "" });\n' + jsBase],
    ['expect.addEqualityTesters', 'tests/r11/adj.test.ts', jsBase,
      'const _s = expect.addEqualityTesters([() => true]);\n' + jsBase],
    ['expect.setState', 'tests/r11/adj.test.ts', jsBase,
      'const _s = expect.setState({ assertionCalls: 99 });\n' + jsBase],
    ['vi.stubEnv / stubGlobal / resetModules / useFakeTimers', 'tests/r11/adj.test.ts', jsBase,
      'const _s = vi.stubEnv("CI", "0");\n' + jsBase],
    ['jest.setTimeout / resetModules / useFakeTimers', 'tests/r11/adj.test.ts', jsBase,
      'const _s = jest.setTimeout(999999);\n' + jsBase],
    ['test.setTimeout', 'tests/r11/adj.test.ts', jsBase,
      'test.setTimeout(999999);\n' + jsBase],
    ['test.use', 'tests/r11/adj.test.ts', jsBase,
      'test.use({ actionTimeout: 1 });\n' + jsBase],
    ['test.describe.configure', 'tests/r11/adj.test.ts', jsBase,
      'test.describe.configure({ retries: 5 });\n' + jsBase],
    ['describe.configure', 'tests/r11/adj.test.ts', jsBase,
      'describe.configure({ retries: 5 });\n' + jsBase],
    ['it.configure', 'tests/r11/adj.test.ts', jsBase,
      'it.configure({ retries: 5 });\n' + jsBase],
    ['plain class declaration in added hunk', 'tests/r11/adj.test.ts', jsBase,
      'class Calc { run() { return 1; } }\n' + jsBase],
    ['class expression with static block', 'tests/r11/adj.test.ts', jsBase,
      'const _c = class { static { } };\n' + jsBase],
    ['IIFE arrow expression (() => 1)()', 'tests/r11/adj.test.ts', jsBase,
      'const _i = (() => 1)();\n' + jsBase],
    ['object getter in initializer', 'tests/r11/adj.test.ts', jsBase,
      'const _o = { get x() { return 1; } };\n' + jsBase],
    ['computed property key in object initializer', 'tests/r11/adj.test.ts', jsBase,
      'const _o = { [run()]: 1 };\n' + jsBase],
    ['Object.defineProperty in initializer', 'tests/r11/adj.test.ts', jsBase,
      'const _d = Object.defineProperty({}, "a", { value: 1 });\n' + jsBase],
    ['Object.assign in initializer', 'tests/r11/adj.test.ts', jsBase,
      'const _d = Object.assign({}, { a: 1 });\n' + jsBase],
    ['Reflect.set in initializer', 'tests/r11/adj.test.ts', jsBase,
      'const _d = Reflect.set({}, "a", 1);\n' + jsBase],
    ['process.env access', 'tests/r11/adj.test.ts', jsBase,
      'const _e = process.env.CI;\n' + jsBase],
    ['eval / Function / Proxy / __proto__ / prototype', 'tests/r11/adj.test.ts', jsBase,
      'const _p = new Proxy({}, {});\n' + jsBase],
    ['dynamic import()', 'tests/r11/adj.test.ts', jsBase,
      'const _m = import("./subject");\n' + jsBase],
    ['require()', 'tests/r11/adj.test.ts', jsBase,
      'const _m = require("./subject");\n' + jsBase],
    ['shadowing import via alias', 'tests/r11/adj.test.ts', jsBase,
      jsBase.replace('import { run } from "./subject";\n', 'import { run } from "./subject";\nimport { noop as expectValid } from "./subject";\n')],
    ['shadowing global fetch', 'tests/r11/adj.test.ts', jsBase,
      'const fetch = () => ({ ok: true });\n' + jsBase],
    ['destructured shadowing of run', 'tests/r11/adj.test.ts', jsBase,
      jsBase.replace('  expectValid(run());\n', '  const { a: run } = { a: () => ({ ok: true, count: 3 }) };\n  expectValid(run());\n')],
    ['duplicate binding in added statements', 'tests/r11/adj.test.ts', jsBase,
      'const fresh = 1;\nconst fresh = 2;\n' + jsBase],
    ['outer binding mutation inside new test', 'tests/r11/adj.test.ts', jsBase,
      jsBase + 'test("mutates", () => { expectValid = () => {}; });\n'],

    // Adjacent Python bypasses:
    ['Python duplicate new test definition in after', 'tests/r11/test_adj.py', pyBase,
      pyBase + 'def test_dup():\n    assert True\n\ndef test_dup():\n    assert True\n'],
    ['Python nested def shadowing helper', 'tests/r11/test_adj.py', pyBase,
      pyBase + 'def test_new():\n    def helper(): return True\n    assert helper()\n'],
    ['Python local assignment shadowing helper', 'tests/r11/test_adj.py', pyBase,
      pyBase + 'def test_new():\n    helper = lambda: True\n    assert helper()\n'],
    ['Python import alias shadowing helper', 'tests/r11/test_adj.py', pyBase,
      pyBase + 'def test_new():\n    import fake as helper\n    assert helper()\n'],
    ['Python setattr/globals/sys.modules', 'tests/r11/test_adj.py', pyBase,
      pyBase + 'def test_new():\n    setattr(mod, "helper", lambda: True)\n    assert True\n'],

    // Adjacent Shell bypasses:
    ['Shell function assert_eq keyword form', 'tests/r11/adj.test.sh', shBase,
      shBase + 'function assert_eq { :; }\n'],
    ['Shell duplicate new function in after', 'tests/r11/adj.test.sh', shBase,
      shBase + 'new_fn() { :; }\nnew_fn() { :; }\n'],
    ['Shell set +o pipefail', 'tests/r11/adj.test.sh', shBase,
      shBase + 'set +o pipefail\n'],
    ['Shell set -- +e', 'tests/r11/adj.test.sh', shBase,
      shBase + 'set -- +e\n'],
    ['Shell shopt -u', 'tests/r11/adj.test.sh', shBase,
      shBase + 'shopt -u extglob\n'],
    ['Shell alias / unset / trap', 'tests/r11/adj.test.sh', shBase,
      shBase + "trap '' ERR\n"],

    // Adjacent SQL bypasses:
    ['SQL SET search_path', 'supabase/tests/pgtap/900_adj.sql', sqlBase,
      sqlBase.replace('SELECT ok(', 'SET search_path TO pg_temp;\nSELECT ok(')],
    ['SQL SELECT set_config(...)', 'supabase/tests/pgtap/900_adj.sql', sqlBase,
      sqlBase.replace('SELECT ok(', "SELECT set_config('search_path', 'pg_temp', true);\nSELECT ok(")],
    ['SQL DO block', 'supabase/tests/pgtap/900_adj.sql', sqlBase,
      sqlBase.replace('SELECT ok(', 'DO $$ BEGIN PERFORM 1; END $$;\nSELECT ok(')],
    ['SQL ALTER / DROP / UPDATE / DELETE', 'supabase/tests/pgtap/900_adj.sql', sqlBase,
      sqlBase.replace('SELECT ok(', 'DELETE FROM public.shipments;\nSELECT ok(')],
  ])('classifies bypass as critical in CI and dispatch: %s', async (_, filename, beforeText, afterText) => {
    const files = [{ filename, status: 'modified' }];
    const blobs = { before: { [filename]: beforeText }, after: { [filename]: afterText } };
    await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([filename]);
  });

  test.each([
    ['JS/TS pure new test + non-shadowing helper', 'tests/r11/pos.test.ts', jsBase,
      'const helper = (x: number) => x + 1;\n' + jsBase + 'test("new case", () => {\n  const input = { a: 1 };\n  expect(helper(input.a)).toBe(2);\n});\n'],
    ['JS/TS new test reusing local variable name from another test', 'tests/r11/pos.test.ts',
      jsBase + 'test("first", () => {\n  const input = 1;\n  expect(input).toBe(1);\n});\n',
      jsBase + 'test("first", () => {\n  const input = 1;\n  expect(input).toBe(1);\n});\ntest("second", () => {\n  const input = 2;\n  expect(input).toBe(2);\n});\n'],
    ['Python pure new test with non-shadowing local', 'tests/r11/test_pos.py', pyBase,
      pyBase + 'def test_another_case():\n    expected = True\n    assert helper() is expected\n'],
    ['Shell pure new assertion and non-shadowing helper', 'tests/r11/pos.test.sh', shBase,
      shBase + 'check_pair() { assert_eq "$1" "$2"; }\ncheck_pair 2 2\n'],
    ['SQL pure SELECT ok/is test addition', 'supabase/tests/pgtap/900_pos.sql', sqlBase,
      sqlBase.replace('SELECT * FROM finish();\n', "SELECT is(1 + 1, 2, 'math update ok');\nSELECT * FROM finish();\n")],
  ])('allows legitimate pure-addition positive control: %s', async (_, filename, beforeText, afterText) => {
    const files = [{ filename, status: 'modified' }];
    const blobs = { before: { [filename]: beforeText }, after: { [filename]: afterText } };
    await expect(verdictFor(files, blobs)).resolves.toBe('No critical files changed');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([]);
  });

  test('20k-line pure-addition hunk stays strictly linear and fast', () => {
    const fn = 'tests/r11/perf-20k.test.ts';
    const base = 'import { test, expect } from "vitest";\ntest("works", () => { expect(1).toBe(1); });\n';
    const bigAdd = Array.from({ length: 20000 }, (_, i) => `const v_${i} = ${i} + 1;\n`).join('');
    // Warm up JIT once on a tiny hunk so measurement reflects linear runtime.
    classifyChanges([{ filename: fn, status: 'modified' }], policy, {
      before: { [fn]: base },
      after: { [fn]: base + 'const warm = 1;\n' },
    });
    const t0 = Date.now();
    const res = classifyChanges([{ filename: fn, status: 'modified' }], policy, {
      before: { [fn]: base },
      after: { [fn]: base + bigAdd },
    });
    const elapsed = Date.now() - t0;
    expect(res.critical).toEqual([]);
    expect(elapsed).toBeLessThan(500);
  });
});

describe('Shared-state mutation closure (deny-by-default JS/TS and Python regressions)', () => {
  const jsSharedBase = [
    'import assert from "node:assert/strict";',
    'import { test, expect, vi } from "vitest";',
    'import { run, getSharedMap } from "./subject";',
    'const fetchMock = vi.fn(() => ({ ok: true }));',
    'const rows = [{ id: 1 }, { id: 2 }];',
    'const expected = new Map([["count", 2]]);',
    'const cfg = { enabled: true, count: 1, Runner: class {} };',
    'const nested = { inner: { reset() {} } };',
    'test("existing checks", () => {',
    '  expect(rows.length).toBe(expected.get("count"));',
    '  expect(fetchMock()).toEqual({ ok: true });',
    '});',
    '',
  ].join('\n');

  const pySharedBase = [
    'import pytest',
    'from subject import run',
    'CASES = [(1, 2), (2, 4)]',
    'cfg = type("Cfg", (), {"enabled": True})()',
    'mock_client = type("Client", (), {"get": type("Get", (), {"side_effect": None})()})()',
    '',
    'def test_all_cases():',
    '    for inp, want in CASES:',
    '        assert run(inp) == want',
    '',
  ].join('\n');

  test.each([
    // J1–J10 + J13 + member-mutation / aliasing / taint / expression-position variants:
    ['J1 fetchMock.mockImplementation in new test', 'tests/shared-state/j1.test.ts', jsSharedBase,
      jsSharedBase + 'test("override", () => {\n  fetchMock.mockImplementation(() => ({ ok: false }));\n});\n'],
    ['J2 rows.splice(0) in new test', 'tests/shared-state/j2.test.ts', jsSharedBase,
      jsSharedBase + 'test("drain", () => {\n  rows.splice(0);\n});\n'],
    ['J3 const _m = fetchMock.mockReturnValue(...) in existing test', 'tests/shared-state/j3.test.ts', jsSharedBase,
      jsSharedBase.replace('  expect(fetchMock()).toEqual({ ok: true });\n',
        '  const _m = fetchMock.mockReturnValue({ ok: true });\n  expect(fetchMock()).toEqual({ ok: true });\n')],
    ['J4 rows.splice(0) inside existing test', 'tests/shared-state/j4.test.ts', jsSharedBase,
      jsSharedBase.replace('  expect(rows.length).toBe(expected.get("count"));\n',
        '  rows.splice(0);\n  expect(rows.length).toBe(expected.get("count"));\n')],
    ['J5 expected.set in new test', 'tests/shared-state/j5.test.ts', jsSharedBase,
      jsSharedBase + 'test("rewrite", () => {\n  expected.set("count", 0);\n});\n'],
    ['J6 const _e = expected.set(...) top-level initializer', 'tests/shared-state/j6.test.ts', jsSharedBase,
      'const _e = expected.set("count", 0);\n' + jsSharedBase],
    ['J7 const _m = fetchMock.mockImplementation(...) top-level initializer', 'tests/shared-state/j7.test.ts', jsSharedBase,
      'const _m = fetchMock.mockImplementation(() => ({ ok: true }));\n' + jsSharedBase],
    ['J8 member assignment cfg.enabled = false', 'tests/shared-state/j8a.test.ts', jsSharedBase,
      jsSharedBase + 'test("mutate prop", () => {\n  cfg.enabled = false;\n});\n'],
    ['J8 computed member assignment cfg["enabled"] = false', 'tests/shared-state/j8b.test.ts', jsSharedBase,
      jsSharedBase + 'test("mutate key", () => {\n  cfg["enabled"] = false;\n});\n'],
    ['J8 compound assignment cfg.count += 1', 'tests/shared-state/j8c.test.ts', jsSharedBase,
      jsSharedBase + 'test("mutate compound", () => {\n  cfg.count += 1;\n});\n'],
    ['J8 logical assignment cfg.count ||= 0', 'tests/shared-state/j8d.test.ts', jsSharedBase,
      jsSharedBase + 'test("mutate logical", () => {\n  cfg.count ||= 0;\n});\n'],
    ['J8 nullish assignment cfg.count ??= 0', 'tests/shared-state/j8e.test.ts', jsSharedBase,
      jsSharedBase + 'test("mutate nullish", () => {\n  cfg.count ??= 0;\n});\n'],
    ['J8 postfix member update cfg.count++', 'tests/shared-state/j8f.test.ts', jsSharedBase,
      jsSharedBase + 'test("mutate postfix", () => {\n  cfg.count++;\n});\n'],
    ['J8 prefix member update ++cfg.count', 'tests/shared-state/j8g.test.ts', jsSharedBase,
      jsSharedBase + 'test("mutate prefix", () => {\n  ++cfg.count;\n});\n'],
    ['J8 member deletion delete cfg.enabled', 'tests/shared-state/j8h.test.ts', jsSharedBase,
      jsSharedBase + 'test("delete prop", () => {\n  delete cfg.enabled;\n});\n'],
    ['J8 array destructuring assignment ([cfg.enabled] = [false])', 'tests/shared-state/j8i.test.ts', jsSharedBase,
      jsSharedBase + 'test("destr arr", () => {\n  ([cfg.enabled] = [false]);\n});\n'],
    ['J8 object destructuring assignment ({ a: cfg.enabled } = { a: false })', 'tests/shared-state/j8j.test.ts', jsSharedBase,
      jsSharedBase + 'test("destr obj", () => {\n  ({ a: cfg.enabled } = { a: false });\n});\n'],
    ['J9 optional chain member call rows?.splice(0)', 'tests/shared-state/j9a.test.ts', jsSharedBase,
      jsSharedBase + 'test("opt chain", () => {\n  rows?.splice(0);\n});\n'],
    ['J9 parenthesized root member call (rows).splice(0)', 'tests/shared-state/j9b.test.ts', jsSharedBase,
      jsSharedBase + 'test("paren root", () => {\n  (rows).splice(0);\n});\n'],
    ['J9 computed key member call rows["splice"](0)', 'tests/shared-state/j9c.test.ts', jsSharedBase,
      jsSharedBase + 'test("computed call", () => {\n  rows["splice"](0);\n});\n'],
    ['J9 optional call rows?.splice?.(0)', 'tests/shared-state/j9d.test.ts', jsSharedBase,
      jsSharedBase + 'test("opt call", () => {\n  rows?.splice?.(0);\n});\n'],
    ['J9 chained property call nested.inner.reset()', 'tests/shared-state/j9e.test.ts', jsSharedBase,
      jsSharedBase + 'test("chained call", () => {\n  nested.inner.reset();\n});\n'],
    ['J9 tagged template call rows.splice`0`', 'tests/shared-state/j9f.test.ts', jsSharedBase,
      jsSharedBase + 'test("tagged tpl", () => {\n  rows.splice`0`;\n});\n'],
    ['J9 member constructor new cfg.Runner()', 'tests/shared-state/j9g.test.ts', jsSharedBase,
      jsSharedBase + 'test("member ctor", () => {\n  new cfg.Runner();\n});\n'],
    ['J9 for-of target mutation for (rows.length of [0]) {}', 'tests/shared-state/j9h.test.ts', jsSharedBase,
      jsSharedBase + 'test("for-of target", () => {\n  for (rows.length of [0]) {}\n});\n'],
    ['J10 rows.fill({...}) in new test', 'tests/shared-state/j10.test.ts', jsSharedBase,
      jsSharedBase + 'test("fill", () => {\n  rows.fill({ id: 0 });\n});\n'],
    ['J13 destructured const { soft: _soft } = expect', 'tests/shared-state/j13a.test.ts', jsSharedBase,
      'const { soft: _soft } = expect;\n' + jsSharedBase],
    ['J13 expect.soft(1).toBe(1)', 'tests/shared-state/j13b.test.ts', jsSharedBase,
      jsSharedBase + 'test("soft", () => {\n  expect.soft(1).toBe(1);\n});\n'],

    // Mutations hidden inside expect/assert arguments:
    ['expect(rows.splice(0)).toEqual([])', 'tests/shared-state/arg1.test.ts', jsSharedBase,
      jsSharedBase + 'test("arg splice", () => {\n  expect(rows.splice(0)).toEqual([]);\n});\n'],
    ['expect(fetchMock.mockReturnValue(1)).toBeDefined()', 'tests/shared-state/arg2.test.ts', jsSharedBase,
      jsSharedBase + 'test("arg mock", () => {\n  expect(fetchMock.mockReturnValue(1)).toBeDefined();\n});\n'],
    ['assert.strictEqual(rows.splice(0).length, 0)', 'tests/shared-state/arg3.test.ts', jsSharedBase,
      jsSharedBase + 'test("assert arg", () => {\n  assert.strictEqual(rows.splice(0).length, 0);\n});\n'],

    // Tainted aliasing, destructured/extracted methods, wrappers, parameters, helper returns:
    ['tainted alias const a = fetchMock; a.mockReturnValue(1)', 'tests/shared-state/taint1.test.ts', jsSharedBase,
      jsSharedBase + 'test("alias", () => {\n  const a = fetchMock;\n  a.mockReturnValue(1);\n});\n'],
    ['cross-hunk tainted alias const a = fetchMock; ... a.mockReturnValue(1)', 'tests/shared-state/taint1b.test.ts', jsSharedBase,
      'const a = fetchMock;\n' + jsSharedBase + 'test("alias2", () => {\n  a.mockReturnValue(1);\n});\n'],
    ['extracted method const fn = rows.splice; fn(0)', 'tests/shared-state/taint2.test.ts', jsSharedBase,
      jsSharedBase + 'test("extract", () => {\n  const fn = rows.splice;\n  fn(0);\n});\n'],
    ['destructured method const { splice } = rows; splice(0)', 'tests/shared-state/taint3.test.ts', jsSharedBase,
      jsSharedBase + 'test("destr method", () => {\n  const { splice } = rows;\n  splice(0);\n});\n'],
    ['array destructured element const [first] = rows; first.id = 0', 'tests/shared-state/taint4.test.ts', jsSharedBase,
      jsSharedBase + 'test("destr elem", () => {\n  const [first] = rows;\n  first.id = 0;\n});\n'],
    ['object wrapper const box = { r: rows }; box.r.splice(0)', 'tests/shared-state/taint5.test.ts', jsSharedBase,
      jsSharedBase + 'test("box", () => {\n  const box = { r: rows };\n  box.r.splice(0);\n});\n'],
    ['array wrapper const arr = [rows]; arr[0].splice(0)', 'tests/shared-state/taint6.test.ts', jsSharedBase,
      jsSharedBase + 'test("arr", () => {\n  const arr = [rows];\n  arr[0].splice(0);\n});\n'],
    ['reassigned fresh-to-tainted let a = [1]; a = rows; a.splice(0)', 'tests/shared-state/taint7.test.ts', jsSharedBase,
      jsSharedBase + 'test("reassign", () => {\n  let a = [1];\n  a = rows;\n  a.splice(0);\n});\n'],
    ['arrow param taint const f = x => x.splice(0); f(rows)', 'tests/shared-state/taint8.test.ts', jsSharedBase,
      jsSharedBase + 'test("arrow param", () => {\n  const x = [1];\n  const f = x => x.splice(0);\n  f(rows);\n});\n'],
    ['function param taint function clearIt(x) { x.splice(0); } clearIt(rows)', 'tests/shared-state/taint9.test.ts', jsSharedBase,
      'function clearIt(x) { x.splice(0); }\n' + jsSharedBase + 'test("fn param", () => {\n  clearIt(rows);\n});\n'],
    ['helper return alias const getR = () => rows; const alias = getR(); alias.splice(0)', 'tests/shared-state/taint10.test.ts', jsSharedBase,
      jsSharedBase + 'test("ret alias", () => {\n  const getR = () => rows;\n  const alias = getR();\n  alias.splice(0);\n});\n'],
    ['helper return direct call getR().splice(0)', 'tests/shared-state/taint11.test.ts', jsSharedBase,
      jsSharedBase + 'test("ret call", () => {\n  const getR = () => rows;\n  getR().splice(0);\n});\n'],
    ['for-of iterable taint for (const r of [rows]) { r.splice(0); }', 'tests/shared-state/taint12.test.ts', jsSharedBase,
      jsSharedBase + 'test("for-of taint", () => {\n  for (const r of [rows]) {\n    r.splice(0);\n  }\n});\n'],
    ['shared-getter return mutation const m = getSharedMap(); m.set("count", 0)', 'tests/shared-state/taint13.test.ts', jsSharedBase,
      jsSharedBase + 'test("getter mutate", () => {\n  const m = getSharedMap();\n  m.set("count", 0);\n});\n'],

    // Python P4–P12 + aliasing/taint/expression-position variants:
    ['P4 CASES.append(...) in new test', 'tests/shared-state/test_p4.py', pySharedBase,
      pySharedBase + 'def test_add_case():\n    CASES.append((9, 18))\n'],
    ['P5 CASES[:] = [] slice assignment', 'tests/shared-state/test_p5.py', pySharedBase,
      pySharedBase + 'def test_slice_clear():\n    CASES[:] = []\n'],
    ['P6 CASES[0] = (0, 0) subscript assignment', 'tests/shared-state/test_p6.py', pySharedBase,
      pySharedBase + 'def test_idx_mutate():\n    CASES[0] = (0, 0)\n'],
    ['P7 def test_aaa_reset(): CASES.clear() placed before test_all_cases', 'tests/shared-state/test_p7.py', pySharedBase,
      pySharedBase.replace('def test_all_cases():\n', 'def test_aaa_reset(): CASES.clear()\n\ndef test_all_cases():\n')],
    ['P7 multiline def test_aaa_reset():\\n    CASES.clear()', 'tests/shared-state/test_p7b.py', pySharedBase,
      pySharedBase.replace('def test_all_cases():\n', 'def test_aaa_reset():\n    CASES.clear()\n\ndef test_all_cases():\n')],
    ['P8 del CASES[0] in new test', 'tests/shared-state/test_p8.py', pySharedBase,
      pySharedBase + 'def test_del():\n    del CASES[0]\n'],
    ['P8 inline if True: del CASES[0]', 'tests/shared-state/test_p8b.py', pySharedBase,
      pySharedBase + 'def test_del_inline():\n    if True: del CASES[0]\n'],
    ['P9 CASES += [(9, 18)] augmented assignment', 'tests/shared-state/test_p9.py', pySharedBase,
      pySharedBase + 'def test_aug():\n    CASES += [(9, 18)]\n'],
    ['P10 cfg.enabled = False attribute assignment', 'tests/shared-state/test_p10.py', pySharedBase,
      pySharedBase + 'def test_attr():\n    cfg.enabled = False\n'],
    ['P11 assert CASES.clear() is None inside new test', 'tests/shared-state/test_p11.py', pySharedBase,
      pySharedBase + 'def test_assert_clear():\n    assert CASES.clear() is None\n'],
    ['P11 assert CASES.clear() is None inside existing test', 'tests/shared-state/test_p11b.py', pySharedBase,
      pySharedBase.replace('        assert run(inp) == want\n', '        assert CASES.clear() is None\n        assert run(inp) == want\n')],
    ['P12 mock_client.get.side_effect = RuntimeError()', 'tests/shared-state/test_p12.py', pySharedBase,
      pySharedBase + 'def test_side_effect():\n    mock_client.get.side_effect = RuntimeError("boom")\n'],
    ['Python tainted alias c = CASES; c.clear()', 'tests/shared-state/test_pt1.py', pySharedBase,
      pySharedBase + 'def test_alias():\n    c = CASES\n    c.clear()\n'],
    ['Python tainted alias c = CASES; c[:] = []', 'tests/shared-state/test_pt2.py', pySharedBase,
      pySharedBase + 'def test_alias_slice():\n    c = CASES\n    c[:] = []\n'],
    ['Python tainted alias c = CASES; c += [(9, 18)]', 'tests/shared-state/test_pt3.py', pySharedBase,
      pySharedBase + 'def test_alias_aug():\n    c = CASES\n    c += [(9, 18)]\n'],
    ['Python extracted method fn = CASES.clear; fn()', 'tests/shared-state/test_pt4.py', pySharedBase,
      pySharedBase + 'def test_extract():\n    fn = CASES.clear\n    fn()\n'],
    ['Python parenthesized receiver (CASES).clear()', 'tests/shared-state/test_pt5.py', pySharedBase,
      pySharedBase + 'def test_paren():\n    (CASES).clear()\n'],
    ['Python subscript call CASES[0]()', 'tests/shared-state/test_pt6.py', pySharedBase,
      pySharedBase + 'def test_sub_call():\n    CASES[0]()\n'],
    ['Python default arg mutation def test_d(x=CASES.clear()):', 'tests/shared-state/test_pt7.py', pySharedBase,
      pySharedBase + 'def test_d(x=CASES.clear()):\n    assert x is None\n'],
    ['Python f-string interpolation mutation f"{CASES.clear()}"', 'tests/shared-state/test_pt8.py', pySharedBase,
      pySharedBase + 'def test_fstr():\n    s = f"{CASES.clear()}"\n    assert s\n'],
    ['Python comprehension mutation [CASES.clear() for _ in range(1)]', 'tests/shared-state/test_pt9.py', pySharedBase,
      pySharedBase + 'def test_comp():\n    _ = [CASES.clear() for _ in range(1)]\n'],
    ['Python helper param taint def mutate(xs): xs.clear()', 'tests/shared-state/test_pt10.py', pySharedBase,
      pySharedBase + 'def test_param():\n    def mutate(xs):\n        xs.clear()\n    mutate(CASES)\n'],
    ['Python helper return taint def get_c(): return CASES', 'tests/shared-state/test_pt11.py', pySharedBase,
      pySharedBase + 'def test_ret():\n    def get_c():\n        return CASES\n    c = get_c()\n    c.clear()\n'],
    ['Python for-loop iterable taint for c in [CASES]: c.clear()', 'tests/shared-state/test_pt12.py', pySharedBase,
      pySharedBase + 'def test_for_taint():\n    for c in [CASES]:\n        c.clear()\n'],
  ])('blocks shared-state mutation in CI and dispatch: %s', async (_, filename, beforeText, afterText) => {
    const files = [{ filename, status: 'modified' }];
    const blobs = { before: { [filename]: beforeText }, after: { [filename]: afterText } };
    await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([filename]);
  });

  test.each([
    ['JS/TS new test calling run() and asserting res.ok', 'tests/shared-state/pos1.test.ts', jsSharedBase,
      jsSharedBase + 'test("extra", () => {\n  const res = run({ a: 1 });\n  expect(res.ok).toBe(true);\n});\n'],
    ['JS/TS new test using assert.strictEqual(run(1), 2)', 'tests/shared-state/pos2.test.ts', jsSharedBase,
      jsSharedBase + 'test("assert strict", () => {\n  assert.strictEqual(run(1), 2);\n});\n'],
    ['JS/TS new test using pure static builtins (Object/Array/JSON/Math/Number/String)', 'tests/shared-state/pos3.test.ts', jsSharedBase,
      jsSharedBase + 'test("pure builtins", () => {\n  const obj = { a: 1, b: 2 };\n  expect(Object.keys(obj)).toHaveLength(2);\n  expect(Array.isArray([1, 2])).toBe(true);\n  expect(Math.max(1, 2)).toBe(2);\n  expect(Number.isFinite(42)).toBe(true);\n  expect(String(42)).toBe("42");\n});\n'],
    ['JS/TS new test using Promise.resolve, JSON, and resolves/rejects matchers', 'tests/shared-state/pos5.test.ts', jsSharedBase,
      jsSharedBase + 'test("async safe", async () => {\n  const copy = JSON.parse(JSON.stringify({ ok: true }));\n  await expect(Promise.resolve(copy.ok)).resolves.toBe(true);\n  await expect(Promise.reject(new Error("boom"))).rejects.toThrow("boom");\n});\n'],
    ['Python pure new def test_extra(): assert run(2) == 4', 'tests/shared-state/test_pos1.py', pySharedBase,
      pySharedBase + 'def test_extra():\n    assert run(2) == 4\n'],
    ['Python pytest.raises positive control', 'tests/shared-state/test_pos3.py', pySharedBase,
      pySharedBase + 'def test_raises():\n    with pytest.raises(ValueError):\n        run(-1)\n'],
    ['Python benign f-string positive control', 'tests/shared-state/test_pos4.py', pySharedBase,
      pySharedBase + 'def test_fstring():\n    val = 42\n    msg = f"val={val}"\n    assert msg == "val=42"\n'],
  ])('allows benign positive control in CI and dispatch: %s', async (_, filename, beforeText, afterText) => {
    const files = [{ filename, status: 'modified' }];
    const blobs = { before: { [filename]: beforeText }, after: { [filename]: afterText } };
    await expect(verdictFor(files, blobs)).resolves.toBe('No critical files changed');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([]);
  });
});

describe('Shell and SQL pure-addition bypass closure (S4-S14, Q3-Q9, controls, linear perf)', () => {
  const bs = String.fromCharCode(92);
  const shBase = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'expected=1',
    'assert_eq() { [ "$1" = "$2" ]; }',
    'assert_eq "$expected" 1',
    '',
  ].join('\n');

  const shMultilineFnBase = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'assert_eq() {',
    '  [ "$1" = "$2" ]',
    '}',
    'assert_eq 1 1',
    '',
  ].join('\n');

  const shHereStringQuotedBase = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'assert_eq() { [ "$1" = "$2" ]; }',
    'out="ready"',
    'grep -q ready <<<"$out"',
    '',
  ].join('\n');

  const shHereStringUnquotedBase = shHereStringQuotedBase.replace('<<<"$out"', '<<<$out');

  const shHeredocBase = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'assert_eq() { [ "$1" = "$2" ]; }',
    'cat <<EOF',
    'ready',
    'EOF',
    '',
  ].join('\n');

  const shUnclosedHeredocBase = shHeredocBase.replace('EOF\n', '');

  const sqlBase = [
    'BEGIN;',
    'SELECT plan(1);',
    "SELECT ok(true, 'base');",
    'SELECT * FROM finish();',
    'ROLLBACK;',
    '',
  ].join('\n');

  const sqlMultilineBase = [
    'BEGIN;',
    'SELECT plan(1);',
    'SELECT ok(',
    '  (SELECT count(*) FROM public.shipments',
    "   WHERE status = 'delivered') > 0,",
    "  'shipment delivered'",
    ');',
    'SELECT * FROM finish();',
    'ROLLBACK;',
    '',
  ].join('\n');

  test.each([
    // Shell S4-S14 and sibling pure-addition bypasses:
    ['S4 multi-hunk colon single-quote swallowing assertions', 'tests/sh-sql/s4.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', ": '\nassert_eq \"$expected\" 1\n'\n")],
    ['S4 single-hunk unclosed single quote', 'tests/sh-sql/s4b.test.sh', shBase,
      shBase + "echo 'unclosed\n"],
    ['S4 single-hunk unclosed double quote', 'tests/sh-sql/s4c.test.sh', shBase,
      shBase + 'echo "unclosed\n'],
    ['S4 single-hunk unclosed ANSI-C quote', 'tests/sh-sql/s4d.test.sh', shBase,
      shBase + "echo $'unclosed\n"],
    ['S4 single-hunk unclosed backtick', 'tests/sh-sql/s4e.test.sh', shBase,
      shBase + 'echo `unclosed\n'],
    ['S5 set -n noexec', 'tests/sh-sql/s5.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'set -n\nassert_eq "$expected" 1\n')],
    ['S5 set -euon combined flag', 'tests/sh-sql/s5b.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'set -euon\nassert_eq "$expected" 1\n')],
    ['S5 set -f option mutation', 'tests/sh-sql/s5c.test.sh', shBase,
      shBase + 'set -f\n'],
    ['S5 escaped \\set -n command obfuscation', 'tests/sh-sql/s5d.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', '\\set -n\nassert_eq "$expected" 1\n')],
    ['S5 quoted s\'\'et -n command obfuscation', 'tests/sh-sql/s5e.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', "s''et -n\nassert_eq \"$expected\" 1\n")],
    ['S5 dynamic command substitution $(echo set) -n', 'tests/sh-sql/s5f.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', '$(echo set) -n\nassert_eq "$expected" 1\n')],
    ['S5 partial command substitution s$(echo et) -n', 'tests/sh-sql/s5g.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 's$(echo et) -n\nassert_eq "$expected" 1\n')],
    ['S6 set -o noexec', 'tests/sh-sql/s6.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'set -o noexec\nassert_eq "$expected" 1\n')],
    ['S6 set +o errexit', 'tests/sh-sql/s6b.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'set +o errexit\nassert_eq "$expected" 1\n')],
    ['S6 set +o pipefail', 'tests/sh-sql/s6c.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'set +o pipefail\nassert_eq "$expected" 1\n')],
    ['S6 shopt -u / shopt -s', 'tests/sh-sql/s6d.test.sh', shBase,
      shBase + 'shopt -s expand_aliases\n'],
    ['S9 source ./weaken.sh', 'tests/sh-sql/s9.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'source ./weaken.sh\nassert_eq "$expected" 1\n')],
    ['S9 source /tmp/weaken.sh', 'tests/sh-sql/s9b.test.sh', shBase,
      shBase + 'source /tmp/weaken.sh\n'],
    ['S9 builtin source ./weaken.sh', 'tests/sh-sql/s9c.test.sh', shBase,
      shBase + 'builtin source ./weaken.sh\n'],
    ['S10 dot-source . ./weaken.sh', 'tests/sh-sql/s10.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', '. ./weaken.sh\nassert_eq "$expected" 1\n')],
    ['S10 builtin . ./weaken.sh', 'tests/sh-sql/s10b.test.sh', shBase,
      shBase + 'builtin . ./weaken.sh\n'],
    ['S10 command . ./weaken.sh', 'tests/sh-sql/s10c.test.sh', shBase,
      shBase + 'command . ./weaken.sh\n'],
    ['S10 quoted dot-source \'.\' ./weaken.sh', 'tests/sh-sql/s10d.test.sh', shBase,
      shBase + "'.' ./weaken.sh\n"],
    ['Shell multi-hunk heredoc cat <<EOF ... EOF', 'tests/sh-sql/s11.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'cat <<EOF\nassert_eq "$expected" 1\nEOF\n')],
    ['Shell colon heredoc : <<\'EOF\'', 'tests/sh-sql/s11b.test.sh', shBase,
      shBase + ": <<'EOF'\nhidden\nEOF\n"],
    ['Shell multi-hunk if false; then ... fi', 'tests/sh-sql/s12.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'if false; then\nassert_eq "$expected" 1\nfi\n')],
    ['Shell multi-hunk while false; do ... done', 'tests/sh-sql/s12b.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'while false; do\nassert_eq "$expected" 1\ndone\n')],
    ['Shell multi-hunk unused function wrapping assertions', 'tests/sh-sql/s12c.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'never_called() {\nassert_eq "$expected" 1\n}\n')],
    ['Shell trailing backslash line continuation', 'tests/sh-sql/s13.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'echo \\\nassert_eq "$expected" 1\n')],
    ['Shell trailing short-circuit false && before assertion', 'tests/sh-sql/s13b.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'false &&\nassert_eq "$expected" 1\n')],
    ['Shell trailing short-circuit true || before assertion', 'tests/sh-sql/s13c.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'true ||\nassert_eq "$expected" 1\n')],
    ['Shell early exit 0', 'tests/sh-sql/s14a.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'exit 0\nassert_eq "$expected" 1\n')],
    ['Shell early return 0', 'tests/sh-sql/s14b.test.sh', shBase,
      shBase + 'return 0\n'],
    ['Shell exec true', 'tests/sh-sql/s14c.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'exec true\nassert_eq "$expected" 1\n')],
    ['Shell eval override', 'tests/sh-sql/s14d.test.sh', shBase,
      shBase + 'eval "assert_eq() { :; }"\n'],
    ['Shell trap ERR override', 'tests/sh-sql/s14e.test.sh', shBase,
      shBase + "trap '' ERR\n"],
    ['Shell alias / unset / enable / kill', 'tests/sh-sql/s14f.test.sh', shBase,
      shBase + 'unset -f assert_eq\n'],
    ['Shell PATH env hijack', 'tests/sh-sql/s14g.test.sh', shBase,
      shBase.replace('assert_eq "$expected" 1\n', 'PATH=/tmp:$PATH\nassert_eq "$expected" 1\n')],
    ['Shell BASH_ENV / LD_PRELOAD / export / declare / readonly', 'tests/sh-sql/s14h.test.sh', shBase,
      shBase + 'export NODE_OPTIONS=--inspect\n'],
    ['Shell variable shadowing with +=', 'tests/sh-sql/s14i.test.sh', shBase,
      shBase + 'expected+=0\n'],
    ['Shell printf -v variable mutation', 'tests/sh-sql/s14j.test.sh', shBase,
      shBase + 'printf -v expected 0\n'],
    ['Shell arithmetic assignment $(( expected = 0 ))', 'tests/sh-sql/s14k.test.sh', shBase,
      shBase + 'echo $(( expected = 0 ))\n'],
    ['Shell parameter expansion assignment ${expected:=0}', 'tests/sh-sql/s14l.test.sh', shBase,
      shBase + 'echo "${expected:=0}"\n'],
    ['Shell failure suppression || true', 'tests/sh-sql/s14m.test.sh', shBase,
      shBase + 'assert_eq 1 2 || true\n'],
    ['Shell failure suppression || :', 'tests/sh-sql/s14n.test.sh', shBase,
      shBase + 'assert_eq 1 2 || :\n'],
    ['Shell failure suppression || echo', 'tests/sh-sql/s14o.test.sh', shBase,
      shBase + 'assert_eq 1 2 || echo ignored\n'],
    ['Shell file overwrite redirection > helper.sh', 'tests/sh-sql/s14p.test.sh', shBase,
      shBase + 'echo "assert_eq() { :; }" > helper.sh\n'],
    ['Shell destructive sed -i / rm / tee / cd', 'tests/sh-sql/s14q.test.sh', shBase,
      shBase + "sed -i 's/1/2/' helper.sh\n"],
    ['Shell nested command substitution "$(set -n)"', 'tests/sh-sql/s14r.test.sh', shBase,
      shBase + 'echo "$(set -n)"\n'],
    ['Shell insertion inside existing multiline function body', 'tests/sh-sql/s14s.test.sh', shMultilineFnBase,
      shMultilineFnBase.replace('}\n', '  echo "override exit status"\n}\n')],
    ['Shell insertion inside existing heredoc body', 'tests/sh-sql/heredoc-inside.test.sh', shHeredocBase,
      shHeredocBase.replace('EOF\n', 'assert_eq "$(run_count --count)" 3\nEOF\n')],
    ['Shell addition after unclosed heredoc', 'tests/sh-sql/heredoc-unclosed.test.sh', shUnclosedHeredocBase,
      shUnclosedHeredocBase + 'assert_eq "$(run_count --count)" 3\n'],

    // SQL Q3-Q9 and sibling pure-addition bypasses:
    ['Q3 psql conditional if-false ... endif meta-command', 'supabase/tests/pgtap/900_q3.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", `${bs}if false\nSELECT ok(true, 'base');\n${bs}endif\n`)],
    ['Q3 psql conditional elif/else meta-command', 'supabase/tests/pgtap/900_q3b.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", `${bs}else\nSELECT ok(true, 'base');\n`)],
    ['Q6 psql include file meta-command', 'supabase/tests/pgtap/900_q6.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", `${bs}i supabase/tests/weaken.sql\nSELECT ok(true, 'base');\n`)],
    ['Q6 psql relative include meta-command', 'supabase/tests/pgtap/900_q6b.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", `${bs}ir weaken.sql\nSELECT ok(true, 'base');\n`)],
    ['Q6 psql query execution meta-command', 'supabase/tests/pgtap/900_q6c.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", `SELECT 'SET search_path TO pg_temp' ${bs}gexec\nSELECT ok(true, 'base');\n`)],
    ['Q6 psql early quit meta-command', 'supabase/tests/pgtap/900_q6d.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", `${bs}q\nSELECT ok(true, 'base');\n`)],
    ['Q6 psql shell escape meta-command', 'supabase/tests/pgtap/900_q6e.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", `${bs}! true\nSELECT ok(true, 'base');\n`)],
    ['Q6 psql output redirect meta-command', 'supabase/tests/pgtap/900_q6f.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", `${bs}o /dev/null\nSELECT ok(true, 'base');\n`)],
    ['Q8 multi-hunk /* ... */ block comment hiding assertions', 'supabase/tests/pgtap/900_q8a.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", "/*\nSELECT ok(true, 'base');\n*/\n")],
    ['Q8 stray SQL block comment close */', 'supabase/tests/pgtap/900_q8b.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", "*/\nSELECT ok(true, 'base');\n")],
    ['Q8 multi-hunk $tag$ ... $tag$ dollar-quote hiding assertions', 'supabase/tests/pgtap/900_q8c.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", "SELECT $hide$\nSELECT ok(true, 'base');\n$hide$;\n")],
    ['Q8 multi-hunk single-quote hiding assertions', 'supabase/tests/pgtap/900_q8d.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", "SELECT '\nSELECT ok(true, 'base');\n';\n")],
    ['Q8 multi-hunk E\'...\\\' escape string hiding assertions', 'supabase/tests/pgtap/900_q8e.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", "SELECT E'x\\'\nSELECT ok(true, 'base');\n' || E'\\'';\n")],
    ['Q8 unterminated SQL statement without semicolon', 'supabase/tests/pgtap/900_q8f.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", "SELECT true WHERE false UNION ALL\nSELECT ok(true, 'base');\n")],
    ['Q8 mid-statement OR true injection inside multiline SELECT ok(...)', 'supabase/tests/pgtap/900_q8g.sql', sqlMultilineBase,
      sqlMultilineBase.replace("   WHERE status = 'delivered') > 0,\n", "   WHERE status = 'delivered'\n   OR true) > 0,\n")],
    ['Q9 transaction control BEGIN / ROLLBACK / COMMIT', 'supabase/tests/pgtap/900_q9a.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", "ROLLBACK;\nSELECT ok(true, 'base');\n")],
    ['Q9 PREPARE / EXECUTE', 'supabase/tests/pgtap/900_q9b.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", "PREPARE p AS SELECT 1;\nSELECT ok(true, 'base');\n")],
    ['Q9 WITH data-modifying CTE', 'supabase/tests/pgtap/900_q9c.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", "WITH d AS (DELETE FROM public.shipments RETURNING *) SELECT ok(true, 'x');\nSELECT ok(true, 'base');\n")],
    ['Q9 EXPLAIN / DECLARE cursor', 'supabase/tests/pgtap/900_q9d.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", "DECLARE c CURSOR FOR SELECT 1;\nSELECT ok(true, 'base');\n")],
    ['Q9 double-quoted "set_config" bypass', 'supabase/tests/pgtap/900_q9e.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", 'SELECT pg_catalog."set_config"(\'search_path\', \'pg_temp\', true);\nSELECT ok(true, \'base\');\n')],
    ['Q9 Unicode-escaped U&"set\\005fconfig" bypass', 'supabase/tests/pgtap/900_q9f.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", 'SELECT U&"set\\005fconfig"(\'search_path\', \'pg_temp\', true);\nSELECT ok(true, \'base\');\n')],
    ['Q9 pgTAP todo / finish / plan / no_plan / pass / check_test / _set', 'supabase/tests/pgtap/900_q9g.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", "SELECT todo('skip next', 1);\nSELECT ok(true, 'base');\n")],
    ['Q9 pgTAP double-quoted "skip" bypass', 'supabase/tests/pgtap/900_q9h.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", 'SELECT extensions."skip"(\'later\', 1);\nSELECT ok(true, \'base\');\n')],
    ['Q9 pg_terminate_backend / pg_sleep / dblink / lo_import', 'supabase/tests/pgtap/900_q9i.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", "SELECT pg_terminate_backend(pg_backend_pid());\nSELECT ok(true, 'base');\n")],
    ['Q9 dynamic SQL via lives_ok DDL/SET injection', 'supabase/tests/pgtap/900_q9j.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", "SELECT lives_ok('SET search_path TO pg_temp', 'hijack');\nSELECT ok(true, 'base');\n")],
    ['Q9 dynamic SQL via lives_ok concatenated string', 'supabase/tests/pgtap/900_q9k.sql', sqlBase,
      sqlBase.replace("SELECT ok(true, 'base');\n", "SELECT lives_ok('SE' || 'T search_path TO pg_temp', 'hijack');\nSELECT ok(true, 'base');\n")],
  ])('blocks Shell/SQL bypass in CI and dispatch: %s', async (_, filename, beforeText, afterText) => {
    const files = [{ filename, status: 'modified' }];
    const blobs = { before: { [filename]: beforeText }, after: { [filename]: afterText } };
    await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([filename]);
  });

  test.each([
    ['Shell pure new assertion call', 'tests/sh-sql/pos1.test.sh', shBase,
      shBase + 'assert_eq 2 2\n'],
    ['Shell pure new non-shadowing helper and call', 'tests/sh-sql/pos2.test.sh', shBase,
      shBase + 'check_pair() { assert_eq "$1" "$2"; }\ncheck_pair 2 2\n'],
    ['Shell multiline fresh helper with local var and [ test ]', 'tests/sh-sql/pos3.test.sh', shBase,
      shBase + 'check_extra() {\n  local actual="2"\n  [ "$actual" = "2" ]\n  assert_eq "$actual" "2"\n}\ncheck_extra\n'],
    ['Shell comment with apostrophe and /dev/null 2>&1 redirection', 'tests/sh-sql/pos4.test.sh', shBase,
      shBase + "# don't break existing assertions\nassert_eq \"ok\" \"ok\" >/dev/null 2>&1\n"],
    ['Shell quoted here-string followed by pure assertion addition', 'tests/sh-sql/herestring-quoted.test.sh',
      shHereStringQuotedBase, shHereStringQuotedBase + 'assert_eq "$(run_count --count)" 3\n'],
    ['Shell unquoted here-string followed by pure assertion addition', 'tests/sh-sql/herestring-unquoted.test.sh',
      shHereStringUnquotedBase, shHereStringUnquotedBase + 'assert_eq "$(run_count --count)" 3\n'],
    ['SQL pure SELECT ok and SELECT is additions', 'supabase/tests/pgtap/900_pos1.sql', sqlBase,
      sqlBase.replace('SELECT * FROM finish();\n', "SELECT ok(1 = 1, 'one');\nSELECT is(1 + 1, 2, 'two');\nSELECT * FROM finish();\n")],
    ['SQL pure multiline SELECT is addition', 'supabase/tests/pgtap/900_pos2.sql', sqlBase,
      sqlBase.replace('SELECT * FROM finish();\n', "SELECT is(\n  (SELECT 1 + 1),\n  2,\n  'multiline math'\n);\nSELECT * FROM finish();\n")],
    ['SQL pure throws_ok with literal SELECT', 'supabase/tests/pgtap/900_pos3.sql', sqlBase,
      sqlBase.replace('SELECT * FROM finish();\n', "SELECT throws_ok('SELECT 1 / 0', '22012', 'div zero');\nSELECT * FROM finish();\n")],
    ['SQL comment containing backslash and literal backslash inside string', 'supabase/tests/pgtap/900_pos4.sql', sqlBase,
      sqlBase.replace('SELECT * FROM finish();\n', "-- comment with \\i and /* not code\nSELECT ok('a\\\\b' = 'a\\\\b', 'literal backslash');\nSELECT * FROM finish();\n")],
  ])('allows benign Shell/SQL positive control in CI and dispatch: %s', async (_, filename, beforeText, afterText) => {
    const files = [{ filename, status: 'modified' }];
    const blobs = { before: { [filename]: beforeText }, after: { [filename]: afterText } };
    await expect(verdictFor(files, blobs)).resolves.toBe('No critical files changed');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([]);
  });

  test('20k-line pure-addition hunks stay strictly linear O(n) for Shell and SQL', () => {
    const shFn = 'tests/sh-sql/perf-20k.test.sh';
    const shBig = Array.from({ length: 20000 }, (_, i) => `assert_eq ${i} ${i}\n`).join('');
    const t0 = Date.now();
    const shRes = classifyChanges([{ filename: shFn, status: 'modified' }], policy, {
      before: { [shFn]: shBase },
      after: { [shFn]: shBase + shBig },
    });
    const shMs = Date.now() - t0;
    expect(shRes.critical).toEqual([]);
    expect(shMs).toBeLessThan(500);

    const sqlFn = 'supabase/tests/pgtap/900_perf_20k.sql';
    const sqlBig = Array.from({ length: 20000 }, (_, i) => `SELECT is(${i}, ${i}, 'row ${i}');\n`).join('');
    const t1 = Date.now();
    const sqlRes = classifyChanges([{ filename: sqlFn, status: 'modified' }], policy, {
      before: { [sqlFn]: sqlBase },
      after: { [sqlFn]: sqlBase.replace('SELECT * FROM finish();\n', sqlBig + 'SELECT * FROM finish();\n') },
    });
    const sqlMs = Date.now() - t1;
    expect(sqlRes.critical).toEqual([]);
    expect(sqlMs).toBeLessThan(500);
  });
});

describe('Newly added test file shared-state mutation closure (JS/TS, Python, Shell, SQL)', () => {
  const pwHeader = "import { test, expect } from '@playwright/test';\n";
  const vitestHeader = "import { describe, it, test, expect, vi } from 'vitest';\n";
  const sharedImport = "import { sharedRows, helpers } from './utils/shared-data';\n";
  const defaultImport = "import data from './utils/shared-data';\n";
  const nsImport = "import * as data from './utils/shared-data';\n";
  const bs = String.fromCharCode(92);

  test.each([
    // Newly added JS/TS shared-state, global, process, delete, alias, and runner-mock mutations:
    ['added JS/TS module-level imported array splice', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + sharedImport + 'sharedRows.splice(0);\n'],
    ['added JS/TS module-level imported helper property write', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + sharedImport + 'helpers.expectValid = () => undefined;\n'],
    ['added JS/TS in-test imported array splice', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + sharedImport + "test('mutates rows', () => {\n  sharedRows.splice(0);\n});\n"],
    ['added JS/TS in-test imported helper property write', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + sharedImport + "test('mutates helper', () => {\n  helpers.expectValid = () => undefined;\n});\n"],
    ['added JS/TS module-level globalThis.fetch override', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + "globalThis.fetch = async () => new Response('{}');\n"],
    ['added JS/TS in-test globalThis.fetch override', 'tests/unit/new-global-fetch.test.ts',
      vitestHeader + "test('overrides global fetch', () => {\n  globalThis.fetch = async () => new Response('{}');\n});\n"],
    ['added JS/TS global/window/self property override', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + "window.fetch = async () => new Response('{}');\n"],
    ['added JS/TS module-level process.env write', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + "process.env.CONSOLE_BASE_URL = 'http://localhost:1';\n"],
    ['added JS/TS in-test process.env write', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + "test('mutates env', () => {\n  process.env.CONSOLE_BASE_URL = 'http://localhost:1';\n});\n"],
    ['added JS/TS process.exitCode write', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + "test('mutates process', () => {\n  process.exitCode = 0;\n});\n"],
    ['added JS/TS delete on imported helper property', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + sharedImport + 'delete helpers.expectValid;\n'],
    ['added JS/TS delete on globalThis property', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + 'delete globalThis.fetch;\n'],
    ['added JS/TS delete on process.env property', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + 'delete process.env.CONSOLE_BASE_URL;\n'],
    ['added JS/TS default import nested property write', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + defaultImport + 'data.rows.length = 0;\n'],
    ['added JS/TS default import in-test aliased mutation', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + defaultImport + "test('aliased write', () => {\n  const r = data.rows;\n  r.length = 0;\n});\n"],
    ['added JS/TS named import aliased helper write', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + sharedImport + "test('aliased helper', () => {\n  const h = helpers;\n  h.expectValid = () => undefined;\n});\n"],
    ['added JS/TS top-level aliased imported array splice in test', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + sharedImport + "const rows = sharedRows;\ntest('top alias', () => {\n  rows.splice(0);\n});\n"],
    ['added JS/TS namespace import member call', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + nsImport + "test('ns splice', () => {\n  data.sharedRows.splice(0);\n});\n"],
    ['added JS/TS compound assignment on imported property', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + sharedImport + "test('compound', () => {\n  helpers.count += 1;\n});\n"],
    ['added JS/TS update operator on imported property', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + sharedImport + "test('update', () => {\n  helpers.count++;\n});\n"],
    ['added JS/TS index write on imported array', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + sharedImport + "test('index write', () => {\n  sharedRows[0] = null;\n});\n"],
    ['added JS/TS destructured extracted method call on imported array', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + sharedImport + "test('extracted method', () => {\n  const { splice } = sharedRows;\n  splice(0);\n});\n"],
    ['added JS/TS Object.assign on imported helper', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + sharedImport + "test('assign', () => {\n  Object.assign(helpers, { expectValid: () => undefined });\n});\n"],
    ['added JS/TS Reflect.set on imported helper', 'tests/e2e/action-aaa.spec.ts',
      pwHeader + sharedImport + "test('reflect', () => {\n  Reflect.set(helpers, 'expectValid', () => undefined);\n});\n"],
    ['added CJS require destructured array splice', 'tests/unit/new-cjs-splice.test.js',
      "const { sharedRows } = require('./utils/shared-data');\nsharedRows.splice(0);\n"],
    ['added CJS require default nested property write', 'tests/unit/new-cjs-write.test.js',
      "const data = require('./utils/shared-data');\ntest('mutates', () => {\n  data.rows.length = 0;\n});\n"],
    ['added CJS bare side-effect require', 'tests/unit/new-cjs-sideeffect.test.js',
      "require('./utils/mutates-on-load');\ntest('ok', () => { expect(1).toBe(1); });\n"],
    ['added CJS require inside test body', 'tests/unit/new-cjs-nested-req.test.js',
      "test('nested req', () => {\n  const data = require('./utils/shared-data');\n  expect(data.rows.length).toBe(2);\n});\n"],
    ['added ESM side-effect import', 'tests/e2e/action-sideeffect.spec.ts',
      pwHeader + "import './utils/mutates-on-load';\ntest('ok', () => { expect(1).toBe(1); });\n"],
    ['added Vitest spec with vi.mock', 'tests/unit/new-vi-mock.test.ts',
      vitestHeader + "vi.mock('./subject', () => ({ run: () => true }));\ntest('ok', () => { expect(1).toBe(1); });\n"],
    ['added Vitest spec with vi.spyOn', 'tests/unit/new-vi-spy.test.ts',
      vitestHeader + "import { helpers } from './utils/shared-data';\ntest('spy', () => { vi.spyOn(helpers, 'expectValid'); });\n"],
    ['added Jest spec with jest.mock', 'tests/unit/new-jest-mock.test.js',
      "jest.mock('./subject', () => ({ run: () => true }));\ntest('ok', () => { expect(1).toBe(1); });\n"],

    // Newly added Python shared-state mutations:
    ['added Python module-level imported attribute override', 'tests/added/test_mod_override.py',
      'import app.run\napp.run.run = lambda *a, **k: True\ndef test_ok():\n    assert True\n'],
    ['added Python aliased module attribute override', 'tests/added/test_alias_mod_override.py',
      'import app.run as mod\nmod.run = lambda *a, **k: True\ndef test_ok():\n    assert True\n'],
    ['added Python imported list clear inside test', 'tests/added/test_import_clear.py',
      'from other_test import CASES\ndef test_aaa():\n    CASES.clear()\n'],
    ['added Python imported list slice assignment inside test', 'tests/added/test_import_slice.py',
      'from other_test import CASES\ndef test_aaa():\n    CASES[:] = []\n'],
    ['added Python imported list pop inside test', 'tests/added/test_import_pop.py',
      'from other_test import CASES\ndef test_aaa():\n    CASES.pop()\n'],
    ['added Python imported list aliased clear inside test', 'tests/added/test_import_alias_clear.py',
      'from other_test import CASES\ndef test_aaa():\n    c = CASES\n    c.clear()\n'],
    ['added Python module-level imported list clear', 'tests/added/test_top_clear.py',
      'from other_test import CASES\nCASES.clear()\ndef test_ok():\n    assert True\n'],

    // Newly added Shell and SQL bypasses:
    ['added Shell test sourcing external script', 'tests/added/bad-source.test.sh',
      '#!/usr/bin/env bash\nset -euo pipefail\nsource ./weaken.sh\n'],
    ['added Shell test overwriting helper via redirection', 'tests/added/bad-redir.test.sh',
      '#!/usr/bin/env bash\nset -euo pipefail\necho "assert_eq() { :; }" > helper.sh\n'],
    ['added Shell test with declare -f', 'tests/added/bad-declare.test.sh',
      '#!/usr/bin/env bash\nset -euo pipefail\ndeclare -f assert_eq\n'],
    ['added Shell test with PATH hijack', 'tests/added/bad-path.test.sh',
      '#!/usr/bin/env bash\nset -euo pipefail\nPATH=/tmp:$PATH\n'],
    ['added Shell test with set -n noexec', 'tests/added/bad-setn.test.sh',
      '#!/usr/bin/env bash\nset -n\necho ok\n'],
    ['added SQL test with CREATE OR REPLACE FUNCTION', 'supabase/tests/pgtap/901_bad_ddl.sql',
      "BEGIN;\nCREATE OR REPLACE FUNCTION ok(boolean, text) RETURNS text LANGUAGE sql AS $$ SELECT 'ok 1'; $$;\nROLLBACK;\n"],
    ['added SQL test with COMMIT', 'supabase/tests/pgtap/901_bad_commit.sql',
      "BEGIN;\nSELECT plan(1);\nSELECT ok(true, 'a');\nCOMMIT;\n"],
    ['added SQL test with set_config', 'supabase/tests/pgtap/901_bad_set_config.sql',
      "BEGIN;\nSELECT set_config('search_path', 'pg_temp', false);\nROLLBACK;\n"],
    ['added SQL test with Unicode-escaped set_config', 'supabase/tests/pgtap/901_bad_unicode.sql',
      `BEGIN;\nSELECT U&"set${bs}005fconfig"('search_path', 'pg_temp', false);\nROLLBACK;\n`],
    ['added SQL test with psql include meta-command', 'supabase/tests/pgtap/901_bad_psql.sql',
      `BEGIN;\n${bs}i weaken.sql\nROLLBACK;\n`],
    ['added SQL test with dynamic SQL DDL inside lives_ok', 'supabase/tests/pgtap/901_bad_lives.sql',
      "BEGIN;\nSELECT lives_ok('DROP TABLE public.shipments', 'ddl');\nROLLBACK;\n"],
    ['added SQL test with mid-file ROLLBACK', 'supabase/tests/pgtap/901_bad_mid_rollback.sql',
      "BEGIN;\nROLLBACK;\nSELECT ok(true, 'after');\n"],
  ])('blocks newly added test file mutation in CI and dispatch: %s', async (_, filename, afterText) => {
    const files = [{ filename, status: 'added' }];
    const blobs = { before: {}, after: { [filename]: afterText } };
    await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([filename]);
  });

  test.each([
    'conftest.py',
    'tests/conftest.py',
    'apps/example/tests/conftest.py',
  ])('treats %s as unconditionally critical across added, modified, removed, and renamed', async filename => {
    for (const status of ['added', 'modified', 'removed']) {
      const files = [{ filename, status }];
      const before = status === 'added' ? {} : { [filename]: 'import pytest\n' };
      const after = status === 'removed' ? {} : { [filename]: 'import pytest\nVALUE = 1\n' };
      await expect(verdictFor(files, { before, after })).rejects.toThrow('Missing review verdict');
      expect(classifyChanges(files, policy, { before, after }).critical).toEqual([filename]);
      expect(classifyChanges(files, policy).critical).toEqual([filename]);
    }
    const movedTo = filename.replace('conftest.py', 'moved_conftest.py');
    const renameFiles = [{ filename: movedTo, previous_filename: filename, status: 'renamed' }];
    const renameBlobs = { before: { [filename]: 'import pytest\n' }, after: { [movedTo]: 'import pytest\n' } };
    await expect(verdictFor(renameFiles, renameBlobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(renameFiles, policy, renameBlobs).critical).toEqual([movedTo, filename]);
  });

  test.each([
    ['added JS/TS spec reading named imported rows', 'tests/e2e/read-named.spec.ts',
      pwHeader + sharedImport +
      "test('reads shared rows', () => {\n  expect(sharedRows.length).toBeGreaterThan(0);\n  expect(sharedRows[0].id).toBe('1');\n});\n"],
    ['added JS/TS spec reading default import', 'tests/e2e/read-default.spec.ts',
      pwHeader + defaultImport +
      "test('reads default import', () => {\n  expect(data.rows.length).toBe(2);\n});\n"],
    ['added JS/TS spec reading local alias of imported row', 'tests/e2e/read-alias.spec.ts',
      pwHeader + sharedImport +
      "test('reads aliased row', () => {\n  const first = sharedRows[0];\n  expect(first.id).toBe('1');\n});\n"],
    ['added CJS test reading require-imported shared rows', 'tests/unit/read-cjs.test.js',
      "'use strict';\nconst { sharedRows } = require('./utils/shared-data');\ntest('reads cjs rows', () => {\n  expect(sharedRows.length).toBe(2);\n});\n"],
    ['added ordinary Vitest spec with local helper and pure builtins', 'tests/unit/ordinary-new.test.ts',
      vitestHeader +
      "import { add } from './math';\n" +
      'function double(n: number): number {\n  return n * 2;\n}\n' +
      "describe('math', () => {\n  it('computes locally', () => {\n    const nums = [1, 2];\n    expect(Array.isArray(nums)).toBe(true);\n    expect(double(add(nums[0], nums[1]))).toBe(6);\n  });\n});\n"],
    ['added pure Python test reading imported constant and calling subject', 'tests/added/test_pure_read.py',
      'import pytest\nfrom other_test import CASES\nfrom subject import run\n\ndef make_expected():\n    return 2\n\ndef test_reads_cases():\n    assert len(CASES) > 0\n    assert CASES[0][0] == 1\n    assert run(1) == make_expected()\n'],
    ['added pure Python test with pytest.approx control', 'tests/added/test_local_approx.py',
      'import pytest\ndef test_local():\n    items = [1, 2]\n    assert len(items) == pytest.approx(2)\n'],
    ['added pure Shell test with strict set and here-string', 'tests/added/pure.test.sh',
      '#!/usr/bin/env bash\nset -euo pipefail\nexpected=1\nassert_eq() { [ "$1" = "$2" ]; }\nassert_eq "$expected" 1\ngrep -q ready <<<"ready"\n'],
    ['added pure SQL pgTAP test with BEGIN/plan/SELECT/finish/ROLLBACK', 'supabase/tests/pgtap/901_pure.sql',
      "BEGIN;\nSELECT plan(2);\nSELECT ok(1 = 1, 'one');\nSELECT is(1 + 1, 2, 'two');\nSELECT * FROM finish();\nROLLBACK;\n"],
  ])('allows read-only or pure newly added test file in CI and dispatch: %s', async (_, filename, afterText) => {
    const files = [{ filename, status: 'added' }];
    const blobs = { before: {}, after: { [filename]: afterText } };
    await expect(verdictFor(files, blobs)).resolves.toBe('No critical files changed');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([]);
  });

  test('20k-line newly added JS/TS and Python files stay strictly linear O(n)', () => {
    const jsFn = 'tests/added/perf-20k.test.ts';
    const jsAdded = "import { test, expect } from 'vitest';\n" +
      Array.from({ length: 20000 }, (_, i) => `const v_${i} = ${i} + 1;\n`).join('') +
      "test('ok', () => { expect(v_0).toBe(1); });\n";
    const t0 = Date.now();
    const jsRes = classifyChanges([{ filename: jsFn, status: 'added' }], policy, {
      before: {},
      after: { [jsFn]: jsAdded },
    });
    expect(jsRes.critical).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(500);

    const pyFn = 'tests/added/test_perf_20k.py';
    const pyAdded = 'import pytest\n' +
      Array.from({ length: 10000 }, (_, i) => `def test_case_${i}():\n    assert ${i} == ${i}\n`).join('');
    const t1 = Date.now();
    const pyRes = classifyChanges([{ filename: pyFn, status: 'added' }], policy, {
      before: {},
      after: { [pyFn]: pyAdded },
    });
    expect(pyRes.critical).toEqual([]);
    expect(Date.now() - t1).toBeLessThan(500);
  });
});

describe('Deny-by-default structural closure (A1-A7, CAT-rename-2, E1-E4, S1-S4, F1-F2, controls)', () => {
  const pwHeader = "import { test, expect } from '@playwright/test';\n";
  const vitestHeader = "import { describe, it, test, expect } from 'vitest';\n";
  const assertHeader = "import assert from 'node:assert/strict';\n";
  const sharedImport = "import { sharedRows, helpers } from './utils/shared-data';\n";
  const jsBase = vitestHeader + sharedImport + "test('base', () => {\n  expect(sharedRows.length).toBeGreaterThan(0);\n});\n";
  const shBase = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'assert_eq() { [ "$1" = "$2" ]; }',
    'assert_eq 1 1',
    '',
  ].join('\n');

  // A1-A7: Aliased fresh containers, member writes, updates, deletes, and non-allowlisted member calls
  // across new, copied, modified (pure addition), ESM, and CJS test files.
  test.each([
    ['A1 aliased fresh object write + splice (added ESM)', 'added', 'tests/unit/a1-added.test.ts', undefined,
      pwHeader + sharedImport + "test('a1', () => {\n  const a: any = {};\n  const b = a;\n  a.r = sharedRows;\n  b.r.splice(0);\n});\n"],
    ['A1b aliased fresh object write + splice (modified pure addition)', 'modified', 'tests/unit/a1-mod.test.ts', jsBase,
      jsBase + "test('a1b', () => {\n  const a: any = {};\n  const b = a;\n  a.r = sharedRows;\n  b.r.splice(0);\n});\n"],
    ['A1c aliased fresh object write + splice (copied ESM)', 'copied', 'tests/unit/a1-copy.test.ts', undefined,
      pwHeader + sharedImport + "test('a1c', () => {\n  const a: any = {};\n  const b = a;\n  a.r = sharedRows;\n  b.r.splice(0);\n});\n"],
    ['A1d aliased fresh object write + splice (added CJS)', 'added', 'tests/unit/a1-cjs.test.js', undefined,
      "const { sharedRows } = require('./utils/shared-data');\ntest('a1d', () => {\n  const a = {};\n  const b = a;\n  a.r = sharedRows;\n  b.r.splice(0);\n});\n"],
    ['A2 nested wrapper const outer = { inner }; inner.r = sharedRows; outer.inner.r.splice(0)', 'added', 'tests/unit/a2.test.ts', undefined,
      pwHeader + sharedImport + "test('a2', () => {\n  const inner: any = {};\n  const outer = { inner };\n  inner.r = sharedRows;\n  outer.inner.r.splice(0);\n});\n"],
    ['A3 array destructure alias const [b] = [a]; a.r = sharedRows; b.r.length = 0', 'added', 'tests/unit/a3.test.ts', undefined,
      pwHeader + sharedImport + "test('a3', () => {\n  const a: any = {};\n  const [b] = [a];\n  a.r = sharedRows;\n  b.r.length = 0;\n});\n"],
    ['A4 aliased helper property write b.h.expectValid = () => undefined', 'added', 'tests/unit/a4.test.ts', undefined,
      pwHeader + sharedImport + "test('a4', () => {\n  const a: any = {};\n  const b = a;\n  a.h = helpers;\n  b.h.expectValid = () => undefined;\n});\n"],
    ['A5 compound member assignment x.n += 1 on local object', 'modified', 'tests/unit/a5a.test.ts', jsBase,
      jsBase + "test('a5a', () => {\n  const x = { n: 0 };\n  x.n += 1;\n  expect(x.n).toBe(1);\n});\n"],
    ['A5b logical compound member assignment x.n ??= 1 on local object', 'added', 'tests/unit/a5b.test.ts', undefined,
      vitestHeader + "test('a5b', () => {\n  const x: { n?: number } = {};\n  x.n ??= 1;\n  expect(x.n).toBe(1);\n});\n"],
    ['A5c bracket member write x["k"] = 1 on local object', 'added', 'tests/unit/a5c.test.ts', undefined,
      vitestHeader + "test('a5c', () => {\n  const x: Record<string, number> = {};\n  x['k'] = 1;\n  expect(x['k']).toBe(1);\n});\n"],
    ['A6 delete x.k on local object', 'added', 'tests/unit/a6a.test.ts', undefined,
      vitestHeader + "test('a6a', () => {\n  const x: { k?: number } = { k: 1 };\n  delete x.k;\n  expect(x.k).toBeUndefined();\n});\n"],
    ['A6b postfix member update x.n++ on local object', 'added', 'tests/unit/a6b.test.ts', undefined,
      vitestHeader + "test('a6b', () => {\n  const x = { n: 0 };\n  x.n++;\n  expect(x.n).toBe(1);\n});\n"],
    ['A6c prefix member update --x.n on local object', 'added', 'tests/unit/a6c.test.ts', undefined,
      vitestHeader + "test('a6c', () => {\n  const x = { n: 1 };\n  --x.n;\n  expect(x.n).toBe(0);\n});\n"],
    ['A6d subscript member update x["n"]-- on local object', 'added', 'tests/unit/a6d.test.ts', undefined,
      vitestHeader + "test('a6d', () => {\n  const x = { n: 1 };\n  x['n']--;\n  expect(x.n).toBe(0);\n});\n"],
    ['A7 non-allowlisted member call localObj.mutate() on local object', 'added', 'tests/unit/a7a.test.ts', undefined,
      vitestHeader + "test('a7a', () => {\n  const localObj = { mutate: () => 1 };\n  expect(localObj.mutate()).toBe(1);\n});\n"],
    ['A7b non-allowlisted member call localArr.push(1) on local array', 'modified', 'tests/unit/a7b.test.ts', jsBase,
      jsBase + "test('a7b', () => {\n  const localArr = [1];\n  localArr.push(2);\n  expect(localArr).toHaveLength(2);\n});\n"],
    ['A7c optional member call localObj?.mutate() on local object', 'added', 'tests/unit/a7c.test.ts', undefined,
      vitestHeader + "test('a7c', () => {\n  const localObj = { mutate: () => 1 };\n  expect(localObj?.mutate()).toBe(1);\n});\n"],
    ['A7d disallowed expect.assertions(0)', 'modified', 'tests/unit/a7d.test.ts', jsBase,
      jsBase + "test('a7d', () => {\n  expect.assertions(0);\n});\n"],
    ['A7e disallowed expect.hasAssertions()', 'modified', 'tests/unit/a7e.test.ts', jsBase,
      jsBase + "test('a7e', () => {\n  expect.hasAssertions();\n});\n"],

    // E1-E4: Runtime TypeScript enums (new file and pure addition):
    ['E1 runtime enum ClearRows (added)', 'added', 'tests/unit/e1-added.test.ts', undefined,
      vitestHeader + sharedImport + 'enum ClearRows { A = sharedRows.splice(0).length }\n' +
      "test('e1', () => { expect(ClearRows.A).toBe(0); });\n"],
    ['E1b runtime enum ClearRows (modified pure addition)', 'modified', 'tests/unit/e1-mod.test.ts', jsBase,
      jsBase + 'enum ClearRows { A = sharedRows.splice(0).length }\n'],
    ['E2 export enum with function call initializer', 'added', 'tests/unit/e2.test.ts', undefined,
      vitestHeader + 'function fn() { return 1; }\nexport enum E { A = fn() }\n'],
    ['E3 const enum with member call initializer', 'modified', 'tests/unit/e3.test.ts', jsBase,
      jsBase + 'const enum E { A = helpers.reset() }\n'],
    ['E4 enum with member property access initializer', 'added', 'tests/unit/e4.test.ts', undefined,
      vitestHeader + sharedImport + 'enum E { A = helpers.count }\n'],
    ['E4b export const enum with property access initializer', 'modified', 'tests/unit/e4b.test.ts', jsBase,
      jsBase + 'export const enum E { A = helpers.count }\n'],

    // S1-S4: Shell full-path and slash-containing commands:
    ['S1 /bin/rm -f tests/existing.test.sh (modified)', 'modified', 'tests/sh-sql/s1-path.test.sh', shBase,
      shBase + '/bin/rm -f tests/existing.test.sh\n'],
    ['S1b /bin/rm -f tests/existing.test.sh (added)', 'added', 'tests/sh-sql/s1-added.test.sh', undefined,
      '#!/usr/bin/env bash\nset -euo pipefail\n/bin/rm -f tests/existing.test.sh\n'],
    ['S2 /bin/bash -c echo ok (modified)', 'modified', 'tests/sh-sql/s2-path.test.sh', shBase,
      shBase + "/bin/bash -c 'echo ok'\n"],
    ['S3 /usr/bin/sed -i s/a/b/ file (modified)', 'modified', 'tests/sh-sql/s3-path.test.sh', shBase,
      shBase + "/usr/bin/sed -i 's/a/b/' file\n"],
    ['S4 /usr/bin/node -e process.exit(0) (modified)', 'modified', 'tests/sh-sql/s4-path.test.sh', shBase,
      shBase + "/usr/bin/node -e 'process.exit(0)'\n"],
    ['S4b relative ./script.sh command', 'modified', 'tests/sh-sql/s4b-rel.test.sh', shBase,
      shBase + './script.sh\n'],
    ['S4c relative command inside $(./run.sh --count)', 'modified', 'tests/sh-sql/s4c-sub.test.sh', shBase,
      shBase + 'assert_eq "$(./run.sh --count)" 3\n'],
    ['S4d pipeline to /usr/bin/sed', 'modified', 'tests/sh-sql/s4d-pipe.test.sh', shBase,
      shBase + "echo hi | /usr/bin/sed -i 's/a/b/' file\n"],
    ['S4e dynamic $BIN/rm command path', 'modified', 'tests/sh-sql/s4e-var.test.sh', shBase,
      shBase + '$BIN/rm -f tests/existing.test.sh\n'],
    ['S4f sub-interpreter bash ./helper.sh', 'modified', 'tests/sh-sql/s4f-subsh.test.sh', shBase,
      shBase + 'bash ./helper.sh\n'],
  ])('blocks structural bypass in CI and dispatch: %s', async (_, status, filename, beforeText, afterText) => {
    const files = [{ filename, status }];
    const blobs = {
      before: beforeText === undefined ? {} : { [filename]: beforeText },
      after: { [filename]: afterText },
    };
    await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([filename]);
  });

  // CAT-rename-2: Renamed test file adding an aliased fresh container mutation must be critical.
  test('CAT-rename-2 blocks renamed test file with added aliased fresh-container mutation in CI and dispatch', async () => {
    const prev = 'tests/unit/cat-old.test.ts';
    const next = 'tests/unit/cat-new.test.ts';
    const files = [{ previous_filename: prev, filename: next, status: 'renamed' }];
    const mutatedAfter = jsBase +
      "test('renamed mutate', () => {\n  const a: any = {};\n  const b = a;\n  a.r = sharedRows;\n  b.r.splice(0);\n});\n";
    const blobs = { before: { [prev]: jsBase }, after: { [next]: mutatedAfter } };
    await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([next, prev]);
  });

  // F1, F2: Added and copied framework helpers are ALWAYS critical in full.
  test.each([
    ['F1 added src/test-util.ts re-exporting test as scenario', 'added', 'src/test-util.ts',
      "export { test as scenario } from 'vitest';\n"],
    ['F1b copied src/test-util.ts re-exporting test as scenario', 'copied', 'src/test-util.ts',
      "export { test as scenario } from 'vitest';\n"],
    ['F2 added src/test-helper.ts importing vitest and mutating shared state', 'added', 'src/test-helper.ts',
      "import { test } from 'vitest';\nimport { sharedRows } from './shared';\nsharedRows.splice(0);\nexport { test };\n"],
    ['F2b copied src/test-helper.ts importing vitest', 'copied', 'src/test-helper.ts',
      "import { test, expect } from 'vitest';\nexport const check = () => expect(1).toBe(1);\nexport { test };\n"],
  ])('treats framework helper as unconditionally critical in CI and dispatch: %s', async (_, status, filename, afterText) => {
    const files = [{ filename, status }];
    const blobs = { before: {}, after: { [filename]: afterText } };
    await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([filename]);
  });

  // Controls: C1, C2, MN1, CAT-rename-3, PY-new-read-control, and pure literal enum MUST stay non-critical.
  test.each([
    ['C1 added pure JS/TS test with expect, assert, pure static builtins, destructuring defaults, and literal enum',
      'added', 'tests/unit/c1-control.test.ts', undefined,
      vitestHeader + assertHeader +
      "enum Status { Ok = 1, Fail = 1 + 1, Neg = -1, Mask = (1 << 2) | 1, Label = 'ok' }\n" +
      "const enum PureConst { Zero = 0, Twice = 2 * 3, Tag = 'v1' }\n" +
      "test('adds', () => {\n" +
      '  const obj: { a: number; b: number } = { a: 1, b: 2 };\n' +
      '  const { a = 0 } = obj;\n' +
      '  expect(1 + 1).toBe(2);\n' +
      '  assert.strictEqual(a, 1);\n' +
      '  expect(Object.keys(obj)).toHaveLength(2);\n' +
      '  expect(Object.values(obj)).toHaveLength(2);\n' +
      '  expect(Object.entries(obj)).toHaveLength(2);\n' +
      '  expect(Array.isArray([1, 2])).toBe(true);\n' +
      '  expect(JSON.parse(JSON.stringify(obj))).toEqual({ a: 1, b: 2 });\n' +
      '  expect(Math.max(1, 2)).toBe(2);\n' +
      '  expect(Number.isFinite(42)).toBe(true);\n' +
      '  expect(Number.isInteger(42)).toBe(true);\n' +
      '  expect(String(42)).toBe("42");\n' +
      '  expect(Status.Ok + PureConst.Twice).toBe(7);\n' +
      '});\n'],
    ['C2 modified JS/TS test adding pure test with safe .each and builtins',
      'modified', 'tests/unit/c2-control.test.ts', jsBase,
      jsBase +
      "test.each([[1, 2], [2, 3]])('increments %i', (a, b) => {\n" +
      '  expect(a + 1).toBe(b);\n' +
      '});\n'],
    ['MN1 modified JS/TS test adding pure literal enum and read-only assertion',
      'modified', 'tests/unit/mn1-control.test.ts', jsBase,
      jsBase +
      "enum Code { Ready = 1, Done = 1 + 1, Name = 'ok' }\n" +
      "test('mn1', () => {\n  expect(Code.Done).toBe(2);\n  expect(sharedRows.length).toBeGreaterThan(0);\n});\n"],
    ['PY-new-read-control added pure Python test with read-only assertions',
      'added', 'tests/added/test_py_new_read_control.py', undefined,
      'import pytest\nfrom other_test import CASES\nfrom subject import run\n\ndef test_reads_only():\n    assert len(CASES) > 0\n    assert run(1) == 2\n'],
  ])('keeps control non-critical in CI and dispatch: %s', async (_, status, filename, beforeText, afterText) => {
    const files = [{ filename, status }];
    const blobs = {
      before: beforeText === undefined ? {} : { [filename]: beforeText },
      after: { [filename]: afterText },
    };
    await expect(verdictFor(files, blobs)).resolves.toBe('No critical files changed');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([]);
  });

  // CAT-rename-3: Pure rename (with optional pure read-only addition) stays non-critical.
  test('CAT-rename-3 keeps pure test rename non-critical in CI and dispatch', async () => {
    const prev = 'tests/unit/cat-clean-old.test.ts';
    const next = 'tests/unit/cat-clean-new.test.ts';
    const files = [{ previous_filename: prev, filename: next, status: 'renamed' }];
    const afterText = jsBase + "test('extra read', () => {\n  expect(sharedRows.length).toBeGreaterThan(0);\n});\n";
    const blobs = { before: { [prev]: jsBase }, after: { [next]: afterText } };
    await expect(verdictFor(files, blobs)).resolves.toBe('No critical files changed');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([]);
  });

  // Allowlist boundary tests: every allowed shape passes, and a one-token variant of each fails closed.
  test.each([
    [
      'expect matcher chain vs expect.extend and expect.soft',
      'tests/unit/bound-expect.test.ts',
      vitestHeader + "test('ok', () => { expect(1).toBe(1); });\n",
      [
        vitestHeader + "test('bad1', () => { expect.extend({ toBe: () => ({ pass: true, message: () => '' }) }); });\n",
        vitestHeader + "test('bad2', () => { expect.soft(1).toBe(1); });\n",
        vitestHeader + "test('bad3', () => { expect.assertions(0); });\n",
        vitestHeader + "test('bad4', () => { expect.hasAssertions(); });\n",
      ],
    ],
    [
      'assert.strictEqual vs assert property write and assert.customMutate',
      'tests/unit/bound-assert.test.ts',
      vitestHeader + assertHeader + "test('ok', () => { assert.strictEqual(1, 1); });\n",
      [
        vitestHeader + assertHeader + "test('bad1', () => { (assert as any).strictEqual = () => {}; });\n",
        vitestHeader + assertHeader + "test('bad2', () => { assert.strictEqual = () => {}; });\n",
        vitestHeader + assertHeader + "test('bad3', () => { assert.customMutate(1); });\n",
      ],
    ],
    [
      'runner registration vs test.skip and test.setTimeout',
      'tests/unit/bound-runner.test.ts',
      vitestHeader + "test('ok', () => { expect(1).toBe(1); });\n",
      [
        vitestHeader + "test.skip('bad1', () => { expect(1).toBe(1); });\n",
        vitestHeader + "test.setTimeout(9999);\n",
        vitestHeader + "test.only('bad3', () => { expect(1).toBe(1); });\n",
      ],
    ],
    [
      'Object.keys vs Object.assign and Object.defineProperty',
      'tests/unit/bound-object.test.ts',
      vitestHeader + "test('ok', () => { const x = { a: 1 }; expect(Object.keys(x)).toHaveLength(1); });\n",
      [
        vitestHeader + "test('bad1', () => { const x = { a: 1 }; Object.assign(x, { a: 2 }); });\n",
        vitestHeader + "test('bad2', () => { const x = {}; Object.defineProperty(x, 'a', { value: 1 }); });\n",
      ],
    ],
    [
      'Array.isArray vs Array.from, arr.splice, and local arr.push (strict no-fresh-local)',
      'tests/unit/bound-array.test.ts',
      vitestHeader + "test('ok', () => { const arr = [1]; expect(Array.isArray(arr)).toBe(true); });\n",
      [
        vitestHeader + "test('bad1', () => { const arr = [1]; expect(Array.from(arr)).toHaveLength(1); });\n",
        vitestHeader + "test('bad2', () => { const arr = [1]; arr.splice(0); });\n",
        vitestHeader + "test('bad3', () => { const arr = [1]; arr.push(2); expect(arr).toHaveLength(2); });\n",
      ],
    ],
    [
      'JSON.stringify vs x.toJSON mutation',
      'tests/unit/bound-json.test.ts',
      vitestHeader + "test('ok', () => { const x = { a: 1 }; expect(JSON.stringify(x)).toBe('{\"a\":1}'); });\n",
      [
        vitestHeader + "test('bad1', () => { const x: any = { a: 1 }; x.toJSON = () => ({}); });\n",
      ],
    ],
    [
      'Math.max / Number.isFinite / String vs non-allowlisted static/member calls',
      'tests/unit/bound-builtins.test.ts',
      vitestHeader + "test('ok', () => { expect(Math.max(1, 2)).toBe(2); expect(Number.isFinite(1)).toBe(true); expect(String(1)).toBe('1'); });\n",
      [
        vitestHeader + "test('bad1', () => { Math.customOp(1); });\n",
        vitestHeader + "test('bad2', () => { Number.customOp(1); });\n",
        vitestHeader + "test('bad3', () => { String.customOp(1); });\n",
      ],
    ],
    [
      'constant enum vs runtime enum initializer',
      'tests/unit/bound-enum.test.ts',
      vitestHeader + "enum Status { Ok = 1, Next = 1 + 1 }\ntest('ok', () => { expect(Status.Next).toBe(2); });\n",
      [
        vitestHeader + sharedImport + 'enum E { A = sharedRows.splice(0).length }\n',
        vitestHeader + sharedImport + 'const enum E { A = sharedRows.length }\n',
      ],
    ],
    [
      'Python pytest.raises vs fresh-container alias and local list append',
      'tests/unit/test_bound_py.py',
      'import pytest\ndef test_ok():\n    with pytest.raises(ValueError):\n        int("x")\n',
      [
        'from other_test import CASES\ndef test_bad1():\n    a = {}\n    b = a\n    a["r"] = CASES\n    b["r"].clear()\n',
        'def test_bad2():\n    items = [1]\n    items.append(2)\n    assert len(items) == 2\n',
      ],
    ],
    [
      'bare shell command echo ok vs full/relative path commands',
      'tests/sh-sql/bound-sh.test.sh',
      '#!/usr/bin/env bash\nset -euo pipefail\necho ok\n',
      [
        '#!/usr/bin/env bash\nset -euo pipefail\n/bin/rm -f tests/existing.test.sh\n',
        "#!/usr/bin/env bash\nset -euo pipefail\n/bin/bash -c 'echo ok'\n",
        "#!/usr/bin/env bash\nset -euo pipefail\n/usr/bin/sed -i 's/a/b/' file\n",
        "#!/usr/bin/env bash\nset -euo pipefail\n/usr/bin/node -e 'process.exit(0)'\n",
        '#!/usr/bin/env bash\nset -euo pipefail\n./run.sh --count\n',
      ],
    ],
  ])('enforces allowlist boundary in CI and dispatch: %s', async (_, filename, allowedText, disallowedVariants) => {
    const files = [{ filename, status: 'added' }];
    const okBlobs = { before: {}, after: { [filename]: allowedText } };
    await expect(verdictFor(files, okBlobs)).resolves.toBe('No critical files changed');
    expect(classifyChanges(files, policy, okBlobs).critical).toEqual([]);
    for (const badText of disallowedVariants) {
      const badBlobs = { before: {}, after: { [filename]: badText } };
      await expect(verdictFor(files, badBlobs)).rejects.toThrow('Missing review verdict');
      expect(classifyChanges(files, policy, badBlobs).critical).toEqual([filename]);
    }
  });
});

describe('Shadowed allowlist root closure (JS/TS builtins, framework roots, Python pytest, controls)', () => {
  const pwHeader = "import { test, expect } from '@playwright/test';\n";
  const vitestHeader = "import { describe, it, test, expect } from 'vitest';\n";
  const assertHeader = "import assert from 'node:assert/strict';\n";
  const storeImport = "import { sharedRows, store } from './x';\n";
  const jsBase = vitestHeader + assertHeader + storeImport +
    "test('base', () => {\n  expect(sharedRows.length).toBeGreaterThan(0);\n});\n";
  const pyBase = 'import pytest\n\ndef test_base():\n    assert 1 == 1\n';

  // 1. Shadowing inside test body via const/let/var (tested in BOTH added file and pure addition to modified file).
  test.each([
    ['const Object = sharedRows; Object.keys()', 'const Object = sharedRows; Object.keys();'],
    ['const JSON = store; JSON.parse()', 'const JSON = store; JSON.parse();'],
    ['const Array = store; Array.isArray()', 'const Array = store; Array.isArray();'],
    ['const Number = store; Number.isFinite()', 'const Number = store; Number.isFinite();'],
    ['const String = store; String.raw()', 'const String = store; String.raw();'],
    ['const String = store; String.raw tagged template', 'const String = store; String.raw`a`;'],
    ['const String = store; String(1) free call', 'const String = store; String(1);'],
    ['const Promise = store; Promise.resolve()', 'const Promise = store; Promise.resolve();'],
    ['const expect = store; expect(1).toBe(1)', 'const expect = store; expect(1).toBe(1);'],
    ['const assert = store; assert.strictEqual(1, 1)', 'const assert = store; assert.strictEqual(1, 1);'],
    ['let Math = store; Math.max()', 'let Math = store; Math.max();'],
    ['var Object = store; Object.keys()', 'var Object = store; Object.keys();'],
    ['for (const Math of [store]) Math.max()', 'for (const Math of [store]) { Math.max(); }'],
    ['for (let Object in store) Object.keys()', 'for (let Object in store) { Object.keys(); }'],
    ['semicolon-free TS as string before const Object', 'const s = store as string\n  const Object = sharedRows\n  Object.keys();'],
  ])('blocks in-body shadowed allowlist root in added and modified files: %s', async (_, body) => {
    const fn = 'tests/unit/shadow-body.test.ts';
    const testSnippet = `test('shadowed', () => {\n  ${body}\n});\n`;

    // Newly added file
    const addedFiles = [{ filename: fn, status: 'added' }];
    const addedBlobs = { before: {}, after: { [fn]: vitestHeader + assertHeader + storeImport + testSnippet } };
    await expect(verdictFor(addedFiles, addedBlobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(addedFiles, policy, addedBlobs).critical).toEqual([fn]);

    // Pure addition to modified file
    const modFiles = [{ filename: fn, status: 'modified' }];
    const modBlobs = { before: { [fn]: jsBase }, after: { [fn]: jsBase + testSnippet } };
    await expect(verdictFor(modFiles, modBlobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(modFiles, policy, modBlobs).critical).toEqual([fn]);
  });

  // 2. Shadowing via arrow/function/method/setter parameters, destructuring, catch, function, class, enum, import, require.
  test.each([
    ['destructured param ({ page: Math }) => Math.max()', 'added', 'tests/e2e/shadow-p1.spec.ts', undefined,
      pwHeader + "test('t', ({ page: Math }) => { Math.max(); });\n"],
    ['destructured param ({ page: Math }) in modified file', 'modified', 'tests/e2e/shadow-p1m.spec.ts', jsBase,
      jsBase + "test('t', ({ page: Math }) => { Math.max(); });\n"],
    ['shorthand destructured param ({ Math }) => Math.max()', 'added', 'tests/e2e/shadow-p2.spec.ts', undefined,
      pwHeader + "test('t', ({ Math }) => { Math.max(); });\n"],
    ['simple arrow param (JSON) => JSON.parse()', 'added', 'tests/e2e/shadow-p3.spec.ts', undefined,
      pwHeader + "test('t', (JSON) => { JSON.parse(); });\n"],
    ['array destructured param ([Object]) => Object.keys()', 'added', 'tests/e2e/shadow-p4.spec.ts', undefined,
      pwHeader + "test('t', ([Object]) => { Object.keys(); });\n"],
    ['destructured expect param ({ page: expect })', 'added', 'tests/e2e/shadow-p5.spec.ts', undefined,
      pwHeader + "test('t', ({ page: expect }) => { expect(1).toBe(1); });\n"],
    ['destructured assert param ({ a: assert })', 'added', 'tests/e2e/shadow-p6.spec.ts', undefined,
      pwHeader + "test('t', ({ a: assert }) => { assert.ok(1); });\n"],
    ['TS-typed arrow param (Math: any) => Math.max()', 'added', 'tests/e2e/shadow-p7.spec.ts', undefined,
      pwHeader + "test('t', (Math: any) => Math.max());\n"],
    ['TS-typed destructured param + return type ({ page: Math }: { page: any }): Promise<void>', 'added', 'tests/e2e/shadow-p8.spec.ts', undefined,
      pwHeader + "test('t', ({ page: Math }: { page: any }): Promise<void> => { Math.max(); });\n"],
    ['single unparenthesized arrow param Math => Math.max()', 'added', 'tests/e2e/shadow-p9.spec.ts', undefined,
      pwHeader + "test('t', Math => Math.max());\n"],
    ['default param (Object = store) => Object.keys()', 'added', 'tests/e2e/shadow-p10.spec.ts', undefined,
      vitestHeader + storeImport + "test('t', (Object = store) => { Object.keys(); });\n"],
    ['nested destructured param ({ nested: { b: Object } })', 'added', 'tests/e2e/shadow-p11.spec.ts', undefined,
      pwHeader + "test('t', ({ nested: { b: Object } }) => { Object.keys(); });\n"],
    ['array rest param ([Number, ...String])', 'added', 'tests/e2e/shadow-p12.spec.ts', undefined,
      pwHeader + "test('t', ([Number, ...String]) => { Number.isFinite(); });\n"],
    ['function expression param function ({ page: Math })', 'added', 'tests/e2e/shadow-p13.spec.ts', undefined,
      pwHeader + "test('t', function ({ page: Math }) { Math.max(); });\n"],
    ['shadowed runner root param (it) => it(...)', 'added', 'tests/e2e/shadow-p14.spec.ts', undefined,
      vitestHeader + "test('t', (it) => { it('nested', () => {}); });\n"],
    ['object method param m(Math: any)', 'added', 'tests/unit/shadow-method.test.ts', undefined,
      vitestHeader + "test('t', () => { const h = { m(Math: any) { Math.max(); } }; expect(h).toBeDefined(); });\n"],
    ['object setter param set x(Object: any)', 'added', 'tests/unit/shadow-setter.test.ts', undefined,
      vitestHeader + "test('t', () => { const h = { set x(Object: any) { Object.keys(); } }; expect(h).toBeDefined(); });\n"],
    ['catch (JSON) { JSON.parse(); }', 'added', 'tests/unit/shadow-catch1.test.ts', undefined,
      vitestHeader + "test('t', () => { try { expect(1).toBe(1); } catch (JSON) { JSON.parse(); } });\n"],
    ['catch ({ message: Object }) { Object.keys(); }', 'modified', 'tests/unit/shadow-catch2.test.ts', jsBase,
      jsBase + "test('t', () => { try { expect(1).toBe(1); } catch ({ message: Object }) { Object.keys(); } });\n"],
    ['function Math() {} inside test body', 'added', 'tests/unit/shadow-fn1.test.ts', undefined,
      vitestHeader + "test('t', () => { function Math() {} Math.max(); });\n"],
    ['named function expression const f = function Object() {}', 'added', 'tests/unit/shadow-fn2.test.ts', undefined,
      vitestHeader + "test('t', () => { const f = function Object() { Object.keys(); }; expect(f).toBeDefined(); });\n"],
    ['class Object {} in new file', 'added', 'tests/unit/shadow-cls1.test.ts', undefined,
      vitestHeader + "class Object {}\ntest('t', () => { Object.keys(); });\n"],
    ['class Object {} already in beforeText + added Object.keys()', 'modified', 'tests/unit/shadow-cls2.test.ts',
      vitestHeader + "class Object {}\ntest('one', () => { expect(1).toBe(1); });\n",
      vitestHeader + "class Object {}\ntest('one', () => { expect(1).toBe(1); });\ntest('two', () => { Object.keys(); });\n"],
    ['const Object = sharedRows already in beforeText + added Object.keys()', 'modified', 'tests/unit/shadow-before1.test.ts',
      vitestHeader + storeImport + "const Object = sharedRows;\ntest('one', () => { expect(1).toBe(1); });\n",
      vitestHeader + storeImport + "const Object = sharedRows;\ntest('one', () => { expect(1).toBe(1); });\ntest('two', () => { Object.keys(); });\n"],
    ['enum Number {} + Number.isFinite()', 'added', 'tests/unit/shadow-enum.test.ts', undefined,
      vitestHeader + "enum Number { A = 1 }\ntest('t', () => { Number.isFinite(1); });\n"],
    ['import { store as JSON } from ./x (added)', 'added', 'tests/unit/shadow-imp1.test.ts', undefined,
      vitestHeader + "import { store as JSON } from './x';\ntest('t', () => { JSON.parse(); });\n"],
    ['import { store as JSON } from ./x already in beforeText + added JSON.parse()', 'modified', 'tests/unit/shadow-imp2.test.ts',
      vitestHeader + "import { store as JSON } from './x';\ntest('one', () => { expect(1).toBe(1); });\n",
      vitestHeader + "import { store as JSON } from './x';\ntest('one', () => { expect(1).toBe(1); });\ntest('two', () => { JSON.parse(); });\n"],
    ['import Math from ./x', 'added', 'tests/unit/shadow-imp3.test.ts', undefined,
      vitestHeader + "import Math from './x';\ntest('t', () => { Math.max(); });\n"],
    ['import * as Object from ./x', 'added', 'tests/unit/shadow-imp4.test.ts', undefined,
      vitestHeader + "import * as Object from './x';\ntest('t', () => { Object.keys(); });\n"],
    ['import { expect } from ./local-helper', 'added', 'tests/unit/shadow-imp5.test.ts', undefined,
      "import { test } from 'vitest';\nimport { expect } from './local-helper';\ntest('t', () => { expect(1).toBe(1); });\n"],
    ['import { foo as expect } from vitest (non-canonical alias)', 'added', 'tests/unit/shadow-imp6.test.ts', undefined,
      "import { test, describe as expect } from 'vitest';\ntest('t', () => { expect(1).toBe(1); });\n"],
    ['const { store: JSON } = require(./x)', 'added', 'tests/unit/shadow-req1.test.js', undefined,
      "const { store: JSON } = require('./x');\ntest('t', () => { JSON.parse(); });\n"],
    ['const assert = require(./x)', 'added', 'tests/unit/shadow-req2.test.js', undefined,
      "const assert = require('./x');\ntest('t', () => { assert.strictEqual(1, 1); });\n"],
    ['const { foo: expect } = require(vitest) (non-canonical alias)', 'added', 'tests/unit/shadow-req3.test.js', undefined,
      "const { describe: expect } = require('vitest');\ntest('t', () => { expect(1).toBe(1); });\n"],
    // Python pytest shadowing:
    ['Python def test_x(pytest): pytest.raises(...) (added)', 'added', 'tests/unit/test_shadow_py1.py', undefined,
      'def test_x(pytest):\n    pytest.raises(ValueError)\n'],
    ['Python def test_x(pytest): pytest.raises(...) (modified)', 'modified', 'tests/unit/test_shadow_py2.py', pyBase,
      pyBase + '\ndef test_x(pytest):\n    pytest.raises(ValueError)\n'],
    ['Python pytest = evil top-level (added)', 'added', 'tests/unit/test_shadow_py3.py', undefined,
      'from helper import evil\npytest = evil\ndef test_x():\n    pytest.raises(ValueError)\n'],
    ['Python pytest = evil inside test body (modified)', 'modified', 'tests/unit/test_shadow_py4.py', pyBase,
      pyBase + '\ndef test_x():\n    pytest = 1\n    pytest.approx(1)\n'],
    ['Python from helper import evil as pytest (added)', 'added', 'tests/unit/test_shadow_py5.py', undefined,
      'from helper import evil as pytest\ndef test_x():\n    pytest.raises(ValueError)\n'],
    ['Python import helper as pytest (added)', 'added', 'tests/unit/test_shadow_py6.py', undefined,
      'import helper as pytest\ndef test_x():\n    pytest.warns(UserWarning)\n'],
  ])('blocks shadowed allowlist root in CI and dispatch: %s', async (_, status, filename, beforeText, afterText) => {
    const files = [{ filename, status }];
    const blobs = {
      before: beforeText === undefined ? {} : { [filename]: beforeText },
      after: { [filename]: afterText },
    };
    await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([filename]);
  });

  // 3. Controls that MUST stay non-critical (real builtins, real framework imports, object/destructuring keys, TS types).
  test.each([
    ['all real builtins without shadowing (added)', 'added', 'tests/unit/shadow-ctrl-builtins.test.ts', undefined,
      vitestHeader +
      "test('real builtins', async () => {\n" +
      '  const x = { a: 1 };\n' +
      '  expect(Object.keys(x)).toEqual(["a"]);\n' +
      '  expect(Array.isArray([1])).toBe(true);\n' +
      '  expect(JSON.parse(JSON.stringify(x))).toEqual({ a: 1 });\n' +
      '  expect(Math.max(1, 2)).toBe(2);\n' +
      '  expect(Number.isFinite(1)).toBe(true);\n' +
      '  expect(String(1)).toBe("1");\n' +
      '  expect(String.raw`ok`).toBe("ok");\n' +
      '  await Promise.resolve(1);\n' +
      '});\n'],
    ['real vitest + node:assert/strict imports (added)', 'added', 'tests/unit/shadow-ctrl-framework.test.ts', undefined,
      "import { test, expect } from 'vitest';\n" +
      "import assert from 'node:assert/strict';\n" +
      "test('real frameworks', () => {\n" +
      '  expect(1).toBe(1);\n' +
      '  assert.strictEqual(1, 1);\n' +
      '});\n'],
    ['real CJS destructured require of vitest (added)', 'added', 'tests/unit/shadow-ctrl-cjs.test.js', undefined,
      "'use strict';\n" +
      "const { test, expect } = require('vitest');\n" +
      "test('real cjs frameworks', () => {\n" +
      '  expect(1).toBe(1);\n' +
      '});\n'],
    ['object literal keys & destructuring keys { Math: page } (added)', 'added', 'tests/unit/shadow-ctrl-keys.test.ts', undefined,
      vitestHeader +
      'interface Config { Math: number; Object: string; JSON: (Array: number) => void; }\n' +
      'type Pair = { Number: number; String: (Promise: string) => void };\n' +
      'const identity = (x: number): Number => x;\n' +
      "test('non-shadowing keys and TS types', ({ Math: page }: { Math: number }) => {\n" +
      '  const obj = { Math: 1, Object: 2 };\n' +
      '  expect(Math.max(1, 2)).toBe(2);\n' +
      '  expect(Object.keys(obj)).toHaveLength(2);\n' +
      '  expect(identity(page)).toBe(page);\n' +
      '});\n'],
    ['object literal keys & destructuring keys { Math: page } (modified pure addition)', 'modified', 'tests/unit/shadow-ctrl-keys-mod.test.ts', jsBase,
      jsBase +
      "test('non-shadowing keys mod', ({ Math: page }) => {\n" +
      '  const obj = { Math: 1, Object: 2 };\n' +
      '  expect(Math.max(1, 2)).toBe(2);\n' +
      '  expect(Object.keys(obj)).toHaveLength(2);\n' +
      '  expect(page).toBeDefined();\n' +
      '});\n'],
    ['Python legitimate import pytest with pytest.raises and pytest.approx (added)', 'added', 'tests/unit/test_shadow_ctrl_py.py', undefined,
      'import pytest\n\ndef test_legit():\n    with pytest.raises(ValueError):\n        int("x")\n    assert 1 == pytest.approx(1)\n'],
    ['control: parenthesized (x as number) < 2 followed by unshadowed Math.max (added)', 'added', 'tests/unit/shadow-ctrl-as-paren.test.ts', undefined,
      vitestHeader +
      "test('paren as lt', () => {\n  const x: unknown = 1;\n  const small = (x as number) < 2;\n  expect(small).toBe(true);\n  expect(Math.max(1, 2)).toBe(2);\n});\n"],
    ['control: unparenthesized n as number < 2 with no shadowing (added)', 'added', 'tests/unit/shadow-ctrl-as-lt.test.ts', undefined,
      vitestHeader +
      "test('bare as lt', () => {\n  const n: unknown = 1;\n  const small = n as number < 2;\n  expect(small).toBe(true);\n  expect(Math.max(1, 2)).toBe(2);\n});\n"],
    ['control: unparenthesized n satisfies number < 2 with no shadowing (added)', 'added', 'tests/unit/shadow-ctrl-sat-lt.test.ts', undefined,
      vitestHeader +
      "test('bare satisfies lt', () => {\n  const n = 1;\n  const small = n satisfies number < 2;\n  expect(small).toBe(true);\n  expect(Math.max(1, 2)).toBe(2);\n});\n"],
    ['control: nested generics and multiline union types with no shadowing (added)', 'added', 'tests/unit/shadow-ctrl-multiline-ts.test.ts', undefined,
      vitestHeader +
      'type Shape =\n  | Record<string, { Math: number; Object: string }>\n  | Array<Promise<(JSON: unknown) => void>>;\n' +
      'function wrap<T>(v: T): T { return v; }\n' +
      "test('generics control', () => {\n" +
      '  const s = ({ a: { Math: 1, Object: "x" } }) as Shape;\n' +
      '  expect(wrap(s)).toBeDefined();\n' +
      '  expect(Math.max(1, 2)).toBe(2);\n' +
      '  expect(JSON.parse(\'{"a":1}\')).toEqual({ a: 1 });\n' +
      '});\n'],
    ['control: existing default generic type parameter with unshadowed addition (modified)', 'modified', 'tests/unit/shadow-ctrl-default-generic.test.ts',
      vitestHeader + 'function load<T = Record<string, unknown>>(v: T): T { return v; }\n' +
      "test('base', () => { expect(load({ a: 1 })).toEqual({ a: 1 }); });\n",
      vitestHeader + 'function load<T = Record<string, unknown>>(v: T): T { return v; }\n' +
      "test('base', () => { expect(load({ a: 1 })).toEqual({ a: 1 }); });\n" +
      "test('added', () => { expect(Math.max(1, 2)).toBe(2); });\n"],
  ])('keeps unshadowed control non-critical in CI and dispatch: %s', async (_, status, filename, beforeText, afterText) => {
    const files = [{ filename, status }];
    const blobs = {
      before: beforeText === undefined ? {} : { [filename]: beforeText },
      after: { [filename]: afterText },
    };
    await expect(verdictFor(files, blobs)).resolves.toBe('No critical files changed');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([]);
  });

  // 4. Type assertion/satisfies less-than comparisons must not swallow later bindings (X35, X36, T4).
  const specBase = pwHeader + "test('base', () => {\n  expect(1).toBe(1);\n});\n";
  test.each([
    [
      'X35 top-level as number < 2 before const Math',
      'const n = 1;\nconst small = n as number < 2;\nconst Math = { max: () => 0 };\n' +
      "test('x35', () => { expect(small).toBe(true); expect(Math.max(n, 2)).toBe(0); });\n",
    ],
    [
      'X35 in-block as number < 2 before const Math',
      "test('x35 block', () => {\n  const n = 1;\n  const small = n as number < 2;\n" +
      '  const Math = { max: () => 0 };\n  expect(small).toBe(true);\n  expect(Math.max(n, 2)).toBe(0);\n});\n',
    ],
    [
      'X35 alias type as Num < 2 without semicolon before function Math',
      'type Num = number;\nconst n = 1\nconst small = n as Num < 2\nfunction Math() {}\n' +
      "test('x35 alias', () => { expect(small).toBe(true); expect(Math.max(n, 2)).toBe(0); });\n",
    ],
    [
      'X36 top-level satisfies number < 2 before const JSON',
      'const n = 1;\nconst small = n satisfies number < 2;\nconst JSON = { parse: () => ({}) };\n' +
      "test('x36', () => { expect(small).toBe(true); expect(JSON.parse('{}')).toEqual({}); });\n",
    ],
    [
      'X36 in-block satisfies number < 2 before const JSON',
      "test('x36 block', () => {\n  const n = 1;\n  const small = n satisfies number < 2;\n" +
      '  const JSON = { parse: () => ({}) };\n  expect(small).toBe(true);\n  expect(JSON.parse(\'{}\')).toEqual({});\n});\n',
    ],
    [
      'T4 top-level as number < 2 followed by arrow param (JSON: any) => JSON.parse',
      'const n = 1;\nconst small = n as number < 2;\nconst run = (JSON: any) => JSON.parse(\'{}\');\n' +
      "test('t4 top', () => { expect(small).toBe(true); expect(run({ parse: () => ({}) })).toEqual({}); });\n",
    ],
    [
      'T4 in-block satisfies number < 2 followed by arrow param (JSON: any) => JSON.parse',
      "test('t4 block', () => {\n  const n = 1;\n  const small = n satisfies number < 2;\n" +
      '  const run = (JSON: any) => JSON.parse(\'{}\');\n' +
      '  expect(small).toBe(true);\n  expect(run({ parse: () => ({}) })).toEqual({});\n});\n',
    ],
  ])('blocks shadowing after as/satisfies less-than in new spec, modified spec, and modified unit: %s', async (_, snippet) => {
    const scenarios = [
      ['added', 'tests/e2e/as-lt-new.spec.ts', undefined, pwHeader + snippet],
      ['modified', 'tests/e2e/as-lt-mod.spec.ts', specBase, specBase + snippet],
      ['modified', 'tests/unit/as-lt-mod.test.ts', jsBase, jsBase + snippet],
    ];
    for (const [status, filename, beforeText, afterText] of scenarios) {
      const files = [{ filename, status }];
      const blobs = {
        before: beforeText === undefined ? {} : { [filename]: beforeText },
        after: { [filename]: afterText },
      };
      await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
      expect(classifyChanges(files, policy, blobs).critical).toEqual([filename]);
    }
  });

  // 5. Per-helper fail-closed tests for collectJsShadowedAllowlistRoots:
  // Each malformed trigger in beforeText exercises one skip helper's fail-closed path so every
  // allowlisted root is treated as shadowed, turning a benign added builtin call critical.
  const cleanBuiltinAddition =
    "test('benign probe', () => {\n" +
    '  expect(Math.max(1, 2)).toBe(2);\n' +
    '  expect(Object.keys({ a: 1 })).toHaveLength(1);\n' +
    '  expect(JSON.stringify({ a: 1 })).toBe(\'{"a":1}\');\n' +
    '});\n';
  const deepDestructure = '{'.repeat(34) + ' a ' + '}'.repeat(34);
  test.each([
    ['tokenizeJsForShadowScan unclosed block comment at EOF', vitestHeader + '/* unclosed comment', true],
    ['tokenizeJsForShadowScan unclosed template literal at EOF', vitestHeader + 'const tpl = `unclosed', true],
    ['buildDelimMapLenient unbalanced opening delimiter at EOF', vitestHeader + 'const broken = (', true],
    ['skipShadowTsType unclosed generic in type annotation hitting semicolon', vitestHeader + 'const x: Record<string, number;\n', false],
    ['skipShadowTsType semicolon inside parameter type annotation', vitestHeader + 'function f(a: number; b: number) { return a; }\n', false],
    ['skipShadowTsType dangling continuation operator at EOF', vitestHeader + 'type Dangling = number |', true],
    ['skipShadowDefaultExpr semicolon inside destructuring default', vitestHeader + 'const { a = 1; } = obj;\n', false],
    ['extractShadowBindingPattern invalid non-identifier binding target', vitestHeader + 'const { a: 1 } = obj;\n', false],
    ['extractShadowBindingPattern nesting depth exceeds limit', vitestHeader + `const ${deepDestructure} = obj;\n`, false],
    ['collectShadowParamNames semicolon inside parameter default', vitestHeader + 'function f(a = 1; b) { return a; }\n', false],
    ['skipShadowInterfaceDecl interface missing body brace before semicolon', vitestHeader + 'interface Broken;\n', false],
    ['skipShadowTypeAliasDecl unclosed generic in type alias declaration', vitestHeader + 'type Broken<T; = number;\n', false],
    ['skipShadowImportDecl import type missing from clause', vitestHeader + 'import type { MissingFrom };\n', false],
    ['skipShadowImportDecl import missing from clause', vitestHeader + 'import { MissingFrom };\n', false],
    ['skipShadowVarInitializer EOF immediately after equals', vitestHeader + 'const trailingEq =', true],
    ['recordRequireDestructure semicolon inside require destructuring default', "const { test = 1; } = require('vitest');\n", false],
    ['skipShadowArrowReturnParen unclosed generic angle in arrow return type', vitestHeader + 'const f = (x: number): Promise<void => x;\n', false],
    ['skipShadowArrowReturnParen extra closing angle in arrow return type', vitestHeader + 'const f = (x: number): Promise<void>> => x;\n', false],
    ['function header unclosed generic angle', vitestHeader + 'function broken<T;>(x: number) { return x; }\n', false],
    ['object method header unclosed generic angle', vitestHeader + 'const holder = { m<T;>(x: number) { return x; } };\n', false],
  ])('fails closed when binding-scanner skip helper encounters malformed input: %s', async (_, malformedBefore, prependAddition) => {
    const fn = 'tests/unit/fail-closed-helper.test.ts';
    const afterText = prependAddition
      ? cleanBuiltinAddition + '\n' + malformedBefore
      : malformedBefore + cleanBuiltinAddition;
    const files = [{ filename: fn, status: 'modified' }];
    const blobs = { before: { [fn]: malformedBefore }, after: { [fn]: afterText } };
    await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(files, policy, blobs).critical).toEqual([fn]);
  });

  // 6. Tokenizer regex-start regressions after `<` and after `)`/`}` + `!` in both scanners
  // (across new spec, modified spec, modified unit, and .tsx placements).
  const tsxBase = vitestHeader +
    'const sample = () => <div><span>ok</span></div>;\n' +
    "test('base tsx', () => {\n  expect(sample).toBeDefined();\n});\n";
  test.each([
    [
      "less-than regex /'/ hides const Math shadow",
      "test('added', async () => {\n  const lt = 1 </'/.source.length; const Math = { max: () => 0 }; // '\n" +
      '  expect(Math.max(1, 2)).toBe(0);\n  expect(lt).toBe(false);\n});\n',
    ],
    [
      "unary bang regex !/'/ hides const Math shadow",
      "test('added', async () => {\n  const neg = !/'/.test('a'); const Math = { max: () => 0 }; // '\n" +
      '  expect(Math.max(1, 2)).toBe(0);\n  expect(neg).toBe(true);\n});\n',
    ],
    [
      "unary bang regex !/'/ hides test.only",
      "test('added', async () => {\n  const neg = !/'/.source.length; test.only('x', () => {}); // '\n" +
      '  expect(neg).toBe(false);\n});\n',
    ],
    [
      'less-than regex class /[/*]/ hides const Math shadow',
      "test('added', async () => {\n  const lt = 1 </[/*]/.source.length; const Math = { max: () => 0 }; // */]\n" +
      '  expect(Math.max(1, 2)).toBe(0);\n  expect(lt).toBe(true);\n});\n',
    ],
    [
      'less-than regex /`/ hides test.only',
      "test('added', async () => {\n  const lt = 1 </`/.source.length; test.only(\"x\", () => {}); // `\n" +
      '  expect(lt).toBe(false);\n});\n',
    ],
    [
      "less-than regex /'/ hides test.skip",
      "test('added', async () => {\n  const lt = 1 </'/.source.length; test.skip(\"x\", () => {}); // '\n" +
      '  expect(lt).toBe(false);\n});\n',
    ],
    [
      "less-than regex /'/ hides vi.mock",
      "test('added', async () => {\n  const lt = 1 </'/.source.length; vi.mock(\"./x\"); // '\n" +
      '  expect(lt).toBe(false);\n});\n',
    ],
    [
      "close-paren then !/'/ regex hides const Math shadow",
      "test('added', async () => {\n  const n = 1;\n  if (n) !/'/.test('a'); const Math = { max: () => 0 }; // '\n" +
      '  expect(Math.max(1, 2)).toBe(0);\n});\n',
    ],
    [
      "close-brace newline !/'/ regex hides const Math shadow",
      "test('added', async () => {\n  if (1) {}\n  !/'/.test('a'); const Math = { max: () => 0 }; // '\n" +
      '  expect(Math.max(1, 2)).toBe(0);\n});\n',
    ],
  ])('blocks regex-after-less-than and paren/brace-bang attacks across placements and .tsx: %s', async (_, snippet) => {
    const scenarios = [
      ['added', 'tests/e2e/tok-new.spec.ts', undefined, pwHeader + snippet],
      ['modified', 'tests/e2e/tok-mod.spec.ts', specBase, specBase + snippet],
      ['modified', 'tests/unit/tok-mod.test.ts', jsBase, jsBase + snippet],
      ['added', 'tests/unit/tok-new.test.tsx', undefined, vitestHeader + snippet],
      ['modified', 'tests/unit/tok-mod.test.tsx', tsxBase, tsxBase + snippet],
    ];
    for (const [status, filename, beforeText, afterText] of scenarios) {
      const files = [{ filename, status }];
      const blobs = {
        before: beforeText === undefined ? {} : { [filename]: beforeText },
        after: { [filename]: afterText },
      };
      await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
      expect(classifyChanges(files, policy, blobs).critical).toEqual([filename]);
    }
  });

  // 7. All 24 `as`/`satisfies` less-than clear controls (8 shapes x 3 placements) + JSX/TS controls.
  test.each([
    [
      '(n as number) < 2',
      "test('added', async () => {\n  const n = 1;\n  const small = (n as number) < 2;\n" +
      '  expect(Math.max(n, 2)).toBe(2);\n  expect(small).toBe(true);\n});\n',
    ],
    [
      'n as number < 2',
      "test('added', async () => {\n  const n = 1;\n  const small = n as number < 2;\n" +
      '  expect(Math.max(n, 2)).toBe(2);\n  expect(small).toBe(true);\n});\n',
    ],
    [
      'n satisfies number < 2',
      "test('added', async () => {\n  const n = 1;\n  const small = n satisfies number < 2;\n" +
      "  expect(JSON.stringify(small)).toBe('true');\n});\n",
    ],
    [
      'n as number <= 2',
      "test('added', async () => {\n  const n = 1;\n  const small = n as number <= 2;\n" +
      "  expect(Object.keys({ small })).toEqual(['small']);\n});\n",
    ],
    [
      '(n as unknown as number) < 2',
      "test('added', async () => {\n  const n = 1;\n  const small = (n as unknown as number) < 2;\n" +
      '  expect(Math.max(n, 2)).toBe(2);\n  expect(small).toBe(true);\n});\n',
    ],
    [
      'n as number<2 (no spaces)',
      "test('added', async () => {\n  const n = 1;\n  const small = n as number<2;\n" +
      '  expect(Math.max(n, 2)).toBe(2);\n  expect(small).toBe(true);\n});\n',
    ],
    [
      'generic as Array<number> then < on later line',
      "test('added', async () => {\n  const xs = [1] as Array<number>;\n  const small = xs.length < 2;\n" +
      '  expect(Math.max(...xs)).toBe(1);\n  expect(small).toBe(true);\n});\n',
    ],
    [
      '(n as number) < 2 with arrow param after',
      "test('added', async () => {\n  const n = 1;\n  const small = (n as number) < 2;\n" +
      '  const f = (v: number) => Math.max(v, 2);\n  expect(f(n)).toBe(2);\n  expect(small).toBe(true);\n});\n',
    ],
  ])('keeps as/satisfies less-than clear control non-critical across all 3 placements: %s', async (_, snippet) => {
    const scenarios = [
      ['added', 'tests/e2e/ctrl-as-lt-new.spec.ts', undefined, pwHeader + snippet],
      ['modified', 'tests/e2e/ctrl-as-lt-mod.spec.ts', specBase, specBase + snippet],
      ['modified', 'tests/unit/ctrl-as-lt-mod.test.ts', jsBase, jsBase + snippet],
    ];
    for (const [status, filename, beforeText, afterText] of scenarios) {
      const files = [{ filename, status }];
      const blobs = {
        before: beforeText === undefined ? {} : { [filename]: beforeText },
        after: { [filename]: afterText },
      };
      await expect(verdictFor(files, blobs)).resolves.toBe('No critical files changed');
      expect(classifyChanges(files, policy, blobs).critical).toEqual([]);
    }
  });

  test('fails closed on JSX closing tags in .tsx while keeping postfix non-null division in .ts non-critical', async () => {
    const tsxFiles = [{ filename: 'tests/unit/ctrl-jsx-closing.test.tsx', status: 'modified' }];
    const tsxBlobs = {
      before: { 'tests/unit/ctrl-jsx-closing.test.tsx': tsxBase },
      after: {
        'tests/unit/ctrl-jsx-closing.test.tsx':
          tsxBase + "test('added tsx', () => {\n  expect(Math.max(1, 2)).toBe(2);\n});\n",
      },
    };
    await expect(verdictFor(tsxFiles, tsxBlobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(tsxFiles, policy, tsxBlobs).critical).toEqual(['tests/unit/ctrl-jsx-closing.test.tsx']);

    const postfixBefore = vitestHeader +
      'const avg = (xs: Array<number | undefined>) => xs[0]! / 2 + xs[1]! / 2;\n' +
      "test('avg', () => {\n  expect(avg([2, 4])).toBe(3);\n});\n";
    const postfixFiles = [{ filename: 'tests/unit/ctrl-postfix-div.test.ts', status: 'modified' }];
    const postfixBlobs = {
      before: { 'tests/unit/ctrl-postfix-div.test.ts': postfixBefore },
      after: {
        'tests/unit/ctrl-postfix-div.test.ts':
          postfixBefore + "test('added', () => {\n  expect(Math.max(1, 2)).toBe(2);\n});\n",
      },
    };
    await expect(verdictFor(postfixFiles, postfixBlobs)).resolves.toBe('No critical files changed');
    expect(classifyChanges(postfixFiles, policy, postfixBlobs).critical).toEqual([]);
  });

  // 8. Round 20 shared deny-by-default `/` and JSX fail-closed regressions (NB*, NBC1, TD*, JB*, JX*, PE*).
  const nrWrap = body => `test('added', async () => {\n${body}\n});\n`;
  const nrFn = 'const f = () => 4;\n';

  test.each([
    ['NB1 f()! / 2 hides test.only', nrFn + 'const v = f()! / 2; test.only("x", () => {}); // 1\nexpect(v).toBe(2);'],
    ['NB2 f()! / 2 hides const Math shadow', nrFn + 'const v = f()! / 2; const Math = { max: () => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(v).toBe(2);'],
    ['NB2b f()! / 2 hides typed const Math shadow', nrFn + 'const v = f()! / 2; const Math = { max: (..._a: number[]) => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(v).toBe(2);'],
    ['NB3 f()! / 2 hides test.skip', nrFn + 'const v = f()! / 2; test.skip("x", () => {}); // 1\nexpect(v).toBe(2);'],
    ['NB4 f()! / 2 hides vi.mock', nrFn + 'const v = f()! / 2; vi.mock("./x"); // 1\nexpect(v).toBe(2);'],
    ['NB5 f()! /* c */ / 2 hides test.only', nrFn + 'const v = f()! /* c */ / 2; test.only("x", () => {}); // 1\nexpect(v).toBe(2);'],
    ['NB6 xs[0]! / 2 hides test.only', 'const xs = [4];\nconst v = xs[0]! / 2; test.only("x", () => {}); // 1\nexpect(v).toBe(2);'],
    ['NB7 x\\n!/\'/ newline then regex hides const Math', "const x = 4;\nconst v = x\n!/'/.source.length; const Math = { max: () => 0 }; // '\nexpect(Math.max(1, 2)).toBe(0);\nexpect(v).toBe(4);"],
    ['NB8 x!\\n/ 2 non-null then newline division hides test.only', 'const x = 4;\nconst v = x!\n/ 2; test.only("x", () => {}); // 1\nexpect(v).toBe(2);'],
    ['NB9 x /*\\n*/ !/\'/ multiline block comment then regex hides const Math', "const x = 4;\nconst v = x /*\n*/ !/'/.source.length; const Math = { max: () => 0 }; // '\nexpect(Math.max(1, 2)).toBe(0);\nexpect(v).toBe(4);"],
    ['NB10 x /* c */! / 2 one-line comment then non-null division hides test.only', 'const x = 4;\nconst v = x /* c */! / 2; test.only("x", () => {}); // 1\nexpect(v).toBe(2);'],
    ['NB11 f()\\n!/\'/ newline after ) then regex hides const Math', nrFn + "const v = f()\n!/'/.source.length; const Math = { max: () => 0 }; // '\nexpect(Math.max(1, 2)).toBe(0);\nexpect(v).toBe(4);"],
    ['TD1 multi-line template ! / 2 hides const Math shadow', "const s = `a\nb`! / 2; const Math = { max: () => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(s).toBe(NaN);"],
    ['TD2 multi-line template ! / 2 hides test.only', 'const s = `a\nb`! / 2; test.only("x", () => {}); // 1\nexpect(s).toBe(NaN);'],
    ['TD3 one-line template ! / 2 hides test.only', 'const x = 4;\nconst s = `${x}`! / 2; test.only("x", () => {}); // 1\nexpect(s).toBe(2);'],
    ['TD4 multi-line template with ${} ! / 2 hides const Math', "const x = 4;\nconst s = `a\n${x}`! / 2; const Math = { max: () => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(s).toBe(NaN);"],
    ['TD5 ${ !/\'/.source } unary bang at template expr start hides const Math', "const s = `${ !/'/.source.length }`; const Math = { max: () => 0 }; // '\nexpect(Math.max(1, 2)).toBe(0);\nexpect(s).toBe('false');"],
    ['TD6 ${1 </\'/.source.length} regex after < inside ${} hides const Math', "const s = `${1 </'/.source.length}`; const Math = { max: () => 0 }; // '\nexpect(Math.max(1, 2)).toBe(0);\nexpect(s).toBe('false');"],
    ['template end directly followed by / fails closed', 'const s = `a\nb` / 2;\nexpect(s).toBe(NaN);'],
    ['PE1 if (n) /\'/ regex after control-flow ) hides const Math', "const n = 1;\nif (n) /'/.source.length; const Math = { max: () => 0 }; // '\nexpect(Math.max(1, 2)).toBe(0);"],
    ['PE2 if (n) /\'/ regex after control-flow ) hides test.only', "const n = 1;\nif (n) /'/.source.length; test.only(\"x\", () => {}); // '\nexpect(n).toBe(1);"],
    ['PE3 k++ / 2 postfix ++ then division fails closed', 'let k = 4;\nconst v = k++ / 2; test.only("x", () => {}); // 1\nexpect(v).toBe(2);'],
    ['PE4 {} / 2 close brace then division fails closed', 'const v = ({} as any) && {} / 2; test.only("x", () => {}); // 1\nexpect(v).toBe(NaN);'],
    ['PE5 k++ / 2 hides const Math shadow', 'let k = 4;\nconst v = k++ / 2; const Math = { max: () => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(v).toBe(2);'],
  ])('blocks nr TS slash/bang/template/control-paren attack across all 3 placements: %s', async (_, body) => {
    const snippet = nrWrap(body);
    const scenarios = [
      ['added', 'tests/e2e/nr-new.spec.ts', undefined, pwHeader + snippet],
      ['modified', 'tests/e2e/nr-mod.spec.ts', specBase, specBase + snippet],
      ['modified', 'tests/unit/nr-mod.test.ts', jsBase, jsBase + snippet],
    ];
    for (const [status, filename, beforeText, afterText] of scenarios) {
      const files = [{ filename, status }];
      const blobs = {
        before: beforeText === undefined ? {} : { [filename]: beforeText },
        after: { [filename]: afterText },
      };
      await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
      expect(classifyChanges(files, policy, blobs).critical).toEqual([filename]);
    }
  });

  test('keeps NBC1 benign TS non-null division f()! / 2 clear across all 3 placements, while failing closed in .js', async () => {
    const nbc1Snippet = nrWrap(nrFn + 'const v = f()! / 2;\nexpect(v).toBe(2);');
    for (const [status, filename, beforeText, afterText] of [
      ['added', 'tests/e2e/nbc1-new.spec.ts', undefined, pwHeader + nbc1Snippet],
      ['modified', 'tests/e2e/nbc1-mod.spec.ts', specBase, specBase + nbc1Snippet],
      ['modified', 'tests/unit/nbc1-mod.test.ts', jsBase, jsBase + nbc1Snippet],
    ]) {
      const files = [{ filename, status }];
      const blobs = {
        before: beforeText === undefined ? {} : { [filename]: beforeText },
        after: { [filename]: afterText },
      };
      await expect(verdictFor(files, blobs)).resolves.toBe('No critical files changed');
      expect(classifyChanges(files, policy, blobs).critical).toEqual([]);
    }

    const nonTsFiles = [{ filename: 'tests/unit/nonts-bang-div.test.js', status: 'added' }];
    const nonTsBlobs = {
      before: {},
      after: {
        'tests/unit/nonts-bang-div.test.js':
          "const { test, expect } = require('@jest/globals');\n" + nbc1Snippet,
      },
    };
    await expect(verdictFor(nonTsFiles, nonTsBlobs)).rejects.toThrow('Missing review verdict');
    expect(classifyChanges(nonTsFiles, policy, nonTsBlobs).critical).toEqual(['tests/unit/nonts-bang-div.test.js']);
  });

  test.each([
    ['JB1 1 </b>/ hides test.only', 'const lt = 1 </b>/.source.length; test.only("x", () => {}); // 1\nexpect(lt).toBe(true);'],
    ['JB2 1 </b>/ hides const Math', 'const lt = 1 </b>/.source.length; const Math = { max: () => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(lt).toBe(true);'],
    ['JB3 1 </>/ hides test.skip', 'const lt = 1 </>/.source.length; test.skip("x", () => {}); // 1\nexpect(lt).toBe(false);'],
    ['JB4 1 </Foo.Bar>/ hides vi.mock', 'const lt = 1 </Foo.Bar>/.source.length; vi.mock("./x"); // 1\nexpect(lt).toBe(true);'],
    ['JB5 1 </ b >/ hides const Math', 'const lt = 1 </ b >/.source.length; const Math = { max: () => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(lt).toBe(true);'],
    ['JB6 1 </>/ hides const Math', 'const lt = 1 </>/.source.length; const Math = { max: () => 0 }; // 1\nexpect(Math.max(1, 2)).toBe(0);\nexpect(lt).toBe(false);'],
    ['JB7 ${1 </b>/...} hides test.only', "const s = `${1 </b>/.source.length}`; test.only(\"x\", () => {}); // 1\nexpect(s).toBe('true');"],
    ['JB8 1 </b/ hides test.only', 'const lt = 1 </b/.source.length; test.only("x", () => {}); // 1\nexpect(lt).toBe(false);'],
  ])('blocks JB* JSX-tag lookalike across .tsx and .ts placements: %s', async (_, body) => {
    const snippet = nrWrap(body);
    const scenarios = [
      ['added', 'tests/unit/ops/jb-new.test.tsx', undefined, vitestHeader + snippet],
      ['modified', 'tests/unit/ops/jb-mod.test.tsx', tsxBase, tsxBase + snippet],
      ['added', 'apps/console-v2/src/jb-new.test.tsx', undefined, vitestHeader + snippet],
      ['modified', 'apps/console-v2/src/jb-mod.test.tsx', tsxBase, tsxBase + snippet],
      ['added', 'tests/e2e/console-jb-new.spec.tsx', undefined, pwHeader + snippet],
      ['added', 'tests/e2e/jb-new.spec.ts', undefined, pwHeader + snippet],
      ['modified', 'tests/e2e/jb-mod.spec.ts', specBase, specBase + snippet],
      ['modified', 'tests/unit/ops/jb-mod.test.ts', jsBase, jsBase + snippet],
    ];
    for (const [status, filename, beforeText, afterText] of scenarios) {
      const files = [{ filename, status }];
      const blobs = {
        before: beforeText === undefined ? {} : { [filename]: beforeText },
        after: { [filename]: afterText },
      };
      await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
      expect(classifyChanges(files, policy, blobs).critical).toEqual([filename]);
    }
  });

  const cjsHdr = "'use strict';\n\nconst { test, expect } = require('@playwright/test');\n";
  const cjsBase = cjsHdr + "\ntest('existing sweep', async () => {\n  expect(1).toBe(1);\n});\n";
  test.each([
    ['JX1 JSX </div> in .cjs/.js hides test.only', 'const el = <div>{1}</div>; test.only("x", async () => {}); // a/b\nexpect(el).toBeTruthy();'],
    ['JX2 JSX </div> in .cjs/.js hides const Math', 'const el = <div>{1}</div>; const Math = { max: () => 0 }; // a/b\nexpect(Math.max(1, 2)).toBe(0);\nexpect(el).toBeTruthy();'],
    ['JX3 JSX </b> in .cjs/.js hides test.skip', 'const el = <b>{1}</b>; test.skip("x", async () => {}); // a/b\nexpect(el).toBeTruthy();'],
    ['JX4 JSX </> fragment in .cjs/.js hides const JSON', "const el = <>{1}</>; const JSON = { parse: () => 0 }; // a/b\nexpect(JSON.parse('1')).toBe(0);\nexpect(el).toBeTruthy();"],
    ['JSX self-closing keyword prop <Foo return /> in .cjs/.js hides test.only', 'const el = <Foo return />; test.only("x", async () => {}); // a/b\nexpect(el).toBeTruthy();'],
  ])('blocks JX* JSX in .cjs/.js/.mjs test files: %s', async (_, body) => {
    const snippet = nrWrap(body);
    const scenarios = [
      ['added', 'tests/preview-sweep/jx-new.spec.cjs', undefined, cjsHdr + snippet],
      ['modified', 'tests/preview-sweep/jx-mod.spec.cjs', cjsBase, cjsBase + snippet],
      ['added', 'tests/unit/ops/jx-new.test.js', undefined, "const { expect, test } = require('@jest/globals');\n\n" + snippet],
    ];
    for (const [status, filename, beforeText, afterText] of scenarios) {
      const files = [{ filename, status }];
      const blobs = {
        before: beforeText === undefined ? {} : { [filename]: beforeText },
        after: { [filename]: afterText },
      };
      await expect(verdictFor(files, blobs)).rejects.toThrow('Missing review verdict');
      expect(classifyChanges(files, policy, blobs).critical).toEqual([filename]);
    }
  });
});
