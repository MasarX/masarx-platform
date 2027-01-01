const { spawnSync } = require('node:child_process');
const { readFileSync, readdirSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const { checkedReplayData } = require('../../../scripts/ci-hosted/database-replay.cjs');
const { inspectPendingMigrations } = require('../../../scripts/deploy/check-pending-migrations.cjs');

const root = resolve(__dirname, '../../..');
const script = 'config/ops/images/dev-runtime/rehearse-recovery.sh';
const bash = process.platform === 'win32' ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';

test('only protected main dispatch can build the local recovery candidate with read-only access', () => {
  const { jobs, on } = parse(readFileSync(join(root, '.github/workflows/scheduled-security-health.yml'), 'utf8'));
  expect(on.workflow_dispatch.inputs.operation.options).toContain('migration-recovery');
  const job = jobs['migration-recovery'];
  expect(job.needs).toEqual(['admit']);
  expect(job.if).toBe("needs.admit.outputs.lane == 'migration-recovery' && github.event_name == 'workflow_dispatch' && github.repository == 'MasarX/masarx-platform' && github.ref_protected");
  expect(job.environment).toBeUndefined();
  expect(job.permissions).toEqual({ contents: 'read' });
  expect(job['runs-on']).toBe('ubuntu-24.04');
  expect(job.steps).toHaveLength(3);
  expect(job.steps[0].with).toEqual({ ref: '${{ github.sha }}', 'persist-credentials': false });
  expect(job.steps[2].run).toContain('--file "$here/migrate.Dockerfile" --build-arg "SOURCE_SHA=$GITHUB_SHA"');
  expect(job.steps[2].run).toContain('bash "$here/smoke-migrate.sh" "$image" "$GITHUB_SHA" --rehearse-recovery');
  expect(JSON.stringify(job)).not.toMatch(/secrets\.|vars\.|inputs\.|upload-artifact|docker (login|push)|--push/);
});

test('the two pending revisions pass normal screening and require executor preflight', () => {
  const directory = join(root, 'tests/fixtures/migration-recovery');
  const last = readdirSync(join(root, 'supabase/migrations')).filter(file => file.endsWith('.sql')).sort().pop().split('_')[0];
  const files = readdirSync(directory).sort();
  expect(files).toEqual(['99991231000000_rehearsal.sql', '99991231000001_barrier.sql']);
  expect(last < files[0].split('_')[0]).toBe(true);
  expect(inspectPendingMigrations(directory, last, [])).toEqual({ risks: [], receiptGuardPending: true });
  expect(readFileSync(join(directory, files[1]), 'utf8')).toMatch(/PERFORM pg_advisory_xact_lock\(runner_key\);\s+RAISE EXCEPTION/);
});

test('the snapshot preflight refuses unsafe directories or non-synthetic inventory', async () => {
  const data = '/var/lib/postgresql/data';
  const admin = (dir, extra = {}) => sql => sql === 'SHOW data_directory' ? dir :
    JSON.stringify({ 'auth.users': false, 'storage.objects': false, 'vault.secrets': false, ...extra });
  await expect(checkedReplayData(admin(data + '/pgdata'))).resolves.toBe('/pgdata');
  for (const dir of ['/other', data + '/..', data + '2']) {
    await expect(checkedReplayData(admin(dir))).rejects.toThrow(/directory/);
  }
  for (const table of ['auth.users', 'storage.objects', 'vault.secrets']) {
    await expect(checkedReplayData(admin(data, { [table]: true }))).rejects.toThrow(/unsafe inventory/);
  }
});

function runShell(body, scenario) {
  const result = spawnSync(bash, ['--noprofile', '--norc', '-euo', 'pipefail', '-c',
    'source ' + script + '\n' + body], { cwd: root, encoding: 'utf8', timeout: 3000, env: { PATH: process.env.PATH, scenario } });
  expect(result.error).toBeUndefined();
  return result;
}

test.each(['ok', 'no-barrier', 'wrong-history', 'no-drain', 'no-marker', 'retry-succeeded', 'wrong-refusal', 'cron-off'])(
  'interruption requires both sessions to exit, the durable marker and the specific refusal (%s)', scenario => {
    const result = runShell(`
migration_args=(--network isolated)
common=(--rm --network isolated)
bundles=copy image=candidate sha=commit MASARX_SLOT_ID=slot seal=clean prior_cron=unset
sealed_state() { printf clean; }
sleep() { :; }
db_query() {
  case "$1" in
    *pg_file_settings*) printf unset ;;
    *pg_blocking_pids*) if [[ "$scenario" != no-barrier ]]; then printf '42,43'; fi ;;
    *'pid IN (42,43)'*) if [[ "$scenario" == no-drain ]]; then printf f; else printf t; fi ;;
    *in_progress*) if [[ "$scenario" == wrong-history ]]; then printf f; else printf t; fi ;;
    *paused_by*) if [[ "$scenario" == no-marker ]]; then printf f; else printf t; fi ;;
    'SHOW cron.launch_active_jobs') if [[ "$scenario" == cron-off ]]; then printf off; else printf on; fi ;;
    *'count(*) FROM masarx_dev_slot.cron_pause') printf 0 ;;
    *) exit 94 ;;
  esac
}
docker() {
  case "$1" in
    create) printf 'owned' ;;
    start) [[ "$2" == owned ]] ;;
    inspect) printf false ;;
    kill) [[ "$*" == 'kill --signal KILL owned' ]]; echo killed >&2 ;;
    wait) printf 137 ;;
    run)
      echo private-output >&2
      [[ "$scenario" == retry-succeeded ]] && return 0
      [[ "$scenario" == wrong-refusal ]] && return 1
      echo 'DEV migration refused: Partial or uninitialized migration state refused' >&2
      return 1 ;;
    *) exit 95 ;;
  esac
}
interrupt_apply
`, scenario);
    expect(result.status).toBe(scenario === 'ok' ? 0 : 1);
    expect(result.stderr).toBe(['no-barrier', 'wrong-history'].includes(scenario) ? '' : 'killed\n');
    expect(result.stdout).not.toContain('private-output');
    expect(result.stdout.includes('restored cron and refused')).toBe(scenario === 'ok');
  },
);

test.each([
  ['directory', 'directory (outside disposable volume)'],
  ['sqlstate', 'inventory (SQLSTATE 22000)'],
  ['malformed', 'inventory (invalid data)'],
  ['unsafe', 'inventory (unsafe vault.secrets)'],
  ['transport', 'inventory (exit 1)'],
])('replay preflight reports only a safe stage and classification for %s', (scenario, reason) => {
  const result = runShell(`
db=owned psql_args=(psql)
node() {
  {
    cat <<'STUB'
require('node:child_process').execFileSync = (_, args) => {
  const mode = process.env.scenario;
  if (args.at(-1) === 'SHOW data_directory') {
    return mode === 'directory' ? '/private-output' : '/var/lib/postgresql/data';
  }
  if (mode === 'malformed') return 'private-output';
  if (mode === 'unsafe') return '{"auth.users":false,"storage.objects":false,"vault.secrets":true,"private-output":true}';
  const stderr = mode === 'sqlstate' ? 'ERROR:  22000\\n' : 'ERROR:  private-output';
  throw Object.assign(new Error('private-output'), { status: 1, stderr, stdout: 'private-output' });
};
STUB
    cat
  } | command node "$@"
}
replay_preflight
`, scenario);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe('Replay preflight refused at ' + reason + '\n');
});

test.each(['ok', 'foreign-config', 'replaced-config'])('retain only owned PG17 Vault configuration across both restores (%s)', scenario => {
  const result = runShell(`
source_data=clean-db source_bundles=clean-edge data=clean-db db_config=clean-config
database_image=pinned cluster_check=check relative_data=/data MASARX_PG_SYSTEM_IDENTIFIER=42
new_volume() { printf -v "$1" 'new-%s' "$1"; }
owns_volume() {
  [[ "$1" != clean-config || ( "$scenario" != foreign-config && "$scenario" != replaced ) ]]
}
docker() { :; }
start_database() { printf '%s\\n' "$*"; identifier=42; }
replay_preflight() { printf /data; }
start_rehearsal_database initialize
if [[ "$scenario" == replaced-config ]]; then scenario=replaced; fi
restore_pair
restore_pair
`, scenario);
  expect(result.status).toBe(scenario === 'ok' ? 0 : 1);
  const config = '--mount type=volume,source=clean-config,target=/etc/postgresql-custom';
  const mount = name => '--mount type=volume,source=' + name + ',target=/var/lib/postgresql/data,volume-nocopy ';
  const restore = mount('new-data') + config + ',volume-nocopy,readonly\n';
  const initial = scenario === 'foreign-config' ? '' : mount('clean-db') + config + '\n';
  expect(result.stdout).toBe(initial + (scenario === 'ok' ? restore + restore : ''));
});

test.each(['ok', 'foreign', 'copy-failed', 'wrong-cluster', 'wrong-directory'])(
  'only restore an owned clean source pair into new volumes (%s)', scenario => {
    const result = runShell(`
source_data=clean-db source_bundles=clean-edge db_config=clean-config database_image=pinned cluster_check=check relative_data=/data
MASARX_PG_SYSTEM_IDENTIFIER=42
new_volume() { printf -v "$1" 'new-%s' "$1"; }
owns_volume() { [[ "$scenario" != foreign || "$1" != clean-edge ]]; }
docker() {
  printf '%s\\n' "$*"
  [[ "$scenario" != copy-failed ]]
}
start_database() { if [[ "$scenario" == wrong-cluster ]]; then identifier=1; else identifier=42; fi; }
replay_preflight() { if [[ "$scenario" == wrong-directory ]]; then printf /other; else printf /data; fi; }
restore_pair
`, scenario);
    expect(result.status).toBe(scenario === 'ok' ? 0 : 1);
    if (scenario === 'foreign') expect(result.stdout).toBe('');
    else {
      expect(result.stdout).toContain('--network none --pull never');
      expect(result.stdout).toContain('src=clean-db,dst=/database,volume-nocopy,readonly');
      expect(result.stdout).toContain('src=clean-edge,dst=/bundle,volume-nocopy,readonly');
      expect(result.stdout).toContain('src=new-data,dst=/restore,volume-nocopy');
      expect(result.stdout).toContain('src=new-bundles,dst=/releases,volume-nocopy');
    }
  },
);

test.each(['ok', 'seal', 'cron', 'state', 'proof', 'bundle'])('reject mismatched candidate evidence (%s)', scenario => {
  const result = runShell(`
seal=clean prior_cron=unset sha=commit MASARX_SLOT_ID=slot MASARX_PG_SYSTEM_IDENTIFIER=42
image=candidate bundles=recovered network=isolated sentinel=value proof_password=fixture
sealed_state() { if [[ "$scenario" == seal ]]; then printf changed; else printf clean; fi; }
cron_file_state() { if [[ "$scenario" == cron ]]; then printf off; else printf unset; fi; }
db_query() { if [[ "$scenario" == state ]]; then printf f; else printf t; fi; }
docker() {
  case "$*" in
    *'psql '*' -U masarx_dev_proof '*)
      if [[ "$scenario" == proof ]]; then printf other; else printf slot; fi ;;
    *'src=recovered,dst=/releases,readonly candidate diff -qr /app/edge-bundle /releases/commit')
      [[ "$scenario" != bundle ]] ;;
    *) exit 96 ;;
  esac
}
verify_pair
`, scenario);
  expect(result.status).toBe(scenario === 'ok' ? 0 : 1);
  expect(result.stdout + result.stderr).toBe('');
});
