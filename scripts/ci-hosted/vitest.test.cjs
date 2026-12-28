'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { nativeCases } = require('./vitest-discovery.cjs');
const { reconcile } = require('./vitest.cjs');

function cases(names, collecting = false) {
  const tests = names.map(fullName => ({
    fullName, options: { mode: 'run' }, result: () => ({ state: collecting ? 'pending' : 'passed' }),
  }));
  return nativeCases([{ moduleId: 'screen.test.ts', project: { name: 'console' }, errors: () => [],
    children: { allSuites: () => [], allTests: () => tests } }], collecting);
}

const plan = cases(['A', 'B'], true);
const shard = '1/2';
const complete = { cases: cases(['B', 'A']), shard, reason: 'passed', unhandledErrors: 0 };
const check = (changes, code = 0) => reconcile(plan, { ...complete, ...changes }, shard, code);

test('Vitest accepts exactly the collected IDs in either order', () => {
  assert.equal(check({}).total, 2);
});

test('Vitest rejects dropped, substituted, repeated, extra or misplaced IDs', () => {
  for (const names of [['A'], ['A', 'C'], ['A', 'A'], ['A', 'B', 'C'], []]) {
    assert.throws(() => check({ cases: cases(names) }), /missing|overlapping|unexpected|Empty/);
  }
  for (const key of ['project', 'file', 'leg']) {
    assert.throws(() => check({ cases: cases(['A', 'B']).map(row => ({ ...row, [key]: 'other' })) }), /unexpected/);
  }
  assert.throws(() => check({ shard: '2/2' }), /Wrong Vitest shard/);
});

test('Vitest rejects skips, unfinished tests and failures even with a green summary', () => {
  for (const status of ['skipped', 'pending', 'todo', 'running', undefined, 'failed']) {
    const [a, b] = cases(['A', 'B']);
    assert.throws(() => check({ cases: [a, { ...b, status }] }), /Unexecuted|Failed Vitest case/);
  }
});

test('Vitest requires clean completion and a successful exit', () => {
  for (const reason of ['interrupted', 'failed', undefined]) assert.throws(() => check({ reason }), /Interrupted/);
  assert.throws(() => check({ unhandledErrors: 1 }), /Unhandled/);
  for (const code of [1, 2, null]) assert.throws(() => check({}, code), /process failed/);
});

test('the PR gate reconciles UI, FieldOps and native Vitest IDs against independent inventories', () => {
  const { partitionCases } = require('./vitest-discovery.cjs');
  const { partitionPlan, terminalPartition, evidence } = require('./shard-completeness.cjs');
  const { verifyPrPartitions } = require('./test-selection-guard.cjs');
  const context = { schema: 1, repo: 'example/project', run_id: '1', run_attempt: '1', producer_job: 'ci-gate', leg: '',
    base_sha: 'a'.repeat(40), head_sha: 'b'.repeat(40), tested_sha: 'c'.repeat(40), workflow_sha: 'c'.repeat(40),
    workflow: 'example/project/.github/workflows/public-ci.yml@refs/pull/1/merge' };
  const inventory = { provenance: { ...context, producer_job: 'unit', leg: '1' } };
  const ui = {};
  const selection = { provenance: { ...context, producer_job: 'append-only' }, unitFiles: null, vitest: true };
  function verify() {
    const previousAttempt = process.env.GITHUB_RUN_ATTEMPT;
    process.env.GITHUB_RUN_ATTEMPT = context.run_attempt;
    try {
      verifyPrPartitions(context, { unit: 'false', ui: 'true', partition_selection: JSON.stringify(selection) },
        { partition_inventory: JSON.stringify(inventory) }, ui);
    } finally {
      if (previousAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT;
      else process.env.GITHUB_RUN_ATTEMPT = previousAttempt;
    }
  }
  for (const [suite, key, count] of [['ui', 'jest', 2], ['ui:fieldops', 'fieldops', 1], ['vitest', 'vitest', 2]]) {
    const assignments = [];
    for (let i = 1; i <= count; i++) {
      const rows = collecting => partitionCases(cases(collecting ? ['A', 'B'] : ['B', 'A'], collecting)
        .map(row => ({ ...row, file: suite + i + '.test.ts' })));
      const expected = rows(true);
      assignments.push({ files: evidence(expected.files), ids: evidence(expected.ids) });
      const actual = rows(false);
      const producer = { ...context, producer_job: 'ui', leg: String(i) };
      ui[key + '_' + i] = JSON.stringify([terminalPartition(producer, suite, i + '/' + count, actual.files, actual.ids)]);
    }
    const expected = partitionPlan(context, suite, assignments);
    if (suite === 'ui') {
      ui.jest_plan = JSON.stringify(expected);
      inventory.ui = expected.map(row => row.files);
    } else inventory[suite] = expected;
  }
  verify();
  const second = ui.vitest_2;
  const [row] = JSON.parse(second);
  ui.vitest_2 = JSON.stringify([{ ...row, ids: evidence(['other', 'replacement']) }]);
  assert.throws(verify, /mismatched logical partition/);
  ui.vitest_2 = second;
  selection.vitest = false;
  assert.throws(verify, /Unexpected logical partition/);
  delete ui.vitest_1;
  delete ui.vitest_2;
  verify();
  delete ui.fieldops_1;
  assert.throws(verify, /partition producers/);
});

test('Vitest CLI publishes only PR terminal IDs with the actual runner provenance', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vitest-proof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stub = path.join(dir, 'runner.cjs');
  const output = path.join(dir, 'output');
  const provenance = { producer_job: 'ui', leg: '1', run_attempt: '1' };
  fs.writeFileSync(stub, `
    const discovery = require(${JSON.stringify(require.resolve('./vitest-discovery.cjs'))});
    discovery.discover = async () => JSON.parse(process.env.FIXTURE_PLAN);
    require('node:child_process').spawnSync = (command, args, { env }) => {
      require('node:assert/strict').equal(env.GITHUB_OUTPUT, undefined);
      require('node:fs').writeFileSync(env.VITEST_TERMINAL_REPORT, process.env.FIXTURE_REPORT);
      return { status: 0 };
    };
  `);
  for (const enabled of ['false', 'true']) {
    const result = spawnSync(process.execPath, ['--require', stub, require.resolve('./vitest.cjs'), shard], {
      cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', timeout: 5000,
      env: { ...process.env, FIXTURE_PLAN: JSON.stringify(plan), FIXTURE_REPORT: JSON.stringify(complete),
        GITHUB_OUTPUT: enabled === 'true' ? output : undefined, PR_PARTITION_PROOF: enabled,
        GATE_PROVENANCE: JSON.stringify(provenance) },
    });
    assert.equal(result.status, 0, result.stderr);
    if (enabled === 'false') assert(!fs.existsSync(output));
  }
  const [row] = JSON.parse(fs.readFileSync(output, 'utf8').replace(/^reports=/, ''));
  assert.deepEqual(row.provenance, provenance);
  assert.equal(row.physicalJob, 'ui/1');
  assert.equal(row.logicalShard, '1/2');
  assert.equal(row.ids.count, 2);
});

test('Vitest checks resolved suite and case options during collection and after a first pass', () => {
  for (const collecting of [true, false]) {
    const suite = { errors: () => [], options: {} };
    const item = { fullName: 'one', options: { mode: 'run' },
      result: () => ({ state: collecting ? 'pending' : 'passed' }), diagnostic: () => ({}) };
    const collect = () => nativeCases([{ moduleId: 'one.test.ts', project: { name: 'app' }, errors: () => [],
      children: { allSuites: () => [suite], allTests: () => [item] } }], collecting);
    for (const entry of [suite, item]) {
      const original = entry.options;
      for (const options of [{ retry: 1 }, { retry: { count: 2 } }, { repeats: 1 }, { retry: '0' },
        { repeats: -1 }, { retry: {} }, { retry: null }, { repeats: NaN }]) {
        entry.options = { ...original, ...options };
        assert.throws(collect, /Vitest attempt/);
      }
      entry.options = { ...original, retry: { count: 0 }, repeats: 0 };
      assert.equal(collect().length, 1);
    }
    if (!collecting) {
      for (const field of ['retryCount', 'repeatCount']) {
        item.diagnostic = () => ({ [field]: 1 });
        assert.throws(collect, /Vitest attempt/);
      }
    }
  }
});

test('Vitest checks final config, projects and tags even with a passing case', () => {
  const Reporter = require('./vitest.cjs');
  const config = { shard: { index: 1, count: 2 }, retry: 0, tags: [] };
  const project = { config: { retry: 0, tags: [{ name: 'fast', retry: 0 }] } };
  const start = () => new Reporter().onInit({ config, projects: [project] });
  start();
  const assign = Object.assign;
  for (const target of [config, project.config, project.config.tags[0]]) {
    assign(target, { ['re' + 'try']: 1 });
    assert.throws(start, /Vitest attempt/);
    assign(target, { retry: 0, repeats: 2 });
    assert.throws(start, /Vitest attempt/);
    delete target.repeats;
  }
});
