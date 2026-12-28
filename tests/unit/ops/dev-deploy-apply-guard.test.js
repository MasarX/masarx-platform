const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('yaml');
const { evaluate, guard, summarize } = require('../../../scripts/deploy/apply-guard.cjs');

const tip = 'a'.repeat(40);
const stale = 'b'.repeat(40);
const devTip = 'c'.repeat(40);
const failedAt = '2026-01-01T00:00:00Z';
const later = '2026-01-01T00:00:01Z';
const latest = '2026-01-01T00:00:02Z';
const marker = 'Record database push attempt';
const legacyStep = 'Apply migrations and deploy registered edge functions';
const inProgress = { id: 43, run_number: 10, status: 'in_progress' };
const withCheckSuite = run => ({ ...run, check_suite_id: run.id + 100, head_sha: tip });
const jobRecord = (id, data = {}) => ({
  id, run_id: Math.floor(id / 10), run_attempt: id % 10, head_sha: tip,
  name: 'database', status: 'completed', conclusion: 'success', completed_at: failedAt,
  steps: [{ name: marker, conclusion: 'success' }], ...data,
});
const checkHistory = (...jobs) => ({
  total_count: jobs.length,
  check_runs: jobs.map(job => ({
    id: job.id, head_sha: job.head_sha, name: job.name, status: job.status,
    conclusion: job.conclusion, completed_at: job.completed_at,
    app: { slug: 'github-actions' }, check_suite: { id: job.run_id + 100 },
  })),
});

test.each([
  ['earlier failed standalone apply', true, false, 'refused', 'previous apply failed at run 41'],
  ['later failed Tier 3 apply', false, true, 'refused', 'previous apply failed at run 43'],
  ['later failed nested Tier 3 apply', false, true, 'refused', 'previous apply failed at run 43', 'nested'],
  ['direct promotion after the reusable suite', true, false, 'allow', 'previous apply at run 43 concluded success', 'direct'],
  ['direct promotion skipped after the suite', false, false, 'allow', 'previous apply at run 41 concluded success', 'direct-skipped'],
  ['nested promotion skipped by the suite', false, false, 'allow', 'previous apply at run 41 concluded success', 'nested-skipped'],
  ['pre-cutover Tier 3 run without any deploy job', false, false, 'allow', 'previous apply at run 41 concluded success'],
  ['nested Tier 3 was skipped by ref classification', false, false, 'allow', 'previous apply at run 41 concluded success', 'skipped'],
])('uses DEV recovery history across the cutover: %s', async (_label, oldFailure, newFailure, result, detail, layout = null) => {
  const decisions = [];
  const completed = { run_attempt: 1, status: 'completed', conclusion: 'failure', updated_at: latest };
  const previous = withCheckSuite({ ...completed, id: 41 });
  const tier3 = withCheckSuite({ ...completed, id: 43, referenced_workflows: [
    { path: `example/repo/.github/workflows/public-ci.yml@${tip}` },
  ] });
  const oldJob = jobRecord(411, { conclusion: oldFailure ? 'failure' : 'success' });
  const newJob = jobRecord(431, {
    name: layout === 'nested' ? 'tier3 / promote-dev / database' : 'promote-dev / database',
    conclusion: newFailure ? 'failure' : 'success', completed_at: later,
  });
  if (layout) tier3.referenced_workflows.push({ path: `example/repo/.github/workflows/nightly-suite.yml@${tip}` });
  const hasDatabase = newFailure || layout === 'direct';
  if (hasDatabase || layout?.endsWith('-skipped')) {
    tier3.referenced_workflows.push({ path: `example/repo/.github/workflows/deploy.yml@${tip}` });
  }
  const get = jest.fn(endpoint => {
    const url = new URL(endpoint, 'https://example.test');
    if (url.pathname === '/git/ref/heads/main') return { object: { sha: tip } };
    if (url.pathname === '/actions/workflows/main.yml/runs') return { workflow_runs: [] };
    if (url.pathname === '/actions/workflows/nightly.yml/runs') return { workflow_runs: [tier3] };
    if (url.pathname === '/actions/workflows/deploy.yml/runs') {
      return { workflow_runs: url.searchParams.get('branch') === 'main' ? [previous] : [] };
    }
    if (url.pathname === '/check-suites/141/check-runs') return checkHistory(oldJob);
    if (url.pathname === '/check-suites/143/check-runs') {
      const name = url.searchParams.get('check_name');
      const skipped = { skipped: 'tier3', 'direct-skipped': 'promote-dev', 'nested-skipped': 'tier3 / promote-dev' };
      if (name === skipped[layout]) return checkHistory(jobRecord(431, { name, conclusion: 'skipped' }));
      return name === newJob.name && hasDatabase ? checkHistory(newJob) : checkHistory();
    }
    if (url.pathname === '/actions/jobs/411') return oldJob;
    if (url.pathname === '/actions/jobs/431') return newJob;
    throw new Error('Unexpected endpoint');
  });
  const env = {
    GITHUB_SHA: tip, EXPECTED_SHA: tip, GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_RUN_ID: '44', GITHUB_RUN_ATTEMPT: '1',
    GITHUB_WORKFLOW_REF: 'example/repo/.github/workflows/main.yml@refs/heads/main',
  };
  await expect(evaluate(get, env, decision => decisions.push(decision))).resolves.toBe(result);
  expect(decisions).toEqual(expect.arrayContaining(['G3: dispatch SHA matched', 'G2: ' + detail
    + (result === 'refused' ? '; re-arm required' : '')]));
  await expect(evaluate(get, { ...env, GITHUB_SHA: stale, EXPECTED_SHA: stale }, () => {})).resolves.toBe('refused');
});

async function fixture({
  env, newer, previous, rerun, markerConclusion = 'success', deployConclusion, history, checkOverride, jobOverride,
} = {}) {
  const decisions = [];
  const jobs = history?.jobs ?? (previous ? {
    421: {
      conclusion: previous,
      steps: [
        ...(markerConclusion ? [{ name: marker, conclusion: markerConclusion }] : []),
        ...(deployConclusion ? [{ name: legacyStep, conclusion: deployConclusion }] : []),
      ],
    },
  } : {});
  const get = jest.fn(endpoint => {
    const url = new URL(endpoint, 'https://example.test');
    if (url.pathname === '/git/ref/heads/main') return { object: { sha: tip } };
    const workflow = /^\/actions\/workflows\/([^/]+)\/runs$/.exec(url.pathname)?.[1];
    if (workflow) {
      const branch = url.searchParams.get('branch');
      // main.yml deploys from main. Only the retired deploy.yml also applied from dev.
      expect(['main.yml main', 'nightly.yml main', 'deploy.yml main', 'deploy.yml dev']).toContain(`${workflow} ${branch}`);
      if (url.searchParams.has('event')) {
        expect(workflow).toBe('main.yml');
        expect(url.searchParams.get('event')).toBe('push');
        expect(url.searchParams.get('head_sha')).toBe(tip);
        return { workflow_runs: newer ? [newer] : [] };
      }
      const [start, end] = url.searchParams.get('created').split('..');
      expect(Date.parse(end) - Date.parse(start)).toBe(30 * 24 * 60 * 60 * 1000);
      if (workflow === 'nightly.yml' || (workflow === 'deploy.yml' && branch === 'main')) return { workflow_runs: [] };
      if (history) return { workflow_runs: history.runs[branch].map(withCheckSuite) };
      if (branch === 'dev') return { workflow_runs: [] };
      return { workflow_runs: previous ? [withCheckSuite({
        id: 42, run_attempt: rerun ? 2 : 1, status: 'completed', conclusion: 'failure', updated_at: failedAt,
      })] : [] };
    }
    const suite = /^\/check-suites\/(\d+)\/check-runs$/.exec(url.pathname);
    if (suite) {
      expect(url.searchParams.get('filter')).toBe('all');
      expect(url.searchParams.get('check_name')).toBe('database');
      const matching = Object.entries(jobs).map(([id, data]) => jobRecord(Number(id), data))
        .filter(job => job.run_id + 100 === Number(suite[1]));
      return { ...checkHistory(...matching), ...checkOverride };
    }
    const job = /^\/actions\/jobs\/(\d+)$/.exec(url.pathname);
    if (job && job[1] in jobs) {
      return jobRecord(Number(job[1]), { ...jobs[job[1]], ...jobOverride });
    }
    throw new Error('Unexpected endpoint');
  });
  const result = await evaluate(get, {
    GITHUB_SHA: tip, GITHUB_EVENT_NAME: 'push', RUN_NUMBER: '9',
    GITHUB_RUN_ID: rerun ? '42' : '43', GITHUB_RUN_ATTEMPT: rerun ? '2' : '1',
    ...env,
  }, decision => decisions.push(decision));
  return { result, decisions, get };
}

test.each([
  ['normal', {}, 'allow', 'G2: no previous apply found'],
  ['stale with no replacement', { env: { GITHUB_SHA: stale } }, 'allow', 'G1: no superseding push'],
  ['superseded by in-progress push', { env: { GITHUB_SHA: stale }, newer: inProgress },
    'superseded', 'G1: superseded by ' + tip],
  ['superseded by successful push', {
    env: { GITHUB_SHA: stale }, newer: { ...inProgress, status: 'completed', conclusion: 'success' },
  }, 'superseded', 'G1: superseded by ' + tip],
  ['replacement was cancelled', {
    env: { GITHUB_SHA: stale }, newer: { ...inProgress, status: 'completed', conclusion: 'cancelled' },
  }, 'refused', `G1: superseding run 43 for ${tip} was cancelled; dispatch expected_sha=${tip}`],
  ['red with an older re-arm', { previous: 'failure', env: { DEV_DB_REARMED_AT: '2025-12-31T00:00:00Z' } },
    'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['red with an equal re-arm', { previous: 'failure', env: { DEV_DB_REARMED_AT: failedAt } },
    'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['red re-armed', { previous: 'failure', env: { DEV_DB_REARMED_AT: later } }, 'allow', 'G2: re-armed after run 42'],
  ['red with a future re-arm', { previous: 'failure', env: { DEV_DB_REARMED_AT: '9999-12-31T00:00:00Z' } },
    'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['red with non-ISO re-arm', { previous: 'failure', env: { DEV_DB_REARMED_AT: '2026-01-02' } },
    'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['cancelled after apply attempt', { previous: 'cancelled' },
    'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['timed out after apply attempt', { previous: 'timed_out' },
    'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['interrupted with no recorded marker', {
    previous: 'cancelled', markerConclusion: 'skipped', deployConclusion: 'cancelled',
  }, 'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['cancelled between a successful deploy step and the marker', {
    previous: 'cancelled', markerConclusion: 'skipped', deployConclusion: 'success',
  }, 'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['legacy apply failed', { previous: 'failure', markerConclusion: null, deployConclusion: 'failure' },
    'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['legacy apply timed out', { previous: 'timed_out', markerConclusion: null, deployConclusion: 'timed_out' },
    'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['legacy apply succeeded', { previous: 'success', markerConclusion: null, deployConclusion: 'success' },
    'allow', 'G2: previous apply at run 42 concluded success'],
  ['earlier attempt of the same run failed', { previous: 'failure', rerun: true },
    'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['previous success', { previous: 'success' }, 'allow', 'G2: previous apply at run 42 concluded success'],
  ['failure without apply', { previous: 'failure', markerConclusion: 'skipped' }, 'allow', 'G2: no previous apply found'],
  ['dispatch expected SHA mismatch', { env: { GITHUB_EVENT_NAME: 'workflow_dispatch', EXPECTED_SHA: stale } },
    'refused', 'G3: expected_sha must equal both the main tip and github.sha'],
  ['dispatch run SHA mismatch', { env: { GITHUB_EVENT_NAME: 'workflow_dispatch', EXPECTED_SHA: tip, GITHUB_SHA: stale } },
    'refused', 'G3: expected_sha must equal both the main tip and github.sha'],
  ['dispatch SHA match', { env: { GITHUB_EVENT_NAME: 'workflow_dispatch', EXPECTED_SHA: tip } },
    'allow', 'G3: dispatch SHA matched'],
  ['missing re-arm variable', { previous: 'failure' }, 'refused', 'G2: previous apply failed at run 42; re-arm required'],
])('%s', async (_label, options, expected, decision) => {
  const { result, decisions, get } = await fixture(options);
  expect(result).toBe(expected);
  expect(decisions).toContain(decision);
  if (expected === 'superseded') {
    expect(get.mock.calls.every(([endpoint]) => !endpoint.includes('created='))).toBe(true);
  }
});

test('keeps earlier failed applies from the same run while excluding its current attempt', async () => {
  const { result, decisions } = await fixture({
    rerun: true,
    history: {
      runs: { main: [{ id: 42, run_attempt: 2 }], dev: [] },
      jobs: { 421: { conclusion: 'failure' }, 422: { completed_at: later } },
    },
  });
  expect(result).toBe('refused');
  expect(decisions).toContain('G2: previous apply failed at run 42; re-arm required');
});

test.each([
  [{ checkOverride: { total_count: 2 } }, 'Incomplete DEV database check history'],
  [{ jobOverride: { run_id: 43 } }, 'DEV database job does not match its check'],
])('refuses unverifiable DEV database history %j', async (options, message) => {
  await expect(fixture({ previous: 'failure', env: { DEV_DB_REARMED_AT: later }, ...options })).rejects.toThrow(message);
});

test.each([
  ['cancelled', 'allow'],
  ['skipped', 'allow'],
  ['startup_failure', 'allow'],
  ['success', 'refused'],
  ['failure', 'refused'],
  ['timed_out', 'refused'],
  ['action_required', 'refused'],
  ['neutral', 'refused'],
  ['stale', 'refused'],
].flatMap(([conclusion, expected]) => [1, 2].map(attempt => [conclusion, attempt, expected])))(
  'handles empty database history for a %s run at attempt %i', async (conclusion, attempt, expected) => {
    const { result, decisions } = await fixture({ history: {
      runs: { main: [{ id: 42, run_attempt: attempt, status: 'completed', conclusion, updated_at: later }], dev: [] },
      jobs: {},
    } });
    expect(result).toBe(expected);
    expect(decisions).toContain(expected === 'allow'
      ? 'G2: no previous apply found' : 'G2: previous apply failed at run 42; re-arm required');
  },
);

const activeStates = ['queued', 'waiting', 'pending', 'in_progress', 'requested'];

test.each(activeStates.flatMap(status => [1, 2].map(attempt => [status, attempt])))(
  'ignores a %s run at attempt %i with no database checks', async (status, attempt) => {
    const { result, decisions, get } = await fixture({ history: {
      runs: { main: [{ id: 42, run_attempt: attempt, status }], dev: [] },
      jobs: {},
    } });
    expect(result).toBe('allow');
    expect(decisions).toContain('G2: no previous apply found');
    expect(get).toHaveBeenCalledWith('/check-suites/142/check-runs?check_name=database&filter=all&per_page=100');
  },
);

test.each(activeStates)('defers a %s database check while honoring the earlier attempt', async status => {
  const { result, decisions, get } = await fixture({ history: {
    runs: { main: [{ id: 42, run_attempt: 2, status: 'in_progress' }], dev: [] },
    jobs: { 421: { conclusion: 'failure' }, 422: { status, conclusion: null, completed_at: null } },
  } });
  expect(result).toBe('refused');
  expect(decisions).toContain('G2: previous apply failed at run 42; re-arm required');
  expect(get).toHaveBeenCalledWith('/actions/jobs/421');
  expect(get).not.toHaveBeenCalledWith('/actions/jobs/422');
});

test.each([
  ['empty history with an undocumented conclusion', {}, 'Incomplete DEV database check history', latest, 'allow'],
  ['empty history with an equal re-arm', {}, 'Incomplete DEV database check history', later, 'refused'],
  ['a nonterminal check in a completed run', { 421: { status: 'in_progress' } },
    'Unknown DEV database check result', latest, 'allow'],
  ['a completed check without a completion time', { 421: { completed_at: null } },
    'Invalid database completion time', latest, 'allow'],
])('applies the re-arm cutoff to %s', async (_label, jobs, reason, rearmedAt, expected) => {
  const { result, decisions } = await fixture({ env: { DEV_DB_REARMED_AT: rearmedAt }, history: {
    runs: { main: [{ id: 42, run_attempt: 1, status: 'completed', conclusion: 'unknown', updated_at: later }], dev: [] },
    jobs,
  } });
  expect(result).toBe(expected);
  expect(decisions).toContain(`G2: ${reason} at run 42`);
  expect(decisions).toContain(expected === 'allow'
    ? 'G2: re-armed after run 42' : 'G2: previous apply failed at run 42; re-arm required');
});

test('refuses empty failed rerun history without a terminal timestamp', async () => {
  await expect(fixture({ env: { DEV_DB_REARMED_AT: latest }, history: {
    runs: { main: [{ id: 42, run_attempt: 2, status: 'completed', conclusion: 'failure' }], dev: [] },
    jobs: {},
  } })).rejects.toThrow('Incomplete DEV database check history');
});

test.each(['main', 'dev'])('a later failed rerun on %s takes precedence over a newer successful dispatch', async branch => {
  const dispatch = { id: 43, run_attempt: 1, status: 'completed', updated_at: '2026-01-01T00:02:00Z' };
  const push = { id: 42, run_attempt: 2, status: 'completed', updated_at: '2026-01-01T00:03:00Z' };
  const runs = branch === 'main' ? { main: [dispatch, push], dev: [] } : { main: [dispatch], dev: [push] };
  const { result, decisions, get } = await fixture({
    env: { GITHUB_RUN_ID: '44', DEV_DB_REARMED_AT: '2026-01-01T00:01:00Z' },
    history: { runs, jobs: {
      431: { conclusion: 'success', completed_at: '2026-01-01T00:02:00Z' },
      422: { conclusion: 'failure', completed_at: '2026-01-01T00:03:00Z' },
      421: { conclusion: 'failure', completed_at: failedAt },
    } },
  });
  expect(result).toBe('refused');
  expect(decisions).toContain('G2: previous apply failed at run 42; re-arm required');
  expect(get).toHaveBeenCalledWith('/actions/jobs/431');
  expect(get).toHaveBeenCalledWith('/actions/jobs/422');
});

test('reads only runs that can change the latest database apply across both branches', async () => {
  const oldRuns = Array.from({ length: 100 }, (_, index) => ({
    id: 100 + index, run_attempt: 1, status: 'completed', updated_at: failedAt,
  }));
  const successful = { id: 41, run_attempt: 1, status: 'completed', updated_at: latest };
  const tied = { id: 42, run_attempt: 1, status: 'completed', updated_at: later };
  const { result, decisions, get } = await fixture({
    history: {
      runs: { main: [successful, ...oldRuns.slice(0, 50)], dev: [tied, ...oldRuns.slice(50)] },
      jobs: { 411: { completed_at: later }, 421: { conclusion: 'failure', completed_at: later } },
    },
  });
  expect(result).toBe('refused');
  expect(decisions).toContain('G2: previous apply failed at run 42; re-arm required');
  expect(get.mock.calls.map(([endpoint]) => endpoint.split('?')[0])
    .filter(endpoint => endpoint.startsWith('/check-suites/') || endpoint.startsWith('/actions/jobs/')))
    .toEqual(['/check-suites/141/check-runs', '/actions/jobs/411', '/check-suites/142/check-runs', '/actions/jobs/421']);
});

test.each(['success', 'failure', 'cancelled', 'skipped', 'timed_out', 'action_required', 'neutral', 'stale', 'startup_failure'])(
  'ignores a completed %s database check when the job never started', async conclusion => {
    const { result, decisions, get } = await fixture({ history: {
      runs: { main: [{ id: 42, run_attempt: 2, status: 'completed', conclusion, updated_at: later }], dev: [] },
      jobs: { 422: { conclusion, steps: [], runner_id: 0, runner_name: '' } },
    } });
    expect(result).toBe('allow');
    expect(decisions).toContain('G2: no previous apply found');
    expect(get.mock.calls.filter(([endpoint]) => endpoint === '/actions/jobs/422'))
      .toEqual(conclusion === 'skipped' ? [] : [['/actions/jobs/422']]);
  },
);

test.each([
  ['success ties failure', { conclusion: 'failure', completed_at: later }, 'refused',
    'G2: previous apply failed at run 42; re-arm required'],
  ['success follows failure', { conclusion: 'failure', completed_at: failedAt }, 'allow',
    'G2: previous apply at run 41 concluded success'],
  ['steps omitted', { conclusion: 'failure', completed_at: latest, steps: undefined }, 'refused',
    'G2: previous apply failed at run 42; re-arm required'],
  ['steps is not an array', { conclusion: 'failure', completed_at: latest, steps: {} }, 'refused',
    'G2: previous apply failed at run 42; re-arm required'],
  ['malformed steps on a successful job', { conclusion: 'success', completed_at: latest, steps: {} }, 'refused',
    'G2: previous apply failed at run 42; re-arm required'],
  ['empty steps on a failed job', { conclusion: 'failure', completed_at: latest, steps: [] }, 'refused',
    'G2: previous apply failed at run 42; re-arm required'],
  ['failure with no runner and no steps', {
    conclusion: 'failure', completed_at: latest, started_at: later, steps: [], runner_id: 0, runner_name: '',
  }, 'allow', 'G2: previous apply at run 41 concluded success'],
  ['cancelled with null runner fields and no steps', {
    conclusion: 'cancelled', completed_at: latest, steps: [], runner_id: null, runner_name: null,
  }, 'allow', 'G2: previous apply at run 41 concluded success'],
  ['cancelled with no runner and a queue timestamp', {
    conclusion: 'cancelled', completed_at: latest, started_at: later, steps: [], runner_id: 0, runner_name: '',
  }, 'allow', 'G2: previous apply at run 41 concluded success'],
  ['unassigned job with explicitly unstarted steps', {
    conclusion: 'failure', completed_at: latest, runner_id: 0, runner_name: '', steps: [
      { name: legacyStep, status: 'queued', conclusion: null, started_at: null },
      { name: marker, status: 'completed', conclusion: 'skipped' },
    ],
  }, 'allow', 'G2: previous apply at run 41 concluded success'],
  ['unassigned job with an unresolved step that may have started', {
    conclusion: 'failure', completed_at: latest, runner_id: 0, runner_name: '',
    steps: [{ name: legacyStep, status: 'in_progress', conclusion: null, started_at: later }],
  }, 'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['cancelled with no steps recorded after a runner was assigned', {
    conclusion: 'cancelled', completed_at: latest, steps: [], runner_id: 27, runner_name: 'fixture-runner',
  }, 'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['failed with no steps recorded after a runner was assigned', {
    conclusion: 'failure', completed_at: latest, steps: [], runner_id: 27, runner_name: 'fixture-runner',
  }, 'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['failed with an invalid step record and no runner', {
    conclusion: 'failure', completed_at: latest, steps: [null], runner_id: 0, runner_name: '',
  }, 'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['cancelled with missing runner metadata', { conclusion: 'cancelled', completed_at: latest, steps: [] },
    'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['cancelled with missing steps and no runner', {
    conclusion: 'cancelled', completed_at: latest, steps: undefined, runner_id: null, runner_name: null,
  }, 'refused', 'G2: previous apply failed at run 42; re-arm required'],
  ['malformed steps on a failed job after re-arm', { conclusion: 'failure', completed_at: latest, steps: {} }, 'allow',
    'G2: re-armed after run 42', { DEV_DB_REARMED_AT: '2026-01-01T00:00:03Z' }],
])('%s', async (_label, job, expected, decision, env = {}) => {
  const { result, decisions } = await fixture({ env, history: {
    runs: { main: [{ id: 41, run_attempt: 1 }, { id: 42, run_attempt: 1 }], dev: [] },
    jobs: {
      421: job,
      411: { conclusion: 'success', completed_at: later },
    },
  } });
  expect(result).toBe(expected);
  expect(decisions).toContain(decision);
});

test('refuses when the GitHub result cap prevents a complete history scan', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-guard-'));
  const env = {
    GITHUB_EVENT_NAME: 'push', GITHUB_SHA: tip,
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), GITHUB_OUTPUT: path.join(dir, 'output'),
  };
  const fetchRequest = jest.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ object: { sha: tip } }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ total_count: 1000, workflow_runs: [] }) });
  const reportError = jest.spyOn(console, 'error').mockImplementation(() => {});
  const reportDecision = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await expect(guard(env, fetchRequest)).resolves.toBe(1);
    expect(fs.existsSync(env.GITHUB_OUTPUT)).toBe(false);
    const summary = fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
    expect(summary).toContain('history scan limit reached');
    expect(summary).not.toContain('no previous apply');
  } finally {
    reportError.mockRestore();
    reportDecision.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  ['at the main tip', tip, []],
  ['behind the main tip without a newer run', stale, []],
  ['behind the main tip with a newer run', stale, [inProgress]],
])('ignores a newer dev push when the main push is %s', async (_label, sha, replacements) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-guard-'));
  const env = {
    GITHUB_API_URL: 'https://example.test', GITHUB_REPOSITORY: 'example/repo',
    GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: sha, RUN_NUMBER: '9',
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), GITHUB_OUTPUT: path.join(dir, 'output'),
  };
  const newerDev = { ...inProgress, id: 44, run_number: 11, run_attempt: 1, head_sha: devTip, head_branch: 'dev' };
  const fetchRequest = jest.fn(async input => {
    const { pathname, searchParams } = new URL(input);
    if (pathname.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: tip } });
    if (pathname.endsWith('/git/ref/heads/dev')) return Response.json({ object: { sha: devTip } });
    if (pathname.includes('/actions/workflows/')) {
      if (searchParams.get('branch') === 'dev') {
        const runs = [withCheckSuite(newerDev)];
        if (searchParams.has('created')) runs.push(withCheckSuite({ id: 42, run_attempt: 1 }));
        return Response.json({ workflow_runs: runs });
      }
      return Response.json({ workflow_runs: searchParams.has('event') ? replacements : [] });
    }
    if (pathname.endsWith('/check-suites/144/check-runs')) {
      return Response.json(checkHistory(jobRecord(441, { status: 'in_progress', conclusion: null })));
    }
    if (pathname.endsWith('/check-suites/142/check-runs')) {
      return Response.json(checkHistory(jobRecord(421)));
    }
    if (pathname.endsWith('/actions/jobs/421')) return Response.json(jobRecord(421));
    throw new Error('Unexpected endpoint');
  });
  const reportDecision = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const superseded = replacements.length > 0;
    await expect(guard(env, fetchRequest)).resolves.toBe(0);
    expect(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe(`superseded=${superseded}\n`);
    const summary = fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
    const requests = fetchRequest.mock.calls.map(([url]) => new URL(url));
    expect(requests.filter(({ pathname }) => pathname.includes('/git/ref/heads/')).map(({ pathname }) => pathname))
      .toEqual(['/repos/example/repo/git/ref/heads/main']);
    const branchQueries = requests.map(({ searchParams }) => searchParams).filter(params => params.has('branch'));
    if (sha !== tip) {
      const mainQuery = branchQueries.shift();
      expect(mainQuery.get('branch')).toBe('main');
      expect(mainQuery.get('event')).toBe('push');
      expect(mainQuery.get('head_sha')).toBe(tip);
    }
    if (superseded) {
      expect(summary).toContain(`G1: superseded by ${tip}`);
      expect(summary).not.toContain('G2:');
      expect(branchQueries).toEqual([]);
    } else {
      expect(summary).toContain('G1: no superseding push');
      expect(summary).toContain('G2: previous apply at run 42 concluded success');
      // main.yml, then the retired nightly.yml and deploy.yml histories.
      expect(branchQueries.map(params => params.get('branch'))).toEqual(['main', 'main', 'main', 'dev']);
      expect(branchQueries.every(params => params.has('created'))).toBe(true);
    }
  } finally {
    reportDecision.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fails closed on invalid JSON without publishing the response body or query', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-guard-'));
  const env = {
    GITHUB_API_URL: 'https://example.test', GITHUB_REPOSITORY: 'example/repo',
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: tip, EXPECTED_SHA: tip,
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), GITHUB_OUTPUT: path.join(dir, 'output'),
  };
  const body = 'unexpected response content';
  const fetchRequest = jest.fn()
    .mockResolvedValueOnce(Response.json({ object: { sha: tip } }))
    .mockResolvedValueOnce(new Response(body));
  const reportError = jest.spyOn(console, 'error').mockImplementation(() => {});
  const reportDecision = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await expect(guard(env, fetchRequest)).resolves.toBe(1);
    expect(fs.existsSync(env.GITHUB_OUTPUT)).toBe(false);
    expect(fetchRequest.mock.calls[1][0]).toContain('?branch=main&created=');
    const message = 'Guard could not verify GitHub deployment state: invalid JSON from /actions/workflows/main.yml/runs';
    const summary = fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
    expect(summary).toContain(`- ${message}\n`);
    expect(summary).not.toContain(body);
    expect(reportError.mock.calls).toEqual([[`::error::${message}`]]);
  } finally {
    reportError.mockRestore();
    reportDecision.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  ['HTTP error', new Response(null, { status: 500 }), 'GitHub API returned HTTP 500 for /git/ref/heads/main'],
  ['missing main ref', new Response(null, { status: 404 }), 'GitHub API returned HTTP 404 for /git/ref/heads/main'],
  ['malformed main SHA', Response.json({ object: { sha: [tip] } }), 'Invalid main tip'],
  ['network error', null, 'GitHub API read failed for /git/ref/heads/main: Connection failed for [redacted]'],
])('fails closed on %s without publishing a deployment output', async (_label, response, detail) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-guard-'));
  const env = {
    GH_TOKEN: ['example', 'value'].join('-'),
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: tip,
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
    GITHUB_OUTPUT: path.join(dir, 'output'),
  };
  const fetchRequest = jest.fn();
  if (response) fetchRequest.mockResolvedValueOnce(response);
  else fetchRequest.mockRejectedValueOnce(new Error('Connection failed for ' + env.GH_TOKEN));
  const reportError = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(guard(env, fetchRequest)).resolves.toBe(1);
    expect(fetchRequest).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(env.GITHUB_OUTPUT)).toBe(false);
    const message = `Guard could not verify GitHub deployment state: ${detail}`;
    expect(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')).toBe(`## DEV database guard\n\n- ${message}\n`);
    expect(reportError).toHaveBeenCalledWith(`::error::${message}`);
  } finally {
    reportError.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('counts completed migrations across a retry and redacts the project ref', () => {
  const ref = 'abcdefghijklmnopqrst';
  const report = summarize([
    'Applying migration 20260101000000_first.sql...',
    'Applying migration 20260102000000_second.sql...',
    'ERROR: synthetic database error',
    '::warning::Supabase db push failed with SQLSTATE 40P01 while applying 20260102000000_second.sql.',
    'Applying migration 20260102000000_second.sql...',
    'Applying migration 20260103000000_' + ref + '.sql...',
  ].join('\n'), '0', '12', { GITHUB_SHA: tip, SUPABASE_PROJECT_REF: ref });
  expect(report).toContain('Migrations applied: 3');
  expect(report).toContain('First migration: `20260101000000_first.sql`');
  expect(report).toContain('Last migration: Redacted');
  expect(report).toContain('40P01 retries: 1');
  expect(report).toContain('12s');
  expect(report).toContain(tip);
  expect(report).not.toContain(ref);
});

test('holds every database push behind the guard and skips app deploys when superseded', () => {
  const { jobs } = yaml.parse(fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows/main.yml'), 'utf8'));
  const { steps, outputs, concurrency } = jobs.database;
  const guard = steps.findIndex(step => step.id === 'apply_guard');
  expect(guard).toBeGreaterThanOrEqual(0);
  expect(steps[guard].run).toBe('node scripts/deploy/apply-guard.cjs');
  const prepareDevEdge = "steps.guard.outputs.configured == 'true' && steps.apply_guard.outputs.superseded == 'false'";
  for (const step of steps.filter(step => step.uses || step.id === 'apply_guard')) {
    const preparesEdge = ['pinned-deno', 'ci-workspace-dependencies', 'pinned-supabase']
      .some(action => step.uses === `./.github/actions/${action}`);
    if (preparesEdge) expect(steps.indexOf(step)).toBeGreaterThan(guard);
    expect(step.if).toBe(preparesEdge ? prepareDevEdge : "steps.guard.outputs.configured == 'true'");
  }
  const pushes = steps.filter(step => step.run?.includes('"$cli" db push'));
  expect(pushes.length).toBeGreaterThan(0);
  for (const step of pushes) {
    expect(steps.indexOf(step)).toBeGreaterThan(guard);
    expect(step.if).toContain("steps.apply_guard.outcome == 'success'");
    expect(step.if).toContain("steps.apply_guard.outputs.superseded == 'false'");
  }
  expect(pushes[0].run).toMatch(/trap 'rm -f "\$deploy_temp\/edge\.env"\n[\s\S]+?apply-guard\.cjs summarize[^\n]+\|\|/);
  expect(outputs.superseded).toContain('steps.apply_guard.outputs.superseded');
  // DEV diagnostics in the scheduled workflow take the same lock.
  expect(concurrency).toEqual({ group: 'dev-release', 'cancel-in-progress': false, queue: 'max' });
  expect(jobs['stg-database'].concurrency).toEqual({ group: 'deploy-stg-database', 'cancel-in-progress': false });
  expect(jobs['stg-database'].steps).toEqual(steps);
  for (const app of ['console', 'portal', 'landing', 'ingress']) {
    expect(jobs[app].if).toContain("needs.database.outputs.superseded != 'true'");
  }
});
