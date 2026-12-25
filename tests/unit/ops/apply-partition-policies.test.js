const { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const root = resolve(__dirname, '../../..');
const altering = '20261225025500_list_read_access_once_per_statement_v1.sql';
const migrations = ['20261225020000_earlier.sql', altering, '20261225080000_later.sql'];
const policy = name => `ALTER POLICY ui_rpc_executor_trusted ON public.${name} USING\n  (true);\n`;

function apply({ applied = 'f', push = 'exit 0' } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'partition-policies-'));
  const at = path => join(directory, path);
  const write = (path, content) => {
    mkdirSync(dirname(at(path)), { recursive: true });
    writeFileSync(at(path), content);
    chmodSync(at(path), 0o755);
  };
  try {
    for (const file of ['scripts/deploy/apply-partition-policies.sh', 'scripts/deploy/linked-target.sh',
      'scripts/deploy/push-migrations-before.sh', 'scripts/deploy/supabase-db-push.sh',
      'scripts/deploy/supabase-db-push-retry-check.cjs', 'scripts/utils/supabase-pooler.js',
      'config/certs/supabase-prod-ca-2021.crt']) {
      mkdirSync(dirname(at(file)), { recursive: true });
      copyFileSync(join(root, file), at(file));
    }
    migrations.forEach(name => write(`supabase/migrations/${name}`, 'SELECT 1;'));
    write(`supabase/migrations/${altering}`,
      ['webhook_log_2025_w41_p0', 'webhook_log', 'decision_log_2025_10_p0'].map(policy).join(''));
    const project = 'a'.repeat(20);
    write('supabase/.temp/pooler-url', `postgresql://postgres.${project}@aws-0-eu-west-1.pooler.supabase.com:5432/postgres`);
    write('bin/psql', `#!/bin/bash
for value in "$@"; do case "$value" in names=*) names=\${value#names=} ;; remove=*) remove=\${value#remove=} ;; esac; done
if [[ -n "\${remove:-}" ]]; then echo "remove=$remove $names" >> "$TRACE"; else echo '${applied}'; fi
`);
    write('cli', `#!/bin/bash
echo "push $(ls supabase/migrations | tr '\\n' ' ')" >> "$TRACE"
${push}
`);
    write('trace', '');
    write('push.log', '');
    const result = spawnSync('bash', ['scripts/deploy/apply-partition-policies.sh', at('cli'), at('push.log')], {
      cwd: directory, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, PATH: `${at('bin')}:${process.env.PATH}`, TRACE: at('trace'),
        SUPABASE_PROJECT_REF: project, SUPABASE_DB_PASSWORD: randomUUID() },
    });
    if (result.error) throw result.error;
    return {
      status: result.status,
      trace: readFileSync(at('trace'), 'utf8').split('\n').filter(Boolean),
      files: readdirSync(at('supabase/migrations')),
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const add = 'remove=off decision_log_2025_10_p0 webhook_log_2025_w41_p0';
const remove = add.replace('off', 'on');
const before = `push ${migrations[0]} `;
const only = `push ${migrations[0]} ${altering} `;

test('the stand-ins exist only while the altering migration is applied', () => {
  expect(apply()).toEqual({ status: 0, trace: [before, add, only, remove], files: migrations });
});

test('a failed apply still removes the stand-ins and restores the later migrations', () => {
  const push = `[[ $(ls supabase/migrations | wc -l) == 1 ]] || { echo 'ERROR: broken (SQLSTATE 42601)'; exit 3; }`;
  expect(apply({ push })).toEqual({ status: 3, trace: [before, add, only, remove], files: migrations });
});

test('a target that already has the migration only clears leftovers', () => {
  expect(apply({ applied: 't' })).toEqual({ status: 0, trace: [remove], files: migrations });
});

test('the real migration names the partitions it alters', () => {
  const source = readFileSync(join(root, 'supabase/migrations', altering), 'utf8');
  const dated = source.match(/public\.[a-z_]+_20\d{2}_\w+/g);
  expect(dated).toHaveLength(29);
  for (const name of dated) expect(source).toContain(`ALTER POLICY ui_rpc_executor_trusted ON ${name} USING\n`);
});
