const { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { parse } = require('yaml');

const root = resolve(__dirname, '../../..');
const retirement = '20261206183000_retire_pg_net_extension_v1.sql';
const migrations = ['20261205161000_cutover.sql', retirement, '20261206223321_later.sql'];
const deploy = parse(readFileSync(join(root, '.github/workflows/deploy.yml'), 'utf8'))
  .jobs.database.steps.find(step => step.id === 'deploy').run;
const status = (clear, unsettled = 0) =>
  `${clear} {"unsettled_jobs": ${unsettled}, "queued_or_sending": 0, "retained_responses": ${clear === 't' ? 0 : 3}}`;

const explained = 'webhook_receipt ok=t stale=9 []';
const unexplained = 'webhook_receipt ok=f stale=1 []';

function drain(mode, reads, { push = 'exit 0', receipt = explained } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'pg-net-drain-'));
  const at = path => join(directory, path);
  const write = (path, content) => {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), content);
    chmodSync(at(path), 0o755);
  };
  try {
    for (const file of ['scripts/deploy/drain-pg-net.sh', 'scripts/deploy/linked-target.sh',
      'scripts/deploy/push-migrations-before.sh', 'scripts/deploy/supabase-db-push.sh',
      'scripts/deploy/supabase-db-push-retry-check.cjs', 'scripts/utils/supabase-pooler.js',
      'config/certs/supabase-prod-ca-2021.crt']) {
      mkdirSync(dirname(at(file)), { recursive: true });
      copyFileSync(join(root, file), at(file));
    }
    migrations.forEach(name => write(`supabase/migrations/${name}`, 'SELECT 1;'));
    const project = 'a'.repeat(20);
    write('supabase/.temp/pooler-url', `postgresql://postgres.${project}@aws-0-eu-west-1.pooler.supabase.com:5432/postgres`);
    write('reads', reads.join('\n') + '\n');
    // A status read consumes one line. An expiry only leaves a trace.
    write('bin/psql', `#!/bin/bash
sql=$(cat)
if [[ "$sql" == *purge_log_retention_v1* ]]; then echo expire >> "$TRACE"; exit 0; fi
if [[ "$sql" == *webhook-receipt* ]]; then
  [[ "$sql" == *prune-webhook-receipt* ]] && echo prune >> "$TRACE" || echo receipt >> "$TRACE"
  echo '${receipt}'; exit 0
fi
echo read >> "$TRACE"
head -n 1 "$READS"; sed -i 1d "$READS"
`);
    write('cli', `#!/bin/bash
echo "push $(ls supabase/migrations | tr '\\n' ' ')" >> "$TRACE"
echo 'Applying migration ${migrations[0]}...'
${push}
`);
    write('trace', '');
    write('push.log', '');
    const result = spawnSync('bash', ['scripts/deploy/drain-pg-net.sh', mode, at('cli'), at('push.log')], {
      cwd: directory, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, PATH: `${at('bin')}:${process.env.PATH}`, PG_NET_DRAIN_INTERVAL: '0', TRACE: at('trace'),
        READS: at('reads'), SUPABASE_PROJECT_REF: project, SUPABASE_DB_PASSWORD: randomUUID() },
    });
    if (result.error) throw result.error;
    return {
      status: result.status, stderr: result.stderr,
      trace: readFileSync(at('trace'), 'utf8').split('\n').filter(Boolean),
      log: readFileSync(at('push.log'), 'utf8'),
      files: readdirSync(at('supabase/migrations')),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test.each(['check', 'drain'])('%s leaves a target without the old transport alone', mode => {
  expect(drain(mode, ['none'])).toMatchObject({ status: 0, trace: ['read'], log: '', files: migrations });
});

test('check accepts retained receipts but not jobs waiting for one', () => {
  expect(drain('check', [status('f')])).toMatchObject({ status: 0, trace: ['read', 'receipt'] });
  const held = drain('check', [status('f', 2)]);
  expect(held).toMatchObject({ status: 1, trace: ['read'], files: migrations });
  expect(held.stderr).toContain('outbound jobs still waiting for a legacy result');
});

test('drain applies everything before the retirement, then needs two clear reads in a row', () => {
  const result = drain('drain', [status('f'), status('t'), status('f'), status('t'), status('t')]);
  expect(result).toMatchObject({ status: 0, files: migrations, log: `Applying migration ${migrations[0]}...\n` });
  expect(result.trace).toEqual(['read', `push ${migrations[0]} `,
    ...Array(4).fill(['expire', 'read']).flat(), 'prune']);
});

test.each(['check', 'drain'])('%s stops on a webhook receipt that retention does not explain', mode => {
  const result = drain(mode, Array(3).fill(status('t')), { receipt: unexplained });
  expect(result).toMatchObject({ status: 1, files: migrations });
  expect(result.stderr).toContain('partition retention does not explain');
});

test('drain restores the later migrations and expires nothing when its push fails', () => {
  const result = drain('drain', [status('f')], { push: "echo 'ERROR: broken (SQLSTATE 42601)'; exit 3" });
  expect(result).toMatchObject({ status: 3, files: migrations, log: `Applying migration ${migrations[0]}...\n` });
  expect(result.trace).toEqual(['read', `push ${migrations[0]} `]);
});

test('drain gives up when receipts stay', () => {
  const result = drain('drain', Array(13).fill(status('f', 1)));
  expect(result).toMatchObject({ status: 1, files: migrations });
  expect(result.stderr).toContain('The retirement migration was not started');
});

test('the DEV deploy checks before recording an attempt and drains before the full push', () => {
  const order = ['bash scripts/deploy/drain-pg-net.sh check', 'bash scripts/deploy/prepare-executor-plan.sh',
    'bash scripts/deploy/drain-pg-net.sh drain "$cli" "$deploy_temp/db-push.log"',
    'bash scripts/deploy/apply-partition-policies.sh "$cli" "$deploy_temp/db-push.log"', '"$cli" db push --linked --yes']
    .map(command => deploy.indexOf(command));
  expect(order[0]).toBeGreaterThan(deploy.indexOf('"$cli" link'));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  for (const mode of ['check', 'drain']) {
    expect(deploy).toMatch(new RegExp(`if \\[\\[ "\\$DEPLOY_ENV" == dev \\]\\]; then\\n  bash scripts/deploy/drain-pg-net\\.sh ${mode}`));
  }
});
