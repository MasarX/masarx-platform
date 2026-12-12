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
  countHostedJobs, hostedAdmissionPlan, loadHostedWorkflows, peakHostedJobs, workflowAt, workflowEvents,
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

test('propagates an installed Ruby loader failure', () => {
  const failure = Object.assign(new Error('Ruby YAML parse failure'), { status: 1 });
  execFileSync.mockImplementationOnce(() => { throw failure; });
  expect(() => loadHostedWorkflows(root)).toThrow(failure);
  expect(execFileSync).toHaveBeenCalledTimes(1);
});

test('nightly admission reserves only the extended job on a pinned topic dispatch', () => {
  const reserve = loadHostedWorkflows(root);
  const file = 'nightly.yml';
  const nightlyPath = `./.github/workflows/${file}`;
  const reporterPath = './.github/workflows/nightly-reporter.yml';
  const onMain = "github.ref == 'refs/heads/main'";
  const broadJob = { strategy: { matrix: { shard: Array.from({ length: 19 }, (_, shard) => shard + 1) } } };
  const nightly = {
    name: 'Nightly full suite',
    on: { workflow_dispatch: { inputs: { expected_sha: { type: 'string' } } } },
    jobs: {
      'hosted-ci': { ...broadJob, if: onMain },
      'extended-tests': {
        if: `${onMain} || (github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.expected_sha == github.sha)`,
      },
    },
  };
  const workflows = { [nightlyPath]: nightly };
  const defaults = {
    [reporterPath]: {
      name: 'Nightly reporter',
      on: { workflow_run: { workflows: [nightly.name], types: ['completed'] } },
      jobs: { report: { if: "github.event.workflow_run.head_branch == 'main'" } },
    },
  };
  const sha = 'a'.repeat(40);
  const inputs = { expected_sha: sha };
  const dispatch = (branch, overrides) => hostedAdmissionPlan(workflows, reserve, 'workflow_dispatch', file, {
    ref: `refs/heads/${branch}`, sha, inputs, ...overrides,
  }, defaults);

  expect(dispatch('topic')).toMatchObject({ planned: 1, downstream: [] });
  expect(dispatch('main').planned).toBe(21);
  expect(dispatch('topic', { inputs: {} }).planned).toBe(1);
  expect(dispatch('topic', { inputs: { expected_sha: 'b'.repeat(40) } }).planned).toBe(0);

  // A classifier can choose the reusable suite's mode at runtime. Direct ref guards still bound its width.
  const suitePath = './.github/workflows/nightly-suite.yml';
  nightly.jobs = {
    'classify-ref': {},
    tier3: { needs: 'classify-ref', uses: suitePath, with: { mode: '${{ needs.classify-ref.outputs.mode }}' } },
  };
  workflows[suitePath] = {
    name: 'Nightly suite',
    on: { workflow_call: { inputs: { mode: { type: 'string' } } } },
    jobs: {
      'hosted-ci': { ...broadJob, if: `inputs.mode == 'main' && ${onMain}` },
      'extended-tests': { if: "inputs.mode == 'main' || inputs.mode == 'branch'" },
    },
  };
  expect(dispatch('topic')).toMatchObject({ planned: 1, downstream: [] });
  expect(dispatch('main').planned).toBe(21);
});

test('dispatch admission uses the submitted suite and the declared default', () => {
  const reserve = loadHostedWorkflows(root);
  const file = 'synthetic.yml';
  const workflows = {
    [`./.github/workflows/${file}`]: {
      name: 'Synthetic suite',
      on: { workflow_dispatch: { inputs: { suites: { type: 'choice', default: 'all' } } } },
      jobs: {
        migrations: {},
        database: { needs: 'migrations', strategy: { matrix: { shard: [1, 2, 3] } } },
        unit: { needs: 'migrations', if: "inputs.suites != 'pgtap'" },
        browser: { needs: 'migrations', if: "inputs.suites == 'all'" },
      },
    },
  };
  const planned = options => hostedAdmissionPlan(workflows, reserve, 'workflow_dispatch', file, options).planned;
  expect(planned({ inputs: { suites: 'pgtap' } })).toBe(3);
  expect(planned({})).toBe(5);
  expect(planned({ useInputDefaults: false })).toBe(5);
});

test('budgets the largest dispatch choice case without counting both database builds', () => {
  const dispatchDefinitions = {
    suites: { type: 'choice', options: ['all', 'pgtap'], default: 'all' },
    report: { type: 'choice', options: ['summary', 'full'], default: 'summary' },
  };
  const jobs = {
    gate: {},
    database: {
      if: "github.event_name == 'workflow_dispatch' && !inputs.replay && inputs.suites != 'pgtap'",
      strategy: { matrix: { shard: [1, 2] } },
    },
    replay: {
      if: "github.event_name == 'workflow_dispatch' && (inputs.suites == 'pgtap' || inputs.replay)",
      strategy: { matrix: { shard: [1, 2, 3] } },
    },
    report: {
      if: "inputs.suites == 'pgtap' && inputs.report == 'full'",
      strategy: { matrix: { shard: [1, 2] } },
    },
  };
  expect(countHostedJobs(jobs, 'workflow_dispatch', undefined, { dispatchDefinitions })).toBe(6);
  expect(peakHostedJobs(jobs, 'workflow_dispatch', undefined, { dispatchDefinitions })).toBe(6);
});

test('admission keeps the full matrix when it cannot determine the condition', () => {
  const reserve = loadHostedWorkflows(root);
  const file = 'synthetic.yml';
  const workflows = {
    [`./.github/workflows/${file}`]: {
      name: 'Unknown condition',
      on: 'workflow_dispatch',
      jobs: {
        fan: {
          if: "${{ github.ref == 'refs/heads/main' || startsWith(vars.targets, github.ref) }}",
          strategy: { matrix: { shard: [1, 2, 3] } },
        },
        unsupported: { if: "github.ref == 'refs/heads/main' && vars.targets[0] == 'topic'" },
      },
    },
  };
  const plan = hostedAdmissionPlan(workflows, reserve, 'workflow_dispatch', file, { ref: 'refs/heads/topic' });
  expect(plan.planned).toBe(4);
});

test('uses the target default snapshot for listeners, their local calls and chained events', () => {
  const reserve = loadHostedWorkflows(root);
  const entry = './.github/workflows/dispatch.yml';
  const listener = './.github/workflows/listener.yml';
  const callee = './.github/workflows/suite.yml';
  const next = './.github/workflows/next.yml';
  const topic = {
    [entry]: { name: 'Dispatch', on: 'workflow_dispatch', jobs: { start: {} } },
    [callee]: { on: { workflow_call: null }, jobs: { one: {} } },
  };
  const defaults = {
    [listener]: {
      name: 'Listener',
      on: { workflow_run: { workflows: ['Dispatch'], types: ['completed'] } },
      jobs: { call: { uses: callee, strategy: { matrix: { shard: [1, 2] } } } },
    },
    [callee]: { on: { workflow_call: null }, jobs: { one: {}, two: {}, three: {} } },
  };
  const plan = () => hostedAdmissionPlan(topic, reserve, 'workflow_dispatch', 'dispatch.yml', {
    ref: 'refs/heads/topic',
  }, defaults);
  expect(plan()).toMatchObject({ planned: 7, downstream: [listener] });

  defaults[listener].on.workflow_run.types.push('in_progress');
  defaults[next] = {
    on: { workflow_run: { workflows: ['Listener'] } },
    jobs: { finish: { if: "github.event.workflow_run.event == 'workflow_run'" } },
  };
  expect(plan()).toMatchObject({ planned: 19, downstream: [listener, next] });
});

test('retains a matrix guarded by a mixed-case input in a nested reusable workflow', () => {
  const reserve = loadHostedWorkflows(root);
  const entry = './.github/workflows/entry.yml';
  const nested = './.github/workflows/nested.yml';
  const suite = './.github/workflows/suite.yml';
  const workflows = {
    [entry]: { on: 'workflow_dispatch', jobs: { base: {}, call: { uses: nested } } },
    [nested]: {
      on: { workflow_call: null },
      jobs: { call: { uses: suite, with: { Mode: 'full' } } },
    },
    [suite]: {
      on: { workflow_call: { inputs: { Mode: { type: 'string', required: true } } } },
      jobs: { fan: { if: "inputs.Mode == 'full'", strategy: { matrix: { shard: [1, 2, 3] } } } },
    },
  };
  const read = file => workflowAt(workflows, file);
  expect(countHostedJobs(workflows[entry].jobs, 'workflow_dispatch', read)).toBe(4);
  expect(peakHostedJobs(workflows[entry].jobs, 'workflow_dispatch', read)).toBe(4);
  expect(hostedAdmissionPlan(workflows, reserve, 'workflow_dispatch', 'entry.yml', {}).planned).toBe(4);
});

test('rejects malformed job collections and entries on load and in reusable workflows', () => {
  const call = { invoke: { uses: './.github/workflows/called.yml' } };
  for (const jobs of [[], {}, 'invalid', null, { bad: null }, { bad: [] }, { bad: 'text' }, { bad: 1 }]) {
    const called = { on: 'workflow_call', jobs };
    execFileSync.mockReturnValueOnce(JSON.stringify({ './.github/workflows/called.yml': called }));
    expect(() => loadHostedWorkflows(root)).toThrow(/jobs mapping|job entry/);
    expect(() => countHostedJobs(jobs, 'push')).toThrow(/jobs mapping|job entry/);
    expect(() => peakHostedJobs(call, 'push', () => called)).toThrow(/jobs mapping|job entry/);
  }
  expect(peakHostedJobs({ skipped: { if: false } }, 'push')).toBe(0);
});

test('counts a prototype-named job in the total and in a dependency-aware peak', () => {
  const jobs = {
    wide: { strategy: { matrix: { shard: [1, 2] } } },
    ['__proto__']: { strategy: { matrix: { shard: [1, 2, 3] } } },
    after: { needs: '__proto__' },
  };
  expect(countHostedJobs(jobs, 'push')).toBe(6);
  expect(peakHostedJobs(jobs, 'push')).toBe(5);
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
