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
const { provenanceMatches, verifyPartitions } = require('./shard-completeness.cjs');
const { isReusedDatabaseArtifact } = require('./database-result.cjs');
const context = {
  schema: 1, repo: 'example/project', base_sha: 'a'.repeat(40), head_sha: 'b'.repeat(40),
  tested_sha: 'c'.repeat(40), workflow: 'example/project/.github/workflows/public-ci.yml@refs/pull/1/merge',
  workflow_sha: 'c'.repeat(40), run_id: '123', run_attempt: '1', producer_job: 'ci-gate', leg: '',
};
// GitHub always provides this in CI. Keep local contract fixtures explicit so
// provenance checks fail closed when the environment is absent.
process.env.GITHUB_RUN_ATTEMPT ||= context.run_attempt;

function digest(values) {
  return { count: values.length, digest: createHash('sha256').update(JSON.stringify(values.sort())).digest('hex') };
}

function fixture(layout = ['1', '1'], gateContext = context) {
  const plan = layout.map((leg, i) => ({
    provenance: { ...gateContext, producer_job: 'unit', leg },
    physicalJob: 'unit/' + leg, suite: 'unit', logicalShard: (i + 1) + '/2',
    files: digest(['file' + i]), ids: digest(['case' + i, 'second' + i]),
  }));
  const reports = Object.groupBy(structuredClone(plan).map(row => ({ ...row, status: 'complete' })), row => row.physicalJob);
  return { plan, reports, check: (expected = plan, actual = reports) =>
    verifyPartitions(gateContext, 'unit', layout, expected, actual) };
}

test('native partitions are complete with separate or shared physical jobs', () => {
  for (const layout of [['1', '2'], ['1', '1']]) {
    const { reports, check } = fixture(layout);
    reports['unit/1'].reverse();
    check();
  }
});

test('accepts successful producer reruns while retaining run, workflow and SHA provenance', () => {
  const { plan, reports, check } = fixture();
  const previousAttempt = process.env.GITHUB_RUN_ATTEMPT;
  process.env.GITHUB_RUN_ATTEMPT = '2';
  try {
    const rerunPlan = structuredClone(plan);
    const rerunReports = structuredClone(reports);
    rerunPlan.forEach(row => { row.provenance.run_attempt = '2'; });
    Object.values(rerunReports).flat().forEach(row => { row.provenance.run_attempt = '2'; });
    check(rerunPlan, rerunReports);

    const mixedPlan = structuredClone(plan);
    const mixedReports = structuredClone(reports);
    mixedPlan[0].provenance.run_attempt = '2';
    mixedReports['unit/1'][0].provenance.run_attempt = '2';
    check(mixedPlan, mixedReports);

    const tooNew = structuredClone(plan);
    tooNew[0].provenance.run_attempt = '3';
    assert.throws(() => check(tooNew), /logical partition/i);

    const wrongRun = structuredClone(plan);
    wrongRun[0].provenance.run_attempt = '2';
    wrongRun[0].provenance.run_id = '999';
    assert.throws(() => check(wrongRun), /logical partition/i);
    const wrongReportRun = structuredClone(reports);
    wrongReportRun['unit/1'][0].provenance.run_attempt = '2';
    wrongReportRun['unit/1'][0].provenance.run_id = '999';
    assert.throws(() => check(plan, wrongReportRun), /logical partition/i);
    assert(provenanceMatches({ ...context, run_attempt: '2' }, context));
    assert(!provenanceMatches({ ...context, run_attempt: '3' }, context));
    assert(!provenanceMatches({ ...context, run_attempt: '2', tested_sha: 'd'.repeat(40) }, context));
    for (const attempt of ['0', '-1', 'not-an-attempt', 2, ['2']]) {
      assert(!provenanceMatches({ ...context, run_attempt: attempt }, context), `accepted invalid attempt ${attempt}`);
    }
    assert(!provenanceMatches({ ...context, run_attempt: '2' }, context, { latestAttempt: '1' }));
  } finally {
    if (previousAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT;
    else process.env.GITHUB_RUN_ATTEMPT = previousAttempt;
  }
});

test('accepts a gate rerun and producer rerun at the active attempt', () => {
  const previousAttempt = process.env.GITHUB_RUN_ATTEMPT;
  process.env.GITHUB_RUN_ATTEMPT = '2';
  try {
    const gateContext = { ...context, run_attempt: '2' };
    const { plan, reports, check } = fixture(['1', '1'], gateContext);
    check();
    assert(provenanceMatches(plan[0].provenance, { ...gateContext, producer_job: 'unit', leg: '1' }));
    assert(provenanceMatches({ ...gateContext, run_attempt: '1' }, gateContext) === false);
  } finally {
    if (previousAttempt === undefined) delete process.env.GITHUB_RUN_ATTEMPT;
    else process.env.GITHUB_RUN_ATTEMPT = previousAttempt;
  }
});

test('accepts only same-run prior-attempt pgTAP artifacts for a partial PR rerun', () => {
  const options = { artifact: 'pgtap-summary-3', runId: '123', currentAttempt: 2, allow: true };
  assert.equal(isReusedDatabaseArtifact('pgtap-summary-3-123-1/pgtap.json', options), true);
  assert.equal(isReusedDatabaseArtifact('pgtap-summary-3-123-2/pgtap.json', options), false);
  assert.equal(isReusedDatabaseArtifact('pgtap-summary-3-999-1/pgtap.json', options), false);
  assert.equal(isReusedDatabaseArtifact('pgtap-summary-3-123-0/pgtap.json', options), false);
  assert.equal(isReusedDatabaseArtifact('pgtap-summary-3-123-1/pgtap.json', { ...options, allow: false }), false);
  assert.equal(isReusedDatabaseArtifact('evil/pgtap-summary-3-123-1/pgtap.json', options), false);
  assert.equal(isReusedDatabaseArtifact('pgtap-summary-3-123-01/pgtap.json', options), false);
  assert.equal(isReusedDatabaseArtifact('pgtap-summary-3-123-1.0/pgtap.json', options), false);
  assert.equal(isReusedDatabaseArtifact('pgtap-summary-3-123-1/pgtap.json', {
    ...options, provenance: { run_attempt: '2' },
  }), false);
  assert.equal(isReusedDatabaseArtifact('pgtap-summary-3-123-2/pgtap.json', {
    ...options, currentAttempt: 3, provenance: { run_attempt: '2' },
  }), true);
});

test('allows prior non-database partition evidence only under the explicit PR rerun policy', () => {
  const previous = {
    ALLOW_REUSED_DATABASE_ATTEMPT: process.env.ALLOW_REUSED_DATABASE_ATTEMPT,
    GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME,
    DATABASE_REQUESTED: process.env.DATABASE_REQUESTED,
    GITHUB_RUN_ATTEMPT: process.env.GITHUB_RUN_ATTEMPT,
  };
  process.env.ALLOW_REUSED_DATABASE_ATTEMPT = 'true';
  process.env.GITHUB_EVENT_NAME = 'pull_request';
  process.env.DATABASE_REQUESTED = 'true';
  process.env.GITHUB_RUN_ATTEMPT = '2';
  try {
    assert.equal(provenanceMatches({ ...context, run_attempt: '1', producer_job: 'unit' },
      { ...context, run_attempt: '2', producer_job: 'unit' }), true);
    assert.equal(provenanceMatches({ ...context, run_attempt: '1', producer_job: 'database-pgtap' },
      { ...context, run_attempt: '2', producer_job: 'database-pgtap' }), false);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('fails closed when the active attempt is missing or invalid', () => {
  const previous = process.env.GITHUB_RUN_ATTEMPT;
  delete process.env.GITHUB_RUN_ATTEMPT;
  try {
    assert.equal(provenanceMatches(context, context), false);
    assert.equal(provenanceMatches(context, context, { latestAttempt: '0' }), false);
    assert.equal(provenanceMatches(context, context, { latestAttempt: 'not-an-attempt' }), false);
  } finally {
    if (previous === undefined) delete process.env.GITHUB_RUN_ATTEMPT;
    else process.env.GITHUB_RUN_ATTEMPT = previous;
  }
});

for (const [reason, change] of [
  ['missing logical partition despite physical success', rows => rows.pop()],
  ['duplicate replacing a missing partition', rows => { rows[1] = rows[0]; }],
  ['same-count native ID substitution', rows => { rows[1].ids = digest(['case1', 'replacement']); }],
  ['same-count file substitution', rows => { rows[1].files = digest(['other']); }],
  ['invalid attempt', rows => { rows[0].provenance.run_attempt = '0'; }],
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

test('the protected PR gate requires consolidated Unit reports on leg 1 and rejects legacy 2-leg reports', () => {
  const { plan, reports } = fixture(['1', '1']);
  const legacy = fixture(['1', '2']);
  function execute(unitOverrides = {}) {
    const unit = {
      partition_inventory: JSON.stringify({ provenance: plan[0].provenance, unit: plan.map(row => row.files) }),
      jest_plan: JSON.stringify(plan), jest_1: JSON.stringify(reports['unit/1']),
      ...unitOverrides,
    };
    const selector = { unit: 'true', ui: 'false', partition_selection: JSON.stringify({
      provenance: { ...context, producer_job: 'append-only' }, unitFiles: null, vitest: false,
    }) };
    return spawnSync(process.execPath, [require.resolve('./test-selection-guard.cjs'), '--verify-pr'], {
      encoding: 'utf8', timeout: 5000, env: { ...process.env, GITHUB_RUN_ATTEMPT: '1', GATE_PROVENANCE: JSON.stringify(context),
        SELECTOR: JSON.stringify(selector), UNIT_SHARDS: JSON.stringify(unit), UI_SHARDS: '{}' },
    });
  }
  const valid = execute();
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(execute({ jest_1: JSON.stringify([reports['unit/1'][0]]) }).status, 1);
  assert.equal(execute({ jest_1: JSON.stringify([reports['unit/1'][0], reports['unit/1'][0]]) }).status, 1);
  assert.equal(execute({
    jest_plan: JSON.stringify(legacy.plan),
    jest_1: JSON.stringify(legacy.reports['unit/1']),
    jest_2: JSON.stringify(legacy.reports['unit/2']),
  }).status, 1);
});

test('only the pinned TIA decision can authorize an empty Unit partition', () => {
  const { verifyPrPartitions } = require('./test-selection-guard.cjs');
  const { plan, reports } = fixture(['1', '1']);
  const inventory = { provenance: plan[0].provenance, unit: plan.map(row => row.files) };
  Object.assign(plan[1], { files: digest([]), ids: digest([]) });
  const unit = {
    partition_inventory: JSON.stringify(inventory),
    jest_plan: JSON.stringify(plan),
    jest_1: JSON.stringify([reports['unit/1'][0], { ...plan[1], status: 'empty' }]),
  };
  const verify = unitFiles => verifyPrPartitions(context, { unit: 'true', ui: 'false',
    partition_selection: JSON.stringify({ provenance: { ...context, producer_job: 'append-only' }, unitFiles, vitest: false }),
  }, unit, {});
  verify(plan.map(row => row.files));
  assert.throws(() => verify(null), /empty full-suite/);
  assert.throws(() => verify(undefined), /Missing Unit TIA/);
  assert.throws(() => verify([]), /Missing Unit TIA/);
  assert.throws(() => verify(inventory.unit), /Incorrect selected files/);
});

test('missing selected partition inventory fails closed with a field diagnostic', () => {
  const { verifyPrPartitions } = require('./test-selection-guard.cjs');
  const { plan, reports } = fixture(['1', '1']);
  const unit = { jest_plan: JSON.stringify(plan), jest_1: JSON.stringify(reports['unit/1']) };
  const selector = {
    unit: 'true', ui: 'false',
    partition_selection: JSON.stringify({ provenance: { ...context, producer_job: 'append-only' }, unitFiles: null, vitest: false }),
  };
  assert.throws(() => verifyPrPartitions(context, selector, unit, {}), /Missing Unit partition inventory/);
  assert.throws(() => verifyPrPartitions(context, selector, { ...unit, partition_inventory: '{' }, {}),
    /Invalid Unit partition inventory/);
});

function createConsolidatedUnitFixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-consolidated-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'config/tooling'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'config/ci'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'tests/unit'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'config/tooling/jest.config.unit.js'), '');
  fs.writeFileSync(path.join(cwd, 'config/ci/known-failures.txt'), '');
  fs.writeFileSync(path.join(cwd, 'tests/unit/alpha.test.js'), '');
  fs.writeFileSync(path.join(cwd, 'tests/unit/beta.test.js'), '');
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { 'test:unit': 'jest' } }));
  const timings = JSON.stringify({ seconds: { 'tests/unit/alpha.test.js': 10, 'tests/unit/beta.test.js': 8 } });
  const policyBlob = fs.readFileSync(path.resolve(__dirname, '../../config/ci/file-cost-policy.json'), 'utf8');
  const defaultGapsBlob = JSON.stringify([{
    cohort: 'full-unit', file: 'tests/unit/expired.test.js', observations: [],
    cause: 'cold-history', owner: 'Delivery', original_due: '2020-01-01', status: 'active',
  }]);
  const stub = path.join(cwd, 'runner.cjs');
  fs.writeFileSync(stub, `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const base = 'a'.repeat(40);
    const files = ['tests/unit/alpha.test.js', 'tests/unit/beta.test.js'].map(f => path.resolve(f));
    const casesByFile = {
      [files[0]]: ['alpha case 1', 'alpha case 2'],
      [files[1]]: ['beta case 1'],
    };
    const policyBlob = ${JSON.stringify(policyBlob)};
    const defaultGapsBlob = ${JSON.stringify(defaultGapsBlob)};
    require('node:child_process').spawnSync = (command, args, options) => {
      if (command === 'git') {
        if (args.includes('rev-parse')) return { status: 0, stdout: base };
        if (args.includes('ls-tree')) {
          assert(args.includes(base));
          const target = args.at(-1);
          return { status: 0, stdout: target + '\\0' };
        }
        if (args.includes('show')) {
          const spec = args.at(-1);
          assert(spec.startsWith(base + ':'), 'Expected pinned base blob lookup');
          if (spec.endsWith(':config/ci/jest-unit-timings.json')) return { status: 0, stdout: process.env.TIMINGS };
          if (spec.endsWith(':config/ci/file-cost-policy.json')) return { status: 0, stdout: policyBlob };
          if (spec.endsWith(':config/ci/ci-cost-gaps.json')) return { status: 0, stdout: process.env.COST_GAPS || defaultGapsBlob };
          return { status: 0, stdout: '' };
        }
        return { status: 0, stdout: '' };
      }
      assert.equal(command, 'npm');
      assert(!('GITHUB_OUTPUT' in options.env) && !('PR_PARTITION_PROOF' in options.env), 'Leaked proof env to npm');
      if (args.includes('--listTests')) return { status: 0, stdout: JSON.stringify(files) };
      const collecting = args.some(arg => arg.startsWith('--testRunner='));
      if (collecting) {
        const discoverIdx = args.indexOf('--runTestsByPath');
        const discovered = discoverIdx >= 0
          ? args.slice(discoverIdx + 1).filter(arg => !arg.startsWith('--')).map(f => path.resolve(f))
          : files;
        if (process.env.DISCOVERY_LOG) {
          fs.appendFileSync(process.env.DISCOVERY_LOG, discovered.map(f => path.basename(f)).join(',') + '\\n');
        }
        const testResults = discovered.map(file => ({
          name: file, status: 'skipped',
          assertionResults: casesByFile[file].map(fullName => ({ fullName, status: 'pending' })),
        }));
        return {
          status: 0,
          stdout: JSON.stringify({
            success: true, wasInterrupted: false, numTotalTestSuites: discovered.length,
            numTotalTests: discovered.reduce((n, f) => n + casesByFile[f].length, 0),
            testResults,
          }),
        };
      }
      const runIdx = args.indexOf('--runTestsByPath');
      assert(runIdx >= 0, 'Expected --runTestsByPath');
      const selected = [];
      for (let i = runIdx + 1; i < args.length && !args[i].startsWith('--'); i++) selected.push(path.resolve(args[i]));
      fs.appendFileSync(process.env.SHARD_LOG, options.env.JEST_SHARD + ':' + selected.map(f => path.basename(f)).join(',') + '\\n');
      const failShard = process.env.FAIL_SHARD || '';
      const failed = options.env.JEST_SHARD === failShard;
      const wallByShard = process.env.WALL_MS_BY_SHARD ? JSON.parse(process.env.WALL_MS_BY_SHARD) : {};
      const durationMs = Number(wallByShard[options.env.JEST_SHARD] ?? 4);
      const fileWalls = Object.fromEntries(selected.map(file => [file, { source: 'file-wall', start: 1, end: 1 + durationMs, durationMs }]));
      const testResults = selected.map(file => ({
        name: file, status: failed ? 'failed' : 'passed',
        assertionResults: casesByFile[file].map((fullName, idx) => ({
          fullName, status: failed && idx === 0 ? 'failed' : 'passed',
          ...(failed && idx === 0 ? { failureMessages: ['synthetic failure'] } : {}),
        })),
      }));
      const report = JSON.stringify({
        success: !failed, wasInterrupted: false, numTotalTestSuites: selected.length,
        numTotalTests: selected.reduce((n, f) => n + casesByFile[f].length, 0),
        fileWalls, testResults,
      });
      fs.writeFileSync(args.find(arg => arg.startsWith('--outputFile=')).split('=')[1], report);
      return { status: failed ? 1 : 0 };
    };
  `);
  return { cwd, stub, timings };
}

function parseStepOutput(file) {
  return Object.fromEntries(
    fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => {
      const idx = line.indexOf('=');
      return [line.slice(0, idx), line.slice(idx + 1)];
    }),
  );
}

test('consolidated Unit runner executes both logical partitions on leg 1 and passes verifyPrPartitions', t => {
  const { cwd, stub, timings } = createConsolidatedUnitFixture(t);
  const output = path.join(cwd, 'github-output');
  const shardLog = path.join(cwd, 'shards.log');
  fs.writeFileSync(output, '');
  fs.writeFileSync(shardLog, '');
  const unitProv = { ...context, producer_job: 'unit', leg: '1' };
  const run = spawnSync(process.execPath, ['--require', stub, require.resolve('./jest.cjs'), 'unit'], {
    cwd, encoding: 'utf8', timeout: 5000,
    env: {
      ...process.env, TIMINGS: timings, SHARD_LOG: shardLog,
      GITHUB_SHA: context.tested_sha, GITHUB_OUTPUT: output,
      PR_PARTITION_PROOF: 'true', GATE_PROVENANCE: JSON.stringify(unitProv),
      JEST_SHARD: '1/1', JEST_DIAGNOSTIC_PROPOSAL: '', TIA_MODE: '', TIA_TEST_FILES: '',
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(fs.readFileSync(shardLog, 'utf8').trim().split('\n'), [
    '1/2:alpha.test.js', '2/2:beta.test.js',
  ]);
  for (const suffix of ['1-of-2', '2-of-2']) {
    const summary = JSON.parse(fs.readFileSync(path.join(cwd, `ci-reports/unit.${suffix}.json`), 'utf8'));
    assert.equal(summary.ok, true);
    assert.equal(summary.shard, suffix.replace('-of-', '/'));
    assert(fs.existsSync(path.join(cwd, `ci-reports/jest-results.unit.${suffix}.json`)));
    assert(fs.existsSync(path.join(cwd, `ci-reports/known-failures-observed.unit.${suffix}.txt`)));
  }
  const outputs = parseStepOutput(output);
  const plan = JSON.parse(outputs.plan);
  const reports = JSON.parse(outputs.reports);
  assert.equal(plan.length, 2);
  assert.equal(reports.length, 2);
  assert.deepEqual(reports.map(r => [r.physicalJob, r.logicalShard, r.status]), [
    ['unit/1', '1/2', 'complete'], ['unit/1', '2/2', 'complete'],
  ]);
  const unitOutputs = {
    partition_inventory: JSON.stringify({ provenance: unitProv, unit: plan.map(r => r.files) }),
    jest_plan: outputs.plan, jest_1: outputs.reports, jest_2: '',
  };
  const selector = {
    unit: 'true', ui: 'false',
    partition_selection: JSON.stringify({ provenance: { ...context, producer_job: 'append-only', leg: '' }, unitFiles: null, vitest: false }),
  };
  const gate = spawnSync(process.execPath, [require.resolve('./test-selection-guard.cjs'), '--verify-pr'], {
    encoding: 'utf8', timeout: 5000,
    env: { ...process.env, GITHUB_RUN_ATTEMPT: '1', GATE_PROVENANCE: JSON.stringify(context), SELECTOR: JSON.stringify(selector), UNIT_SHARDS: JSON.stringify(unitOutputs), UI_SHARDS: '{}' },
  });
  assert.equal(gate.status, 0, gate.stderr);
});

for (const failShard of ['1/2', '2/2']) {
  test('consolidated Unit runner executes both partitions and fails closed when partition ' + failShard + ' fails', t => {
    const { cwd, stub, timings } = createConsolidatedUnitFixture(t);
    const output = path.join(cwd, 'github-output');
    const shardLog = path.join(cwd, 'shards.log');
    fs.writeFileSync(output, '');
    fs.writeFileSync(shardLog, '');
    const unitProv = { ...context, producer_job: 'unit', leg: '1' };
    const run = spawnSync(process.execPath, ['--require', stub, require.resolve('./jest.cjs'), 'unit'], {
      cwd, encoding: 'utf8', timeout: 5000,
      env: {
        ...process.env, TIMINGS: timings, SHARD_LOG: shardLog, FAIL_SHARD: failShard,
        GITHUB_SHA: context.tested_sha, GITHUB_OUTPUT: output,
        PR_PARTITION_PROOF: 'true', GATE_PROVENANCE: JSON.stringify(unitProv),
        JEST_SHARD: '1/1', JEST_DIAGNOSTIC_PROPOSAL: '', TIA_MODE: '', TIA_TEST_FILES: '',
      },
    });
    assert.equal(run.status, 1);
    assert.deepEqual(fs.readFileSync(shardLog, 'utf8').trim().split('\n'), [
      '1/2:alpha.test.js', '2/2:beta.test.js',
    ]);
    const s1 = JSON.parse(fs.readFileSync(path.join(cwd, 'ci-reports/unit.1-of-2.json'), 'utf8'));
    const s2 = JSON.parse(fs.readFileSync(path.join(cwd, 'ci-reports/unit.2-of-2.json'), 'utf8'));
    assert.equal(s1.ok, failShard !== '1/2');
    assert.equal(s2.ok, failShard !== '2/2');
    const outputs = parseStepOutput(output);
    assert.ok(outputs.plan);
    assert.equal(outputs.reports, undefined);
  });
}

test('consolidated Unit runner emits explicit empty partition proof for single-file TIA', t => {
  const { cwd, stub, timings } = createConsolidatedUnitFixture(t);
  const output = path.join(cwd, 'github-output');
  const shardLog = path.join(cwd, 'shards.log');
  fs.writeFileSync(output, '');
  fs.writeFileSync(shardLog, '');
  const unitProv = { ...context, producer_job: 'unit', leg: '1' };
  const run = spawnSync(process.execPath, ['--require', stub, require.resolve('./jest.cjs'), 'unit'], {
    cwd, encoding: 'utf8', timeout: 5000,
    env: {
      ...process.env, TIMINGS: timings, SHARD_LOG: shardLog,
      GITHUB_SHA: context.tested_sha, GITHUB_OUTPUT: output,
      PR_PARTITION_PROOF: 'true', GATE_PROVENANCE: JSON.stringify(unitProv),
      JEST_SHARD: '1/1', JEST_DIAGNOSTIC_PROPOSAL: '', TIA_MODE: 'tia', TIA_TEST_FILES: 'tests/unit/alpha.test.js',
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(fs.readFileSync(shardLog, 'utf8').trim().split('\n'), ['1/2:alpha.test.js']);
  const s2 = JSON.parse(fs.readFileSync(path.join(cwd, 'ci-reports/unit.2-of-2.json'), 'utf8'));
  assert.equal(s2.stage, 'tia-skip');
  assert.equal(s2.ok, true);
  const outputs = parseStepOutput(output);
  const plan = JSON.parse(outputs.plan);
  const reports = JSON.parse(outputs.reports);
  assert.deepEqual(reports.map(r => [r.logicalShard, r.status]), [['1/2', 'complete'], ['2/2', 'empty']]);
  const { verifyPrPartitions } = require('./test-selection-guard.cjs');
  const unitOutputs = {
    partition_inventory: JSON.stringify({ provenance: unitProv, unit: [digest(['tests/unit/alpha.test.js']), digest(['tests/unit/beta.test.js'])] }),
    jest_plan: outputs.plan, jest_1: outputs.reports, jest_2: '',
  };
  verifyPrPartitions(context, {
    unit: 'true', ui: 'false',
    partition_selection: JSON.stringify({ provenance: { ...context, producer_job: 'append-only', leg: '' }, unitFiles: plan.map(r => r.files), vitest: false }),
  }, unitOutputs, {});
  // Reject missing 2/2, duplicate 1/2, or full-suite empty partition in consolidated layout.
  assert.throws(() => verifyPrPartitions(context, {
    unit: 'true', ui: 'false',
    partition_selection: JSON.stringify({ provenance: { ...context, producer_job: 'append-only', leg: '' }, unitFiles: plan.map(r => r.files), vitest: false }),
  }, { ...unitOutputs, jest_1: JSON.stringify([reports[0]]) }, {}), /Missing logical partition/);
  assert.throws(() => verifyPrPartitions(context, {
    unit: 'true', ui: 'false',
    partition_selection: JSON.stringify({ provenance: { ...context, producer_job: 'append-only', leg: '' }, unitFiles: plan.map(r => r.files), vitest: false }),
  }, { ...unitOutputs, jest_1: JSON.stringify([reports[0], reports[0]]) }, {}), /Duplicate, misplaced or unexpected/);
  assert.throws(() => verifyPrPartitions(context, {
    unit: 'true', ui: 'false',
    partition_selection: JSON.stringify({ provenance: { ...context, producer_job: 'append-only', leg: '' }, unitFiles: null, vitest: false }),
  }, unitOutputs, {}), /empty full-suite/);
});

for (const [slowShard, slowFile] of [['1/2', 'tests/unit/alpha.test.js'], ['2/2', 'tests/unit/beta.test.js']]) {
  test('consolidated Unit runner enforces per-file time ceiling on partition ' + slowShard, t => {
    const { cwd, stub, timings } = createConsolidatedUnitFixture(t);
    const output = path.join(cwd, 'github-output');
    const shardLog = path.join(cwd, 'shards.log');
    fs.writeFileSync(output, '');
    fs.writeFileSync(shardLog, '');
    const unitProv = { ...context, producer_job: 'unit', leg: '1' };
    const run = spawnSync(process.execPath, ['--require', stub, require.resolve('./jest.cjs'), 'unit'], {
      cwd, encoding: 'utf8', timeout: 5000,
      env: {
        ...process.env, TIMINGS: timings, SHARD_LOG: shardLog,
        WALL_MS_BY_SHARD: JSON.stringify({ [slowShard]: 30001 }),
        GITHUB_EVENT_NAME: 'push', GITHUB_SHA: context.tested_sha, GITHUB_OUTPUT: output,
        PR_PARTITION_PROOF: 'true', GATE_PROVENANCE: JSON.stringify(unitProv),
        JEST_SHARD: '1/1', JEST_DIAGNOSTIC_PROPOSAL: '', TIA_MODE: '', TIA_TEST_FILES: '',
      },
    });
    assert.equal(run.status, 1);
    assert.deepEqual(fs.readFileSync(shardLog, 'utf8').trim().split('\n'), [
      '1/2:alpha.test.js', '2/2:beta.test.js',
    ]);
    const s1 = JSON.parse(fs.readFileSync(path.join(cwd, 'ci-reports/unit.1-of-2.json'), 'utf8'));
    const s2 = JSON.parse(fs.readFileSync(path.join(cwd, 'ci-reports/unit.2-of-2.json'), 'utf8'));
    const bad = slowShard === '1/2' ? s1 : s2;
    const good = slowShard === '1/2' ? s2 : s1;
    assert.equal(good.ok, true);
    assert.equal(good.costIssues, undefined);
    assert.equal(bad.ok, false);
    assert(bad.reasons.includes('FILE_COST_CEILING_EXCEEDED'));
    assert.deepEqual(bad.costIssues, [{
      cohort: 'full-unit', file: slowFile, status: 'needs-confirmation', durationMs: 30001,
    }]);
    const outputs = parseStepOutput(output);
    assert.ok(outputs.plan);
    assert.equal(outputs.reports, undefined);
  });
}

test('consolidated Unit runner records active comparison gaps in partition summary when within ceiling', t => {
  const { cwd, stub, timings } = createConsolidatedUnitFixture(t);
  const output = path.join(cwd, 'github-output');
  const shardLog = path.join(cwd, 'shards.log');
  fs.writeFileSync(output, '');
  fs.writeFileSync(shardLog, '');
  const unitProv = { ...context, producer_job: 'unit', leg: '1' };
  const activeGap = JSON.stringify([{
    cohort: 'fast-unit', file: 'tests/unit/beta.test.js', observations: [],
    cause: 'cold-history', owner: 'Delivery', original_due: '2026-12-31', status: 'active',
  }]);
  const run = spawnSync(process.execPath, ['--require', stub, require.resolve('./jest.cjs'), 'unit'], {
    cwd, encoding: 'utf8', timeout: 5000,
    env: {
      ...process.env, TIMINGS: timings, SHARD_LOG: shardLog, COST_GAPS: activeGap,
      GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: context.tested_sha, GITHUB_OUTPUT: output,
      PR_PARTITION_PROOF: 'true', GATE_PROVENANCE: JSON.stringify(unitProv),
      JEST_SHARD: '1/1', JEST_DIAGNOSTIC_PROPOSAL: '', TIA_MODE: '', TIA_TEST_FILES: '',
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const s1 = JSON.parse(fs.readFileSync(path.join(cwd, 'ci-reports/unit.1-of-2.json'), 'utf8'));
  const s2 = JSON.parse(fs.readFileSync(path.join(cwd, 'ci-reports/unit.2-of-2.json'), 'utf8'));
  assert.equal(s1.ok, true);
  assert.equal(s1.costIssues, undefined);
  assert.equal(s2.ok, true);
  assert.deepEqual(s2.costIssues, [{ cohort: 'fast-unit', file: 'tests/unit/beta.test.js', status: 'gap' }]);
});

test('proposed diagnostic capture scopes discovery to the selected shard and writes .proposed artifacts', t => {
  const { cwd, stub, timings } = createConsolidatedUnitFixture(t);
  const shardLog = path.join(cwd, 'shards.log');
  const discoveryLog = path.join(cwd, 'discovery.log');
  fs.writeFileSync(shardLog, '');
  fs.writeFileSync(discoveryLog, '');
  const run = spawnSync(process.execPath, ['--require', stub, require.resolve('./jest.cjs'), 'unit'], {
    cwd, encoding: 'utf8', timeout: 5000,
    env: {
      ...process.env, TIMINGS: timings, SHARD_LOG: shardLog, DISCOVERY_LOG: discoveryLog,
      GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: context.tested_sha,
      JEST_SHARD: '2/2', JEST_DIAGNOSTIC_PROPOSAL: '1', TIA_MODE: '', TIA_TEST_FILES: '',
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(fs.readFileSync(discoveryLog, 'utf8').trim().split('\n'), ['beta.test.js']);
  assert.deepEqual(fs.readFileSync(shardLog, 'utf8').trim().split('\n'), ['2/2:beta.test.js']);
  const summary = JSON.parse(fs.readFileSync(path.join(cwd, 'ci-reports/unit.2-of-2.proposed.json'), 'utf8'));
  assert.equal(summary.ok, true);
  assert.equal(summary.proposedDiagnostics, true);
  assert.equal(summary.shard, '2/2');
  assert(fs.existsSync(path.join(cwd, 'ci-reports/jest-results.unit.2-of-2.proposed.json')));
});
