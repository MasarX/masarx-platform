const { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { parse } = require('yaml');

const root = resolve(__dirname, '../../..');
const deploy = parse(readFileSync(join(root, '.github/workflows/deploy.yml'), 'utf8'))
  .jobs.database.steps.find(step => step.id === 'deploy').run;

function run(mode, { pause = 'echo 28', resume = 'echo 0', environment = 'dev' } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'pause-dev-cron-'));
  const at = path => join(directory, path);
  const write = (path, content) => {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), content);
    chmodSync(at(path), 0o755);
  };
  try {
    for (const file of ['scripts/deploy/pause-dev-cron.sh', 'scripts/utils/supabase-pooler.js',
      'config/certs/supabase-prod-ca-2021.crt']) {
      mkdirSync(dirname(at(file)), { recursive: true });
      copyFileSync(join(root, file), at(file));
    }
    const project = 'a'.repeat(20);
    write('supabase/.temp/pooler-url', `postgresql://postgres.${project}@aws-0-eu-west-1.pooler.supabase.com:5432/postgres`);
    write('trace', '');
    write('bin/psql', `#!/bin/bash
echo "\${!#}" >> "$TRACE"
case "\${!#}" in *pause-cron-jobs.sql) ${pause} ;; *resume-cron-jobs.sql) ${resume} ;; *) exit 9 ;; esac
`);
    const result = spawnSync('bash', ['scripts/deploy/pause-dev-cron.sh', mode], {
      cwd: directory, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, PATH: `${at('bin')}:${process.env.PATH}`, TRACE: at('trace'), DEPLOY_ENV: environment,
        SUPABASE_PROJECT_REF: project, SUPABASE_DB_PASSWORD: randomUUID() },
    });
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr,
      trace: readFileSync(at('trace'), 'utf8').split('\n').filter(Boolean).map(file => file.replace('scripts/deploy/', '')) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('pause and resume report what they did', () => {
  expect(run('pause')).toEqual({ status: 0, output: 'DEV scheduled jobs paused: 28.\n', trace: ['pause-cron-jobs.sql'] });
  expect(run('resume')).toEqual({ status: 0, output: 'DEV scheduled jobs resumed.\n', trace: ['resume-cron-jobs.sql'] });
});

test('a pause that fails or cannot drain resumes the jobs and stops the deploy', () => {
  const result = run('pause', { pause: 'exit 3' });
  expect(result).toMatchObject({ status: 1, trace: ['pause-cron-jobs.sql', 'resume-cron-jobs.sql'] });
  expect(result.output).toContain('No migration was started');
});

test('a failure logs the error code without the server details', () => {
  const pause = "echo 'psql: error: connection to server at db.internal failed' >&2; " +
    "echo 'psql:scripts/deploy/pause-cron-jobs.sql:12: ERROR:  42501' >&2; exit 3";
  const { output } = run('pause', { pause });
  expect(output).toContain('pause-cron-jobs.sql:12: ERROR:  42501\n');
  expect(output).not.toContain('db.internal');
});

test.each([['a failed read', 'exit 3'], ['a resume job that is left', 'echo 1']])('resume reports %s', (_name, resume) => {
  expect(run('resume', { resume })).toMatchObject({ status: 1, output: expect.stringContaining('could not be resumed') });
});

test.each([['other', 'dev'], ['pause', 'stg'], ['pause', 'prod']])('refuses mode %s on %s', (mode, environment) => {
  expect(run(mode, { environment })).toMatchObject({ status: 1, trace: [] });
});

test('the DEV deploy pauses before it records an attempt and resumes on every exit', () => {
  const order = ['bash scripts/deploy/drain-pg-net.sh check', 'bash scripts/deploy/pause-dev-cron.sh pause\n  cron_paused=1\nfi',
    'bash scripts/deploy/prepare-executor-plan.sh', '"$cli" db push --linked --yes',
    'bash scripts/deploy/pause-dev-cron.sh resume && cron_paused=', 'bash scripts/deploy/sync-outbound-wake-endpoint.sh']
    .map(command => deploy.indexOf(command));
  expect(order).not.toContain(-1);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  const trap = deploy.lastIndexOf("trap 'rm -f \"$deploy_temp/edge.env\"", order[1]);
  expect(deploy.slice(trap, order[0])).toContain('bash scripts/deploy/pause-dev-cron.sh resume ||');
});
