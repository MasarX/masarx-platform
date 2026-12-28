'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { evaluateSelfGate } = require('./self-gate.cjs');

function setupRepo(tmp) {
  const repoRoot = path.resolve(__dirname, '../..');
  fs.mkdirSync(path.join(tmp, 'scripts/ci-hosted'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'scripts/ci-hosted/changes.cjs'), path.join(tmp, 'scripts/ci-hosted/changes.cjs'));
  fs.copyFileSync(path.join(repoRoot, 'scripts/ci-hosted/workspace-tia.cjs'), path.join(tmp, 'scripts/ci-hosted/workspace-tia.cjs'));
  fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'fixture', workspaces: [] }));
  const git = args => execFileSync('git', args, { cwd: tmp, encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.name', 'Test Bot']);
  git(['config', 'user.email', 'bot@users.noreply.github.com']);
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'trusted base']);
  return git;
}

test('self-gate runs at t=0 on PR, skips unaffected UI tests, and keeps typecheck always-on', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-self-gate-'));
  try {
    const git = setupRepo(tmp);
    fs.mkdirSync(path.join(tmp, 'docs/guides'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'docs/guides/note.md'), '# Updated\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'docs only change']);

    const res = evaluateSelfGate({ cwd: tmp, event: 'pull_request', runnerTemp: tmp });
    assert.equal(res.source, 'trusted_base_selector');
    assert.match(res.base, /^[a-f0-9]{40}$/);
    assert.equal(res.unit, 'true');
    assert.equal(res.ui, 'false', 'UI Jest should self-gate off on docs-only PR');
    assert.equal(res.typecheck, 'true', 'typecheck MUST stay always-on at t=0 on PRs');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('self-gate fails closed when base selector crashes or git history is unavailable', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-self-gate-fail-'));
  try {
    // Not a git repo -> fail closed.
    const noGit = evaluateSelfGate({ cwd: tmp, event: 'pull_request', runnerTemp: tmp });
    assert.equal(noGit.unit, 'true');
    assert.equal(noGit.ui, 'true');
    assert.equal(noGit.typecheck, 'true');
    assert.equal(noGit.tia_mode, 'full');

    // Crashing base selector -> fail closed.
    const git = setupRepo(tmp);
    fs.writeFileSync(path.join(tmp, 'scripts/ci-hosted/changes.cjs'), 'throw new Error("boom");\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'broken base']);
    fs.writeFileSync(path.join(tmp, 'README.md'), 'hi\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'candidate']);

    const crashed = evaluateSelfGate({ cwd: tmp, event: 'pull_request', runnerTemp: tmp });
    assert.equal(crashed.unit, 'true');
    assert.equal(crashed.ui, 'true');
    assert.equal(crashed.typecheck, 'true');
    assert.equal(crashed.tia_mode, 'full');
    assert.match(crashed.source, /^selector_failed:/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('self-gate enables all checks on non-PR events except the selective main push', () => {
  for (const event of ['merge_group', 'schedule', 'workflow_dispatch']) {
    const res = evaluateSelfGate({ event });
    assert.equal(res.unit, 'true', event);
    assert.equal(res.ui, 'true', event);
    assert.equal(res.typecheck, 'true', event);
    assert.equal(res.console_v2_vitest, 'true', event);
    assert.equal(res.tia_mode, 'full', event);
  }
});

test('main push skips pure unit execution for workflow and CI configuration changes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-self-gate-push-ci-'));
  try {
    const git = setupRepo(tmp);
    fs.mkdirSync(path.join(tmp, '.github/workflows'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'config/ci'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.github/workflows/main.yml'), 'name: main\n');
    fs.writeFileSync(path.join(tmp, 'config/ci/example.json'), '{}\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'workflow-only change']);

    const res = evaluateSelfGate({ cwd: tmp, event: 'push', runnerTemp: tmp, withTia: true });
    assert.equal(res.source, 'trusted_current_selector_ci_only');
    assert.equal(res.unit, 'false');
    assert.equal(res.ui, 'true');
    assert.equal(res.console_v2_vitest, 'true');
    assert.equal(res.tia_mode, 'full');
    assert.equal(res.affected_unit_tests, '');
    assert.equal(res.ui, 'true');
    assert.equal(res.console_v2_vitest, 'true');
    assert.equal(res.typecheck, 'true');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('main push selects affected unit tests for source changes', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-self-gate-push-source-'));
  try {
    const git = setupRepo(tmp);
    fs.mkdirSync(path.join(tmp, 'scripts/utils'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'tests/unit'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'scripts/utils/calc.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(tmp, 'tests/unit/calc.test.js'), "require('../../scripts/utils/calc.js');\n");
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'source base']);
    fs.writeFileSync(path.join(tmp, 'scripts/utils/calc.js'), 'module.exports = 2;\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'source change']);

    const res = evaluateSelfGate({ cwd: tmp, event: 'push', runnerTemp: tmp, withTia: true });
    assert.equal(res.source, 'trusted_current_selector');
    assert.equal(res.unit, 'true');
    assert.equal(res.ui, 'true');
    assert.equal(res.console_v2_vitest, 'true');
    assert.equal(res.tia_mode, 'tia');
    assert.equal(res.affected_unit_tests, 'tests/unit/calc.test.js');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('self-gate computes targeted affected_unit_tests only when --with-tia is enabled', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-self-gate-tia-'));
  try {
    fs.mkdirSync(path.join(tmp, 'scripts/utils'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'tests/unit'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'scripts/utils/calc.js'), 'module.exports = { add: (a, b) => a + b };\n');
    fs.writeFileSync(path.join(tmp, 'tests/unit/calc.test.js'), "require('../../scripts/utils/calc.js');\n");
    const git = setupRepo(tmp);

    fs.writeFileSync(path.join(tmp, 'scripts/utils/calc.js'), 'module.exports = { add: (a, b) => a + b + 1 };\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'touch calc']);

    const surfaceOnly = evaluateSelfGate({ cwd: tmp, event: 'pull_request', runnerTemp: tmp, withTia: false });
    assert.equal(surfaceOnly.unit, 'true');
    assert.equal(surfaceOnly.tia_mode, 'full');
    assert.equal(surfaceOnly.affected_unit_tests, '');

    const withTia = evaluateSelfGate({ cwd: tmp, event: 'pull_request', runnerTemp: tmp, withTia: true });
    assert.equal(withTia.unit, 'true');
    assert.equal(withTia.tia_mode, 'tia');
    assert.equal(withTia.affected_unit_tests, 'tests/unit/calc.test.js');
    assert.equal(withTia.console_v2_vitest, 'false');
    assert.equal(withTia.affected_console_v2_tests, '');

    const { evidence } = require('./shard-completeness.cjs');
    const provenance = { base_sha: withTia.base, producer_job: 'append-only', leg: '' };
    const output = path.join(tmp, 'output');
    execFileSync(process.execPath, [require.resolve('./self-gate.cjs'), '--with-tia', '--partition-plan'], {
      cwd: tmp, timeout: 5000, env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request',
        GATE_PROVENANCE: JSON.stringify(provenance), GITHUB_OUTPUT: output, RUNNER_TEMP: tmp },
    });
    assert.equal(fs.readFileSync(output, 'utf8'), 'partition_selection=' + JSON.stringify({
      provenance, unitFiles: [evidence(['tests/unit/calc.test.js']), evidence([])], vitest: false,
    }) + '\n');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('UI inventory uses the pinned weights even when native shards differ', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-weights-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const git = setupRepo(tmp);
  fs.mkdirSync(path.join(tmp, 'config/ci'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'config/ci/jest-ui-timings.json'), JSON.stringify({ seconds: { a: 1, b: 2, c: 8 } }));
  git(['add', 'config/ci']);
  git(['commit', '-q', '-m', 'UI timings']);
  const original = process.cwd();
  try {
    process.chdir(tmp);
    const { jestInventory } = require('./suite-coverage.cjs');
    const { weightedJestShard } = require('./jest.cjs');
    const { evidence } = require('./shard-completeness.cjs');
    const base = git(['rev-parse', 'HEAD']).trim();
    const files = ['a', 'b', 'c'];
    const expected = [1, 2].map(i => evidence(weightedJestShard(files, i + '/2', 'ui', base)));
    assert.deepEqual(jestInventory('ui', files, [1, 2], () => assert.fail('Unexpected native shard'), base), expected);
  } finally {
    process.chdir(original);
  }
});
