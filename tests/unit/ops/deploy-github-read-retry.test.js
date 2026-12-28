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

test('reads the tip and each current and retired deploy history once on success', async () => {
  const fetchRequest = githubRead();
  await expect(guard(env, fetchRequest)).resolves.toBe(0);
  expect(fetchRequest.mock.calls.map(([url]) => {
    const { pathname, searchParams } = new URL(url);
    return searchParams.get('branch') || pathname;
  })).toEqual(['/repos/example/repo/git/ref/heads/main', 'main', 'main', 'main', 'dev']);
  expect(readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('superseded=false\n');
});

test.each([
  [500, null],
  [404, null],
  [429, '5'],
  [503, 'Thu, 01 Jan 2026 00:00:05 GMT'],
  [429, '300'],
])('fails on the first HTTP %i even with Retry-After %s', async (status, header) => {
  const headers = header ? { 'Retry-After': header } : {};
  const fetchRequest = githubRead().mockResolvedValueOnce(new Response(null, { status, headers }));
  await expect(guard(env, fetchRequest)).resolves.toBe(1);
  expect(fetchRequest).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
  expect(existsSync(env.GITHUB_OUTPUT)).toBe(false);
  expect(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')).toContain(`GitHub API returned HTTP ${status}`);
});
