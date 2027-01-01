const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');

const root = path.resolve(__dirname, '../../..');
const filter = 'scripts/deploy/dev-outbound-wake-readback.jq';
const sqlPath = 'scripts/deploy/dev-outbound-wake-readback.sql';
const read = file => readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');

test('runs the DEV-only diagnostic in a bounded read-only transaction and validates before publishing', () => {
  const workflow = yaml.parse(read('.github/workflows/scheduled-security-health.yml'));
  const job = workflow.jobs['dev-diagnostic'];
  const step = job.steps.find(({ run }) => run?.includes(filter));
  const mode = workflow.on.workflow_dispatch.inputs.diagnostic_mode;
  expect(mode.options).toContain('outbound-wake-readback');
  expect(mode.default).toBe('executor-plan');
  expect(job.needs).toEqual(['admit', 'select-dev-target', 'recovery-scope']);
  expect(job.if).toBe([
    "needs.admit.outputs.lane == 'dev-diagnostic' && !cancelled() &&",
    "needs.select-dev-target.result == 'success' && needs.select-dev-target.outputs.route == format('managed:{0}', github.run_attempt) &&",
    "((inputs.diagnostic_mode != 'recovery-report' && needs.recovery-scope.result == 'skipped') ||",
    "(inputs.diagnostic_mode == 'recovery-report' && github.run_attempt == '1' &&",
    "needs.recovery-scope.result == 'success' &&",
    "needs.recovery-scope.outputs.proof == format('absent:{0}:{1}:{2}', github.run_id, github.run_attempt, github.sha)))",
  ].join(' '));
  expect(job.environment).toEqual({ name: 'dev', deployment: false });
  expect(workflow.concurrency.group).toBe('scheduled-${{ inputs.operation || github.event.schedule }}-${{ github.ref }}');
  expect(step.run).toContain([
    '    -c "BEGIN READ ONLY; SET LOCAL statement_timeout = \'8s\'; SET LOCAL search_path = pg_catalog; SET LOCAL TIME ZONE \'UTC\';" \\',
    '    -f ' + sqlPath + ' \\',
    '    -c \'ROLLBACK;\' -c \'\\echo :outbound_wake_readback_report\')" || unreadable catalog-query',
    '  readout="$(jq -sce -f ' + filter + ' <<< "$readout" 2>/dev/null)" || unreadable evidence-format',
    '  printf \'%s\\n\' "$readout" | tee -a "$GITHUB_STEP_SUMMARY"',
  ].join('\n'));
  const sql = read(sqlPath).replace(/\\gset\s*$/, '');
  // Reject remaining delimiters so unsupported quoting or nested comments cannot hide calls.
  const statements = sql.replace(/--[^\r\n]*|\/\*(?:(?!\/\*|\*\/)[\s\S])*\*\/|'(?:''|[^'\\])*'/g, ' ').trim();
  expect(statements).not.toMatch(/['"$]|\/\*|\*\//);
  expect(statements).toMatch(/^WITH bounds AS\b/);
  expect(statements).not.toMatch(/[;\\]|\b(?:INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|GRANT|REVOKE|MERGE|TRUNCATE|COPY|CALL|DO|INTO|LOCK)\b|\bFOR\s+(?:KEY\s+)?SHARE\b/i);
  // AS, WHERE and AND introduce parenthesized SQL clauses.
  const functions = [...statements.matchAll(/\b([a-z_]\w*(?:\s*\.\s*[a-z_]\w*)*)\s*\(/gi)]
    .map(([, name]) => name.toLowerCase())
    .filter(name => !['as', 'where', 'and'].includes(name));
  expect(new Set(functions)).toEqual(new Set([
    'statement_timestamp', 'jsonb_build_object', 'count', 'to_jsonb', 'jsonb_agg', 'coalesce', 'greatest',
  ]));
});

const queuedAt = '2000-01-01T00:00:00+00:00';
const admittedAt = '2000-01-01T00:01:00+00:00';
const leasedAt = '2000-01-01T00:01:01.123456+00:00';
const completedAt = '2000-01-01T00:01:02+00:00';
const report = {
  window_start: queuedAt,
  observed_at: completedAt,
  scheduler: { enabled: true, interval_seconds: 55, last_run_at: admittedAt },
  matching_jobs: 1,
  job: {
    status: 'completed', created_at: queuedAt, scheduled_at: queuedAt,
    completed_at: completedAt, lease_expires_at: null, has_lease: false,
  },
  transitions: [
    {
      created_at: leasedAt, prior_status: 'pending_edge', status: 'in_progress_edge',
      prior_scheduled_at: queuedAt, had_lease: false, has_lease: true,
    },
    {
      created_at: completedAt, prior_status: 'in_progress_edge', status: 'completed',
      prior_scheduled_at: queuedAt, had_lease: true, has_lease: false,
    },
  ],
};

function validate(input) {
  return spawnSync('jq', ['-sce', '-f', path.join(root, filter)], {
    input, encoding: 'utf8', timeout: 5000, windowsHide: true,
  });
}

test.each([
  ['a lease through completion', report],
  ['an unleased job awaiting admission', {
    ...report,
    scheduler: { ...report.scheduler, last_run_at: null },
    job: { ...report.job, status: 'pending_edge', completed_at: null },
    transitions: [],
  }],
  ['no match and no scheduler row', { ...report, matching_jobs: 0, job: null, scheduler: null, transitions: [] }],
  ['an ambiguous match', { ...report, matching_jobs: 2, job: null, transitions: [] }],
])('publishes the validated report for %s', (_name, data) => {
  const result = validate(JSON.stringify(data));
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(data);
});

test.each([
  ['multiple reports', JSON.stringify(report) + '\n' + JSON.stringify(report)],
  ['an extra report field', JSON.stringify({ ...report, headers: 'fixture' })],
  ['an extra scheduler field', JSON.stringify({ ...report, scheduler: { ...report.scheduler, notes: 'fixture' } })],
  ['an extra job field', JSON.stringify({ ...report, job: { ...report.job, notes: 'fixture' } })],
  ['a missing job field', JSON.stringify({ ...report, job: { ...report.job, has_lease: undefined } })],
  ['an unexpected job state', JSON.stringify({ ...report, job: { ...report.job, status: 'fixture' } })],
  ['a timestamp with a trailing newline', JSON.stringify({ ...report, observed_at: completedAt + '\n' })],
  ['an extra transition field', JSON.stringify({
    ...report, transitions: [{ ...report.transitions[0], audit_id: 'fixture' }, report.transitions[1]],
  })],
  ['an unexpected transition status', JSON.stringify({
    ...report, transitions: [{ ...report.transitions[0], status: 'fixture' }, report.transitions[1]],
  })],
  ['an unexpected previous transition status', JSON.stringify({
    ...report, transitions: [{ ...report.transitions[0], prior_status: 'fixture' }, report.transitions[1]],
  })],
  ['a lease value in any transition', JSON.stringify({
    ...report, transitions: [report.transitions[0], { ...report.transitions[1], has_lease: 'fixture' }],
  })],
  ['a unique match without job evidence', JSON.stringify({ ...report, job: null })],
  ['an ambiguous result with job evidence', JSON.stringify({ ...report, matching_jobs: 2 })],
  ['too many transitions', JSON.stringify({ ...report, transitions: Array(51).fill(report.transitions[0]) })],
])('rejects %s without publishing any report', (_name, input) => {
  const result = validate(input);
  expect(result.status).toBe(4);
  expect(result.stdout).toBe('');
});
