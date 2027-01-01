const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const { binding: checkBinding, definitions, frozenContract, inventory, sourceContract, validate } = require('../../../scripts/deploy/dev-recovery-report.cjs');

const root = resolve(__dirname, '../../..');
const read = file => readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n');
const workflow = parse(read('.github/workflows/scheduled-security-health.yml'));
const preflight = workflow.jobs['recovery-scope'];
const verdict = workflow.jobs['recovery-result'];
const job = workflow.jobs['dev-diagnostic'];
const step = job.steps.find(({ run }) => run?.includes('dev-recovery-report.sql'));
const dispatch = {
  GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_RUN_ID: '1234', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: 'a'.repeat(40),
};
const proof = `absent:${dispatch.GITHUB_RUN_ID}:1:${dispatch.GITHUB_SHA}`;
const evidence = { RECOVERY_PREFLIGHT_RESULT: 'success', RECOVERY_SCOPE_PROOF: proof };
const ref = 'a'.repeat(20);
const host = ['aws-0-fixture', 'pooler', 'supabase', 'com'].join('.');
const digest = value => createHash('sha256').update(value).digest('hex');
const expected = { net: '0.1.2', cron: '1.2.3' };
const versions = (net, cron) => [digest(ref), digest(host), net, cron].join(':');
const binding = versions(expected.net, expected.cron);
const ok = '[3389, "20261204054842", true, true, 16, 16, true, true, true, true, true]';
const fixture = overrides => '[' + Object.assign(JSON.parse(ok), overrides).map(value => JSON.stringify(value)).join(', ') + ']';
const names = readdirSync(join(root, 'supabase/migrations'))
  .filter(name => name.endsWith('.sql') && name.split('_')[0] <= '20261217102914').sort();
const migration = version => read('supabase/migrations/' + names.find(name => name.startsWith(version + '_')));

test('keeps the existing modes, defaults, deployment restrictions and bounds', () => {
  expect(Object.keys(workflow.on)).toEqual(['schedule', 'workflow_dispatch']);
  const inputs = workflow.on.workflow_dispatch.inputs;
  expect(inputs.diagnostic_mode.options).toEqual(['executor-plan', 'find-extent-acl', 'extension-public-acl', 'outbound-wake-readback', 'pending-preconditions', 'recovery-report']);
  expect(inputs.diagnostic_mode.default).toBe('executor-plan');
  expect(inputs.probe_run_attempt.default).toBe(1);
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(workflow.concurrency).toEqual({ group: 'scheduled-${{ inputs.operation || github.event.schedule }}-${{ github.ref }}', 'cancel-in-progress': false });
  expect(job.needs).toEqual(['admit', 'select-dev-target', 'recovery-scope']);
  expect(job.if).toContain("needs.admit.outputs.lane == 'dev-diagnostic' && !cancelled() &&");
  expect(job.if).toContain("inputs.diagnostic_mode == 'recovery-report' && github.run_attempt == '1' && needs.recovery-scope.result == 'success' &&");
  expect(job.if).toContain("needs.recovery-scope.outputs.proof == format('absent:{0}:{1}:{2}', github.run_id, github.run_attempt, github.sha)");
  expect(job.environment).toEqual({ name: 'dev', deployment: false });
  expect(job['timeout-minutes']).toBe(5);
  expect(job.steps[0].with).toEqual({ ref: '${{ github.sha }}', 'persist-credentials': false });
  expect(step.env.DEV_RECOVERY_BINDING).toBe("${{ inputs.diagnostic_mode == 'recovery-report' && secrets.DEV_RECOVERY_BINDING || '' }}");
  expect(step.run).toContain('node "$recovery" custody 2>/dev/null || unreadable custody');
  expect(step.run.indexOf('node "$recovery" custody')).toBeLessThan(step.run.indexOf('pooler="$('));
  expect(step.run.indexOf('node "$recovery" prepare')).toBeLessThan(step.run.indexOf('pooler="$('));
  expect(step.run).toContain('sha256sum --check --status 2>/dev/null || unreadable ca');
  expect(step.run).toContain('PGSSLMODE=verify-full PGSSLROOTCERT="$ca_file" PGGSSENCMODE=disable PGCONNECT_TIMEOUT=8');
  expect(step.run).toContain('timeout "${READ_TIMEOUT:-20s}" psql -X -w -A -q -t -v ON_ERROR_STOP=1');
  expect(step.run).toContain('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout = \'8s\'; SET LOCAL search_path = pg_catalog;');
  expect(step.run).toContain("-c 'ROLLBACK;' -c '\\echo :recovery_report' |");
  expect(step.run).toContain('set -euo pipefail');
  expect(step.run.indexOf('node "$recovery" validate')).toBeLessThan(step.run.indexOf('"$report" | tee'));
});

test('only a presence boolean reaches preflight and both consumers take proof directly from needs', () => {
  const needs = {
    RECOVERY_PREFLIGHT_RESULT: '${{ needs.recovery-scope.result }}',
    RECOVERY_SCOPE_PROOF: '${{ needs.recovery-scope.outputs.proof }}',
  };
  expect(preflight.if).toBe("needs.admit.outputs.lane == 'dev-diagnostic' && needs.select-dev-target.outputs.route == format('managed:{0}', github.run_attempt) && inputs.diagnostic_mode == 'recovery-report' && github.run_attempt == '1'");
  expect(preflight.outputs).toEqual({ proof: '${{ steps.scope.outputs.proof }}' });
  expect(preflight.steps[0].id).toBe('scope');
  expect(preflight.steps[0].env).toEqual({ FALLBACK_PRESENT: "${{ toJSON(secrets.DEV_RECOVERY_BINDING != '') }}" });
  expect(step.env).toMatchObject(needs);
  expect(verdict.needs).toEqual(['admit', 'recovery-scope', 'dev-diagnostic']);
  expect(verdict.if).toBe("${{ !cancelled() && needs.admit.outputs.lane == 'dev-diagnostic' && inputs.operation == 'dev-diagnostic' && inputs.diagnostic_mode == 'recovery-report' }}");
  expect(verdict.steps[0].env).toEqual({ ...needs, DIAGNOSTIC_RESULT: '${{ needs.dev-diagnostic.result }}' });
  for (const isolated of [preflight, verdict]) {
    expect(isolated.permissions).toEqual({});
    expect(isolated.environment).toBeUndefined();
    expect(isolated.env).toBeUndefined();
    expect(isolated.steps).toHaveLength(1);
    expect(isolated.steps[0].uses).toBeUndefined();
    expect(isolated.steps[0].run).not.toContain('${{');
    expect(isolated['continue-on-error']).toBeUndefined();
    expect(isolated.steps[0]['continue-on-error']).toBeUndefined();
  }
});

function runIsolated(isolated, env) {
  const directory = mkdtempSync(join(tmpdir(), 'recovery-scope-'));
  const output = join(directory, 'output');
  try {
    const result = spawnSync('bash', ['--noprofile', '--norc', '-s'], {
      cwd: directory, encoding: 'utf8', timeout: 5000, input: isolated.steps[0].run,
      env: { ...dispatch, GITHUB_OUTPUT: output, ...env },
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    return { status: result.status, log: result.stdout, output: existsSync(output) ? readFileSync(output, 'utf8') : '' };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test.each([
  { FALLBACK_PRESENT: 'true' }, { FALLBACK_PRESENT: '' }, { FALLBACK_PRESENT: 'False' },
  { FALLBACK_PRESENT: '0' }, { GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_REF: 'refs/heads/Main' },
  { GITHUB_EVENT_NAME: 'push' }, { GITHUB_RUN_ID: '' }, { GITHUB_SHA: 'bad' },
])('withholds scope proof when fallback absence or dispatch identity is uncertain %#', overrides => {
  expect(runIsolated(preflight, { FALLBACK_PRESENT: 'false', ...overrides }))
    .toEqual({ status: 1, log: '', output: '' });
});

test('uses only the fixed read and compares ordered history, signatures, definitions and grants', () => {
  const sql = read('scripts/deploy/dev-recovery-report.sql');
  expect(sql.match(/^\\.*$/gm)).toEqual(['\\getenv expected RECOVERY_EXPECTED', '\\bind :expected', '\\gset']);
  const source = sql.replace(/--[^\n]*|'(?:''|[^'])*'/g, ' ');
  expect(source).not.toMatch(/;|\b(?:insert|delete|update|merge|truncate|do|call|copy|execute|lock|create|alter|set_config|nextval|pg_notify)\b/i);
  expect(source).not.toMatch(/\.\s*\w+\s*\(|\/\*|\*\/|'/);
  // Reject new calls until their volatility and side effects have been checked.
  const clauses = new Set(['and', 'any', 'as', 'exists', 'filter', 'from', 'in', 'materialized',
    'not', 'or', 'select', 'using', 'values', 'where', 'targets', 'roles', 'keys', 'd']);
  const calls = [...source.matchAll(/\b([a-z_]\w*)\s*\(/gi)]
    .map(([, name]) => name.toLowerCase()).filter(name => !clauses.has(name));
  expect(new Set(calls)).toEqual(new Set([
    'aclexplode', 'bool_and', 'cardinality', 'convert_to', 'count', 'current_database', 'encode',
    'has_function_privilege', 'json_build_array', 'jsonb_agg', 'jsonb_build_array', 'jsonb_build_object',
    'jsonb_each_text', 'jsonb_object_agg', 'jsonb_to_recordset', 'max', 'obj_description', 'pg_get_expr',
    'pg_get_function_arguments', 'pg_get_function_result', 'quote_literal', 'replace', 'sha256',
    'split_part', 'string_to_array', 'to_regclass', 'to_regprocedure', 'unnest',
  ]));
  expect(source).toContain('jsonb_agg(version ORDER BY version COLLATE "C")');
  expect(sql).toContain("h.versions = b.spec->'versions'");
  expect(source).toContain('oid::regprocedure::text = signature');
  expect(source).toContain('pg_get_function_arguments(oid)');
  expect(source).toContain('sha256(convert_to(prosrc');
  expect(source).toContain('aclexplode(proacl)');
  expect(source).toContain('has_function_privilege(');
  expect(source).not.toMatch(/FROM\s+(?:public\.outbound_calls|net\.|public\.audit_table_changes)/i);
});

test('requires exact project and primary digests and two explicit historical fields', () => {
  const env = { SUPABASE_PROJECT_REF: ref, DEV_RECOVERY_BINDING: binding };
  expect(checkBinding(env)).toEqual({ primary: digest(host), net: '0.1.2', cron: '1.2.3' });
  expect(() => checkBinding({ ...env, SUPABASE_PROJECT_REF: 'b'.repeat(20) })).toThrow();
  expect(checkBinding({ ...env, DEV_RECOVERY_BINDING: versions('unavailable', '1.2') }))
    .toEqual({ primary: digest(host), net: 'unavailable', cron: '1.2' });
  for (const value of ['', binding + ':extra', binding.split(':').slice(0, 3).join(':'),
    binding.replace(digest(ref), ''), binding.replace(digest(host), ''), binding.replace(digest(host), 'unavailable'),
    ...['', 'unknown', 'UNAVAILABLE', 'unavailable ', '1', '1.2.x', '1.2.3.4', '1.2\n'].flatMap(
      version => [versions(version, 'unavailable'), versions('unavailable', version)])]) {
    expect(() => checkBinding({ ...env, DEV_RECOVERY_BINDING: value })).toThrow();
  }
});

test('only the frozen ordered inventory qualifies, including the short historic stamps', () => {
  expect(inventory(names)).toHaveLength(3389);
  const gap = names.toSpliced(1000, 1);
  expect(() => inventory(gap)).toThrow();
  expect(() => inventory(gap.concat(names[999]))).toThrow();
  expect(() => inventory(gap.concat('202510110000_changed.sql'))).toThrow();
  expect(() => inventory(names.concat('20261218000000_drift.sql'))).toThrow();
});

test('ignores migrations after the frozen boundary and refuses any change before it', () => {
  const readFile = name => read('supabase/migrations/' + name);
  const contract = sourceContract(names, readFile);
  expect(frozenContract(names, readFile)).toEqual(contract);
  expect(frozenContract(names.concat('20261218000000_later.sql', ''), readFile)).toEqual(contract);
  expect(() => frozenContract(names.slice(0, -1), readFile)).toThrow();
  expect(() => frozenContract(names.concat('20261217000000_backdated.sql'), readFile)).toThrow();
  expect(() => frozenContract(names, name => readFile(name).replace('PERFORM net.http_post(', 'PERFORM changed('))).toThrow();
  expect(() => frozenContract(names, name => readFile(name).replace(/(\nBEGIN\n)/, '$1-- edited\n'))).toThrow('Recovery evidence unavailable');
});

test('derives the patched sweep and inline dispatch bodies from the predecessor', () => {
  const { hashes, actors, changed, closeout } = sourceContract(names, name => read('supabase/migrations/' + name));
  expect(actors).toHaveLength(32);
  expect(changed).toHaveLength(71);
  expect(Object.keys(closeout)).toHaveLength(6);
  expect(Object.keys(hashes)).toHaveLength(16);
  expect(hashes['public.run_outbound_wake_sweep_v1']).toBe('c6c673c3f605dc1af2ae78cebd5651e859b253b13442c58f332048454e2f0170');
  expect(hashes['public.dispatch_outbound_call_inline']).toBe('12b56e106f5015c559714154c04c474c60e29b631fac4c4e7f09701fccf56753');
  expect(() => definitions(version => migration(version).replace('PERFORM net.http_post(', 'PERFORM changed('))).toThrow();
});

test.each([
  ok + '\n' + ok, ok + '\n', ok.replace(']', ', "extra"]'), ok.replace('3389', '3388'),
  ok.replace('3389', '-1'), ok.replace('true', 'null'), ok.replace('true', '1'),
  ok.replace(', true]', ']'), fixture({ 7: null }), fixture({ 8: 'true' }), fixture({ 9: 1 }),
  ok.replace('20261204054842', '20261204054843'), ok.replace('16', '17'), '{}', '',
])('rejects malformed or inconsistent aggregate evidence %#', input => {
  expect(() => validate(input + '\n', expected)).toThrow();
});

// Keep the runtime custody and primary checks. Isolate the transport fixtures
// from later append-only migrations and simulate only external reads.
function runFixture(overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dev-recovery-'));
  const summary = join(directory, 'summary');
  const lookup = join(directory, 'lookup');
  const database = join(directory, 'database');
  try {
    const result = spawnSync('bash', ['--noprofile', '--norc', '-s'], {
      cwd: root, encoding: 'utf8', timeout: 5000, windowsHide: true,
      input: `curl() {
        cat >/dev/null
        : > "$LOOKUP"
        printf '%s\\n' "$POOLERS"
      }
      node() {
        if [[ "$2" == prepare && "$STUB_PREPARE" == yes ]]; then
          command node -e 'const {net, cron} = require("./" + process.argv[1]).binding(process.env);
            console.log(JSON.stringify({net, cron}))' "$1"
        elif [[ "$2" == validate && -n "$FIXTURE_REPORT" ]]; then
          printf '%s\\n' "$FIXTURE_REPORT"
        else
          command node "$@"
        fi
      }
      timeout() { shift; "$@"; }
      psql() {
        printf '%s\\n' "$@" > "$DATABASE"
        printf '%s\\n' "$FIXTURE"
        printf 'private-error' >&2
        return "$STATUS"
      }
      ${step.run}`,
      env: {
        PATH: process.env.PATH, GITHUB_STEP_SUMMARY: summary, ...dispatch, ...evidence,
        DIAGNOSTIC_MODE: 'recovery-report', PROBE_RUN_ID: '',
        PROBE_RUN_ATTEMPT: '1', DEV_RECOVERY_BINDING: binding, SUPABASE_PROJECT_REF: ref,
        SUPABASE_ACCESS_TOKEN: 'fixture', PGPASSWORD: 'fixture', LOOKUP: lookup, DATABASE: database,
        POOLERS: JSON.stringify([{ database_type: 'PRIMARY', db_host: host }]),
        STATUS: '0', FIXTURE: ok, STUB_PREPARE: 'yes', FIXTURE_REPORT: '',
        ...overrides,
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    return {
      status: result.status, lookup: existsSync(lookup), database: existsSync(database),
      summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '',
      output: result.stdout,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test.each([
  ...['', 'skipped', 'cancelled', 'failure', 'Success'].map(result => ({ RECOVERY_PREFLIGHT_RESULT: result })),
  { RECOVERY_SCOPE_PROOF: '' }, { RECOVERY_SCOPE_PROOF: 'absent' }, { RECOVERY_SCOPE_PROOF: proof + '\n' },
  { RECOVERY_SCOPE_PROOF: proof + ':' + proof }, { RECOVERY_SCOPE_PROOF: proof.toUpperCase() },
  { RECOVERY_SCOPE_PROOF: proof.replace(':1:', ':2:') }, { GITHUB_RUN_ID: '5678' }, { GITHUB_SHA: 'b'.repeat(40) },
  { GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_RUN_ATTEMPT: '2', RECOVERY_SCOPE_PROOF: proof.replace(':1:', ':2:') },
  { GITHUB_RUN_ID: '', RECOVERY_SCOPE_PROOF: proof.replace('1234', '') },
  { GITHUB_SHA: '', RECOVERY_SCOPE_PROOF: proof.replace(dispatch.GITHUB_SHA, '') },
  { DEV_RECOVERY_BINDING: versions('unavailable', 'unavailable'), RECOVERY_SCOPE_PROOF: '' },
])('neither a plausible binding nor claimed custody can replace matching first-attempt proof %#', overrides => {
  const result = runFixture({ DEV_RECOVERY_CUSTODY: 'true', DEV_RECOVERY_SCOPE: 'dev', ...overrides });
  expect(result).toMatchObject({
    status: 1, lookup: false, database: false, summary: 'recovery_report=UNREADABLE reason=custody\n',
  });
  expect(result.output).toBe(result.summary);
  const verdictResult = runIsolated(verdict, { ...evidence, DIAGNOSTIC_RESULT: 'success', ...overrides });
  expect(verdictResult.status).toBe(1);
  expect(verdictResult.log).toMatch(/^::error::Recovery requires/);
});

test.each([
  { DIAGNOSTIC_RESULT: '' }, { DIAGNOSTIC_RESULT: 'cancelled' }, { DIAGNOSTIC_RESULT: 'failure' },
  { DIAGNOSTIC_RESULT: 'skipped' },
  { DIAGNOSTIC_RESULT: 'skipped', GITHUB_RUN_ATTEMPT: '2' },
  { DIAGNOSTIC_RESULT: 'skipped', GITHUB_RUN_ATTEMPT: '2', RECOVERY_PREFLIGHT_RESULT: 'skipped', RECOVERY_SCOPE_PROOF: '' },
])('a skipped or unsuccessful DEV job fails recovery, including job-only and full reruns %#', overrides => {
  expect(runIsolated(verdict, { ...evidence, ...overrides }).status).toBe(1);
});

test('the default diagnostic still runs when the recovery jobs are intentionally skipped', () => {
  expect(runFixture({
    DIAGNOSTIC_MODE: 'executor-plan', RECOVERY_PREFLIGHT_RESULT: 'skipped', RECOVERY_SCOPE_PROOF: '',
    DEV_RECOVERY_BINDING: '', FIXTURE: '{}\nt',
  })).toMatchObject({ status: 0, lookup: true, database: true, summary: '{}\n' });
});

test.each([
  [{ SUPABASE_PROJECT_REF: 'b'.repeat(20), STUB_PREPARE: 'no' }, false],
  [{ DEV_RECOVERY_BINDING: '', STUB_PREPARE: 'no' }, false],
  [{ GITHUB_SHA: '0'.repeat(40), RECOVERY_SCOPE_PROOF: proof.replace(dispatch.GITHUB_SHA, '0'.repeat(40)), STUB_PREPARE: 'no' }, false],
  [{ PROBE_RUN_ID: '7' }, false], [{ PROBE_RUN_ATTEMPT: '2' }, false],
  [{ GITHUB_REF: 'refs/heads/Main' }, false], [{ GITHUB_EVENT_NAME: 'push' }, false],
  [{ DEV_RECOVERY_BINDING: versions('unknown', 'unavailable') }, false],
  [{ DEV_RECOVERY_BINDING: versions('unavailable', '') }, false],
  [{ DEV_RECOVERY_BINDING: binding.replace(digest(host), '') }, false],
  [{ POOLERS: '[]' }, true],
  [{ DEV_RECOVERY_BINDING: binding.replace(digest(host), digest('other')) }, true],
  [{ POOLERS: JSON.stringify([{ database_type: 'PRIMARY', db_host: host.replace('fixture', 'other') }]) }, true],
])('rejects target or input drift before database access %#', (overrides, lookup) => {
  expect(runFixture(overrides)).toMatchObject({ status: 1, lookup, database: false });
});

test('passes first-attempt proof through the real guard and publishes only the validated aggregate after rollback', () => {
  const scope = runIsolated(preflight, { FALLBACK_PRESENT: 'false' });
  expect(scope).toEqual({ status: 0, log: '', output: 'proof=' + proof + '\n' });
  const RECOVERY_SCOPE_PROOF = scope.output.slice('proof='.length, -1);
  const result = runFixture({ RECOVERY_SCOPE_PROOF });
  expect(result).toMatchObject({ status: 0, database: true });
  expect(runIsolated(verdict, { ...evidence, RECOVERY_SCOPE_PROOF, DIAGNOSTIC_RESULT: 'success' }))
    .toEqual({ status: 0, log: '', output: '' });
  expect(JSON.parse(result.summary)).toEqual({
    version_count: 3389, latest_version: '20261204054842', history_matches: true,
    signatures_match: true, definitions_match: true, grants_match: true,
    catalog_matches: true, extension_membership_matches: true,
    pg_net_version_available: true, pg_cron_version_available: true,
    pg_net_version_verified: true, pg_cron_version_verified: true, wake_matches: true,
  });
});

test.each([
  { 0: 3388, 2: false }, { 3: false }, { 4: 15 }, { 5: 15 }, { 6: false },
  { 7: false }, { 8: false }, { 9: false }, { 10: false },
])('fails the step for each drift category %#', drift => {
  const result = runFixture({ FIXTURE: fixture(drift) });
  expect(result.status).toBe(1);
  expect(Object.values(JSON.parse(result.summary))).toContain(false);
});

test.each([
  ['unavailable', expected.cron, false, true],
  [expected.net, 'unavailable', true, false],
  ['unavailable', 'unavailable', false, false],
  ['unavailable', expected.cron, false, false],
  [expected.net, 'unavailable', false, false],
])('retains a failing aggregate with each available version checked independently %#', (net, cron, netMatch, cronMatch) => {
  const value = versions(net, cron);
  const result = runFixture({ DEV_RECOVERY_BINDING: value, FIXTURE: fixture({ 8: netMatch, 9: cronMatch }) });
  expect(result).toMatchObject({ status: 1, lookup: true, database: true });
  expect(JSON.parse(result.summary)).toMatchObject({
    history_matches: true, extension_membership_matches: true, wake_matches: true,
    pg_net_version_available: net !== 'unavailable', pg_cron_version_available: cron !== 'unavailable',
    pg_net_version_verified: netMatch, pg_cron_version_verified: cronMatch,
  });
  expect(result.output + result.summary).not.toMatch(/private|unavailable|0\.1\.2|1\.2\.3/);
});

test.each([
  { STATUS: '1' }, { FIXTURE: ok + '\nprivate-field' },
  { DEV_RECOVERY_BINDING: versions('unavailable', expected.cron) },
  { DEV_RECOVERY_BINDING: versions(expected.net, 'unavailable') },
  { DEV_RECOVERY_BINDING: versions('unavailable', expected.cron), STATUS: '1', FIXTURE: fixture({ 8: false }) },
  { FIXTURE_REPORT: JSON.stringify({ ...validate(ok + '\n', expected), pg_net_version_verified: 'true' }) },
  { FIXTURE_REPORT: JSON.stringify({ ...validate(ok + '\n', expected), wake_matches: undefined, private: true }) },
  { FIXTURE_REPORT: JSON.stringify({ ...validate(ok + '\n', expected), latest_version: 'private' }) },
])('withholds the report on rollback or format failure %#', overrides => {
  const result = runFixture(overrides);
  expect(result).toMatchObject({ status: 1, database: true });
  expect(result.output + result.summary).not.toMatch(/private|version_count|history_matches/);
});
