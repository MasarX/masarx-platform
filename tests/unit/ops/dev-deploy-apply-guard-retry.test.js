const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { guard } = require('../../../scripts/deploy/apply-guard.cjs');

const tip = 'a'.repeat(40);
let dir;
let env;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apply-guard-retry-'));
  env = {
    GITHUB_API_URL: 'https://example.test',
    GITHUB_REPOSITORY: 'example/repo',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_SHA: tip,
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
    GITHUB_OUTPUT: path.join(dir, 'output'),
    GH_TOKEN: ['synthetic', 'value'].join('-'),
  };
  jest.useFakeTimers();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  fs.rmSync(env.GITHUB_OUTPUT, { force: true });
  fs.rmSync(env.GITHUB_STEP_SUMMARY, { force: true });
  fs.rmdirSync(dir);
});

function githubFetch() {
  return jest.fn(async url => url.endsWith('/git/ref/heads/main')
    ? Response.json({ object: { sha: tip } })
    : Response.json({ workflow_runs: [] }));
}

test.each([
  new TypeError('terminated'),
  new TypeError('fetch failed'),
  new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) }),
  new Error('socket hang up'),
  new DOMException('request aborted', 'AbortError'),
  new DOMException('request timed out', 'TimeoutError'),
  new TypeError('fetch failed', { cause: new Error('unexpected redirect') }),
])('stops immediately on a failed GET (case %#): %s', async error => {
  const fetchRequest = githubFetch().mockRejectedValueOnce(error);
  await expect(guard(env, fetchRequest)).resolves.toBe(1);
  expect(fetchRequest).toHaveBeenCalledTimes(1);
  expect(fetchRequest.mock.calls[0][1]).toMatchObject({ method: 'GET', redirect: 'error' });
  expect(jest.getTimerCount()).toBe(0);
  expect(console.log).not.toHaveBeenCalled();
  expect(fs.existsSync(env.GITHUB_OUTPUT)).toBe(false);
  expect(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')).toContain(
    `GitHub API read failed for /git/ref/heads/main: ${error.cause?.code || error.message}`,
  );
});

test('stops on a dropped response body without repeating earlier decisions', async () => {
  const fetchRequest = githubFetch()
    .mockResolvedValueOnce(Response.json({ object: { sha: tip } }))
    .mockResolvedValueOnce({ ok: true, json: async () => { throw new TypeError('terminated'); } });
  await expect(guard(env, fetchRequest)).resolves.toBe(1);
  expect(fetchRequest).toHaveBeenCalledTimes(2);
  expect(fs.existsSync(env.GITHUB_OUTPUT)).toBe(false);
  expect(console.log.mock.calls).toEqual([
    ['G1: no superseding push'],
    ['G3: not applicable to push'],
  ]);
  expect(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')).toContain(
    'GitHub API read failed for /actions/workflows/deploy.yml/runs: terminated',
  );
});

test('bounds the first read and redacts its failure in the summary and annotation', async () => {
  const timeout = jest.spyOn(AbortSignal, 'timeout');
  const fetchRequest = githubFetch().mockRejectedValueOnce(new Error(`terminated\r\n${env.GH_TOKEN}`));
  await expect(guard(env, fetchRequest)).resolves.toBe(1);
  expect(fetchRequest).toHaveBeenCalledTimes(1);
  expect(timeout.mock.calls).toEqual([[15_000]]);
  expect(jest.getTimerCount()).toBe(0);
  expect(console.log).not.toHaveBeenCalled();
  expect(fs.existsSync(env.GITHUB_OUTPUT)).toBe(false);
  const message = 'Guard could not verify GitHub deployment state: GitHub API read failed for /git/ref/heads/main: terminated [redacted]';
  expect(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')).toBe(`## DEV database guard\n\n- ${message}\n`);
  expect(console.error.mock.calls).toEqual([[`::error::${message}`]]);
});

test.each([403, 404, 408, 429, 502, 503, 504])('fails closed on HTTP %i after one GET', async status => {
  const fetchRequest = githubFetch().mockResolvedValueOnce(new Response(null, {
    status, headers: { 'Retry-After': '1' },
  }));
  await expect(guard(env, fetchRequest)).resolves.toBe(1);
  expect(fetchRequest).toHaveBeenCalledTimes(1);
  expect(fetchRequest.mock.calls[0][1].method).toBe('GET');
  expect(jest.getTimerCount()).toBe(0);
  expect(console.log).not.toHaveBeenCalled();
  expect(fs.existsSync(env.GITHUB_OUTPUT)).toBe(false);
  expect(console.error).toHaveBeenCalledWith(
    `::error::Guard could not verify GitHub deployment state: GitHub API returned HTTP ${status} for /git/ref/heads/main`,
  );
});
