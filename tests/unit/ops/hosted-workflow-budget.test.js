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

});

test('counts only the jobs of one admitted lane, for every event', () => {
  const jobs = {
    admit: {},
    suite: { if: "${{ (needs.admit.outputs.lane == 'train' ||\n  needs.admit.outputs.lane == 'nightly') && !cancelled() }}" },
    deploy: { if: "needs.admit.outputs.lane == 'train'" },
    staging: { if: "needs.admit.outputs.lane == 'staging'" },
    either: { if: "${{ needs.admit.outputs.lane == 'staging' || needs.admit.outputs.lane == 'manual' }}" },
    unparsed: { if: "${{ needs.admit.outputs.lane == 'staging' || always() }}" },
  };
  // admit and the unparsed job always count. The widest lanes add two jobs.
  for (const event of ['push', 'schedule', 'workflow_dispatch']) expect(countHostedJobs(jobs, event)).toBe(4);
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

test('reserves main push runners only for a main revision with that trigger', () => {
  const workflows = loadHostedWorkflows(root);
  const main = './.github/workflows/main.yml';
  expect(hostedAdmissionPlan(workflows, workflows, 'pull_request')).toEqual({ planned: 1, reserve: { [main]: 21 }, downstream: [] });
  const legacy = { ...workflows, [main]: { ...workflows[main], on: { workflow_dispatch: null } } };
  expect(hostedAdmissionPlan(workflows, legacy, 'pull_request').reserve).toEqual({});
  const { [main]: _absent, ...before } = workflows;
  expect(hostedAdmissionPlan(workflows, before, 'pull_request').reserve).toEqual({});
});

test('runs both Unit shards on every full suite', () => {
  const { jobs } = workflowAt(loadHostedWorkflows(root), './.github/workflows/main.yml');
  for (const event of ['push', 'schedule', 'workflow_dispatch']) {
    expect(matrixAxisValues(jobs.unit.strategy.matrix.shard, event)).toEqual([1, 2]);
    expect(peakHostedJobs(jobs, event)).toBeLessThanOrEqual(22);
  }
});
