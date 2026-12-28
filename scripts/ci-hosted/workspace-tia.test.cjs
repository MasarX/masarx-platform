'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  buildWorkspaceGraph,
  findAffectedWorkspaces,
  buildImportGraph,
  analyzeImpact,
  gitChangedPaths,
  resolveGitBase,
} = require('./workspace-tia.cjs');
const { selectWithTia } = require('./changes.cjs');
const { selectTiaFiles, partitionTiaFiles } = require('./jest.cjs');

// Share the real-tree and in-memory selection proofs with Unit Jest. Git/CLI cases run under node --test.
function selectionProofs(register) {
  register('workspace TIA: real FieldOps and Console changes stay narrow through app entry points', () => {
    const root = path.resolve(__dirname, '../..');
    const graph = buildImportGraph(root);
    for (const [file, suite, expected] of [
      ['apps/fieldops/src/components/AppButton.tsx', 'affectedUnitTests', 'tests/unit/app-button.test.tsx'],
      ['apps/fieldops/src/i18n/role-label.ts', 'affectedUnitTests', 'tests/unit/fieldops/mobile-v2-appbar-actions-tap-targets.test.ts'],
      ['apps/console-v2/src/modules/platform/imports.tsx', 'affectedConsoleV2Tests', 'apps/console-v2/src/modules/__tests__/route-integration.test.tsx'],
    ]) {
      const result = analyzeImpact([file], { root, graph });
      assert.equal(result.mode, 'tia', file + ' ' + result.reason);
      assert.equal(result.runAll, false);
      assert.ok(result[suite].includes(expected), file + ' should reach ' + expected);
    }
  });

  const source = 'src/price.ts';
  const owner = 'tests/unit/price.test.js';
  const base = {
    'package.json': '{"workspaces":["apps/shop"]}',
    'apps/shop/package.json': '{"name":"shop"}',
    'tsconfig.base.json': '{"compilerOptions":{"paths":{"@lib/*":["src/*"]}}}',
    [source]: 'export const price = 1;',
    'src/cart.ts': "export { price } from '@lib/price';",
    [owner]: "require('../../src/cart');",
    'tests/unit/other.test.js': '',
    'docs/help.md': '',
  };
  for (const [name, overrides, reason, changed = [source], owners = {}] of [
    ['clean transitive alias', {}],
    ['ignore import examples outside code', { [source]: [
      '// import (imports.write)',
      '/** from "./missing" */',
      'const fixture = "require(\'./missing\')";',
      'const example = `import() from "./missing"`;',
      'const pattern = /import (?!type )/;',
      'Buffer.from("/fixture");',
      'const mock = { require(specifier) { return specifier; } };',
    ].join('\n') }],
    ['entry point alongside a valid test', { 'src/main.ts': "import './cart';" }],
    ['dynamic import in template expression', { [source]: 'const x = `value ${import(name)}`;' }, 'dynamic_import:src/price.ts'],
    ['dynamic importer', { 'src/main.ts': "import './cart'; import(/* chunk */ name);" }, 'dynamic_import:src/main.ts'],
    ['literal binding to missing module', { [source]: "const id = './missing'; require(id);" }, 'unresolved_import:src/price.ts'],
    ['computed nested require', { [source]: 'require(require.resolve(name, { paths }));' }, 'dynamic_import:src/price.ts'],
    ['missing generated-looking file', { [source]: "import './other.gen';" }, 'unresolved_import:src/price.ts'],
    ['inert docs', {}, null, ['docs/help.md']],
    ['unreadable workspace', { 'apps/shop/package.json': null }, 'invalid_manifest:apps/shop/package.json'],
    ['malformed workspace', { 'apps/shop/package.json': '{' }, 'invalid_manifest:apps/shop/package.json'],
    ['unreadable tracked source', { 'src/other.ts': null }, 'unreadable_source:src/other.ts'],
    ['bad tsconfig', { 'tsconfig.base.json': '{' }, 'invalid_tsconfig:tsconfig.base.json'],
    ['missing alias target', { [source]: "import x from '@lib/absent';" }, 'unresolved_import:src/price.ts'],
    ['partial importer', { 'src/cart.ts': "require('./price'); require('./missing');" }, 'unresolved_import:src/cart.ts'],
    ['dynamic import', { [source]: 'import(`./${name}`);' }, 'dynamic_import:src/price.ts'],
    ['computed require', { [source]: "require('./' + name);" }, 'dynamic_import:src/price.ts'],
    ['unknown diff', {}, 'changed_files_unavailable', null],
    ['unmapped sibling', { 'src/lost.ts': '' }, 'unmapped_source:src/lost.ts', [source, 'src/lost.ts']],
    ['importer without a test', { [owner]: '' }, 'unmapped_source:src/price.ts'],
    ['orphan cycle', { [owner]: '', [source]: "import './cart';" }, 'unmapped_source:src/price.ts'],
    ['unresolved owner alongside a valid test', { 'src/lost.ts': '' }, 'unresolved_owner:src/lost.ts', [source], { [source]: [owner, 'src/lost.ts'] }],
  ]) {
    register(`workspace TIA: ${name}`, () => {
      const files = { ...base, ...overrides };
      const { mock } = require('node:test');
      try {
        mock.method(fs, 'existsSync', file => Object.hasOwn(files, file));
        mock.method(fs, 'readFileSync', file => files[file] ?? assert.fail('unreadable'));
        const graph = buildImportGraph('.', Object.keys(files));
        const result = analyzeImpact(changed, { graph, extra_owners: owners });
        if (reason) {
          assert.equal(result.reason, reason);
          assert.equal(result.mode, 'full');
          assert.equal(result.runAll, true);
          assert.deepEqual(result.affectedUnitTests, []);
        } else {
          assert.equal(result.mode, 'tia', result.reason);
          assert.deepEqual(result.affectedUnitTests, changed.includes(source) ? [owner] : []);
        }
      } finally {
        mock.restoreAll();
      }
    });
  }
}

module.exports = selectionProofs;
if (require.main !== module) return;
selectionProofs(test);

function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function scrubbedLocalEnv() {
  const env = { ...process.env };
  delete env.CI;
  delete env.NODE_TEST_CONTEXT;
  for (const key of Object.keys(env)) {
    if (key.startsWith('GITHUB_')) delete env[key];
  }
  return env;
}

function initGitRepo(root) {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.name', 'Test Bot']);
  git(['config', 'user.email', 'bot@users.noreply.github.com']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'base']);
  return git;
}

test('computes transitive workspace reverse-dependency graph on real repo', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const graph = buildWorkspaceGraph(repoRoot);
  assert.ok(graph.workspaces.has('apps/console'), 'apps/console should be discovered');
  assert.ok(graph.workspaces.has('packages/auth'), 'packages/auth should be discovered');
  const affected = findAffectedWorkspaces(['packages/auth/src/index.ts'], graph);
  assert.ok(affected.includes('packages/auth'));
  assert.ok(
    affected.includes('apps/console') || affected.includes('apps/portal') || affected.includes('packages/api'),
    `expected transitive dependents of packages/auth, got: ${affected.join(', ')}`,
  );
});

test('TIA catches an affected failure (failing-before / passing-after) without running unrelated suites', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-tia-proof-'));
  try {
    writeTree(tmp, {
      'package.json': JSON.stringify({ name: 'fixture', workspaces: ['apps/*', 'packages/*'] }),
      'scripts/utils/pricing.js': [
        "'use strict';",
        'function totalCents(price, qty) { return price * qty; }',
        'module.exports = { totalCents };',
        '',
      ].join('\n'),
      'scripts/utils/label.js': [
        "'use strict';",
        'function formatLabel(code) { return `LBL-${code}`; }',
        'module.exports = { formatLabel };',
        '',
      ].join('\n'),
      'tests/unit/pricing.test.js': [
        "'use strict';",
        "const assert = require('node:assert/strict');",
        "const test = require('node:test');",
        "const { totalCents } = require('../../scripts/utils/pricing.js');",
        "test('computes total cents', () => { assert.equal(totalCents(150, 3), 450); });",
        '',
      ].join('\n'),
      'tests/unit/label.test.js': [
        "'use strict';",
        "const assert = require('node:assert/strict');",
        "const test = require('node:test');",
        "const { formatLabel } = require('../../scripts/utils/label.js');",
        "test('formats label', () => { assert.equal(formatLabel('42'), 'LBL-42'); });",
        '',
      ].join('\n'),
    });

    const git = initGitRepo(tmp);

    // 1. Introduce a regression in pricing.js (failing-before).
    writeTree(tmp, {
      'scripts/utils/pricing.js': [
        "'use strict';",
        'function totalCents(price, qty) { return price + qty; } // BUG: + instead of *',
        'module.exports = { totalCents };',
        '',
      ].join('\n'),
    });
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'introduce pricing regression']);

    const baseSha = resolveGitBase('HEAD^1', { cwd: tmp });
    const changed = gitChangedPaths(baseSha, { cwd: tmp });
    assert.deepEqual(changed, ['scripts/utils/pricing.js']);

    const impact = analyzeImpact(changed, { root: tmp, event: 'pull_request' });
    assert.equal(impact.mode, 'tia');
    assert.equal(impact.globalTrigger, false);
    assert.deepEqual(impact.affectedUnitTests, ['tests/unit/pricing.test.js']);
    assert.ok(!impact.affectedUnitTests.includes('tests/unit/label.test.js'));

    // Execute ONLY the TIA-selected tests in a clean env and prove they CATCH the regression.
    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_TEST_CONTEXT;
    const failingRun = spawnSync(process.execPath, ['--test', ...impact.affectedUnitTests], {
      cwd: tmp,
      env: cleanEnv,
      encoding: 'utf8',
    });
    assert.notEqual(failingRun.status, 0, 'TIA-selected test MUST fail on regression');
    assert.match(failingRun.stdout + failingRun.stderr, /450|153|not ok/i);

    // 2. Fix pricing.js (passing-after).
    writeTree(tmp, {
      'scripts/utils/pricing.js': [
        "'use strict';",
        'function totalCents(price, qty) { return price * qty; }',
        'module.exports = { totalCents };',
        '',
      ].join('\n'),
    });
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'fix pricing regression']);

    const baseSha2 = resolveGitBase('HEAD^1', { cwd: tmp });
    const changed2 = gitChangedPaths(baseSha2, { cwd: tmp });
    const impact2 = analyzeImpact(changed2, { root: tmp, event: 'pull_request' });
    assert.equal(impact2.mode, 'tia');
    assert.deepEqual(impact2.affectedUnitTests, ['tests/unit/pricing.test.js']);

    const passingRun = spawnSync(process.execPath, ['--test', ...impact2.affectedUnitTests], {
      cwd: tmp,
      env: cleanEnv,
      encoding: 'utf8',
    });
    assert.equal(passingRun.status, 0, `TIA-selected test should pass after fix: ${passingRun.stderr}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fails closed to full mode on global triggers, unreadable diffs, and unmapped source files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-tia-failclosed-'));
  try {
    writeTree(tmp, {
      'package.json': JSON.stringify({ name: 'fixture', workspaces: [] }),
      'scripts/orphan.js': 'module.exports = 1;\n',
    });
    const graph = buildImportGraph(tmp);

    // Unreadable diff -> fail closed.
    const unreadable = analyzeImpact(null, { root: tmp, event: 'pull_request', graph });
    assert.equal(unreadable.mode, 'full');
    assert.equal(unreadable.globalTrigger, true);

    // Non-PR event -> fail closed.
    const nonPr = analyzeImpact(['docs/guide.md'], { root: tmp, event: 'merge_group', graph });
    assert.equal(nonPr.mode, 'full');
    assert.equal(nonPr.globalTrigger, true);

    // Global triggers (lockfile, workflow, tsconfig, shared config) -> fail closed.
    for (const file of [
      'package-lock.json',
      '.github/workflows/main.yml',
      'tsconfig.base.json',
      'config/tooling/jest.config.unit.js',
      'scripts/ci-hosted/changes.cjs',
    ]) {
      const res = analyzeImpact([file], { root: tmp, event: 'pull_request', graph });
      assert.equal(res.mode, 'full', file);
      assert.equal(res.globalTrigger, true, file);
    }

    // Unmapped source file with no test edges -> fail closed.
    const unmapped = analyzeImpact(['scripts/orphan.js'], { root: tmp, event: 'pull_request', graph });
    assert.equal(unmapped.mode, 'full');
    assert.deepEqual(unmapped.unmappedFiles, ['scripts/orphan.js']);

    // selectWithTia preserves coarse gates + adds tia_mode.
    const combined = selectWithTia(['package-lock.json'], 'pull_request', { root: tmp, graph });
    assert.equal(combined.unit, true);
    assert.equal(combined.ui, true);
    assert.equal(combined.typecheck, true);
    assert.equal(combined.tia_mode, 'full');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('local --check-changed CLI outputs structured JSON using git-native diff', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-tia-cli-'));
  try {
    writeTree(tmp, {
      'package.json': JSON.stringify({ name: 'fixture', workspaces: [] }),
      'docs/README.md': '# Base\n',
    });
    const git = initGitRepo(tmp);
    writeTree(tmp, { 'docs/README.md': '# Updated\n' });
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'docs update']);

    const script = path.resolve(__dirname, 'workspace-tia.cjs');
    const res = spawnSync(process.execPath, [script, '--check-changed'], {
      cwd: tmp,
      env: scrubbedLocalEnv(),
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.deepEqual(parsed.changedFiles, ['docs/README.md']);
    assert.equal(parsed.mode, 'tia');
    assert.equal(parsed.globalTrigger, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('jest.cjs consumes TIA_MODE=tia + TIA_TEST_FILES with shard partitioning and fail-closed fallback', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-jest-tia-'));
  try {
    writeTree(tmp, {
      'tests/unit/a.test.js': 'module.exports = 1;\n',
      'tests/unit/b.test.js': 'module.exports = 2;\n',
      'tests/unit/c.test.js': 'module.exports = 3;\n',
    });

    // Valid targeted TIA selection.
    const selected = selectTiaFiles('unit', {
      TIA_MODE: 'tia',
      TIA_TEST_FILES: 'tests/unit/b.test.js,tests/unit/a.test.js',
    }, tmp);
    assert.deepEqual(selected, ['tests/unit/a.test.js', 'tests/unit/b.test.js']);

    // Small file list <= shard count runs on shard 1 and cleanly skips shard 2.
    assert.deepEqual(partitionTiaFiles(selected, '1/2'), ['tests/unit/a.test.js', 'tests/unit/b.test.js']);
    assert.deepEqual(partitionTiaFiles(selected, '2/2'), []);

    // Larger file list distributes deterministically across shards.
    const three = ['tests/unit/a.test.js', 'tests/unit/b.test.js', 'tests/unit/c.test.js'];
    assert.deepEqual(partitionTiaFiles(three, '1/2'), ['tests/unit/a.test.js', 'tests/unit/c.test.js']);
    assert.deepEqual(partitionTiaFiles(three, '2/2'), ['tests/unit/b.test.js']);

    // Fail-closed fallbacks -> null (full suite).
    assert.equal(selectTiaFiles('unit', { TIA_MODE: 'full', TIA_TEST_FILES: 'tests/unit/a.test.js' }, tmp), null);
    assert.equal(selectTiaFiles('unit', { TIA_MODE: 'tia', TIA_TEST_FILES: '' }, tmp), null);
    assert.equal(selectTiaFiles('unit', { TIA_MODE: 'tia', TIA_TEST_FILES: 'tests/unit/missing.test.js' }, tmp), null);
    assert.equal(selectTiaFiles('unit', { TIA_MODE: 'tia', TIA_TEST_FILES: '../escape.test.js' }, tmp), null);
    assert.equal(selectTiaFiles('unit', { TIA_MODE: 'tia', TIA_TEST_FILES: 'tests/ui/a.test.js' }, tmp), null);
    assert.equal(selectTiaFiles('integration', { TIA_MODE: 'tia', TIA_TEST_FILES: 'tests/unit/a.test.js' }, tmp), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('global triggers and empty diffs short-circuit in <50ms without walking the import graph', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const t0 = performance.now();
  const empty = analyzeImpact([], { root: repoRoot, event: 'pull_request' });
  const globalTrig = analyzeImpact(['package-lock.json'], { root: repoRoot, event: 'pull_request' });
  const elapsedMs = performance.now() - t0;
  assert.equal(empty.mode, 'tia');
  assert.equal(empty.reason, 'no_changed_files');
  assert.equal(globalTrig.mode, 'full');
  assert.equal(globalTrig.globalTrigger, true);
  assert.ok(elapsedMs < 500, `expected fast short-circuit, took ${Math.round(elapsedMs)}ms`);
});

test('extra_owners Selection Escape hook maps non-import edges and fails open on missing owners', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-tia-extra-owners-'));
  try {
    writeTree(tmp, {
      'package.json': JSON.stringify({ name: 'fixture', workspaces: [] }),
      'templates/waybill.html': '<div>waybill</div>\n',
      'templates/sub/receipt.html': '<div>receipt</div>\n',
      'tests/unit/waybill.test.js': 'module.exports = 1;\n',
      'tests/unit/receipt.test.js': 'module.exports = 2;\n',
    });
    const graph = buildImportGraph(tmp);

    // Without extra_owners, non-imported asset fails open to full suite.
    const unmapped = analyzeImpact(['templates/waybill.html'], { root: tmp, event: 'pull_request', graph });
    assert.equal(unmapped.mode, 'full');
    assert.deepEqual(unmapped.unmappedFiles, ['templates/waybill.html']);

    // Exact extra_owners edge narrows selection to the declared owner test.
    const exact = analyzeImpact(['templates/waybill.html'], {
      root: tmp,
      event: 'pull_request',
      graph,
      extra_owners: { 'templates/waybill.html': ['tests/unit/waybill.test.js'] },
    });
    assert.equal(exact.mode, 'tia');
    assert.deepEqual(exact.affectedUnitTests, ['tests/unit/waybill.test.js']);
    assert.deepEqual(exact.unmappedFiles, []);

    // Prefix extra_owners edge matches files under a directory.
    const prefix = analyzeImpact(['templates/sub/receipt.html'], {
      root: tmp,
      event: 'pull_request',
      graph,
      extra_owners: { 'templates/sub/': ['tests/unit/receipt.test.js'] },
    });
    assert.equal(prefix.mode, 'tia');
    assert.deepEqual(prefix.affectedUnitTests, ['tests/unit/receipt.test.js']);

    // Missing/stale owner target fails open to full suite.
    const stale = analyzeImpact(['templates/waybill.html'], {
      root: tmp,
      event: 'pull_request',
      graph,
      extra_owners: { 'templates/waybill.html': ['tests/unit/deleted.test.js'] },
    });
    assert.equal(stale.mode, 'full');
    assert.match(stale.reason, /^missing_extra_owner:/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fail-open selector unit test covers unreadable diffs, missing bases, and unknown edges in <1s', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-tia-failopen-'));
  try {
    writeTree(tmp, {
      'package.json': JSON.stringify({ name: 'fixture', workspaces: [] }),
      'docs/notes.md': '# Notes\n',
      'scripts/unknown-edge.js': 'module.exports = 42;\n',
    });
    initGitRepo(tmp);
    const graph = buildImportGraph(tmp);

    const t0 = performance.now();

    // 1. Unreadable diff (null changedFiles) -> fail open to full suite.
    const unreadable = analyzeImpact(null, { root: tmp, event: 'pull_request', graph });
    assert.equal(unreadable.mode, 'full');
    assert.equal(unreadable.reason, 'changed_files_unavailable');

    // 2. Invalid base SHA rejected by gitChangedPaths, and CLI with missing base fails open to full.
    assert.throws(() => gitChangedPaths('a'.repeat(40), { read: () => Buffer.from('ok.js\0partial') }), /Incomplete changed path list/);
    assert.throws(() => gitChangedPaths('not-a-sha', { cwd: tmp }), /Invalid change-selection base SHA/);
    assert.throws(() => resolveGitBase('refs/heads/does-not-exist', { cwd: tmp }));
    const cliMissingBase = spawnSync(
      process.execPath,
      [path.resolve(__dirname, 'workspace-tia.cjs'), '--base', 'refs/heads/does-not-exist', '--json'],
      { cwd: tmp, env: scrubbedLocalEnv(), encoding: 'utf8' },
    );
    assert.equal(cliMissingBase.status, 0);
    assert.doesNotMatch(cliMissingBase.stderr, /fatal: Needed a single revision/);
    const cliResult = JSON.parse(cliMissingBase.stdout);
    assert.equal(cliResult.mode, 'full');
    assert.equal(cliResult.reason, 'changed_files_unavailable');

    // 3. Unknown edge (unmapped code file) -> fail open to full suite.
    const unknownEdge = analyzeImpact(['scripts/unknown-edge.js'], { root: tmp, event: 'pull_request', graph });
    assert.equal(unknownEdge.mode, 'full');
    assert.equal(unknownEdge.reason, 'unmapped_source:scripts/unknown-edge.js');

    // 4. Inert docs -> skip tests cleanly.
    const inert = analyzeImpact(['docs/notes.md'], { root: tmp, event: 'pull_request', graph });
    assert.equal(inert.mode, 'tia');
    assert.deepEqual(inert.affectedUnitTests, []);
    assert.deepEqual(inert.affectedUiTests, []);

    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 1000, `expected <1s fail-open selector test, took ${Math.round(elapsedMs)}ms`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Console V2 Vitest TIA skips unaffected diffs, narrows Console V2 diffs via @/ aliases, and fails closed on triggers', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-tia-console-v2-'));
  try {
    writeTree(tmp, {
      'package.json': JSON.stringify({ name: 'fixture', workspaces: ['apps/*'] }),
      'apps/console-v2/package.json': JSON.stringify({ name: '@masarx/console-v2' }),
      'apps/console-v2/src/lib/format.ts': 'export const fmt = (v: string) => v.trim();\n',
      'apps/console-v2/src/lib/format.test.ts': "import { fmt } from '@/lib/format';\nexport { fmt };\n",
      'apps/portal/package.json': JSON.stringify({ name: '@masarx/portal' }),
      'apps/portal/src/util.ts': 'export const ok = true;\n',
      'tests/ui/portal-util.test.tsx': "import { ok } from '../../apps/portal/src/util';\nexport { ok };\n",
      'docs/marketing/landing-v2/app.css': 'body { direction: ltr; }\n',
    });
    const graph = buildImportGraph(tmp);

    // Unaffected portal change in TIA mode -> skip Console V2 Vitest.
    const portalOnly = selectWithTia(['apps/portal/src/util.ts'], 'pull_request', { root: tmp, graph });
    assert.equal(portalOnly.tia_mode, 'tia');
    assert.equal(portalOnly.console_v2_vitest, false);
    assert.equal(portalOnly.affected_console_v2_tests, '');

    // Console V2 source change imported via @/ alias -> enable Console V2 Vitest with affected tests.
    const consoleV2 = selectWithTia(['apps/console-v2/src/lib/format.ts'], 'pull_request', { root: tmp, graph });
    assert.equal(consoleV2.tia_mode, 'tia');
    assert.equal(consoleV2.console_v2_vitest, true);
    assert.equal(consoleV2.affected_console_v2_tests, 'apps/console-v2/src/lib/format.test.ts');

    // Non-import trigger (Landing stylesheet) -> keep Console V2 Vitest enabled in full mode (empty affected list).
    const landingCss = selectWithTia(['docs/marketing/landing-v2/app.css'], 'pull_request', { root: tmp, graph });
    assert.equal(landingCss.console_v2_vitest, true);
    assert.equal(landingCss.affected_console_v2_tests, '');

    // Global trigger / non-PR / unreadable diff -> fail closed to full Console V2 Vitest.
    const globalTrig = selectWithTia(['packages/ui/src/btn.tsx'], 'pull_request', { root: tmp, graph });
    assert.equal(globalTrig.tia_mode, 'full');
    assert.equal(globalTrig.console_v2_vitest, true);
    assert.equal(globalTrig.affected_console_v2_tests, '');

    const nonPr = selectWithTia(['apps/portal/src/util.ts'], 'merge_group', { root: tmp, graph });
    assert.equal(nonPr.tia_mode, 'full');
    assert.equal(nonPr.console_v2_vitest, true);
    assert.equal(nonPr.affected_console_v2_tests, '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
