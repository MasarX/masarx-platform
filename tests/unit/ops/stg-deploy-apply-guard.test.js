const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { guard, summarize } = require('../../../scripts/deploy/apply-guard.cjs');

const sha = 'a'.repeat(40);
const day = 24 * 60 * 60 * 1000;
const now = Date.parse('2026-02-01T00:00:00Z');
const daysAgo = days => new Date(now - days * day).toISOString();
const devEnv = {
  GITHUB_REF: 'refs/heads/main',
  GITHUB_WORKFLOW_REF: 'example/repo/.github/workflows/main.yml@refs/heads/main',
  DEPLOY_ENV: 'dev',
};
const stgEnv = {
  GITHUB_REF: 'refs/tags/v1.0.0-rc.2',
  GITHUB_WORKFLOW_REF: 'example/repo/.github/workflows/main.yml@refs/tags/v1.0.0-rc.2',
  DEPLOY_ENV: 'stg',
};

let dir;
let env;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-guard-stg-'));
  env = {
    GITHUB_API_URL: 'https://example.test',
    GITHUB_REPOSITORY: 'example/repo',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_SHA: sha,
    GITHUB_RUN_ID: '3',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
    GITHUB_OUTPUT: path.join(dir, 'output'),
  };
  jest.spyOn(Date, 'now').mockReturnValue(now);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function githubFetch(devConclusion, stgConclusion, jobOverride = {}, stgRunOverride = {}) {
  const tagSha = 'b'.repeat(40);
  const history = [
    { id: 1, workflow: 'deploy.yml', branch: 'main', age: 3, name: 'database', conclusion: devConclusion },
    { id: 2, workflow: 'main.yml', branch: 'v1.0.0-rc.1', age: 2, name: 'stg-database', conclusion: stgConclusion },
  ];
  const jobFor = run => ({
    id: run.id + 20, run_id: run.id, run_attempt: 1, head_sha: sha,
    name: run.name, status: 'completed', conclusion: run.conclusion, completed_at: daysAgo(run.age),
    steps: [{ name: 'Record database push attempt', conclusion: 'success' }],
  });
  return jest.fn(async input => {
    const { pathname, searchParams } = new URL(input);
    if (pathname.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha } });
    if (pathname.endsWith('/git/ref/tags/v1.0.0-rc.2')) {
      return Response.json({ object: { type: 'tag', sha: tagSha } });
    }
    if (pathname.endsWith('/git/tags/' + tagSha)) return Response.json({ object: { type: 'commit', sha } });
    if (pathname.endsWith('/compare/' + sha + '...' + sha)) return Response.json({ status: 'identical' });
    const workflow = /\/actions\/workflows\/([^/]+)\/runs$/.exec(pathname)?.[1];
    if (workflow) {
      const branch = searchParams.get('branch');
      const [start, end] = searchParams.get('created').split('..').map(Date.parse);
      const runs = history.filter(run => run.workflow === workflow && (!branch || run.branch === branch)
        && now - run.age * day >= start && now - run.age * day <= end);
      return Response.json({ workflow_runs: runs.map(run => ({
        id: run.id, run_attempt: 1, check_suite_id: run.id + 10, head_sha: sha,
        status: 'completed', conclusion: run.conclusion, updated_at: daysAgo(run.age),
        ...(workflow === 'main.yml' && stgRunOverride),
      })) });
    }
    const suite = /\/check-suites\/(\d+)\/check-runs$/.exec(pathname)?.[1];
    if (suite) {
      const run = history.find(row => row.id + 10 === Number(suite));
      expect(searchParams.get('check_name')).toBe(run.name);
      expect(searchParams.get('filter')).toBe('all');
      if (run.conclusion === 'startup_failure') return Response.json({ total_count: 0, check_runs: [] });
      const { id, head_sha, name, status, conclusion, completed_at } = jobFor(run);
      return Response.json({ total_count: 1, check_runs: [{
        id, head_sha, name, status, conclusion, completed_at,
        app: { slug: 'github-actions' }, check_suite: { id: Number(suite) },
      }] });
    }
    const jobId = /\/actions\/jobs\/(\d+)$/.exec(pathname)?.[1];
    const run = history.find(row => row.id + 20 === Number(jobId));
    if (run) return Response.json({ ...jobFor(run), ...jobOverride });
    throw new Error('Unexpected endpoint');
  });
}

const devHistories = [['main.yml', 'main'], ['nightly.yml', 'main'], ['deploy.yml', 'main'], ['deploy.yml', 'dev']];
const stgHistory = [['main.yml', null]];

function expectHistory(fetchRequest, histories, days) {
  const urls = fetchRequest.mock.calls.map(([url]) => new URL(url));
  const history = urls.filter(url => url.searchParams.has('created'));
  const range = [daysAgo(days), daysAgo(0)].map(value => value.replace('.000Z', 'Z')).join('..');
  expect(history.map(({ pathname, searchParams }) => [
    pathname, searchParams.get('branch'), searchParams.get('created'),
  ])).toEqual(histories.map(([workflow, branch]) => [`/repos/example/repo/actions/workflows/${workflow}/runs`, branch, range]));
}

function summary() {
  return fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
}

test('staging history reads the caller workflow and counts its staging database job', async () => {
  const fetchRequest = githubFetch('failure', 'success');
  await expect(guard({ ...env, ...stgEnv }, fetchRequest)).resolves.toBe(0);
  expectHistory(fetchRequest, stgHistory, 30);
  expect(summary()).toContain('## STG database guard\n\n');
  expect(summary()).toContain('G2: previous apply at run 2 concluded success');
  const requested = fetchRequest.mock.calls.map(([url]) => new URL(url).pathname);
  expect(requested.slice(-2)).toEqual(['/repos/example/repo/check-suites/12/check-runs', '/repos/example/repo/actions/jobs/22']);
  expect(summarize('', '0', '1', { ...env, ...stgEnv })).toMatch(/^## STG database apply\n\n/);
});

test.each([undefined, ''])('DEV defaults to 30 days for %p and ignores staging re-arm on push', async days => {
  const fetchRequest = githubFetch('failure', 'failure');
  await expect(guard({
    ...env, ...devEnv, DEV_DB_REARMED_AT: daysAgo(2), DB_REARMED_AT: daysAgo(4), DB_APPLY_HISTORY_DAYS: days,
  }, fetchRequest)).resolves.toBe(0);
  expectHistory(fetchRequest, devHistories, 30);
  expect(summary()).toBe([
    '## DEV database guard', '', '- G1: no superseding push',
    '- G3: not applicable to push', '- G2: re-armed after run 1', '',
  ].join('\n'));
  expect(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('superseded=false\nrearmed=true\n');
});

test.each([
  ['push', '1', 'G2: no previous apply found'],
  ['workflow_dispatch', '400', 'G2: previous apply at run 1 concluded success'],
])('DEV %s queries current and retired deploy histories for the configured %s days', async (event, days, decision) => {
  const fetchRequest = githubFetch('success', 'failure');
  await expect(guard({
    ...env, ...devEnv, GITHUB_EVENT_NAME: event, EXPECTED_SHA: sha, DB_APPLY_HISTORY_DAYS: days,
  }, fetchRequest)).resolves.toBe(0);
  expectHistory(fetchRequest, devHistories, Number(days));
  expect(summary()).toContain(decision);
});

test('staging fails closed when a database job does not match its check', async () => {
  const fetchRequest = githubFetch('success', 'success', { run_id: 1 });
  await expect(guard({ ...env, ...stgEnv, DB_REARMED_AT: daysAgo(1) }, fetchRequest)).resolves.toBe(1);
  expect(summary()).toContain('staging database job does not match its check');
  expect(fs.existsSync(env.GITHUB_OUTPUT)).toBe(false);
});

test.each([
  ['a failed job without a runner', 'failure', { runner_id: 0, runner_name: '', steps: [] }],
  ['a startup failure before jobs were created', 'startup_failure', {}],
  ['a startup failure on a rerun without database checks', 'startup_failure', {}, { run_attempt: 2 }],
  ['a pending rerun without database checks', 'startup_failure', {}, { run_attempt: 2, status: 'pending', conclusion: null }],
])('staging ignores %s', async (_label, conclusion, jobOverride, runOverride = {}) => {
  const fetchRequest = githubFetch('success', conclusion, jobOverride, runOverride);
  await expect(guard({ ...env, ...stgEnv }, fetchRequest)).resolves.toBe(0);
  expect(summary()).toContain('G2: no previous apply found');
  expect(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('superseded=false\n');
});

test.each([
  ['skipped', undefined, 0, 'G2: no previous apply found'],
  ['missing', undefined, 1, 'G2: previous apply failed at run 2; re-arm required'],
  ['missing', daysAgo(1), 0, 'G2: re-armed after run 2'],
])('treats a staging run with %s database checks and re-arm %s as its evidence allows', async (checks, rearmedAt, status, decision) => {
  const baseFetch = githubFetch('success', 'failure');
  const fetchRequest = jest.fn(async url => {
    const { pathname, searchParams } = new URL(url);
    if (!pathname.endsWith('/check-suites/12/check-runs')) return baseFetch(url);
    expect(searchParams.get('check_name')).toBe('stg-database');
    if (checks === 'missing') return Response.json({ total_count: 0, check_runs: [] });
    return Response.json({ total_count: 1, check_runs: [{
      id: 22, head_sha: sha, name: 'stg-database', status: 'completed', conclusion: checks,
      app: { slug: 'github-actions' }, check_suite: { id: 12 },
    }] });
  });
  await expect(guard({ ...env, ...stgEnv, DB_REARMED_AT: rearmedAt }, fetchRequest)).resolves.toBe(status);
  expect(summary()).toContain(decision);
  expect(summary().includes('Incomplete staging database check history')).toBe(checks === 'missing');
  expect(fs.existsSync(env.GITHUB_OUTPUT)).toBe(status === 0);
});

test.each([
  [undefined, 1, 'G2: previous apply failed at run 2; re-arm required'],
  [daysAgo(1), 0, 'G2: re-armed after run 2'],
])('tag re-arm uses DB_REARMED_AT (%s)', async (rearmedAt, status, decision) => {
  await expect(guard({
    ...env, ...stgEnv, DEV_DB_REARMED_AT: daysAgo(1), DB_REARMED_AT: rearmedAt,
  }, githubFetch('success', 'failure'))).resolves.toBe(status);
  expect(summary()).toContain(decision);
});

test('a custom staging history window excludes runs older than the window', async () => {
  const fetchRequest = githubFetch('success', 'failure');
  await expect(guard({
    ...env, ...stgEnv, DB_APPLY_HISTORY_DAYS: '1',
  }, fetchRequest)).resolves.toBe(0);
  expectHistory(fetchRequest, stgHistory, 1);
  expect(summary()).toContain('G2: no previous apply found');
});

describe.each([
  ['staging tag', stgEnv],
  ['DEV push', devEnv],
  ['DEV stale push', { ...devEnv, GITHUB_SHA: 'c'.repeat(40) }],
  ['DEV dispatch', { ...devEnv, GITHUB_EVENT_NAME: 'workflow_dispatch', EXPECTED_SHA: sha }],
])('%s history validation', (_label, target) => {
  test.each([
    '0', '-2', '2.5', 'invalid', ' ', ' 1', '1 ', '01', '401', '30000', '99999999', '999999999999999999999',
  ])('refuses invalid history days %p before querying runs', async days => {
    const fetchRequest = githubFetch('success', 'success');
    await expect(guard({ ...env, ...target, DB_APPLY_HISTORY_DAYS: days }, fetchRequest)).resolves.toBe(1);
    expect(fetchRequest).toHaveBeenCalledTimes(1);
    expect(fetchRequest.mock.calls[0][0]).toMatch(/\/git\/ref\/heads\/main$/);
    expect(summary()).toContain('DB_APPLY_HISTORY_DAYS must be a positive whole number of days, at most 400');
    expect(fs.existsSync(env.GITHUB_OUTPUT)).toBe(false);
  });
});

test('refuses a malformed workflow ref before querying history', async () => {
  const fetchRequest = githubFetch('success', 'success');
  await expect(guard({ ...env, ...stgEnv, GITHUB_WORKFLOW_REF: 'main.yml' }, fetchRequest)).resolves.toBe(1);
  expect(fetchRequest).not.toHaveBeenCalled();
  expect(summary()).toContain('Invalid GITHUB_WORKFLOW_REF');
});
