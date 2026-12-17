'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Exercise the actual lane entry point without installing Jest in the helper job.
test('FieldOps inventories, discovers and executes the entire lane in band on UI leg one', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldops-guard-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'config/tooling'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'config/tooling/jest.config.ui.fieldops.js'), '');
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { 'test:ui:fieldops': 'jest' } }));
  const stub = path.join(cwd, 'runner.cjs');
  const blobs = {
    'config/ci/file-cost-policy.json': fs.readFileSync(path.resolve(__dirname, '../../config/ci/file-cost-policy.json'), 'utf8'),
    'config/ci/ci-cost-gaps.json': JSON.stringify([{
      cohort: 'full-unit', file: 'tests/unit/expired.test.js', observations: [],
      cause: 'cold-history', owner: 'Delivery', original_due: '2020-01-01', status: 'active',
    }]),
  };
  fs.writeFileSync(stub, `
    const assert = require('node:assert/strict');
    const file = require('node:path').resolve('tests/ui/components/sample.test.tsx');
    const base = 'a'.repeat(40);
    const blobs = ${JSON.stringify(blobs)};
    const durationMs = Number(process.env.WALL_MS);
    require('node:child_process').spawnSync = (command, args) => {
      if (command === 'git') {
        if (args.includes('rev-parse')) return { status: 0, stdout: base };
        if (args.includes('ls-tree')) {
          assert(args.includes(base));
          const name = args.at(-1);
          return { status: 0, stdout: Object.hasOwn(blobs, name) ? name + '\\0' : '' };
        }
        assert(args.includes('show'));
        const name = args.at(-1).slice(base.length + 1);
        assert.equal(args.at(-1), base + ':' + name);
        assert(Object.hasOwn(blobs, name));
        return { status: 0, stdout: blobs[name] };
      }
      assert.equal(command, 'npm');
      assert(args.includes('test:ui:fieldops') && args.includes('--runInBand') && args.includes('--json'));
      assert(!args.some(arg => arg.startsWith('--shard') || arg === '--runTestsByPath'));
      if (args.includes('--listTests')) return { status: 0, stdout: JSON.stringify([file]) };
      const collecting = args.some(arg => arg.startsWith('--testRunner='));
      const names = collecting ? ['A', 'B'] : JSON.parse(process.env.ACTUAL);
      const assertionResults = names.map(fullName => ({ fullName, status: collecting ? 'pending' : 'passed' }));
      const report = JSON.stringify({ success: true, wasInterrupted: false, numTotalTestSuites: 1, numTotalTests: names.length,
        fileWalls: { [file]: { source: 'file-wall', start: 1, end: 1 + durationMs, durationMs } },
        testResults: [{ name: file, status: collecting ? 'skipped' : 'passed', assertionResults }] });
      if (collecting) return { status: 0, stdout: report };
      assert(args.some(arg => arg.endsWith('jest-file-wall.cjs')));
      require('node:fs').writeFileSync(args.find(arg => arg.startsWith('--outputFile=')).split('=')[1], report);
      return { status: 0 };
    };
  `);
  for (const [actual, reason, durationMs = 3] of [[['B', 'A'], null], [['A'], 'MISSING_TEST_IDS'],
    [['A', 'B'], 'FILE_COST_CEILING_EXCEEDED', 30001],
    [['A', 'C'], 'UNEXPECTED_TEST_IDS'], [['A', 'A'], 'DUPLICATE_TEST_IDENTITIES']]) {
    const run = spawnSync(process.execPath, ['--require', stub, require.resolve('./jest.cjs'), 'ui:fieldops'], {
      cwd, encoding: 'utf8', timeout: 5000, env: { ...process.env, ACTUAL: JSON.stringify(actual), WALL_MS: String(durationMs),
        JEST_SHARD: '1/2', JEST_DIAGNOSTIC_PROPOSAL: '', TIA_MODE: 'tia', TIA_TEST_FILES: 'tests/ui/other.test.ts' },
    });
    assert.equal(run.status, reason ? 1 : 0, run.stderr);
    const summary = JSON.parse(run.stdout);
    assert.equal(summary.plannedAssertions, 2);
    assert.equal(summary.shard, null);
    assert.equal(summary.ok, !reason);
    if (reason) assert(summary.reasons.includes(reason));
  }
});

const { createHash } = require('node:crypto');
const { verifyPartitions } = require('./shard-completeness.cjs');
const context = {
  schema: 1, repo: 'example/project', base_sha: 'a'.repeat(40), head_sha: 'b'.repeat(40),
  tested_sha: 'c'.repeat(40), workflow: 'example/project/.github/workflows/public-ci.yml@refs/pull/1/merge',
  workflow_sha: 'c'.repeat(40), run_id: '123', run_attempt: '1', producer_job: 'ci-gate', leg: '',
};

function digest(values) {
  return { count: values.length, digest: createHash('sha256').update(JSON.stringify(values.sort())).digest('hex') };
}

function fixture(layout = ['1', '1']) {
  const plan = layout.map((leg, i) => ({
    provenance: { ...context, producer_job: 'unit', leg },
    physicalJob: 'unit/' + leg, suite: 'unit', logicalShard: (i + 1) + '/2',
    files: digest(['file' + i]), ids: digest(['case' + i, 'second' + i]),
  }));
  const reports = Object.groupBy(structuredClone(plan).map(row => ({ ...row, status: 'complete' })), row => row.physicalJob);
  return { plan, reports, check: (expected = plan, actual = reports) =>
    verifyPartitions(context, 'unit', layout, expected, actual) };
}

test('native partitions are complete with separate or shared physical jobs', () => {
  for (const layout of [['1', '2'], ['1', '1']]) {
    const { reports, check } = fixture(layout);
    reports['unit/1'].reverse();
    check();
  }
});

for (const [reason, change] of [
  ['missing logical partition despite physical success', rows => rows.pop()],
  ['duplicate replacing a missing partition', rows => { rows[1] = rows[0]; }],
  ['same-count native ID substitution', rows => { rows[1].ids = digest(['case1', 'replacement']); }],
  ['same-count file substitution', rows => { rows[1].files = digest(['other']); }],
  ['wrong attempt', rows => { rows[0].provenance.run_attempt = '2'; }],
  ['stale merge', rows => { rows[1].provenance.tested_sha = 'd'.repeat(40); }],
  ['wrong physical job', rows => { rows[1].physicalJob = 'unit/2'; }],
  ['wrong producer leg', rows => { rows[1].provenance.leg = '2'; }],
  ['wrong logical total', rows => { rows[1].logicalShard = '2/3'; }],
  ['wrong suite', rows => { rows[0].suite = 'ui'; }],
  ['cancelled partition', rows => { rows[0].status = 'cancelled'; }],
  ['interrupted partition', rows => { rows[1].status = 'interrupted'; }],
]) {
  test('rejects ' + reason, () => {
    const { reports, check } = fixture();
    change(reports['unit/1']);
    assert.throws(() => check(), /logical partition/i);
  });
}

test('reports cannot reassign themselves or change the protected plan', () => {
  const { plan, reports, check } = fixture(['1', '2']);
  assert.throws(() => check(plan, { 'unit/1': reports['unit/2'], 'unit/2': reports['unit/1'] }), /logical partition/i);
  for (const key of Object.keys(context)) {
    const changed = structuredClone(plan);
    changed[0].provenance[key] = 'wrong';
    assert.throws(() => check(changed), /logical partition/i);
  }
});

test('empty TIA assignments need an explicit empty plan and terminal acknowledgement', () => {
  const { plan, reports, check } = fixture();
  assert.throws(() => check(null), /partition plan/i);
  assert.throws(() => check([]), /partition plan/i);
  Object.assign(plan[1], { files: digest([]), ids: digest([]) });
  Object.assign(reports['unit/1'][1], plan[1], { status: 'empty' });
  check();
  reports['unit/1'].pop();
  assert.throws(() => check(), /logical partition/i);
});

test('the protected PR gate requires both reports even when both physical jobs succeeded', () => {
  const { plan, reports } = fixture(['1', '2']);
  function execute(second) {
    const unit = {
      partition_inventory: JSON.stringify({ provenance: plan[0].provenance, unit: plan.map(row => row.files) }),
      jest_plan: JSON.stringify(plan), jest_1: JSON.stringify(reports['unit/1']), jest_2: second,
    };
    const selector = { unit: 'true', ui: 'false', partition_selection: JSON.stringify({
      provenance: { ...context, producer_job: 'append-only' }, unitFiles: null, vitest: false,
    }) };
    return spawnSync(process.execPath, [require.resolve('./test-selection-guard.cjs'), '--verify-pr'], {
      encoding: 'utf8', timeout: 5000, env: { GATE_PROVENANCE: JSON.stringify(context),
        SELECTOR: JSON.stringify(selector), UNIT_SHARDS: JSON.stringify(unit), UI_SHARDS: '{}' },
    });
  }
  const valid = execute(JSON.stringify(reports['unit/2']));
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(execute('').status, 1);
  assert.equal(execute(JSON.stringify(reports['unit/1'])).status, 1);
});

test('only the pinned TIA decision can authorize an empty Unit partition', () => {
  const { verifyPrPartitions } = require('./test-selection-guard.cjs');
  const { plan, reports } = fixture(['1', '2']);
  const inventory = { provenance: plan[0].provenance, unit: plan.map(row => row.files) };
  const unit = { partition_inventory: JSON.stringify(inventory), jest_1: JSON.stringify(reports['unit/1']) };
  Object.assign(plan[1], { files: digest([]), ids: digest([]) });
  unit.jest_plan = JSON.stringify(plan);
  unit.jest_2 = JSON.stringify([{ ...plan[1], status: 'empty' }]);
  const verify = unitFiles => verifyPrPartitions(context, { unit: 'true', ui: 'false',
    partition_selection: JSON.stringify({ provenance: { ...context, producer_job: 'append-only' }, unitFiles, vitest: false }),
  }, unit, {});
  verify(plan.map(row => row.files));
  assert.throws(() => verify(null), /empty full-suite/);
  assert.throws(() => verify(undefined), /Missing Unit TIA/);
  assert.throws(() => verify([]), /Missing Unit TIA/);
  assert.throws(() => verify(inventory.unit), /Incorrect selected files/);
});
