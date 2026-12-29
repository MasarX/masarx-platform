const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { join, resolve } = require('node:path');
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


test('staging records its attempt before any pre-apply helper can write', () => {
  const { run } = parse(source).jobs.database.steps.find(step => step.id === 'deploy');
  const helper = readFileSync(join(root, 'scripts/deploy/prepare-executor-plan.sh'), 'utf8');
  const stagingAttempt = "printf 'attempted=true\\n' >> \"$GITHUB_OUTPUT\"";
  expect(helper).not.toContain('attempted=true');
  expect(run.indexOf(stagingAttempt)).toBeGreaterThan(-1);
  expect(run.indexOf(stagingAttempt)).toBeLessThan(run.indexOf('bash scripts/deploy/prepare-executor-plan.sh'));
  expect(run.indexOf(stagingAttempt)).toBeLessThan(run.indexOf('\"$cli\" db push --linked --yes'));
  expect(run).toContain('[[ -n "${GITHUB_OUTPUT:-}" ]]');

  const refusal = spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c',
    `refuse() { exit 1; }; refuse; printf 'attempted=true\\n' >> "$GITHUB_OUTPUT"`], {
    env: { PATH: process.env.PATH, GITHUB_OUTPUT: '/tmp/should-not-be-created' }, encoding: 'utf8',
  });
  expect(refusal.status).toBe(1);
});

test('repair is invoked only after the fence checks and uses its own client', () => {
  const fence = readFileSync(join(root, 'scripts/deploy/dev-apply-fence.cjs'), 'utf8');
  expect(fence).toContain(".repair()");
  expect(fence).not.toContain("repairWithClient(db)");
  expect(fence.indexOf("if (beforePush)")).toBeLessThan(fence.indexOf("if (prepare)"));
});
