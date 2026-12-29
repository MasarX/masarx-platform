const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { parse } = require('yaml');

const root = resolve(__dirname, '../../..');
const source = readFileSync(join(root, '.github/workflows/main.yml'), 'utf8');
const deploy = parse(source).jobs.database.steps.find(step => step.id === 'deploy').run;

test('DEV database deployment uses one advisory-lock fence for the migration push', () => {
  const fence = deploy.indexOf('node scripts/deploy/dev-apply-fence.cjs "$cli"');
  const staging = deploy.indexOf('"$cli" db push --linked --yes');
  expect(fence).toBeGreaterThan(deploy.indexOf('bash scripts/deploy/prepare-executor-plan.sh'));
  expect(fence).toBeGreaterThan(-1);
  expect(staging).toBeGreaterThan(fence);
  expect(deploy).toContain('if [[ "$DEPLOY_ENV" == dev ]]; then');
  expect(deploy).toMatch(/else[\s\S]+apply_status=1[\s\S]+\"\$cli\" db push --linked --yes/);
  expect(deploy).not.toContain('cron_paused');
  expect(deploy).not.toContain('bash scripts/deploy/pause-dev-cron.sh');
  expect(deploy).not.toContain('bash scripts/deploy/drain-pg-net.sh');
});

test('the fence script is syntax checked and only accepts DEV', () => {
  const fence = readFileSync(join(root, 'scripts/deploy/dev-apply-fence.cjs'), 'utf8');
  expect(fence).toContain("DEPLOY_ENV !== 'dev'");
  expect(fence).toContain('pg_try_advisory_lock');
  expect(fence).toContain('lock_timeout');
  expect(fence).toContain('Fence cleanup verified.');
});


test('staging records its attempt before pre-apply while DEV waits for the fence', () => {
  const { run } = parse(source).jobs.database.steps.find(step => step.id === 'deploy');
  const helper = readFileSync(join(root, 'scripts/deploy/prepare-executor-plan.sh'), 'utf8');
  const stagingAttempt = "printf 'attempted=true\\n' >> \"$GITHUB_OUTPUT\"";
  const stagingGate = [
    'if [[ ${DEPLOY_ENV:-} == stg ]]; then',
    '  [[ -n "${GITHUB_OUTPUT:-}" ]] || refuse',
    `  ${stagingAttempt}`,
    'fi',
  ].join('\n');
  expect(helper).toContain(stagingGate);
  expect(helper).toContain(stagingAttempt);
  expect(helper.indexOf(stagingAttempt)).toBeLessThan(helper.indexOf('PGHOST='));
  expect(run).not.toContain(stagingAttempt);
  expect(run).toContain("apply_status=preapply-failed");
  expect(run).toContain("fence_status=${PIPESTATUS[0]}");
  expect(run).toContain("grep -q '^DEV apply: Migration push starting\\.$'");
  expect(run).toContain('(( fence_status == 0 )) || exit \"$fence_status\"');
  expect(run.indexOf("recordAttempt" )).toBe(-1);

  const directory = mkdtempSync(join(tmpdir(), 'dev-apply-fence-workflow-'));
  try {
    for (const [environment, output] of [['stg', 'attempted=true\n'], ['dev', '']]) {
      const githubOutput = join(directory, `${environment}.out`);
      const result = spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', stagingGate], {
        env: { PATH: process.env.PATH, DEPLOY_ENV: environment, GITHUB_OUTPUT: githubOutput },
        encoding: 'utf8',
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(existsSync(githubOutput) ? readFileSync(githubOutput, 'utf8') : '').toBe(output);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('repair is invoked only after the fence checks and uses its own client', () => {
  const fence = readFileSync(join(root, 'scripts/deploy/dev-apply-fence.cjs'), 'utf8');
  expect(fence).toContain(".repair()");
  expect(fence).not.toContain("repairWithClient(db)");
  expect(fence.indexOf("if (prepare)")).toBeGreaterThan(fence.indexOf("active lease"));
});
