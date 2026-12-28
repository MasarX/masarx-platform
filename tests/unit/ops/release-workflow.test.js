const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const yaml = require('yaml');

const body = fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows/release-on-tag.yml'), 'utf8');
const workflow = yaml.parse(body);
const { verify: admission, publish } = workflow.jobs;
const candidate = publish.steps.find(step => step.id === 'candidate');
const archiveVerification = publish.steps.find(step => step.id === 'archive');
const verifierPath = '.github/workflows/verify-release-tag.yml';
const verifierBody = fs.readFileSync(path.resolve(__dirname, '../../..', verifierPath), 'utf8');
const verifier = yaml.parse(verifierBody);
const { verify } = verifier.jobs;
const stagingPath = '.github/workflows/deploy-stg.yml';
const staging = yaml.parse(fs.readFileSync(path.resolve(__dirname, '../../../', stagingPath), 'utf8'));
const deploy = yaml.parse(fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows/deploy.yml'), 'utf8'));
const tagGatePath = 'scripts/deploy/verify-release-tag.sh';
const gate = fs.readFileSync(path.resolve(__dirname, '../../../', tagGatePath), 'utf8');
const sharedPath = 'scripts/deploy/require-ci-gate.sh';
const sharedGate = fs.readFileSync(path.resolve(__dirname, '../../../', sharedPath), 'utf8');

function git(repo, ...args) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 10000, windowsHide: true });
  if (result.status !== 0) throw new Error(result.error?.message || result.stderr.trim());
  return result.stdout.trim();
}

function jq(args, input) {
  return spawnSync('jq', args, { input, encoding: 'utf8', timeout: 10000, windowsHide: true });
}

describe('release workflow contract', () => {
  test('runs only on version tag pushes', () => {
    expect(workflow.on).toEqual({ push: { tags: ['v*', '!v*-rc.*'] } });
    expect(workflow.on.workflow_dispatch).toBeUndefined();
    expect(workflow.concurrency).toEqual({
      group: 'release-${{ github.ref }}',
      'cancel-in-progress': false,
    });
    expect(gate).toContain('"$GITHUB_REF" != refs/tags/v*');
  });

  test('gives the two bounded jobs only the permissions they use', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(Object.keys(workflow.jobs)).toEqual(['verify', 'publish']);
    expect(admission).toEqual({ uses: './' + verifierPath, permissions: { contents: 'read', checks: 'read', actions: 'read' } });
    expect(verifier.permissions).toEqual({ contents: 'read' });
    expect(Object.keys(verifier.jobs)).toEqual(['verify']);
    expect(verify.permissions).toEqual({ contents: 'read', checks: 'read', actions: 'read' });
    expect(publish.permissions).toEqual({
      contents: 'write', attestations: 'read', actions: 'read', issues: 'read', 'pull-requests': 'read',
    });
    for (const job of [verify, publish]) {
      expect(job.strategy).toBeUndefined();
      expect(job['timeout-minutes']).toBeGreaterThan(0);
    }
  });

  test('binds candidate selection and public CI queries to the verified tag commit', () => {
    expect(verifier.on.workflow_call.outputs).toEqual({
      sha: { value: '${{ jobs.verify.outputs.sha }}' },
      kind: { value: '${{ jobs.verify.outputs.kind }}' },
    });
    expect(gate).toContain('git rev-parse --verify "$GITHUB_REF^{commit}"');
    expect(gate).toContain('"$sha" != "$(git rev-parse HEAD)"');
    expect(gate).toContain(`bash ${sharedPath} "$GITHUB_REPOSITORY" "$sha"`);
    expect(verify.steps.find(step => step.id === 'verify').run).toBe('bash ' + tagGatePath);
    expect(verify.steps[0].with['sparse-checkout'].split('\n')).toEqual(expect.arrayContaining([sharedPath, tagGatePath]));
    expect(sharedGate).toContain('actions/workflows/public-ci.yml/runs?head_sha=$sha');
    expect(sharedGate).toContain('commits/$sha/check-runs?check_name=ci-gate&filter=all');
    expect(publish.needs).toBe('verify');
    expect(publish.env.RELEASE_SHA).toBe('${{ needs.verify.outputs.sha }}');
    expect(candidate.run).toContain('actions/workflows/main.yml/runs?head_sha=$RELEASE_SHA');
  });

  test('pins GitHub-owned actions and verifies the main-train attestation before publishing', () => {
    const pinnedJobs = [
      ['.github/workflows/release-on-tag.yml', [publish]],
      [verifierPath, [verify]],
      [stagingPath, [staging.jobs['qualify-landing']]],
    ];
    for (const [workflowPath, jobs] of pinnedJobs) {
      const source = fs.readFileSync(path.resolve(__dirname, '../../..', workflowPath), 'utf8');
      for (const { uses } of jobs.flatMap(job => job.steps.filter(step => step.uses))) {
        expect(uses).toMatch(/^(actions|github)\/[\w/-]+@[a-f0-9]{40}$/);
        expect(source.split('\n').find(line => line.includes(uses))).toMatch(/ # v\d/);
      }
    }
    const attest = staging.jobs['qualify-landing'].steps.find(step => step.uses?.startsWith('actions/attest-build-provenance@'));
    expect(attest?.with['subject-checksums']).toBe('release/SHA256SUMS');
    const publication = publish.steps.at(-1);
    expect(archiveVerification.run).toContain('gh attestation verify "$subject"');
    expect(archiveVerification.env.ATTESTED_RUNNER_ENVIRONMENT).toBe('github-hosted');
    expect(publication.run).toContain('"$current_sha" != "$RELEASE_SHA"');
    expect(publication.run).toContain('gh release create "$RELEASE_TAG" release/source.tar.gz release/release-manifest.json release/build-manifest.json release/images-manifest.json release/SHA256SUMS release/builds/*.tar.gz release/builds/fieldops.aab');
    expect(publication.run).toContain('--verify-tag');
    expect(publish.steps.map(step => step.id || step.name)).toEqual([
      'Check out release-note sources at the verified commit', 'candidate', 'Download the immutable artifact from that main train', 'archive', 'Publish GitHub release',
    ]);
  });

  test('normalizes archive order, ownership and timestamps before checksumming', () => {
    const pack = deploy.jobs.landing.steps.find(step => step.run?.includes('sha256sum landing.tar.gz'));
    expect(pack.run).toContain('git show -s --format=%ct HEAD');
    expect(pack.run).toContain('tar --sort=name --mtime="@$commit_time" --owner=0 --group=0 --numeric-owner');
    expect(pack.run).toContain('gzip -n > release/landing.tar.gz');
    expect(pack.run).toContain('sha256sum landing.tar.gz > SHA256SUMS');
    expect(pack.run).toContain('tar -xzf release/landing.tar.gz -C "$RUNNER_TEMP/landing-pages"');
  });

  test('avoids deployment, environment bindings and repository secrets', () => {
    const source = [body, verifierBody, gate].join('\n').replaceAll(sharedPath, 'require-ci-gate.sh')
      .replaceAll(tagGatePath, 'verify-release-tag.sh')
      .replaceAll(stagingPath, 'staging-workflow.yml').replaceAll('/deploy-stg.yml/runs', '/staging-workflow.yml/runs');
    expect(source)
      .not.toMatch(/\b(?:deploy(?:ment)?|npm\s+publish|gh-pages|pages\s+deploy|vercel|cloudflare|wrangler|secrets)\b|^\s*environment:/im);
    const tokenBindings = [verify, publish].flatMap(job => job.steps.map(step => step.env?.GH_TOKEN).filter(Boolean));
    expect(tokenBindings).toEqual(Array(4).fill('${{ github.token }}'));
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
  const mergeGroup = { event: 'merge_group', head_branch: 'gh-readonly-queue/main/pr-1-fixture', head_sha: sha, check_suite_id: 11 };
  const newer = { ...mergeGroup, check_suite_id: 12 };
  const pullRequest = { ...newer, event: 'pull_request', head_branch: 'pr-branch' };
  const differentSha = { ...mergeGroup, head_sha: 'b'.repeat(40) };
  const success = {
    id: 1, name: 'ci-gate', head_sha: sha, app: { slug: 'github-actions' },
    check_suite: { id: mergeGroup.check_suite_id }, status: 'completed', conclusion: 'success',
  };
  const newerFailure = { ...success, id: 2, check_suite: { id: newer.check_suite_id }, conclusion: 'failure' };

  const scheduled = { ...mergeGroup, event: 'schedule', head_branch: 'main' };
  const dispatched = { ...scheduled, event: 'workflow_dispatch' };
  const nightlyGate = { ...success, name: 'nightly-gate' };
  const nestedNightlyGate = { ...nightlyGate, name: 'tier3 / nightly-gate' };
  const scanned = { ...success, name: 'code-scanning-gate' };
  const nestedScan = { ...scanned, name: 'tier3 / code-scanning-gate' };
  const newerPublicSuccess = { ...newerFailure, conclusion: 'success' };
  const rerunNightlyGate = { ...nightlyGate, id: 3, check_suite: { id: 13 } };
  testJq.each([
    ['pull-request-only success', [pullRequest], [{ ...newerFailure, conclusion: 'success' }], false],
    ['merge-group success for a different SHA', [differentSha], [{ ...success, head_sha: differentSha.head_sha }], false],
    ['empty evidence', [], [], false],
    ['pending gate', [mergeGroup], [{ ...success, status: 'in_progress', conclusion: null }], false],
    ['failed gate', [mergeGroup], [{ ...success, conclusion: 'failure' }], false],
    ['newer failure over older success', [mergeGroup, newer], [success, newerFailure], false],
    ['merge-group success on the tagged SHA', [mergeGroup], [success], true],
    ['push to main success', [{ ...mergeGroup, event: 'push', head_branch: 'main' }], [success], true],
    ['scheduled public CI success on main', [scheduled], [success], true],
    ['manually dispatched public CI success on main', [dispatched], [success], true],
    ['scheduled public CI on another branch', [{ ...scheduled, head_branch: 'dev' }], [success], false],
    ['manually dispatched public CI on another branch', [{ ...dispatched, head_branch: 'dev' }], [success], false],
    ['pull request with a main head branch', [{ ...scheduled, event: 'pull_request' }], [success], false],
    ['scheduled Tier 3 success', [], [], true, [scheduled], [nightlyGate]],
    ['manually dispatched Tier 3 success', [], [], true, [dispatched], [nightlyGate]],
    ['scheduled nested Tier 3 success', [], [], true, [scheduled], [nestedNightlyGate]],
    ['nested success from case-variant main', [], [], false, [{ ...dispatched, head_branch: 'Main' }], [nestedNightlyGate]],
    ['new nested Tier 3 failure after historical success', [], [], false, [scheduled], [
      nightlyGate, { ...nestedNightlyGate, id: 2, conclusion: 'failure' },
    ]],
    ['Tier 3 success on another branch', [], [], false, [{ ...scheduled, head_branch: 'dev' }], [nightlyGate]],
    ['Tier 3 success on a pull request', [], [], false, [{ ...scheduled, event: 'pull_request' }], [nightlyGate]],
    ['Tier 3 suite with only the reusable hosted CI success', [], [], false, [scheduled], []],
    ['successful nightly gate check from a different suite', [], [], false, [scheduled], [{ ...nightlyGate, check_suite: { id: 12 } }]],
    ['newer Tier 3 failure over eligible public CI', [mergeGroup], [success], false,
      [{ ...scheduled, check_suite_id: 12 }], [{ ...newerFailure, name: nightlyGate.name }]],
    ['older Tier 3 failure alongside newer public CI success', [{ ...dispatched, check_suite_id: 12 }],
      [newerPublicSuccess], false, [scheduled], [{ ...nightlyGate, conclusion: 'failure' }]],
    ['older skipped Tier 3 nightly gate alongside newer public CI success', [{ ...dispatched, check_suite_id: 12 }],
      [newerPublicSuccess], false, [scheduled], [{ ...nightlyGate, conclusion: 'skipped' }]],
    ['older incomplete Tier 3 nightly gate alongside newer public CI success', [{ ...dispatched, check_suite_id: 12 }],
      [newerPublicSuccess], false, [scheduled], [{ ...nightlyGate, status: 'in_progress', conclusion: null }]],
    ['successful Tier 3 rerun after a failed nightly gate and newer public CI success', [{ ...dispatched, check_suite_id: 12 }],
      [newerPublicSuccess], true, [scheduled, { ...dispatched, check_suite_id: 13 }],
      [{ ...nightlyGate, conclusion: 'failure' }, rerunNightlyGate]],
    ['newer public CI failure after a successful Tier 3 nightly gate', [{ ...dispatched, check_suite_id: 12 }],
      [newerFailure], false, [scheduled], [nightlyGate]],
    ['code-scanning-gate pass with nightly-gate absent after failed ci-gate', [mergeGroup],
      [{ ...success, conclusion: 'failure' }], false, [{ ...scheduled, check_suite_id: 12 }],
      [{ ...scanned, id: 2, check_suite: { id: 12 } }]],
    ['code-scanning-gate pass with nightly-gate skipped after failed ci-gate', [mergeGroup],
      [{ ...success, conclusion: 'failure' }], false, [{ ...scheduled, check_suite_id: 12 }],
      [{ ...scanned, id: 2, check_suite: { id: 12 } }, { ...nightlyGate, id: 3, check_suite: { id: 12 }, conclusion: 'skipped' }]],
    ['code-scanning-gate failure over older passing ci-gate', [mergeGroup],
      [success], false, [{ ...scheduled, check_suite_id: 12 }],
      [{ ...scanned, id: 2, check_suite: { id: 12 }, conclusion: 'failure' }]],
    ['nested code-scanning-gate failure over older passing ci-gate', [mergeGroup],
      [success], false, [{ ...scheduled, check_suite_id: 12 }],
      [{ ...nestedScan, id: 2, check_suite: { id: 12 }, conclusion: 'failure' }]],
    ['merge-group success on a different queue', [{ ...mergeGroup, head_branch: 'gh-readonly-queue/dev/pr-1-fixture' }], [success], false],
    ['merge-group success with a missing queue', [{ ...mergeGroup, head_branch: null }], [success], false],
    ['push to a different branch', [{ ...mergeGroup, event: 'push', head_branch: 'dev' }], [success], false],
    ['wrong GitHub App', [mergeGroup], [{ ...success, app: { slug: 'fixture' } }], false],
    ['newer PR failure alongside trusted success', [pullRequest, mergeGroup], [newerFailure, success], true],
  ])('evaluates %s through the shared CI gate', (_label, runs, checks, accepted, tier3Runs = [], tier3Checks = []) => {
    const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
    const fixture = `
      fake_gh() {
        case "\${*: -1}" in
          "repos/example/platform/actions/workflows/public-ci.yml/runs?head_sha=$FIXTURE_SHA&per_page=100")
            printf '%s' "$FIXTURE_RUNS" ;;
          "repos/example/platform/actions/workflows/nightly.yml/runs?head_sha=$FIXTURE_SHA&per_page=100")
            printf '%s' "$FIXTURE_TIER3_RUNS" ;;
          "repos/example/platform/commits/$FIXTURE_SHA/check-runs?check_name=ci-gate&filter=all&per_page=100")
            printf '%s' "$FIXTURE_CHECKS" ;;
          "repos/example/platform/commits/$FIXTURE_SHA/check-runs?filter=all&per_page=100")
            printf '%s' "$FIXTURE_TIER3_CHECKS" ;;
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
        FIXTURE_CHECKS: JSON.stringify([{ check_runs: checks }]),
        FIXTURE_TIER3_RUNS: JSON.stringify([{ workflow_runs: tier3Runs }]),
        FIXTURE_TIER3_CHECKS: JSON.stringify([{ check_runs: tier3Checks }]),
      },
      encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(accepted ? 0 : 1);
    expect(result.stdout).toBe('');
    if (accepted) expect(result.stderr).toBe('');
    else expect(result.stderr).toContain('Release requires a successful ci-gate');
  });
});

describe('Landing archive promotion and rollback', () => {
  const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
  const repo = 'example/platform';
  const sha = 'a'.repeat(40);
  const tag = 'v1.2.3';
  const candidateTag = `${tag}-rc.2`;
  const run = {
    id: 10, run_number: 10, run_attempt: 2, head_repository: { id: 1 }, head_sha: sha,
    head_branch: candidateTag, event: 'push', status: 'completed', conclusion: 'success',
  };
  let directory;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-promotion-'));
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  function shell(script, env = {}, cwd = directory) {
    const result = spawnSync(bash, ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', script], {
      cwd, encoding: 'utf8', timeout: 10000, windowsHide: true,
      env: {
        ...process.env, GITHUB_REPOSITORY: repo, REPO: repo, GITHUB_REPOSITORY_ID: '1',
        RELEASE_TAG: tag, RELEASE_SHA: sha, CANDIDATE_TAG: candidateTag, GITHUB_OUTPUT: 'github-output', ...env,
      },
    });
    expect(result.error).toBeUndefined();
    return result;
  }

  test.each([
    ['exact successful attempt', [run], true],
    ['exact successful dispatch', [{ ...run, event: 'workflow_dispatch' }], true],
    ['older run after unrelated newer runs', [run, { ...run, run_number: 11, head_sha: 'b'.repeat(40) }], true],
    ['newer failed run for the same commit SHA', [run, { ...run, run_number: 11, conclusion: 'failure' }], false],
    ['newer pending run for the same commit SHA', [run, { ...run, run_number: 11, status: 'in_progress' }], false],
    ['missing main train run', [], false],
    ['wrong SHA', [{ ...run, head_sha: 'b'.repeat(40) }], false],
    ['missing attempt number', [{ ...run, run_attempt: null }], false],
  ])('selects a main train run only with eligible evidence: %s', (_label, runs, accepted) => {
    const result = shell(`
      gh() {
        test "$*" = "api --paginate --slurp repos/$GITHUB_REPOSITORY/actions/workflows/main.yml/runs?head_sha=$RELEASE_SHA&per_page=100"
        printf '%s' "$RUNS"
      }
      ${candidate.run}`,
    { RUNS: JSON.stringify(runs.map(row => ({ workflow_runs: [row] }))) });
    expect(result.status).toBe(accepted ? 0 : 1);
    const output = path.join(directory, 'github-output');
    if (accepted) expect(fs.readFileSync(output, 'utf8')).toBe('run=10\nattempt=2\n');
    else expect(fs.existsSync(output)).toBe(false);
  });

  const attestation = `
    gh() {
      test "$1 $2" = "attestation verify" || return 2
      case "$3" in
        source.tar.gz|release-manifest.json|build-manifest.json|images-manifest.json|builds/*.tar.gz|builds/fieldops.aab) ;;
        *) return 2 ;;
      esac
      test "$4 $5" = "--repo $REPO" || return 2
      test "$6 $7" = "--signer-workflow $REPO/.github/workflows/main.yml" || return 2
      test "$8 $9" = "--signer-digest $RELEASE_SHA" || return 2
      test "$ATTESTED" = true || return 1
      printf '%s' "$ATTESTATION_RESULTS"
    }
  `;

  test.each([
    'valid', 'changed archive', 'changed checksum', 'missing checksum', 'missing archive',
    'invalid attestation', 'unexpected signing runner', 'missing signing runner',
  ])(
    'release and rollback verification with %s', state => {
      const release = path.join(directory, 'release');
      fs.mkdirSync(release);
      const archive = Buffer.from('fixture source archive bytes');
      const digest = createHash('sha256').update(archive).digest('hex');
      const imageManifest = Buffer.from('{"console":"sha256:' + '1'.repeat(64) + '"}\n');
      const imageManifestDigest = createHash('sha256').update(imageManifest).digest('hex');
      const mobileAab = Buffer.from('fixture signed FieldOps AAB bytes');
      const mobileAabDigest = createHash('sha256').update(mobileAab).digest('hex');
      if (state !== 'missing archive') {
        fs.writeFileSync(path.join(release, 'source.tar.gz'), state === 'changed archive' ? 'changed bytes' : archive);
      }
      fs.writeFileSync(path.join(release, 'release-manifest.json'), JSON.stringify({
        schema: 1, commit: sha, artifact: 'source.tar.gz', artifact_sha256: digest,
        images: { console: { digest: 'sha256:' + '1'.repeat(64) } },
        build_run_id: 1, build_run_attempt: 2,
        mobile_aab: { archive: 'builds/fieldops.aab', sha256: mobileAabDigest },
      }));
      fs.writeFileSync(path.join(release, 'build-manifest.json'), JSON.stringify({
        schema: 1, commit: sha, builds: {},
      }));
      fs.mkdirSync(path.join(release, 'builds'));
      fs.writeFileSync(path.join(release, 'images-manifest.json'), imageManifest);
      fs.writeFileSync(path.join(release, 'builds/fieldops.aab'), mobileAab);
      for (const surface of ['console', 'portal', 'console-v2', 'landing', 'edge']) {
        fs.writeFileSync(path.join(release, `builds/${surface}.tar.gz`), `${surface} build`);
      }
      const releaseManifestDigest = createHash('sha256').update(fs.readFileSync(path.join(release, 'release-manifest.json'))).digest('hex');
      const buildManifestDigest = createHash('sha256').update(fs.readFileSync(path.join(release, 'build-manifest.json'))).digest('hex');
      if (state !== 'missing checksum') {
        fs.writeFileSync(path.join(release, 'SHA256SUMS'), [
          `${state === 'changed checksum' ? 'c'.repeat(64) : digest}  source.tar.gz`,
          `${releaseManifestDigest}  release-manifest.json`,
          `${buildManifestDigest}  build-manifest.json`,
          `${imageManifestDigest}  images-manifest.json`,
          ...['console', 'portal', 'console-v2', 'landing', 'edge'].map(surface =>
            `${createHash('sha256').update(fs.readFileSync(path.join(release, `builds/${surface}.tar.gz`))).digest('hex')}  builds/${surface}.tar.gz`),
          `${mobileAabDigest}  builds/fieldops.aab`,
        ].join('\n') + '\n');
      }
      const trustedRunner = 'fixture-hosted';
      const runnerEnvironment = state === 'unexpected signing runner' ? 'fixture-other' : trustedRunner;
      const certificate = state === 'missing signing runner' ? {} : { runnerEnvironment };
      const env = {
        ATTESTED: String(state !== 'invalid attestation'),
        ATTESTATION_RESULTS: JSON.stringify([{ verificationResult: { signature: { certificate } } }]),
        ATTESTED_RUNNER_ENVIRONMENT: trustedRunner,
        SOURCE_DIGEST: digest,
      };
      const verified = shell(attestation + archiveVerification.run, env);
      expect(verified.status === 0).toBe(state === 'valid');
      const docs = fs.readFileSync(path.resolve(__dirname, '../../../DELIVERY.md'), 'utf8');
      const rollback = docs.split('### Landing archive retention and rollback')[1].split('```bash\n')[1].split('```')[0];
      const restored = shell(attestation + rollback, env, release);
      expect(restored.status === 0).toBe(state === 'valid');
      if (state === 'valid') {
        expect(fs.readFileSync(path.join(release, 'github-output'), 'utf8')).toBe(`digest=${digest}\n`);
        expect(fs.readFileSync(path.join(release, 'source.tar.gz'))).toEqual(archive);
      }
    },
  );

  test.each([
    'valid', 'changed archive', 'changed checksum', 'extra checksum entry', 'missing checksum', 'empty archive', 'missing archive',
  ])('staging attests only an archive that matches its recorded digest: %s', state => {
    const { steps } = staging.jobs['qualify-landing'];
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

  test('rollback refuses an archive and checksum that agree with each other but not with the release record', () => {
    const swapped = 'swapped source archive bytes';
    const digest = createHash('sha256').update(swapped).digest('hex');
    fs.writeFileSync(path.join(directory, 'source.tar.gz'), swapped);
    fs.writeFileSync(path.join(directory, 'release-manifest.json'), '{}\n');
    fs.writeFileSync(path.join(directory, 'build-manifest.json'), '{}\n');
    fs.writeFileSync(path.join(directory, 'images-manifest.json'), '{}\n');
    fs.mkdirSync(path.join(directory, 'builds'));
    const subjects = ['console', 'portal', 'console-v2', 'landing', 'edge'];
    for (const surface of subjects) fs.writeFileSync(path.join(directory, `builds/${surface}.tar.gz`), `${surface} build`);
    fs.writeFileSync(path.join(directory, 'builds/fieldops.aab'), 'mobile build\n');
    fs.writeFileSync(path.join(directory, 'SHA256SUMS'), [
      `${digest}  source.tar.gz`,
      ...['release-manifest.json', 'build-manifest.json', 'images-manifest.json']
        .map(file => `${createHash('sha256').update(fs.readFileSync(path.join(directory, file))).digest('hex')}  ${file}`),
      ...subjects.map(surface => `builds/${surface}.tar.gz`)
        .map(file => `${createHash('sha256').update(fs.readFileSync(path.join(directory, file))).digest('hex')}  ${file}`),
      `${createHash('sha256').update(fs.readFileSync(path.join(directory, 'builds/fieldops.aab'))).digest('hex')}  builds/fieldops.aab`,
    ].join('\n') + '\n');
    const docs = fs.readFileSync(path.resolve(__dirname, '../../../DELIVERY.md'), 'utf8');
    const rollback = docs.split('### Landing archive retention and rollback')[1].split('```bash\n')[1].split('```')[0];
    const env = {
      ATTESTED: 'true', ATTESTED_RUNNER_ENVIRONMENT: 'fixture-hosted',
      ATTESTATION_RESULTS: JSON.stringify([{ verificationResult: { signature: { certificate: { runnerEnvironment: 'fixture-hosted' } } } }]),
    };
    expect(shell(attestation + rollback, { ...env, SOURCE_DIGEST: digest }).status).toBe(0);
    expect(shell(attestation + rollback, { ...env, SOURCE_DIGEST: 'e'.repeat(64) }).status).not.toBe(0);
  });

  test('publishes the verified archive, manifests, and checksum without changing any asset', () => {
    const archive = Buffer.from('fixture main train archive');
    const digest = createHash('sha256').update(archive).digest('hex');
    const checksum = `${digest}  source.tar.gz\n`;
    const release = path.join(directory, 'release');
    fs.mkdirSync(release);
    fs.writeFileSync(path.join(release, 'source.tar.gz'), archive);
    const imageManifest = Buffer.from('{"console":"sha256:' + '1'.repeat(64) + '"}\n');
    const mobileAab = Buffer.from('fixture signed FieldOps AAB bytes');
    fs.mkdirSync(path.join(release, 'builds'));
    fs.writeFileSync(path.join(release, 'images-manifest.json'), imageManifest);
    fs.writeFileSync(path.join(release, 'builds/fieldops.aab'), mobileAab);
    for (const surface of ['console', 'portal', 'console-v2', 'landing', 'edge']) {
      fs.writeFileSync(path.join(release, `builds/${surface}.tar.gz`), `${surface} build`);
    }
    const fullChecksum = [
      checksum.trim(),
      `${createHash('sha256').update(imageManifest).digest('hex')}  images-manifest.json`,
      ...['console', 'portal', 'console-v2', 'landing', 'edge'].map(surface =>
        `${createHash('sha256').update(fs.readFileSync(path.join(release, `builds/${surface}.tar.gz`))).digest('hex')}  builds/${surface}.tar.gz`),
      `${createHash('sha256').update(mobileAab).digest('hex')}  builds/fieldops.aab`,
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(release, 'release-manifest.json'), JSON.stringify({
      schema: 1,
      commit: sha,
      images: { console: { digest: 'sha256:' + '1'.repeat(64) } },
      build_run_id: 1,
      build_run_attempt: 2,
      mobile_aab: {
        archive: 'builds/fieldops.aab',
        sha256: createHash('sha256').update(mobileAab).digest('hex'),
      },
    }));
    fs.writeFileSync(path.join(release, 'build-manifest.json'), JSON.stringify({ schema: 1, commit: sha, builds: {} }));
    fs.writeFileSync(path.join(release, 'SHA256SUMS'), fullChecksum);
    const publication = shell(`
      node() {
        test "$*" = "scripts/ci-hosted/milestone-release-notes.cjs" || return 2
        printf '%s\\n' 'Synthetic milestone release notes'
      }
      gh() {
        case "$1 $2" in
          'api repos/example/platform/commits/refs%2Ftags%2Fv1.2.3') printf '%s' "$RELEASE_SHA" ;;
          'release create')
            test "$3" = "$RELEASE_TAG" || return 2
            test "\${*: -2}" = '--notes-file release/notes.md' || return 2
            grep -Fxq 'Synthetic milestone release notes' release/notes.md || return 2
            mkdir published
            for asset in "\${@:4}"; do
              [[ "$asset" == --repo ]] && break
              cp -- "$asset" published/
            done
            ;;
          *) return 2 ;;
        esac
      }
      ${publish.steps.at(-1).run}`, { SOURCE_DIGEST: digest, MAIN_TRAIN_RUN: '10', MAIN_TRAIN_ATTEMPT: '2' });
    expect(publication.status).toBe(0);
    expect(fs.readFileSync(path.join(directory, 'published/source.tar.gz'))).toEqual(archive);
    expect(fs.readFileSync(path.join(directory, 'published/SHA256SUMS'), 'utf8')).toBe(fullChecksum);
  });
});
