const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { guard } = require('../../../scripts/deploy/apply-guard.cjs');

const sha = 'a'.repeat(40);
const tip = 'b'.repeat(40);
const tagSha = 'c'.repeat(40);
const tag = 'v1.2.3-rc.4';

let dir;
let env;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stg-release-ref-'));
  env = {
    GITHUB_API_URL: 'https://example.test',
    GITHUB_REPOSITORY: 'example/repo',
    GITHUB_REF: 'refs/tags/' + tag,
    GITHUB_WORKFLOW_REF: 'example/repo/.github/workflows/deploy-stg.yml@refs/tags/' + tag,
    GITHUB_EVENT_NAME: 'push',
    GITHUB_SHA: sha,
    DEPLOY_ENV: 'stg',
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
    GITHUB_OUTPUT: path.join(dir, 'output'),
  };
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-02-01T00:00:00Z'));
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function githubFetch({
  ref = { type: 'tag', sha: tagSha },
  target = { type: 'commit', sha },
  comparison = 'ahead',
} = {}) {
  return jest.fn(async input => {
    const { pathname, searchParams } = new URL(input);
    const endpoint = pathname.slice('/repos/example/repo'.length);
    switch (endpoint) {
      case '/git/ref/heads/main': return Response.json({ object: { sha: tip } });
      case '/git/ref/tags/' + tag: return Response.json({ object: ref });
      case '/git/tags/' + tagSha: return Response.json({ object: target });
      case '/compare/' + sha + '...' + tip: return Response.json({ status: comparison });
      case '/actions/workflows/deploy-stg.yml/runs':
        expect(searchParams.has('created')).toBe(true);
        expect(searchParams.has('branch')).toBe(false);
        return Response.json({ workflow_runs: [] });
      default: throw new Error('Unexpected endpoint: ' + endpoint);
    }
  });
}

test.each([
  ['a lightweight tag', {}, { ref: { type: 'commit', sha } }, 'release candidate tag must be annotated'],
  ['a malformed name', { GITHUB_REF: 'refs/tags/v01.2.3-rc.4' }, {}, 'tag must be a numbered release candidate'],
  ['a plain version tag', { GITHUB_REF: 'refs/tags/v1.2.3' }, {}, 'tag must be a numbered release candidate'],
  ['an RC numbered zero', { GITHUB_REF: 'refs/tags/v1.2.3-rc.0' }, {}, 'tag must be a numbered release candidate'],
  ['a tag for another commit', {}, { target: { type: 'commit', sha: tip } }, 'release candidate tag must resolve to github.sha'],
  ['a dispatch with a different expected SHA', { GITHUB_EVENT_NAME: 'workflow_dispatch', EXPECTED_SHA: tip },
    {}, 'expected_sha must equal github.sha'],
  ['a commit outside main', {}, { comparison: 'diverged' }, 'release commit is not on main'],
])('the staging release guard refuses %s', async (_name, inputs, fixtures, reason) => {
  const fetchRequest = githubFetch(fixtures);
  await expect(guard({ ...env, ...inputs }, fetchRequest)).resolves.toBe(1);
  expect(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')).toContain('- G3: ' + reason);
  expect(fs.existsSync(env.GITHUB_OUTPUT)).toBe(false);
  expect(fetchRequest.mock.calls.some(([url]) => url.includes('/workflows/deploy-stg.yml/'))).toBe(false);
});

test.each([
  ['tag push', {}, 'G3: expected_sha was not supplied'],
  ['tag dispatch', { GITHUB_EVENT_NAME: 'workflow_dispatch', EXPECTED_SHA: sha },
    'G3: expected_sha matched github.sha'],
])('the staging release guard admits a verified %s', async (_name, inputs, dispatchDecision) => {
  const fetchRequest = githubFetch();
  await expect(guard({ ...env, ...inputs }, fetchRequest)).resolves.toBe(0);
  expect(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8')).toBe('superseded=false\n');
  expect(fs.readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')).toBe([
    '## STG database guard', '',
    '- G1: not applicable to tag refs',
    '- G3: release candidate tag name matched',
    '- G3: release candidate tag is annotated',
    '- G3: release candidate tag resolves to github.sha',
    '- ' + dispatchDecision,
    '- G3: release commit is on main',
    '- G2: no previous apply found',
    '',
  ].join('\n'));
  expect(fetchRequest.mock.calls).toHaveLength(5);
});
