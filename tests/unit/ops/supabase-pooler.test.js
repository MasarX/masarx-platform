const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');

const root = resolve(__dirname, '../../..');
const helper = join(root, 'scripts/utils/supabase-pooler.js');
const projectRef = 'a'.repeat(20);
const regional = ['aws-0-fixture', 'pooler', 'supabase', 'com'].join('.');
const nonregional = regional.replace('aws-0-fixture', 'nonregional');
const primary = host => ({ database_type: 'PRIMARY', db_host: host });
const linkedUrl = host => `postgresql://postgres.${projectRef}@${host}:5432/postgres`;
const link = linkedUrl(regional);

function expectPooler(mode, input, expectedHost, cwd = root, ref = projectRef) {
  const result = spawnSync(process.execPath, [helper, mode], {
    cwd, input, encoding: 'utf8', timeout: 5000, windowsHide: true,
    env: { ...process.env, SUPABASE_PROJECT_REF: ref },
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(expectedHost ? 0 : 1);
  expect(result.stdout).toBe(expectedHost ? expectedHost + '\n' : '');
  expect(result.stderr).toBe('');
}

test.each([
  ['regional', regional, regional],
  ['nonregional', nonregional, ''],
  ['outside the pooler domain', 'example.invalid', ''],
  ['empty', '', ''],
])('host mode validates a %s host', (_name, input, host) => {
  expectPooler('host', input, host);
});

test.each([
  ['one regional primary among replicas', [{ database_type: 'REPLICA' }, primary(regional)], regional],
  ['a nonregional primary', [primary(nonregional)], ''],
  ['an empty primary host', [primary('')], ''],
  ['a missing primary host', [primary()], ''],
  ['duplicate primaries', [primary(regional), primary(regional)], ''],
  ['no primary', [{ database_type: 'REPLICA' }], ''],
  ['a non-array response', primary(regional), ''],
])('primary mode handles %s', (_name, poolers, host) => {
  expectPooler('primary', JSON.stringify(poolers), host);
});

test.each(['', '['])('primary mode rejects malformed or empty input %j', input => {
  expectPooler('primary', input, '');
});

test.each([
  ['a regional target for the selected project', link, regional],
  ['a nonregional target', linkedUrl(nonregional), ''],
  ['an empty link', '', ''],
  ['a missing link', undefined, ''],
  ['a malformed URL', 'invalid', ''],
  ['a different project', link.replace(projectRef, 'b'.repeat(20)), ''],
  ['a missing project reference', link, '', ''],
  ['a different protocol', link.replace('postgresql:', 'https:'), ''],
  ['a transaction port', link.replace(':5432', ':6543'), ''],
  ['a different database', link.replace('/postgres', '/other'), ''],
])('linked mode handles %s', (_name, contents, host, ref = projectRef) => {
  const directory = mkdtempSync(join(tmpdir(), 'linked-pooler-'));
  try {
    if (contents !== undefined) {
      const location = join(directory, 'supabase', '.temp');
      mkdirSync(location, { recursive: true });
      writeFileSync(join(location, 'pooler-url'), contents);
    }
    expectPooler('linked', '', host, directory, ref);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the pooler helper rejects an unknown mode', () => {
  expectPooler('unknown', regional, '');
});

const workflow = name => parse(readFileSync(join(root, '.github/workflows', name + '.yml'), 'utf8'));
const renderer = workflow('deploy').jobs['api-schemas'].steps.find(step => step.name === 'Read renderer JWT claims');
const diagnostic = workflow('dev-executor-plan-diagnostic').jobs['executor-plan'].steps
  .find(step => step.name === 'Read the selected DEV catalog diagnostic');

test.each([
  ['renderer readout', renderer.run, 'renderer_jwt=UNREADABLE reason=pooler\n'],
  ['executor diagnostic', diagnostic.run, 'executor_plan=UNREADABLE reason=pooler\n'],
  ['outbound probe', 'bash scripts/deploy/dev-outbound-probe.sh', ''],
  ['outbound wake sync', 'bash scripts/deploy/sync-outbound-wake-endpoint.sh',
    'endpoint_matches_expected=false\nenabled_matches_expected=false\n'],
])('%s checks the pooler before attempting database access', (_name, run, failure) => {
  const directory = mkdtempSync(join(tmpdir(), 'primary-pooler-'));
  const summary = join(directory, 'summary');
  const lookup = join(directory, 'lookup');
  const database = join(directory, 'database');
  const bash = process.platform === 'win32' ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
  try {
    const execute = host => spawnSync(bash, ['--noprofile', '--norc', '-s'], {
      cwd: root, encoding: 'utf8', timeout: 10000, windowsHide: true,
      input: `curl() {
        cat >/dev/null
        : > "$POOLER_LOOKUP"
        printf '%s\\n' "$POOLER_RESPONSE"
      }
      psql() {
        cat >/dev/null
        printf '%s\\n' "$PGHOST" > "$DATABASE_ATTEMPT"
        return 91
      }
      timeout() { shift; "$@"; }
      export -f curl psql timeout
      ${run}`,
      env: {
        ...process.env,
        DEPLOY_ENV: 'dev', DIAGNOSTIC_MODE: 'executor-plan', EDGE_DISPATCH_ENABLED: 'true',
        GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1', GITHUB_STEP_SUMMARY: summary, PROBE_COUNT: '20',
        SUPABASE_PROJECT_REF: projectRef, SUPABASE_ACCESS_TOKEN: 'fixture',
        SUPABASE_DB_PASSWORD: 'fixture', PGPASSWORD: 'fixture',
        POOLER_LOOKUP: lookup, POOLER_RESPONSE: JSON.stringify([primary(host)]), DATABASE_ATTEMPT: database,
      },
    });
    const refused = execute(nonregional);
    const mask = `::add-mask::${projectRef}\n`;
    expect(refused.error).toBeUndefined();
    expect(refused.status).toBe(1);
    expect(refused.stdout.replace(mask, '')).toBe(failure);
    expect(refused.stderr).toBe('');
    expect(existsSync(lookup)).toBe(true);
    expect(existsSync(database)).toBe(false);

    const accepted = execute(regional);
    expect(accepted.error).toBeUndefined();
    expect(readFileSync(database, 'utf8')).toBe(regional + '\n');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
