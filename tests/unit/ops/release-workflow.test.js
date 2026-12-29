const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const yaml = require('yaml');

const body = fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows/main.yml'), 'utf8');
const workflow = yaml.parse(body);
const { snapshot, 'verify-stg-bundle': stagingBundle } = workflow.jobs;
const verification = snapshot.steps.find(step => step.id === 'verify');
const gate = fs.readFileSync(path.resolve(__dirname, '../../../scripts/deploy/verify-release-tag.sh'), 'utf8');
const sharedPath = 'scripts/deploy/require-ci-gate.sh';
const selectorPath = path.resolve(__dirname, '../../../scripts/deploy/select-main-release.sh');
const rollback = fs.readFileSync(path.resolve(__dirname, '../../../DELIVERY.md'), 'utf8')
  .split('### Release bundle retention and rollback')[1].split('```bash\n')[1].split('```')[0];

function git(repo, ...args) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 10000, windowsHide: true });
  if (result.status !== 0) throw new Error(result.error?.message || result.stderr.trim());
  return result.stdout.trim();
}

function jq(args, input) {
  return spawnSync('jq', args, { input, encoding: 'utf8', timeout: 10000, windowsHide: true });
}

describe('release workflow contract', () => {
  test('publishes a snapshot only for a version tag and gives it only the permissions it uses', () => {
    expect(snapshot.needs).toEqual(['admit']);
    expect(snapshot.if).toBe("needs.admit.outputs.lane == 'snapshot'");
    expect(snapshot.environment).toBeUndefined();
    expect(snapshot.permissions).toEqual({
      contents: 'write', attestations: 'read', actions: 'read', issues: 'read', 'pull-requests': 'read',
    });
    expect(JSON.stringify(snapshot)).not.toMatch(/\bsecrets\./);
    expect(snapshot.env).toEqual({ RELEASE_TAG: '${{ github.ref_name }}', RELEASE_SHA: '${{ github.sha }}' });
  });

  test('binds candidates to an annotated tag on main with CI evidence for the same commit', () => {
    expect(gate).toContain('"$GITHUB_REF" != refs/tags/v*');
    expect(gate).toContain('git rev-parse --verify "$GITHUB_REF^{commit}"');
    expect(gate).toContain('"$sha" != "$(git rev-parse HEAD)"');
    expect(gate).toContain(`bash ${sharedPath} "$GITHUB_REPOSITORY" "$sha"`);
  });

  test('pins GitHub-owned actions and verifies the bundle before publishing the same files', () => {
    for (const { uses } of [snapshot, stagingBundle, workflow.jobs['build-bundle'], workflow.jobs['qualify-landing']]
      .flatMap(job => job.steps.filter(step => step.uses && !step.uses.startsWith('./')))) {
      expect(uses).toMatch(/^(actions|github)\/[\w/-]+@[a-f0-9]{40}$/);
      expect(body.split('\n').find(line => line.includes(uses))).toMatch(/ # v\d/);
    }
    expect(snapshot.steps.map(step => step.id || step.name)).toEqual([
      'Check out release-note sources at the live commit', 'Require an annotated post-live version tag', 'run',
      'Download the bundle from that run', 'verify', 'Publish post-live GitHub release',
    ]);
    const publication = snapshot.steps.at(-1);
    expect(publication.run).toContain('"$current_sha" != "$RELEASE_SHA"');
    expect(publication.run).toContain('release/masarx-release.tar.gz release/SHA256SUMS release/release-manifest.json');
    expect(publication.run).toContain('--verify-tag');
  });

  test('normalizes deployable surface archives before recording immutable digests', () => {
    const pack = workflow.jobs['build-bundle'].steps.find(step => step.run?.includes('builds/landing.tar.gz'));
    const manifest = workflow.jobs['build-bundle'].steps.find(step => step.run?.includes('builds/*.tar.gz'));
    expect(pack.run).toContain('build_vercel console');
    expect(pack.run).toContain('build_vercel portal');
    expect(pack.run).toContain('tar --sort=name --mtime=\'@0\' --owner=0 --group=0 --numeric-owner');
    expect(pack.run).toContain('npm run build:landing');
    expect(manifest.run).toContain('sha256sum masarx-release.tar.gz builds/*.tar.gz builds/fieldops.aab > SHA256SUMS');
    expect(manifest.run).toContain("builds.mobile.aab = { file: 'builds/fieldops.aab', sha256: digestOf('builds/fieldops.aab') }");
    expect(workflow.jobs['build-bundle'].needs).toContain('android-sign');
    expect(workflow.jobs['build-bundle'].if).toContain("needs.android-sign.result == 'success'");
    const mobile = workflow.jobs['build-bundle'].steps.find(step => step.name === 'Attach the signed FieldOps mobile artifact for this commit');
    expect(mobile.uses).toContain('actions/download-artifact@');
    expect(mobile.with.name).toContain('fieldops-android-ci-');
    const verifyMobile = workflow.jobs['build-bundle'].steps.find(step => step.name === 'Verify the signed FieldOps mobile artifact for this commit');
    expect(verifyMobile.env.SIGNED_MOBILE_ARTIFACT).toBe('${{ needs.android-sign.outputs.artifact }}');
    expect(verifyMobile.run).toContain('apksigner');
    expect(verifyMobile.run).toContain('fieldops-ci-cert.pem');
    expect(verifyMobile.run).toContain('jarsigner -verify -strict -keystore "$truststore"');
    expect(verifyMobile.run).toContain('fieldops.aab');
    expect(verifyMobile.run).toContain('aab_sha256');
    expect(verifyMobile.run).toContain('receipt.json');
    expect(verifyMobile.run).not.toContain(':app:assembleRelease');
    const uploadBundle = workflow.jobs['build-bundle'].steps.find(step => step.name === 'Upload immutable release bundle');
    expect(uploadBundle.with.path).toContain('${{ runner.temp }}/release/builds/fieldops.aab');
  });
});

describe('release admission behavior', () => {
  test('accepts the main merge commit and rejects its PR-branch parent', () => {
    const command = gate.match(/^if ! (.+); then\n +echo .*first-parent history/m)?.[1];
    expect(command).toBeDefined();
    const temp = fs.realpathSync(os.tmpdir());
    const repo = fs.mkdtempSync(path.join(temp, 'masarx-release-gate-'));
    try {
      git(repo, 'init', '--initial-branch=main');
      git(repo, 'config', 'user.name', 'Release gate test');
      git(repo, 'config', 'user.email', 'release-fixture@example.invalid');
      git(repo, 'config', 'commit.gpgsign', 'false');
      git(repo, 'commit', '--allow-empty', '-m', 'base');
      git(repo, 'switch', '-c', 'pr-branch');
      git(repo, 'commit', '--allow-empty', '-m', 'PR commit');
      const pr = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'switch', 'main');
      git(repo, 'merge', '--no-ff', 'pr-branch', '-m', 'merge PR branch');
      const main = git(repo, 'rev-parse', 'HEAD');
      expect(git(repo, 'rev-parse', 'HEAD^2')).toBe(pr);
      git(repo, 'update-ref', 'refs/remotes/origin/main', main);

      const bash = process.platform === 'win32'
        ? path.resolve(git(repo, '--exec-path'), '../../../bin/bash.exe')
        : 'bash';
      const run = sha => spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', command], {
        cwd: repo, env: { ...process.env, sha }, encoding: 'utf8', timeout: 10000, windowsHide: true,
      });
      expect(run(main)).toMatchObject({ status: 0, stderr: '' });
      expect(run(pr)).toMatchObject({ status: 1, stderr: '' });
    } finally {
      expect(path.dirname(fs.realpathSync(repo))).toBe(temp);
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  const jqMissing = jq(['--version']).error?.code === 'ENOENT';
  if (jqMissing && process.env.CI !== undefined) {
    throw new Error('jq is required on PATH for release admission tests in CI.');
  }
  if (jqMissing) console.warn('Skipping release admission jq tests because jq is missing from PATH.');
  const testJq = jqMissing ? test.skip : test;
  const sha = 'a'.repeat(40);
  const push = { event: 'push', head_branch: 'main', head_sha: sha, check_suite_id: 11 };
  const newer = { ...push, check_suite_id: 12 };
  const other = 'b'.repeat(40);
  const success = {
    id: 1, name: 'main-gate', head_sha: sha, app: { slug: 'github-actions' },
    check_suite: { id: push.check_suite_id }, status: 'completed', conclusion: 'success',
  };
  const newerFailure = { ...success, id: 2, check_suite: { id: newer.check_suite_id }, conclusion: 'failure' };
  // Lanes without a suite publish a skipped gate on the same commit.
  const otherLane = { ...newerFailure, conclusion: 'skipped' };
  const scan = { ...push, check_suite_id: 21, event: 'schedule' };
  const scanned = { ...success, id: 5, name: 'code-scanning-gate', check_suite: { id: scan.check_suite_id } };
  testJq.each([
    ['a main push success', [push], [success], true],
    ['a scheduled success', [{ ...push, event: 'schedule' }], [success], true],
    ['a manual main success', [{ ...push, event: 'workflow_dispatch' }], [success], true],
    ['no evidence', [], [], false],
    ['success for a different SHA', [{ ...push, head_sha: other }], [{ ...success, head_sha: other }], false],
    ['a pending gate', [push], [{ ...success, status: 'in_progress', conclusion: null }], false],
    ['a failed gate', [push], [{ ...success, conclusion: 'failure' }], false],
    ['a skipped gate alone', [push], [{ ...success, conclusion: 'skipped' }], false],
    ['newer failure over older success', [push, newer], [success, newerFailure], false],
    ['newer success over older failure', [push, newer], [{ ...success, conclusion: 'failure' }, { ...newerFailure, conclusion: 'success' }], true],
    ['a later lane without a suite', [push, newer], [success, otherLane], true],
    ['another branch', [{ ...push, head_branch: 'dev' }], [success], false],
    ['a case variant of main', [{ ...push, head_branch: 'Main' }], [success], false],
    ['a pull request from a branch named main', [{ ...push, event: 'pull_request' }], [success], false],
    ['a release tag run', [{ ...push, head_branch: 'v1.2.3' }], [success], false],
    ['the pull request gate instead of the main gate', [push], [{ ...success, name: 'ci-gate' }], false],
    ['hosted CI without the extended suite', [push], [{ ...success, name: 'hosted-ci-gate' }], false],
    ['a gate from a different suite', [push], [{ ...success, check_suite: { id: 99 } }], false],
    ['another GitHub App', [push], [{ ...success, app: { slug: 'fixture' } }], false],
    ['a passing alert gate', [push], [success, scanned], true, [scan]],
    ['a failing alert gate', [push], [success, { ...scanned, conclusion: 'failure' }], false, [scan]],
    ['a pending alert gate', [push], [success, { ...scanned, status: 'in_progress', conclusion: null }], false, [scan]],
    ['an alert gate skipped by another lane', [push], [success, { ...scanned, conclusion: 'skipped' }], true, [scan]],
    ['a passing alert gate without the main gate', [push], [scanned], false, [scan]],
  ])('evaluates %s through the shared CI gate', (_label, runs, checks, accepted, scanRuns = []) => {
    const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
    const fixture = `
      fake_gh() {
        case "\${*: -1}" in
          "repos/example/platform/actions/workflows/main.yml/runs?head_sha=$FIXTURE_SHA&per_page=100")
            printf '%s' "$FIXTURE_RUNS" ;;
          "repos/example/platform/actions/workflows/scheduled-security-health.yml/runs?head_sha=$FIXTURE_SHA&per_page=100")
            printf '%s' "$FIXTURE_SCANS" ;;
          "repos/example/platform/commits/$FIXTURE_SHA/check-runs?filter=all&per_page=100")
            printf '%s' "$FIXTURE_CHECKS" ;;
          *) return 2 ;;
        esac
      }
      source "$1" example/platform "$FIXTURE_SHA" fake_gh
    `;
    const result = spawnSync(bash, ['-c', fixture, 'ci-gate-fixture', sharedPath], {
      cwd: path.resolve(__dirname, '../../..'),
      env: {
        ...process.env,
        FIXTURE_SHA: sha,
        FIXTURE_RUNS: JSON.stringify([{ workflow_runs: runs }]),
        FIXTURE_SCANS: JSON.stringify([{ workflow_runs: scanRuns }]),
        FIXTURE_CHECKS: JSON.stringify([{ check_runs: checks }]),
      },
      encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.stdout).toBe('');
    expect(result.stderr).toEqual(accepted ? '' : expect.stringContaining('Release requires a successful latest main-gate'));
    expect(result.status).toBe(accepted ? 0 : 1);
  });
});

describe('Release bundle promotion and rollback', () => {
  const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
  const repo = 'example/platform';
  const sha = 'a'.repeat(40);
  const tag = 'v1.2.3';
  let directory;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'release-promotion-'));
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  function shell(script, env = {}, cwd = directory) {
    const result = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script], {
      cwd, encoding: 'utf8', timeout: 10000, windowsHide: true,
      env: {
        ...process.env, GITHUB_REPOSITORY: repo, REPO: repo, GITHUB_SHA: sha,
        RELEASE_TAG: tag, RELEASE_SHA: sha, GITHUB_OUTPUT: 'github-output', GITHUB_STEP_SUMMARY: 'summary', ...env,
      },
    });
    expect(result.error).toBeUndefined();
    return result;
  }

  const run = { id: 10, head_sha: sha, head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success' };
  const passed = ['main-gate', 'Build and attest immutable release bundle', 'database', 'dev-health']
    .map(name => ({ name, conclusion: 'success' }));
  const withJob = (name, conclusion) => passed.map(job => (job.name === name ? { name, conclusion } : job));
  const noDeploy = withJob('database', 'skipped');
  test.each([
    ['the main run that deployed the commit', [run], { 10: passed }, true],
    ['a manual main deploy', [{ ...run, event: 'workflow_dispatch' }], { 10: passed }, true],
    ['the deploy behind a newer run of another lane', [run, { ...run, id: 11, event: 'workflow_dispatch' }], { 10: passed, 11: noDeploy }, true],
    ['only a run of another lane', [run], { 10: noDeploy }, false],
    ['a newer failed deploy of the same commit', [run, { ...run, id: 11, conclusion: 'failure' }], { 10: passed, 11: withJob('database', 'failure') }, false],
    ['a newer unfinished deploy', [run, { ...run, id: 11, status: 'in_progress', conclusion: null }], { 10: passed, 11: passed }, false],
    ['a deploy that DEV health never confirmed', [run], { 10: withJob('dev-health', 'skipped') }, false],
    ['a run without the bundle', [run], { 10: withJob('Build and attest immutable release bundle', 'skipped') }, false],
    ['a scheduled run', [{ ...run, event: 'schedule' }], { 10: passed }, false],
    ['a run on another branch', [{ ...run, head_branch: 'v1.2.3' }], { 10: passed }, false],
    ['a run for another commit', [{ ...run, head_sha: 'b'.repeat(40) }], { 10: passed }, false],
    ['no run', [], {}, false],
  ])('promotes only what DEV accepted: %s', (_label, runs, jobs, accepted) => {
    const result = shell(`
      gh() {
        case "$*" in
          "api --paginate --slurp repos/$REPO/actions/workflows/main.yml/runs?branch=main&head_sha=$RELEASE_SHA&per_page=100") printf '%s' "$RUNS" ;;
          "api --paginate --slurp repos/$REPO/actions/runs/"*"/jobs?per_page=100")
            id=\${4#*/runs/}; jq -c --arg id "\${id%%/*}" '[{jobs: .[$id]}]' <<< "$JOBS" ;;
          *) return 2 ;;
        esac
      }
      source "$SELECTOR" "$REPO" "$RELEASE_SHA"`,
    { RUNS: JSON.stringify(runs.map(row => ({ workflow_runs: [row] }))), JOBS: JSON.stringify(jobs), SELECTOR: selectorPath });
    expect(result.stdout).toBe(accepted ? 'id=10\n' : '');
    expect(result.status).toBe(accepted ? 0 : 1);
    if (!accepted) expect(result.stderr).toContain('::error::');
  });

  const attestation = `
    gh() {
      test "$1 $2" = 'attestation verify' && test -s "$3" || return 2
      case " $* " in *" --signer-workflow $REPO/.github/workflows/main.yml --source-digest $RELEASE_SHA "*) ;; *) return 2 ;; esac
      test "$ATTESTED" = true
    }
  `;
  test.each([
    'valid', 'changed archive', 'changed checksum', 'missing checksum', 'missing archive', 'another commit in the manifest',
    'another digest in the manifest', 'another commit in the archive', 'invalid attestation',
    'missing mobile AAB', 'changed mobile AAB', 'missing mobile AAB in manifest',
  ])('release, staging and rollback verification with %s', state => {
    const release = path.join(directory, 'release');
    const source = path.join(directory, 'source');
    for (const folder of [release, source]) fs.mkdirSync(folder);
    git(source, 'init', '--quiet');
    fs.writeFileSync(path.join(source, 'file'), 'fixture source');
    git(source, 'add', '--', 'file');
    git(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture');
    const commit = git(source, 'rev-parse', 'HEAD');
    const archive = path.join(release, 'masarx-release.tar.gz');
    // A tree has no commit to record, like an archive built from anything but the release commit.
    git(source, 'archive', '--format=tar.gz', '-o', archive, state === 'another commit in the archive' ? 'HEAD^{tree}' : 'HEAD');
    const digest = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    const surfaces = ['console', 'portal', 'console-v2', 'landing', 'edge', 'container-image', 'mobile'];
    fs.mkdirSync(path.join(release, 'builds'));
    const builds = Object.fromEntries(surfaces.map(surface => {
      const file = `builds/${surface}.tar.gz`;
      fs.writeFileSync(path.join(release, file), `fixture ${surface} bytes`);
      return [surface, { file, sha256: createHash('sha256').update(fs.readFileSync(path.join(release, file))).digest('hex') }];
    }));
    const aabFile = 'builds/fieldops.aab';
    fs.writeFileSync(path.join(release, aabFile), 'fixture fieldops aab bytes');
    const aabDigest = createHash('sha256').update(fs.readFileSync(path.join(release, aabFile))).digest('hex');
    if (state !== 'missing mobile AAB in manifest') {
      builds.mobile.aab = { file: aabFile, sha256: aabDigest };
    }
    fs.writeFileSync(path.join(release, 'release-manifest.json'), JSON.stringify({
      commit: state === 'another commit in the manifest' ? 'b'.repeat(40) : commit, ref: 'refs/heads/main',
      bundle: { sha256: state === 'another digest in the manifest' ? 'c'.repeat(64) : digest }, builds,
    }));
    fs.writeFileSync(path.join(release, 'build-manifest.json'), JSON.stringify({ schema: 1, commit, builds }));
    if (state === 'changed archive') fs.appendFileSync(archive, 'changed');
    if (state === 'missing archive') fs.rmSync(archive);
    if (state === 'changed mobile AAB') fs.appendFileSync(path.join(release, aabFile), 'tampered');
    if (state === 'missing mobile AAB') fs.rmSync(path.join(release, aabFile));
    if (state !== 'missing checksum') {
      const sourceDigest = state === 'changed checksum' ? 'c'.repeat(64) : digest;
      fs.writeFileSync(path.join(release, 'SHA256SUMS'), `${sourceDigest}  masarx-release.tar.gz\n` +
        surfaces.map(surface => `${builds[surface].sha256}  ${builds[surface].file}`).join('\n') +
        `\n${aabDigest}  ${aabFile}\n`);
    }
    const env = { ATTESTED: String(state !== 'invalid attestation'), GITHUB_SHA: commit, RELEASE_SHA: commit };
    expect(verification['working-directory']).toBe('release');
    expect(shell(attestation + verification.run, env, release).status === 0).toBe(state === 'valid');
    const rollbackValid = state === 'valid' || state === 'missing mobile AAB in manifest';
    expect(shell(attestation + rollback, env, release).status === 0).toBe(rollbackValid);
    if (state === 'valid') expect(fs.readFileSync(path.join(release, 'github-output'), 'utf8')).toBe(`digest=${digest}\n`);
  });

  test.each([
    'valid', 'changed archive', 'changed checksum', 'extra checksum entry', 'missing checksum', 'empty archive', 'missing archive',
  ])('staging attests only an archive that matches its recorded digest: %s', state => {
    const { steps } = workflow.jobs['qualify-landing'];
    const check = steps.findIndex(step => step.name === 'Check the staged archive digest');
    const attest = steps.findIndex(step => step.uses?.startsWith('actions/attest-build-provenance@'));
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(attest);
    expect(steps[check]['continue-on-error']).toBeUndefined();
    expect(steps[attest].if).toBeUndefined();

    const archive = state === 'empty archive' ? '' : 'fixture Landing archive bytes';
    const digest = state === 'changed checksum' ? 'c'.repeat(64) : createHash('sha256').update(archive).digest('hex');
    if (state !== 'missing archive') {
      fs.writeFileSync(path.join(directory, 'landing.tar.gz'), state === 'changed archive' ? 'changed bytes' : archive);
    }
    if (state !== 'missing checksum') {
      const extra = state === 'extra checksum entry' ? `${'d'.repeat(64)}  other.tar.gz\n` : '';
      fs.writeFileSync(path.join(directory, 'SHA256SUMS'), `${digest}  landing.tar.gz\n${extra}`);
    }
    expect(shell(steps[check].run).status === 0).toBe(state === 'valid');
  });

  test.each([[sha, 0], ['b'.repeat(40), 1]])('publishes the verified files unchanged only while the tag resolves to the commit (%s)', (current, status) => {
    const release = path.join(directory, 'release');
    fs.mkdirSync(release);
    const files = { 'masarx-release.tar.gz': 'fixture bundle', SHA256SUMS: 'fixture checksum', 'release-manifest.json': '{}' };
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(release, name), content);
    const publication = shell(`
      node() {
        test "$*" = "scripts/ci-hosted/milestone-release-notes.cjs" || return 2
        printf '%s\\n' 'Synthetic milestone release notes'
      }
      gh() {
        case "$1 $2" in
          'api repos/example/platform/commits/refs%2Ftags%2Fv1.2.3') printf '%s' "$CURRENT_SHA" ;;
          'release create')
            test "$3" = "$RELEASE_TAG" || return 2
            test "\${*: -2}" = '--notes-file release/notes.md' || return 2
            grep -Fxq 'Synthetic milestone release notes' release/notes.md || return 2
            mkdir published
            cp -- "$4" "$5" "$6" published/
            ;;
          *) return 2 ;;
        esac
      }
      ${snapshot.steps.at(-1).run}`, { CURRENT_SHA: current });
    expect(publication.status).toBe(status);
    expect(fs.existsSync(path.join(directory, 'published'))).toBe(status === 0);
    if (status) return;
    for (const [name, content] of Object.entries(files)) expect(fs.readFileSync(path.join(directory, 'published', name), 'utf8')).toBe(content);
  });
});
