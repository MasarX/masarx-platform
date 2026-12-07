const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');

const workflow = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/release-on-tag.yml'), 'utf8'));
const { publish } = workflow.jobs;
const verifier = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/verify-release-tag.yml'), 'utf8'));
const { verify } = verifier.jobs;
const tagGate = readFileSync(resolve(__dirname, '../../../scripts/deploy/verify-release-tag.sh'), 'utf8');
const tagChecks = tagGate.split('\nif ! sha=')[0];
const stage = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/deploy-stg.yml'), 'utf8'));
const deploy = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/deploy.yml'), 'utf8'));
const bash = process.platform === 'win32' ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
let repo;

function git(...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'release-tag-fixture-'));
  git('init', '--initial-branch=main');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-m', 'fixture');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
});

afterAll(() => {
  if (repo) rmSync(repo, { recursive: true, force: true });
});

const formatError = 'requires a version tag or a numbered release-candidate tag';

test.each([
  ['a version tag', 'v0.2.0', true, 0, 'kind=version'],
  ['a release-candidate tag', 'v0.2.0-rc.1', true, 0, 'kind=rc'],
  ['a release candidate on staging', 'v0.2.0-rc.3', true, 0, 'kind=rc', { candidateOnly: 'true' }],
  ['a version tag on staging', 'v0.2.7', true, 1, 'Staging requires a numbered release-candidate tag',
    { candidateOnly: 'true' }],
  ['a lightweight tag', 'v0.2.1', false, 1, 'requires an annotated tag'],
  ['a version with a leading zero', 'v00.2.0', true, 1, formatError],
  ['an unnumbered candidate', 'v0.2.0-rc', true, 1, formatError],
  ['a candidate numbered zero', 'v0.2.0-rc.0', true, 1, formatError],
  ['a candidate number with a leading zero', 'v0.2.0-rc.01', true, 1, formatError],
  ['a beta tag', 'v0.2.0-beta.1', true, 1, formatError],
  ['a four-part version', 'v0.2.0.1', true, 1, formatError],
  ['a lightweight candidate tag', 'v0.2.0-rc.2', false, 1, 'requires an annotated tag'],
  ['a branch named like a tag', 'v0.2.2', true, 1, 'requires a v* tag ref', { ref: 'refs/heads/v0.2.2' }],
  ['a mismatch between ref and ref name', 'v0.2.3', true, 1, formatError, { refName: 'v0.2.4' }],
  ['an annotation with a different tag name', 'v0.2.5', true, 1, 'Annotated tag name must match',
    { ref: 'refs/tags/v0.2.6', refName: 'v0.2.6' }],
])('checks and classifies %s', (_label, tag, annotated, status, output, overrides = {}) => {
  const { ref = `refs/tags/${tag}`, refName = tag, candidateOnly = 'false' } = overrides;
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'tag.gpgSign=false',
    'tag', ...(annotated ? ['-a', tag, '-m', 'fixture tag'] : [tag]));
  if (ref !== `refs/tags/${tag}`) {
    git('update-ref', ref, git('rev-parse', ref.startsWith('refs/heads/') ? 'HEAD' : `refs/tags/${tag}`));
  }
  const result = spawnSync(bash, ['-e', '-o', 'pipefail', '-c', `${tagChecks}\nprintf 'kind=%s\\n' "$kind"`], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_REF: ref, GITHUB_REF_NAME: refName, CANDIDATE_ONLY: candidateOnly },
    windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(status);
  expect(result.stdout).toContain(output);
});

test('routes the attested candidate archive separately from version publication', () => {
  const landing = deploy.jobs.landing.steps;
  const readback = landing.findIndex(step => step.name === 'Verify that staging serves the archived Landing index');
  const retained = landing.findIndex(step => step.uses?.startsWith('actions/upload-artifact@'));
  const qualification = stage.jobs['qualify-landing'];
  const attestation = qualification.steps.findIndex(step => step.uses?.startsWith('actions/attest-build-provenance@'));
  expect(readback).toBeGreaterThan(landing.findIndex(step => step.id === 'deploy'));
  expect(retained).toBeGreaterThan(readback);
  expect(attestation).toBeGreaterThan(qualification.steps.findIndex(step => step.name === 'Check the staged archive digest'));
  expect(verify.outputs.kind).toBe('${{ steps.verify.outputs.kind }}');
  expect(tagGate).toContain(`printf 'kind=%s\\n' "$kind" >> "$GITHUB_OUTPUT"`);
  expect(landing[retained]).toMatchObject({
    if: "steps.guard.outputs.configured == 'true' && env.DEPLOY_ENV == 'stg'",
    with: {
      name: 'landing-candidate-${{ github.run_attempt }}',
      path: 'release/landing.tar.gz\nrelease/SHA256SUMS\n',
      'if-no-files-found': 'error', 'retention-days': 90,
    },
  });
  expect(qualification.steps[0].with.name).toBe(landing[retained].with.name);
  expect(publish.if).toBe("needs.verify.outputs.kind == 'version'");
  expect(publish.steps.find(step => step.uses?.startsWith('actions/download-artifact@')).with).toEqual({
    'github-token': '${{ github.token }}',
    'run-id': '${{ steps.candidate.outputs.run }}',
    name: 'landing-candidate-${{ steps.candidate.outputs.attempt }}',
    path: 'release',
  });
});
