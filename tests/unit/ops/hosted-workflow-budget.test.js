const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

jest.mock('node:child_process', () => {
  const actual = jest.requireActual('node:child_process');
  return { ...actual, execFileSync: jest.fn(actual.execFileSync) };
});

const { execFileSync, spawnSync } = require('node:child_process');
const { execFileSync: run } = jest.requireActual('node:child_process');
const {
  countHostedJobs, hostedAdmissionPlan, loadHostedWorkflows, matrixAxisValues, peakHostedJobs, workflowAt, workflowEvents,
} = require('../../../scripts/ci-hosted/hosted-workflow-budget.cjs');

const root = path.resolve(__dirname, '../../..');
const ruby = spawnSync('ruby', ['--version'], { timeout: 5000 });
const testWithRuby = ruby.error?.code === 'ENOENT' ? test.skip : test;

function usePythonFallback() {
  execFileSync.mockImplementation((command, args, options) => {
    if (command === 'ruby') throw Object.assign(new Error('ruby unavailable'), { code: 'ENOENT' });
    return run(command, args, options);
  });
}

function git(cwd, ...args) {
  return run('git', ['-c', 'remote.origin.promisor=false', ...args], {
    cwd, encoding: 'utf8', timeout: 5000,
  }).trim();
}

afterEach(() => {
  execFileSync.mockClear().mockImplementation(run);
});

test('loads workflow triggers, aliases and event-selected matrices from disk and a commit without Ruby', () => {
  usePythonFallback();
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-workflow-budget-'));
  const file = '.github/workflows/synthetic.yaml';
  const axis = "${{ fromJSON(github.event_name == 'merge_group' && '[1]' || '[1, 2]') }}";
  const settings = {
    on: 'on', off: 'off', yes: 'yes', no: 'no', enabled: true, disabled: false,
    date: '2026-12-01', time: '2026-12-01T12:34:56+00:00',
  };
  const expected = {
    [`./${file}`]: {
      name: 'synthetic',
      on: { pull_request: null, merge_group: { types: ['checks_requested'] } },
      // Jobs inherit these workflow-level fields.
      permissions: { contents: 'read' },
      defaults: { run: { shell: 'bash' } },
      env: { CI: 'true' },
      jobs: {
        fan: { 'runs-on': 'ubuntu-latest', strategy: { matrix: { shard: axis } }, env: settings },
        next: { 'runs-on': 'ubuntu-latest', needs: 'fan', env: settings },
      },
    },
  };
  try {
    fs.mkdirSync(path.join(fixture, '.github/workflows'), { recursive: true });
    fs.writeFileSync(path.join(fixture, file), `name: synthetic
on:
  pull_request:
  merge_group:
    types: [checks_requested]
permissions:
  contents: read
defaults:
  run:
    shell: bash
env:
  CI: 'true'
jobs:
  fan:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        shard: ${axis}
    env: &settings
      on: on
      off: off
      yes: yes
      no: no
      enabled: true
      disabled: false
      date: 2026-12-01
      time: 2026-12-01T12:34:56Z
  next:
    runs-on: ubuntu-latest
    needs: fan
    env: *settings
`);
    git(fixture, 'init', '--quiet');
    git(fixture, 'add', '--', file);
    git(fixture, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
      '-c', 'commit.gpgSign=false', 'commit', '--quiet', '--no-verify', '-m', 'Synthetic workflow');
    const sha = git(fixture, 'rev-parse', 'HEAD');
    const disk = loadHostedWorkflows(fixture);
    expect(disk).toStrictEqual(expected);
    fs.unlinkSync(path.join(fixture, file));
    const archive = loadHostedWorkflows(fixture, sha);
    expect(archive).toStrictEqual(expected);
    for (const workflows of [disk, archive]) {
      const { jobs } = workflowAt(workflows, `./${file}`);
      expect(peakHostedJobs(jobs, 'pull_request')).toBe(2);
      expect(peakHostedJobs(jobs, 'merge_group')).toBe(1);
    }
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('counts dispatch input guards in any conjunct, including choice inputs and input disjunctions', () => {
  const jobs = {
    cold: { if: "${{ github.event_name != 'pull_request' && !inputs.reuse && inputs.suites != 'pgtap' && !cancelled() }}" },
    replay: { if: "${{ github.event_name == 'workflow_dispatch' && (inputs.suites == 'pgtap' || inputs.reuse) }}" },
    // GitHub compares strings without case.
    full: { if: "${{ inputs.suites != 'PGTAP' && !cancelled() }}" },
    always: {},
  };
  // pgtap: replay + always. Other suites: one database build + full + always.
  expect(countHostedJobs(jobs, 'workflow_dispatch')).toBe(3);
  expect(peakHostedJobs(jobs, 'workflow_dispatch')).toBe(3);
  // Absent inputs read as null, so non-dispatch events keep the cold build and full jobs.
  for (const event of ['schedule', 'workflow_call']) expect(countHostedJobs(jobs, event)).toBe(3);
  // A called workflow cannot exclude a job by an input it declares but the caller may set.
  const called = { on: { workflow_call: { inputs: { suites: {}, reuse: {} } } }, jobs };
  expect(countHostedJobs({ call: { uses: './.github/workflows/called.yml' } }, 'workflow_dispatch', () => called))
    .toBe(4);

  // Mixed top-level operators and disjunctions with non-input terms stay counted.
  const unparsed = {
    mixed: { if: "${{ inputs.suites == 'pgtap' && inputs.reuse || always() }}" },
    partial: { if: "${{ (inputs.suites == 'pgtap' || github.ref == 'refs/heads/main') && !cancelled() }}" },
  };
  expect(countHostedJobs(unparsed, 'workflow_dispatch')).toBe(2);
  expect(countHostedJobs(unparsed, 'schedule')).toBe(2);
});

test('keeps a dispatch job when any disjunct of its input guard can hold, and compares literals without case', () => {
  // One true disjunct selects the job: a null and b true run all three jobs.
  const disjunction = {
    either: { if: "${{ (inputs.a == 'x' || inputs.b) }}" },
    other: { if: "${{ inputs.a != 'x' }}" },
    flag: { if: '${{ inputs.b }}' },
  };
  expect(countHostedJobs(disjunction, 'workflow_dispatch')).toBe(3);
  expect(peakHostedJobs(disjunction, 'workflow_dispatch')).toBe(3);
  // A case-only literal pair selects both jobs for one value.
  const caseless = {
    lower: { if: "${{ inputs.a == 'x' }}" },
    upper: { if: "${{ inputs.a == 'X' }}" },
  };
  expect(countHostedJobs(caseless, 'workflow_dispatch')).toBe(2);
  expect(peakHostedJobs(caseless, 'workflow_dispatch')).toBe(2);

  // The live egress probe runs for either environment literal in its disjunction.
  const workflows = loadHostedWorkflows(root);
  const { jobs } = workflowAt(workflows, './.github/workflows/guarded-egress-probe.yml');
  expect(countHostedJobs(jobs, 'workflow_dispatch')).toBe(1);
  expect(peakHostedJobs(jobs, 'workflow_dispatch')).toBe(1);
});

test('propagates an installed Ruby loader failure', () => {
  const failure = Object.assign(new Error('Ruby YAML parse failure'), { status: 1 });
  execFileSync.mockImplementationOnce(() => { throw failure; });
  expect(() => loadHostedWorkflows(root)).toThrow(failure);
  expect(execFileSync).toHaveBeenCalledTimes(1);
});

testWithRuby('matches Ruby workflow definitions, peak widths and admission plans from disk and Git', () => {
  const sha = git(root, 'rev-parse', 'HEAD');
  const rubySources = [loadHostedWorkflows(root), loadHostedWorkflows(root, sha)];
  usePythonFallback();
  const pythonSources = [loadHostedWorkflows(root), loadHostedWorkflows(root, sha)];
  const files = fs.readdirSync(path.join(root, '.github/workflows'))
    .filter(file => /\.ya?ml$/.test(file)).map(file => `./.github/workflows/${file}`).sort();

  for (const [index, rubyWorkflows] of rubySources.entries()) {
    const pythonWorkflows = pythonSources[index];
    expect(Object.keys(rubyWorkflows).sort()).toStrictEqual(files);
    expect(pythonWorkflows).toStrictEqual(rubyWorkflows);
    const events = new Set();
    for (const [file, { on, jobs }] of Object.entries(rubyWorkflows)) {
      for (const event of workflowEvents(on)) {
        events.add(event);
        expect(peakHostedJobs(pythonWorkflows[file].jobs, event, called => workflowAt(pythonWorkflows, called)))
          .toBe(peakHostedJobs(jobs, event, called => workflowAt(rubyWorkflows, called)));
      }
    }
    for (const event of events) {
      expect(hostedAdmissionPlan(pythonWorkflows, pythonWorkflows, event))
        .toStrictEqual(hostedAdmissionPlan(rubyWorkflows, rubyWorkflows, event));
    }
  }
});

test('reserve an image runner only for main revisions that still publish on push', () => {
  const workflows = loadHostedWorkflows(root);
  const publisher = './.github/workflows/dev-container-images.yml';
  const legacy = { ...workflows, [publisher]: { ...workflows[publisher], on: { push: { branches: ['main'] } } } };
  expect(hostedAdmissionPlan(workflows, legacy, 'pull_request').reserve[publisher]).toBe(1);
  expect(hostedAdmissionPlan(workflows, workflows, 'pull_request').reserve[publisher]).toBeUndefined();
  expect(hostedAdmissionPlan(workflows, workflows, 'workflow_dispatch', 'dev-container-images.yml').planned).toBe(1);
});

test('consolidates public-ci unit shard matrix to [1] on pull_request while preserving [1, 2] on full CI', () => {
  const workflows = loadHostedWorkflows(root);
  const publicCi = workflowAt(workflows, './.github/workflows/public-ci.yml');
  const readCalled = called => workflowAt(workflows, called);
  expect(matrixAxisValues(publicCi.jobs.unit.strategy.matrix.shard, 'pull_request')).toEqual([1]);
  expect(matrixAxisValues(publicCi.jobs.unit.strategy.matrix.shard, 'schedule')).toEqual([1, 2]);
  expect(matrixAxisValues(publicCi.jobs.unit.strategy.matrix.shard, 'workflow_dispatch')).toEqual([1, 2]);
  // One consolidated Unit leg plus the Console V2 visual comparison: append-only, unit, ui x2, console-v2-visual, ci-gate.
  expect(countHostedJobs(publicCi.jobs, 'pull_request', readCalled)).toBe(6);
  // The full graph's 22 jobs plus the policy pin (#2659).
  expect(countHostedJobs(publicCi.jobs, 'schedule', readCalled)).toBe(23);
  expect(hostedAdmissionPlan(workflows, workflows, 'pull_request').planned).toBe(7);
});

test('reserve one runner for the sequential ingress producer only once it exists on main', () => {
  const workflows = loadHostedWorkflows(root);
  const producer = './.github/workflows/api-ingress-artifact.yml';
  const older = { ...workflows };
  delete older[producer];
  expect(hostedAdmissionPlan(workflows, older, 'pull_request').reserve[producer]).toBeUndefined();
  expect(hostedAdmissionPlan(workflows, workflows, 'pull_request').reserve[producer]).toBe(1);
});
