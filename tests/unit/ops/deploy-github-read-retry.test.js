const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { guard } = require('../../../scripts/deploy/apply-guard.cjs');

const sha = 'a'.repeat(40);
let dir;
let env;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'deploy-github-read-'));
  env = {
    GITHUB_API_URL: 'https://example.test',
    GITHUB_REPOSITORY: 'example/repo',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_SHA: sha,
    GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    GITHUB_OUTPUT: join(dir, 'output'),
  };
  jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  rmSync(dir, { recursive: true });
});

function githubRead() {
  return jest.fn(async url => url.endsWith('/git/ref/heads/main')
    ? Response.json({ object: { sha } })
    : Response.json({ workflow_runs: [] }));
}

test('recovers when a GitHub API read returns HTTP 500 once', async () => {
  const fetchRequest = githubRead().mockResolvedValueOnce(new Response(null, { status: 500 }));
  const result = guard(env, fetchRequest);
  await jest.advanceTimersByTimeAsync(999);
  expect(fetchRequest).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toBe(0);
  expect(fetchRequest.mock.calls[1][0]).toBe(fetchRequest.mock.calls[0][0]);
  expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('superseded=false\n');
});

test.each([
  [500, 3, 3000],
  [404, 1, 0],
])('fails closed on persistent HTTP %i after %i attempts', async (status, attempts, wait) => {
  const fetchRequest = jest.fn(async () => new Response(null, { status }));
  const result = guard(env, fetchRequest);
  if (wait) {
    await jest.advanceTimersByTimeAsync(1000);
    expect(fetchRequest).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1999);
    expect(fetchRequest).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
  }
  await expect(result).resolves.toBe(1);
  expect(fetchRequest).toHaveBeenCalledTimes(attempts);
  expect(existsSync(env.GITHUB_OUTPUT)).toBe(false);
  expect(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')).toContain(`GitHub API returned HTTP ${status}`);
});

test.each([
  [429, '5'],
  [503, 'Thu, 01 Jan 2026 00:00:05 GMT'],
])('honors Retry-After for HTTP %i with %s', async (status, header) => {
  const fetchRequest = githubRead().mockResolvedValueOnce(new Response(null, { status, headers: { 'Retry-After': header } }));
  const result = guard(env, fetchRequest);
  await jest.advanceTimersByTimeAsync(4999);
  expect(fetchRequest).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toBe(0);
});

test('caps Retry-After at 60 seconds', async () => {
  const response = new Response(null, { status: 429, headers: { 'Retry-After': '300' } });
  const fetchRequest = githubRead().mockResolvedValueOnce(response);
  const result = guard(env, fetchRequest);
  await jest.advanceTimersByTimeAsync(59_999);
  expect(fetchRequest).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toBe(0);
});
