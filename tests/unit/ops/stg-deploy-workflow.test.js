const { ok } = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { satisfies } = require('semver');
const { parse } = require('yaml');
const { evaluate } = require('../../../scripts/deploy/apply-guard.cjs');

const root = resolve(__dirname, '../../..');
const workflow = parse(readFileSync(resolve(root, '.github/workflows/main.yml'), 'utf8'));
const { database, summary, 'stg-summary': stgSummary } = workflow.jobs;
const deploy = database.steps.find(step => step.id === 'deploy');
const refGuard = summary.steps[0].run;
const deployJobs = ['database', 'console', 'portal', 'landing', 'ingress'];
const stagingJobs = { database: 'stg-database', console: 'stg-console', portal: 'stg-portal', landing: 'landing-stg', ingress: 'stg-ingress' };
const surfaces = ['stg-database', 'stg-console', 'console-v2-stg', 'stg-portal', 'landing-stg', 'stg-ingress', 'stg-release-journeys', 'stg-summary'];
const releasePattern = workflow.jobs['stg-database'].env.STG_RELEASE_REF_PATTERN;

function runPython(step, env, directory) {
  const [, script] = step.run.match(/python3 - <<'PY'\n([\s\S]*?)\nPY/);
  return spawnSync('python3', ['-c', script], {
    cwd: directory,
    env: { ...process.env, RUNNER_TEMP: directory, ...env },
    encoding: 'utf8',
  });
}

test('staging lanes can enter the serialized lifecycle only after the bundle is verified', () => {
  const { jobs } = workflow;
  const staged = Object.entries(jobs).filter(([, job]) => (job.environment?.name ?? job.environment) === 'stg').map(([id]) => id);
  expect(staged.sort()).toEqual(['stg-admit', 'stg-reset', 'stg-rollback', 'stg-backup-restore', 'stg-wipe', ...surfaces.filter(id => id !== 'stg-summary')].sort());
  const ancestors = id => [].concat(jobs[id].needs ?? []).flatMap(need => [need, ...ancestors(need)]);
  for (const id of [...staged, 'stg-summary', 'qualify-landing']) {
    expect([...jobs[id].if.matchAll(/lane == '([\w-]+)'/g)].map(([, lane]) => lane)).toEqual(['train']);
    expect(ancestors(id)).toContain('verify-stg-bundle');
    expect(jobs[id].env?.DEPLOY_ENV ?? 'stg').toBe('stg');
  }
  expect(jobs['stg-admit'].steps.find(step => step.id === 'verify')).toMatchObject({
    env: { GH_TOKEN: '${{ github.token }}' },
    run: expect.stringContaining('bash scripts/deploy/require-ci-gate.sh'),
  });
  expect(jobs['stg-admit'].permissions).toMatchObject({ contents: 'read', checks: 'read', actions: 'read' });
  expect(jobs['stg-database']).toMatchObject({
    needs: ['admit', 'stg-admit', 'stg-reset'],
    permissions: { actions: 'read', checks: 'read', contents: 'read' },
    env: { STG_DATABASE_BINDING: '${{ needs.stg-admit.outputs.target }}' },
  });
  expect(jobs['qualify-landing']).toMatchObject({
    needs: ['admit', ...surfaces],
    permissions: { contents: 'read', attestations: 'write', 'id-token': 'write' },
  });
});

test('manual staging dispatch validates the selected main commit instead of dispatch default SHA', () => {
  const verifier = readFileSync(resolve(root, 'scripts/deploy/verify-release-tag.sh'), 'utf8');
  expect(verifier).toContain('"$(git rev-parse HEAD)" != "$expected"');
  expect(verifier).toContain('git rev-list --first-parent refs/remotes/origin/main');
  expect(verifier).not.toContain('"$expected" != "$GITHUB_SHA"');
});

test('main produces one attested build bundle (apps, edge, images, mobile) and deploy jobs consume each immutable surface', () => {
  const main = parse(readFileSync(resolve(root, '.github/workflows/main.yml'), 'utf8'));
  const build = main.jobs['build-bundle'];
  expect(build.needs).toEqual(['admit', 'main-gate', 'build-container-image', 'android-sign']);
  expect(build.if).toContain("needs.main-gate.result == 'success'");
  const buildRun = build.steps.find(step => step.name === 'Create immutable source bundle').run;
  expect(buildRun).toContain('$release/builds/$surface.tar.gz');
  for (const surface of ['console-v2', 'landing', 'edge']) {
    expect(buildRun).toContain(`builds/${surface}.tar.gz`);
  }
  expect(buildRun).toContain('masarx-release.tar.gz');
  expect(build.steps.some(step => step.uses?.startsWith('actions/attest-build-provenance@'))).toBe(true);
  expect(main.jobs['verify-dev-bundle'].needs).toEqual(['admit', 'build-bundle']);
  expect(main.jobs['verify-stg-bundle'].needs).toEqual(['admit', 'build-bundle', 'verify-dev-bundle', 'dev-health']);
  expect(main.jobs.database.needs).toEqual(['admit', 'verify-dev-bundle']);
  expect(main.jobs['stg-admit'].needs).toEqual(['admit', 'verify-stg-bundle']);

  const dbMaterialize = database.steps.find(step => step.name === 'Materialize the verified immutable release surface');
  expect(dbMaterialize.run).toContain(' edge');
  expect(JSON.stringify(database)).not.toMatch(/npm run edge:sync-shared|npm run edge:prepare-resource-import-exceljs|verify-frozen-lock\.cjs/);
  expect(database.steps.some(step => step.name === 'Check deployed Edge inventory')).toBe(true);
  expect(deploy.run).toContain('bash scripts/edge/verify-frozen-manifest.sh "$EDGE_FROZEN_WORKDIR"');

  for (const [jobName, surface] of [['console', 'console'], ['portal', 'portal'], ['console-v2', 'console-v2'], ['console-v2-stg', 'console-v2'], ['landing', 'landing']]) {
    const job = workflow.jobs[jobName];
    expect(job.steps.some(step => step.uses?.startsWith('actions/download-artifact@'))).toBe(true);
    const materialize = job.steps.find(step => step.name === 'Materialize the verified immutable release surface');
    expect(materialize.run).toContain(surface);
    expect(JSON.stringify(job)).not.toMatch(/vercel(?:\.exe)?" build|npm run build:landing|console-v2-dev\.mjs build/);
  }
});

test('validates replay inputs before recording the wipe obligation and before mutation', () => {
  const { 'stg-admit': admit, 'stg-reset': reset } = workflow.jobs;
  expect(admit.needs).toEqual(['admit', 'verify-stg-bundle']);
  expect(admit.environment).toEqual({ name: 'stg', deployment: false });
  const runs = admit.steps.map(step => step.run).filter(Boolean);
  expect(runs[0]).toContain('bash scripts/deploy/require-ci-gate.sh');
  expect(runs.slice(1)).toEqual([
    'node scripts/deploy/apply-guard.cjs',
    'node scripts/deploy/stg-database.cjs bind',
    'bash scripts/deploy/stg-database.sh install',
    'bash scripts/deploy/stg-database.sh previous',
    'bash scripts/deploy/stg-database.sh prepare\nbash scripts/deploy/stg-database.sh preflight\n',
    'node scripts/deploy/stg-database.cjs open',
  ]);
  expect(admit.outputs).toEqual({
    sha: '${{ steps.verify.outputs.sha }}',
    target: '${{ steps.target.outputs.binding }}',
    receipt: '${{ steps.receipt.outputs.id }}',
    baseline: '${{ steps.baseline.outputs.sha }}',
    digest: '${{ needs.verify-stg-bundle.outputs.digest }}',
    bundle_run_id: '${{ needs.verify-stg-bundle.outputs.run_id }}',
    bundle_name: '${{ needs.verify-stg-bundle.outputs.artifact_name }}',
  });
  expect(admit.permissions.deployments).toBe('write');
  expect(reset.needs).toEqual(['admit', 'stg-admit']);
  expect(reset.environment).toEqual(admit.environment);
  expect(reset.steps.find(step => step.env?.STG_BASELINE_SHA)).toMatchObject({
    env: { STG_BASELINE_SHA: '${{ needs.stg-admit.outputs.baseline }}' },
    run: expect.stringContaining('bash scripts/deploy/stg-database.sh previous'),
  });
  expect(reset.steps.map(step => step.run).slice(-3)).toEqual([
    'bash scripts/deploy/stg-database.sh prepare',
    'bash scripts/deploy/stg-database.sh reset',
    'bash scripts/deploy/stg-database.sh replay',
  ]);
  expect(deploy.env.STG_DATABASE_BINDING).toBe('${{ env.STG_DATABASE_BINDING }}');
  expect(database.env).not.toHaveProperty('STG_DATABASE_BINDING');
  expect(deploy.run).toContain('node scripts/deploy/stg-database.cjs verify');
  expect(deploy.run.indexOf('node scripts/deploy/stg-database.cjs verify')).toBeLessThan(deploy.run.indexOf('link --project-ref'));
  expect(deploy.run.indexOf('db push --linked --yes')).toBeLessThan(deploy.run.indexOf('functions deploy'));
});

test('runs backup after qualification and attempts wipe even when the reset runner publishes no outputs', () => {
  const { 'stg-admit': admit, 'stg-reset': reset, 'stg-wipe': wipe, 'stg-backup-restore': backup } = workflow.jobs;
  expect(backup.needs).toEqual(['admit', 'stg-admit', 'qualify-landing']);
  expect(backup.steps.map(step => step.env?.EXPECTED_SHA).filter(Boolean)).toEqual(['${{ needs.stg-admit.outputs.sha }}']);
  expect(backup.steps.map(step => step.env?.STG_DATABASE_BINDING).filter(Boolean)).toEqual(['${{ needs.stg-admit.outputs.target }}']);
  expect(reset.outputs).toBeUndefined();
  expect(wipe.needs).toEqual(['admit', 'stg-admit', 'stg-reset', ...surfaces, 'stg-rollback', 'qualify-landing', 'stg-backup-restore']);
  expect(wipe.if).toBe("${{ always() && needs.admit.outputs.lane == 'train' && needs.stg-admit.outputs.receipt != '' }}");
  expect(wipe.environment).toEqual(admit.environment);
  expect(wipe.steps.at(-2)).toMatchObject({
    if: "${{ always() && steps.link.outcome == 'success' }}",
    env: { STG_DATABASE_BINDING: '${{ needs.stg-admit.outputs.target }}', STG_CLEANUP_ID: '${{ needs.stg-admit.outputs.receipt }}' },
    run: 'bash scripts/deploy/stg-database.sh wipe',
  });
  expect(wipe.steps.at(-1)).toMatchObject({
    if: 'always()',
    env: { WIPE_OUTCOME: '${{ steps.wipe.outcome }}' },
    run: expect.stringContaining('GITHUB_STEP_SUMMARY'),
  });
});

test('requires signed-in and tracking journeys for staging and binds the Console V2 fixture', () => {
  const job = workflow.jobs['stg-release-journeys'];
  expect(job.environment).toEqual({ name: 'stg', deployment: false });
  expect(job.needs).toEqual(['admit', 'stg-admit', 'stg-console', 'console-v2-stg', 'stg-portal', 'landing-stg', 'stg-ingress']);
  expect(job['continue-on-error']).toBeUndefined();
  expect(job.steps.at(-1)).toMatchObject({
    id: 'verify-journeys',
    env: {
      STG_DATABASE_BINDING: '${{ needs.stg-admit.outputs.target }}',
      CONSOLE_PREVIEW_ORIGIN: '${{ needs.stg-console.outputs.preview_origin }}',
      PORTAL_PREVIEW_ORIGIN: '${{ needs.stg-portal.outputs.preview_origin }}',
      LANDING_URL: "${{ needs['landing-stg'].outputs.url }}",
    },
    run: 'node scripts/ci-hosted/stg-journeys.mjs',
  });
  expect(stgSummary.needs).toContain('stg-release-journeys');
  expect(job.outputs.staging_healthy).toBe("${{ steps.verify-journeys.outcome == 'success' }}");
  expect(workflow.jobs['console-v2-stg'].env).toMatchObject({
    NEXT_PUBLIC_SUPABASE_URL: '${{ vars.NEXT_PUBLIC_SUPABASE_URL }}',
    STG_DATABASE_BINDING: '${{ needs.stg-admit.outputs.target }}',
  });
  expect(workflow.jobs['console-v2'].env).not.toHaveProperty('STG_DATABASE_BINDING');
});

test('staging repeats the exact DEV deploy steps in its own environment and lock', () => {
  expect(database.permissions.checks).toBe('read');
  for (const [name, stagingName] of Object.entries(stagingJobs)) {
    for (const [environment, id] of [['dev', name], ['stg', stagingName]]) {
      const job = workflow.jobs[id];
      expect(job.environment).toBe(environment);
      expect(job.env.DEPLOY_ENV).toBe(environment);
      expect(job.concurrency.group).toBe(id === 'database' ? 'dev-release' : `deploy-${environment}-${name}`);
      expect(job.concurrency['cancel-in-progress']).toBe(false);
      expect(job.steps[0].run.startsWith(refGuard)).toBe(true);
      expect(job.env.DEPLOY_TARGET_ENV).toBe('${{ vars.DEPLOY_TARGET_ENV }}');
      expect(Object.keys(job.steps[0].env)).toEqual(['CONFIGURED']);
    }
    expect(workflow.jobs[stagingName].steps).toEqual(workflow.jobs[name].steps);
  }
  expect(stgSummary.steps.slice(0, 2)).toEqual(summary.steps);
});

test.each([
  ['dev', 'refs/heads/main', 0],
  ['dev', 'refs/tags/v0.2.0-rc.1', 1],
  ['stg', 'refs/heads/main', 0],
  ['stg', 'refs/tags/v0.2.0-rc.1', 1],
  ['stg', 'refs/tags/v10.21.32-rc.40', 1],
  ['stg', 'refs/heads/v0.2.0-rc.1', 1],
  ['stg', 'refs/tags/v00.2.0-rc.1', 1],
  ['stg', 'refs/tags/v0.2.0-rc.01', 1],
  ['stg', 'refs/tags/v0.2.0-rc.1-extra', 1],
  ['stg', 'refs/tags/v0.2.0', 1],
  ['prod', 'refs/tags/v0.2.0-rc.1', 1],
])('deploy ref admission for %s and %s exits %i', (environment, ref, status) => {
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', refGuard], {
    env: { ...process.env, DEPLOY_ENV: environment, GITHUB_REF: ref, STG_RELEASE_REF_PATTERN: releasePattern },
    encoding: 'utf8',
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(status);
});

test.each([
  ['dev', 'refs/heads/main', '', 'true', 'true', 0],
  ['dev', 'refs/heads/main', '', 'false', 'false', 0],
  ['stg', 'refs/heads/main', '', 'true', 'false', 1],
  ['stg', 'refs/heads/main', 'dev', 'true', 'false', 1],
  ['stg', 'refs/heads/main', 'stg', 'true', 'true', 0],
  ['stg', 'refs/heads/main', 'stg', 'false', 'false', 1],
])('deploy guard for %s on %s with target %j and credentials %s reports configured=%s and exits %i',
  (environment, ref, target, credentials, configured, status) => {
    const directory = mkdtempSync(join(tmpdir(), 'stg-deploy-guard-'));
    try {
      for (const name of deployJobs) {
        const output = join(directory, name);
        const guard = workflow.jobs[name].steps[0];
        const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', guard.run], {
          env: {
            ...process.env,
            CONFIGURED: credentials,
            DEPLOY_ENV: environment,
            DEPLOY_TARGET_ENV: target,
            GITHUB_JOB: name,
            GITHUB_OUTPUT: output,
            GITHUB_REF: ref,
            STG_RELEASE_REF_PATTERN: releasePattern,
          },
          encoding: 'utf8',
        });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(status);
        expect(readFileSync(output, 'utf8')).toBe(`configured=${configured}\n`);
        if (status === 1) {
          expect(result.stdout).toContain(`::error::${name} is not configured for staging.`);
        } else {
          expect(result.stdout).toBe(configured === 'false' && name !== 'database' ? `::notice::${name} skipped: not configured\n` : '');
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

test('DEV and staging consume the attested Landing build and publish the matching Edge secret', () => {
  const guard = database.steps.find(step => step.id === 'turnstile-config');
  expect(guard.env).toEqual({
    LANDING_TURNSTILE_SITE_KEY: '${{ vars.LANDING_TURNSTILE_SITE_KEY }}',
    HAS_MARKETING_TURNSTILE_SECRET_KEY: "${{ secrets.MARKETING_TURNSTILE_SECRET_KEY != '' }}",
    HAS_MARKETING_IP_HASH_SALT: "${{ secrets.MARKETING_IP_HASH_SALT != '' }}",
  });
  expect(guard.if).toBe("${{ !(env.DEPLOY_ENV == 'dev' && env.DEV_DEPLOY_TARGET == 'self-hosted') }}");
  expect(database.steps.indexOf(guard)).toBeLessThan(database.steps.findIndex(step => step.uses?.startsWith('actions/checkout@')));
  for (const name of ['landing', 'landing-stg']) {
    const job = workflow.jobs[name];
    const materialize = job.steps.find(step => step.name === 'Materialize the verified immutable release surface');
    expect(materialize.run).toContain('surface=landing');
    expect(JSON.stringify(job)).not.toContain('npm run build:landing');
  }
  expect(deploy.env.MARKETING_TURNSTILE_SECRET_KEY).toBe('${{ secrets.MARKETING_TURNSTILE_SECRET_KEY }}');
  const writeSecret = `printf 'MARKETING_TURNSTILE_SECRET_KEY=%s\\n' "$MARKETING_TURNSTILE_SECRET_KEY" >> "$secret_file"`;
  const publish = deploy.run.match(/^"\$cli" secrets set .* --env-file "\$secret_file"$/gm);
  expect(publish).toHaveLength(1);
  expect(deploy.run.indexOf(writeSecret)).toBeGreaterThan(deploy.run.indexOf('umask 077'));
  expect(deploy.run.indexOf(writeSecret)).toBeLessThan(deploy.run.indexOf(publish[0]));
  expect(deploy.env.MARKETING_IP_HASH_SALT).toBe('${{ secrets.MARKETING_IP_HASH_SALT }}');
  const writeSalt = `printf 'MARKETING_IP_HASH_SALT=%s\\n' "$MARKETING_IP_HASH_SALT" >> "$secret_file"`;
  expect(deploy.run.indexOf(writeSalt)).toBeGreaterThan(deploy.run.indexOf('umask 077'));
  expect(deploy.run.indexOf(writeSalt)).toBeLessThan(deploy.run.indexOf(publish[0]));
});

test.each([
  ['stg', undefined, 1],
  ['stg', 'self-hosted', 1],
  ['dev', undefined, 1],
  ['dev', 'managed', 1],
  ['dev', 'self-hosted', 0],
])('hosted Landing guard for %s with DEV_DEPLOY_TARGET=%j exits %i when configuration is missing', (deployEnv, devDeployTarget, status) => {
  const guard = database.steps.find(step => step.id === 'turnstile-config');
  expect(guard.if).toBe("${{ !(env.DEPLOY_ENV == 'dev' && env.DEV_DEPLOY_TARGET == 'self-hosted') }}");
  const output = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', [
    'if [[ "$DEPLOY_ENV" == dev && "$DEV_DEPLOY_TARGET" == self-hosted ]]; then exit 0; fi',
    guard.run,
  ].join('\n')], {
    env: {
      PATH: process.env.PATH,
      DEPLOY_ENV: deployEnv,
      ...(devDeployTarget === undefined ? {} : { DEV_DEPLOY_TARGET: devDeployTarget }),
      LANDING_TURNSTILE_SITE_KEY: '',
      HAS_MARKETING_TURNSTILE_SECRET_KEY: 'false',
      HAS_MARKETING_IP_HASH_SALT: 'false',
    },
    encoding: 'utf8',
  });
  expect(output.error).toBeUndefined();
  expect(output.status).toBe(status);
  expect(output.stderr).toBe(status === 1 ? '::error::LANDING_TURNSTILE_SITE_KEY is required for the hosted Landing deploy.\n' : '');
});

test.each([
  ['fixture-site', 'true', 'true', null],
  ['', 'true', 'true', 'LANDING_TURNSTILE_SITE_KEY'],
  ['  ', 'true', 'true', 'LANDING_TURNSTILE_SITE_KEY'],
  ['fixture-site', 'false', 'true', 'MARKETING_TURNSTILE_SECRET_KEY'],
  ['fixture-site', '', 'true', 'MARKETING_TURNSTILE_SECRET_KEY'],
  ['fixture-site', 'true', 'false', 'MARKETING_IP_HASH_SALT'],
  ['fixture-site', 'true', '', 'MARKETING_IP_HASH_SALT'],
])('hosted Landing configuration checks site key %j, Turnstile secret presence %j, and IP salt presence %j', (siteKey, hasSecret, hasSalt, missing) => {
  const guard = database.steps.find(step => step.id === 'turnstile-config');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', guard.run], {
    env: {
      PATH: process.env.PATH,
      LANDING_TURNSTILE_SITE_KEY: siteKey,
      HAS_MARKETING_TURNSTILE_SECRET_KEY: hasSecret,
      HAS_MARKETING_IP_HASH_SALT: hasSalt,
    },
    encoding: 'utf8',
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(missing ? 1 : 0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe(missing ? `::error::${missing} is required for the hosted Landing deploy.\n` : '');
});

test.each([
  ['stg', 'true', 0],
  ['dev', 'true', 1],
  ['stg', 'false', 1],
])('Console V2 staging guard with target %s and required settings %s exits %i',
  (target, configured, status) => {
    const guard = workflow.jobs['console-v2-stg'].steps[0];
    expect(guard.env.CONFIGURED).toMatch(/\bvars\.CONSOLE_V2_STG_ORIGIN != ''\s*&&/);
    expect(guard.env.CONFIGURED).not.toContain('CONSOLE_V2_DEV_ORIGIN');
    const directory = mkdtempSync(join(tmpdir(), 'stg-console-v2-guard-'));
    try {
      const output = join(directory, 'guard');
      const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-c', guard.run], {
        env: {
          ...process.env,
          CONFIGURED: configured,
          DEPLOY_ENV: 'stg',
          DEPLOY_TARGET_ENV: target,
          GITHUB_JOB: 'console-v2-stg',
          GITHUB_OUTPUT: output,
          GITHUB_REF: 'refs/heads/main',
          STG_RELEASE_REF_PATTERN: releasePattern,
        },
        encoding: 'utf8',
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(status);
      expect(readFileSync(output, 'utf8')).toBe(`configured=${status === 0}\n`);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

test.each([
  ['staging', deploy.run, [
    'elif [[ "$DEPLOY_ENV" == stg ]]; then',
    '  preapply_mode=renderer',
    'fi',
    'if [[ "$DEPLOY_ENV" == stg ]]; then',
    '  [[ -n "${GITHUB_OUTPUT:-}" ]] || { echo \'::error::GITHUB_OUTPUT is required to record the staging database push attempt.\' >&2; exit 1; }',
    '  printf \'attempted=true\\n\' >> "$GITHUB_OUTPUT"',
    'fi',
    'bash scripts/deploy/prepare-executor-plan.sh "$preapply_mode"',
  ].join('\n'), '"$cli" db push --linked --yes'],
  ['production', readFileSync(resolve(root, 'docs/ops/production-release.md'), 'utf8'),
    'DEPLOY_ENV=prod bash scripts/deploy/prepare-executor-plan.sh renderer', '"$SUPABASE_CLI" db push --linked --yes'],
])('%s uses the renderer pre-apply before migration push', (_environment, run, preapply, push) => {
  expect(run).toContain(preapply);
  expect(run.indexOf(preapply)).toBeLessThan(run.indexOf(push));
});

test('dev screens pending migrations without running an executor or renderer pre-apply', () => {
  const match = deploy.run.match(/^preapply_mode=executor\n[\s\S]*?^bash scripts\/deploy\/prepare-executor-plan\.sh "\$preapply_mode"\n/m);
  expect(match).not.toBeNull();
  const [dispatch] = match;
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eu', '-c', `bash() { printf '%s\\n' "$*"; }\n${dispatch}`], {
    env: { ...process.env, DEPLOY_ENV: 'dev' },
    encoding: 'utf8',
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('scripts/deploy/prepare-executor-plan.sh screen\n');
  const helper = readFileSync(resolve(root, 'scripts/deploy/prepare-executor-plan.sh'), 'utf8');
  expect(helper).toContain('-v "screen_only=$([[ $mode == screen ]] && echo true || echo false)"');
  expect(helper).toMatch(/\\if :screen_only\n\\echo screened\n\\elif :fresh/);
});

test.each(['console', 'portal'])('staging %s publishes its preview with stable alias assignment confined to DEV', surface => {
  const appDeploy = workflow.jobs[surface].steps.find(step => step.id === 'deploy');
  expect(appDeploy.run).toContain([
    'if [[ "$DEPLOY_ENV" == dev ]]; then',
    `  node scripts/ops/vercel/validate-build.js dev-alias ${surface} "$url" "$marker"`,
    'fi',
    'printf \'%s\' "$url" | node scripts/ci-hosted/dev-e2e-previews.cjs capture',
  ].join('\n'));
});

test.each(['match', 'mismatch', 'missing digest', 'missing local value'])(
  'staging reads back caller roles without an environment marker when the roles are %s', state => {
    const readBack = Array.from(deploy.run.matchAll(/secrets list[^\n]+\|\n\s+node -e '([\s\S]+?)' 2>\/dev\/null/g))
      .find(([, script]) => script.includes('EDGE_INTERNAL_CALLER_ROLES'));
    const callerRoles = 'EDGE_INTERNAL_CALLER_ROLES';
    const names = ['LABEL_RENDERER_SIGNING_KEY', 'LABEL_RENDERER_GATEWAY_JWT', callerRoles];
    const local = names.filter(name => state !== 'missing local value' || name !== callerRoles)
      .map(name => `${name}=fixture`).join('\n');
    const listed = names.filter(name => state !== 'missing digest' || name !== callerRoles)
      .map(name => ({
        name,
        value: createHash('sha256').update(name === callerRoles && state === 'mismatch' ? 'stale' : 'fixture').digest('hex'),
      }));
    const read = file => file === 0 ? JSON.stringify(listed) : local;
    const dependencies = name => name === 'node:fs' ? { readFileSync: read } : { createHash };
    const runtime = { env: { DEPLOY_ENV: 'stg', EDGE_SECRET_FILE: 'fixture.env' }, exit: jest.fn() };

    new Function('require', 'process', readBack[1])(dependencies, runtime);
    expect(runtime.exit.mock.calls).toEqual(state === 'match' ? [] : [[1]]);
  });

test.each([undefined, ''])('a tag dispatch with expected_sha=%j refuses before release evidence lookup', async expectedSha => {
  const sha = 'a'.repeat(40);
  const annotation = 'b'.repeat(40);
  const tag = 'v0.2.0-rc.1';
  const tagPath = '/git/ref/tags/' + tag;
  const annotationPath = '/git/tags/' + annotation;
  const get = jest.fn(async path => ({
    '/git/ref/heads/main': { object: { sha } },
    [tagPath]: { object: { type: 'tag', sha: annotation } },
    [annotationPath]: { object: { type: 'commit', sha } },
  })[path]);
  const record = jest.fn();
  const env = { GITHUB_REF: 'refs/tags/' + tag, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_SHA: sha, EXPECTED_SHA: expectedSha };

  await expect(evaluate(get, env, record)).resolves.toBe('refused');
  expect(record).toHaveBeenLastCalledWith('G3: expected_sha is required for a tag dispatch');
  expect(get.mock.calls.flat()).toEqual(['/git/ref/heads/main', tagPath, annotationPath]);
});

test('staging ingress mirrors DEV routes and verifies the staging Supabase origin', () => {
  const { ingress, landing, 'landing-stg': stagingLanding } = workflow.jobs;
  const prepare = ingress.steps.find(step => step.id === 'prepare');
  const publish = ingress.steps.find(step => step.id === 'deploy');
  const directory = mkdtempSync(join(tmpdir(), 'stg-ingress-'));
  try {
    const worker = 'tooling/apps/api-ingress-worker';
    mkdirSync(join(directory, worker, 'src'), { recursive: true });
    for (const file of ['wrangler.toml', 'src/index.mjs']) {
      copyFileSync(join(root, worker, file), join(directory, worker, file));
    }
    const configPath = join(directory, worker, 'wrangler.toml');
    const source = readFileSync(configPath, 'utf8');
    const stgConfig = source.split('[env.stg]')[1].split('[env.stg.vars]')[0];
    expect(stgConfig).not.toMatch(/\b(?:route|routes)\s*=/);

    const refs = { dev: 'd'.repeat(20), stg: 's'.repeat(20) };
    const supabaseOrigin = target => `https://${refs[target]}.supabase.co`;
    const prepareEnv = target => ({
      DEPLOY_ENV: target,
      SUPABASE_PROJECT_REF: refs[target],
      CORS_ALLOW_ORIGIN: `https://${target}.example.test`,
      NEXT_PUBLIC_SUPABASE_URL: `${supabaseOrigin(target)}/`,
    });
    const refusedOutput = join(directory, 'refused');
    for (const url of ['', supabaseOrigin('dev'), `${supabaseOrigin('stg')}/functions/v1`]) {
      const result = runPython(prepare, {
        ...prepareEnv('stg'),
        NEXT_PUBLIC_SUPABASE_URL: url,
        GITHUB_OUTPUT: refusedOutput,
      }, directory);
      expect(result.status).toBe(1);
      expect(result.stderr.trim()).toBe(
        '::error::NEXT_PUBLIC_SUPABASE_URL must match the staging SUPABASE_PROJECT_REF origin.',
      );
      expect(existsSync(refusedOutput)).toBe(false);
      expect(existsSync(join(directory, worker, 'deploy.json'))).toBe(false);
    }

    for (const triggers of ['', '[triggers]\ncrons = []\n']) {
      writeFileSync(configPath, source.replace(/\[triggers\][\s\S]*?(?=\n\[vars\])/, triggers));
      for (const target of ['dev', 'stg']) {
        const result = runPython(prepare, prepareEnv(target), directory);
        expect(result.status).toBe(1);
        expect(result.stderr.trim()).toBe('::error::Ingress deployment requires a non-empty triggers.crons configuration.');
        expect(existsSync(join(directory, worker, 'deploy.json'))).toBe(false);
      }
    }
    writeFileSync(configPath, source);

    const render = target => {
      const result = runPython(prepare, prepareEnv(target), directory);
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      return JSON.parse(readFileSync(join(directory, worker, 'deploy.json'), 'utf8'));
    };
    const dev = render('dev');
    const stg = render('stg');
    expect(stg).toMatchObject({ name: `${dev.name.slice(0, -4)}-stg`, workers_dev: true, preview_urls: false });
    expect(stg.triggers).toEqual({ crons: ['* * * * *'] });
    expect(dev.triggers).toEqual(stg.triggers);
    expect(stg).not.toHaveProperty('routes');
    expect(stg).not.toHaveProperty('route');
    expect(stg.vars).toEqual({
      ...dev.vars,
      CORS_ALLOW_ORIGIN: 'https://stg.example.test',
      UPSTREAM_ORIGIN: supabaseOrigin('stg'),
      REWRITE_RULES_JSON: expect.any(String),
    });
    expect(JSON.parse(stg.vars.REWRITE_RULES_JSON)).toEqual(JSON.parse(dev.vars.REWRITE_RULES_JSON));

    expect(prepare.env.NEXT_PUBLIC_SUPABASE_URL).toBe('${{ vars.NEXT_PUBLIC_SUPABASE_URL }}');
    const origin = `https://${stg.name}.account.workers.dev`;
    const schedules = stg.triggers.crons.map(cron => `schedule: ${cron}`);
    const record = { type: 'deploy', worker_name: stg.name };
    const receipt = join(directory, 'ingress-deploy.ndjson');
    const output = join(directory, 'publish');
    const publishEnv = { GITHUB_OUTPUT: output };
    for (const targets of [
      [`https://abc-${stg.name}.account.workers.dev`, ...schedules],
      [origin, ...schedules, 'https://ingress.example.test'],
      [origin],
      [origin, 'schedule: 0 * * * *'],
    ]) {
      writeFileSync(receipt, JSON.stringify({ ...record, targets }));
      const refused = runPython(publish, publishEnv, directory);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('Wrangler staging targets must match the Worker workers.dev URL and configured schedules.');
    }

    writeFileSync(receipt, JSON.stringify({ ...record, targets: [origin, ...schedules] }));
    const published = runPython(publish, publishEnv, directory);
    expect(published.stderr).toBe('');
    expect(published.status).toBe(0);
    expect(readFileSync(output, 'utf8').trim()).toBe(`url=${origin}`);
    expect(landing.needs).toEqual(['admit', 'verify-dev-bundle', 'database']);
    expect(landing.if).toContain("needs.admit.outputs.lane == 'train'");
    expect(stagingLanding.needs).toEqual(['admit', 'stg-admit', 'stg-database', 'stg-ingress']);
    expect(stagingLanding.if).toContain("needs.admit.outputs.lane == 'train'");
    expect(stagingLanding.if).toContain("needs.stg-ingress.result == 'success' && needs.stg-ingress.outputs.configured == 'true'");
    expect(ingress.outputs.configured).toBe('${{ steps.guard.outputs.configured }}');
    expect(stagingLanding.env.DEPLOY_TARGET_ENV).toBe(landing.env.DEPLOY_TARGET_ENV);
    expect(landing.environment).toBe('dev');
    expect(stagingLanding.environment).toBe('stg');
    expect(stagingLanding.concurrency).toEqual({ ...landing.concurrency, group: 'deploy-stg-landing' });
    expect(stagingLanding.steps).toEqual(landing.steps);
    expect(stgSummary.needs).toContain('landing-stg');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function assertLandingDependenciesHoisted(packages, dependencies) {
  for (const [name, range] of Object.entries(dependencies)) {
    const rootPath = `node_modules/${name}`;
    const version = packages[rootPath]?.version;
    ok(version && satisfies(version, range), `${rootPath} must satisfy ${range}; found ${version ?? 'no root copy'}`);
  }
  const nested = Object.keys(packages).find(path => path.startsWith('packages/landing-build/node_modules/'));
  ok(!nested, `Unexpected nested Landing dependency: ${nested}`);
}

test.each([
  ['a missing root copy', {}, 'found no root copy'],
  ['root version drift', {
    'node_modules/esbuild': { version: '0.29.0' },
    'packages/landing-build/node_modules/esbuild': { version: '0.28.2' },
  }, 'node_modules/esbuild must satisfy ^0.28.2; found 0.29.0'],
  ['a nested copy with a compatible root', {
    'node_modules/esbuild': { version: '0.28.2' },
    'packages/landing-build/node_modules/esbuild': { version: '0.28.2' },
  }, 'Unexpected nested Landing dependency: packages/landing-build/node_modules/esbuild'],
])('rejects %s in the Landing lockfile', (_, packages, expected) => {
  expect(() => assertLandingDependenciesHoisted(packages, { esbuild: '^0.28.2' })).toThrow(expected);
});

test('DEV and staging download and verify only the locked Landing build output', () => {
  const { scripts } = require('../../../package.json');
  const manifest = require('../../../packages/landing-build/package.json');
  const lock = require('../../../package-lock.json');
  expect(lock.packages['packages/landing-build']).toMatchObject({
    dependencies: manifest.dependencies,
    devDependencies: manifest.devDependencies,
  });
  assertLandingDependenciesHoisted(lock.packages, { ...manifest.dependencies, ...manifest.devDependencies });
  expect(scripts['ci:install:landing']).toBe(
    'npm ci --workspace @masarx/landing-build --include-workspace-root=false --ignore-scripts --no-audit --no-fund',
  );
  for (const job of ['landing', 'landing-stg']) {
    const download = workflow.jobs[job].steps.find(step => step.name === 'Download the attested immutable release bundle');
    const materialize = workflow.jobs[job].steps.find(step => step.name === 'Materialize the verified immutable release surface');
    expect(download.uses).toMatch(/^actions\/download-artifact@/);
    expect(materialize.run).toContain('surface=landing');
    expect(JSON.stringify(workflow.jobs[job])).not.toContain('npm run build:landing');
  }
});

test.each([['dev', 'landing'], ['stg', 'landing-stg']])(
  '%s Landing materializes the signed build without rebuilding',
  (_environment, job) => {
    const materialize = workflow.jobs[job].steps.find(step => step.name === 'Materialize the verified immutable release surface');
    expect(materialize.run).toContain('surface=landing');
    expect(JSON.stringify(workflow.jobs[job])).not.toMatch(/npm run build:landing|Build landing/);
  },
);
