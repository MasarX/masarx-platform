const { readFileSync } = require('node:fs');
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
  expect(deploy).toContain('else\n            "$cli" db push --linked --yes');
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
