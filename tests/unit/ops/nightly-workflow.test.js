const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');

const root = resolve(__dirname, '../../..');
const workflow = file => parse(readFileSync(resolve(root, '.github/workflows', file), 'utf8'));
const nightly = workflow('nightly.yml');
const scheduler = workflow('nightly-schedule.yml');
const publicCi = workflow('public-ci.yml');
const rehearsal = workflow('renderer-upgrade-rehearsal.yml');
const performance = workflow('load-performance.yml');
const reporter = workflow('nightly-bug.yml');
const artifactRetention = require('../../../config/ci/actions-artifact-retention-policy.json');

test('runs only on schedule or dispatch from main, with the complete hosted suite', () => {
  expect(nightly.on).toEqual({
    workflow_dispatch: { inputs: {
      expected_sha: { description: 'Bind promotion to a reviewed main commit (optional)', type: 'string' },
      scheduled: { description: 'Apply scheduled full-suite checks (set by the scheduler)', type: 'boolean', default: false },
    } },
  });
  expect(scheduler.on).toEqual({ schedule: [{ cron: '8,38 * * * *' }] });
  expect(nightly.permissions).toEqual({});
  expect(nightly.concurrency).toEqual({ group: 'tier3-main', queue: 'max', 'cancel-in-progress': false });
  expect(scheduler.concurrency).toEqual(nightly.concurrency);
  expect(scheduler.permissions).toEqual({});
  expect(scheduler.jobs.schedule.if).toBe("github.ref == 'refs/heads/main'");
  expect(scheduler.jobs.schedule.permissions).toEqual({ actions: 'write', contents: 'read' });
  for (const job of Object.values(nightly.jobs)) {
    expect(job.if).toBe("github.ref == 'refs/heads/main'");
    expect(job.secrets).toBeUndefined();
    expect(job.permissions.contents).toBe('read');
    if (job !== nightly.jobs.codeql) {
      for (const permission of Object.values(job.permissions)) expect(permission).toBe('read');
    }
  }
  expect(nightly.jobs['hosted-ci'].uses).toBe('./.github/workflows/public-ci.yml');
  expect(nightly.jobs['hosted-ci'].with).toEqual({ full_lint: '${{ inputs.scheduled }}' });
  expect(nightly.jobs['hosted-ci'].permissions.actions).toBe('read');
  expect(publicCi.on.workflow_call.inputs.full_lint).toMatchObject({ type: 'boolean', default: false });
  expect(publicCi.on.workflow_call.inputs.reuse_database_replay).toBeUndefined();
  expect(publicCi.jobs['append-only'].steps.find(step => step.id === 'changes').if)
    .toBe("github.event_name == 'pull_request'");
  expect(publicCi.jobs['signed-in-browser'].uses).toBe('./.github/workflows/signed-in-browser.yml');
  expect(Object.values(nightly.jobs).map(job => job.uses).filter(Boolean))
    .toEqual(['./.github/workflows/public-ci.yml', './.github/workflows/codeql.yml', './.github/workflows/deploy.yml']);
  expect(rehearsal.on.schedule).toEqual([{ cron: '37 0 * * *' }]);
  expect(rehearsal.jobs.rehearsal.if).toBe(
    "(github.event_name != 'pull_request' || !github.event.pull_request.draft) && "
    + "(github.event_name != 'schedule' || github.ref == 'refs/heads/main')",
  );
  expect(reporter.on.workflow_run.workflows).toEqual([nightly.name, rehearsal.name, performance.name]);
  expect(workflow('renderer-upgrade-rehearsal.yml').on.workflow_call).toBeNull();
  expect(nightly.jobs['extended-tests'].steps.at(-2).run).toBe('bash scripts/ci/nightly-full.sh --hosted-extended');
  const mergeGate = publicCi.jobs['ci-gate'];
  expect(mergeGate.name).toBe('ci-gate');
  for (const job of Object.keys(nightly.jobs)) expect(mergeGate.needs).not.toContain(job);
  expect(Object.keys(nightly.jobs)).not.toContain('ci-gate');
  expect(Object.values(nightly.jobs).map(job => job.name)).not.toContain('ci-gate');
});

const mainSha = '1'.repeat(40);
const previousRun = {
  status: 'completed', conclusion: 'failure', head_sha: '2'.repeat(40), run_started_at: '2026-01-01T00:00:00Z',
};

function runScheduler(history, now) {
  const { run } = scheduler.jobs.schedule.steps[0];
  return spawnSync('bash', ['--noprofile', '--norc', '-c', `
    date() { [[ "$*" == '-u +%s' ]] && printf '%s\\n' "$NOW"; }
    gh() {
      case "$*" in
        'api repos/example/repo/actions/workflows/nightly.yml/runs?branch=main&per_page=1')
          [[ "$HISTORY" != unavailable ]] && printf '%s\\n' "$HISTORY" ;;
        'api repos/example/repo/git/ref/heads/main') printf '%s\\n' "$TIP" ;;
        'api --silent --method POST repos/example/repo/actions/workflows/nightly.yml/dispatches -f ref=main -f inputs[scheduled]=true')
          echo dispatched ;;
        *) return 99 ;;
      esac
    }
    ${run}
  `], {
    encoding: 'utf8',
    env: {
      ...process.env, GITHUB_REPOSITORY: 'example/repo', HISTORY: history,
      NOW: String(Date.parse(now) / 1000), TIP: JSON.stringify({ object: { sha: mainSha } }),
    },
  });
}

test.each([
  ['no history', [], '06:00:00', 'dispatched'],
  ['exactly six hours after a failed full run', [previousRun], '06:00:00', 'dispatched'],
  ['one second early', [previousRun], '05:59:59', 'Less than six hours'],
  ['an unchanged main SHA', [{ ...previousRun, head_sha: mainSha }], '06:30:00', 'Main has not moved'],
  ['a queued full run', [{ status: 'queued' }], '06:30:00', 'already pending or in progress'],
  ['an active full run', [{ status: 'in_progress' }], '06:30:00', 'already pending or in progress'],
])('checks the live main ref and cadence with %s', (_label, workflowRuns, time, detail) => {
  const result = runScheduler(JSON.stringify({ workflow_runs: workflowRuns }), `2026-01-01T${time}Z`);
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toContain(detail);
  expect(result.stdout.trim() === 'dispatched').toBe(detail === 'dispatched');
});

test.each(['unavailable', '{}', '{"workflow_runs":[{"status":"unknown"}]}'])('fails without dispatch when history is %s', history => {
  const result = runScheduler(history, '2026-01-01T06:00:00Z');
  expect(result.status).not.toBe(0);
  expect(result.stdout).not.toContain('dispatched');
});

test('always uploads only redacted extended suite diagnostics with policy retention', () => {
  const upload = nightly.jobs['extended-tests'].steps.at(-1);
  expect(upload).toMatchObject({
    if: '${{ always() }}',
    uses: expect.stringMatching(/^actions\/upload-artifact@[a-f0-9]{40}$/),
    'continue-on-error': true,
    with: {
      name: 'nightly-extended-diagnostics-${{ github.run_id }}-${{ github.run_attempt }}',
      path: 'ci-reports/nightly-extended/summary.txt\nci-reports/nightly-extended/failure-tails.log\n',
      'if-no-files-found': 'warn',
      'include-hidden-files': false,
    },
  });
  const rule = artifactRetention.rules.find(({ pattern }) => new RegExp(pattern).test(upload.with.name));
  expect(upload.with['retention-days']).toBeGreaterThan(0);
  expect(upload.with['retention-days'] * 24).toBeLessThanOrEqual(
    rule?.max_age_hours ?? artifactRetention.default_retention_hours,
  );
});

test('requires the hosted suite, extended tests and exact-commit CodeQL before DEV promotion', () => {
  expect(nightly.jobs.codeql.permissions).toEqual({ actions: 'write', contents: 'read', 'security-events': 'write' });
  const gate = nightly.jobs['code-scanning-gate'];
  expect(gate.needs).toEqual(['hosted-ci', 'extended-tests', 'codeql']);
  expect(gate.permissions).toEqual({ contents: 'read', 'security-events': 'read' });
  expect(gate.steps[0].with).toEqual({ ref: '${{ github.sha }}', 'persist-credentials': false });
  expect(gate.steps.at(-1)).toMatchObject({
    env: { GH_TOKEN: '${{ github.token }}', EXPECTED_SHA: '${{ inputs.expected_sha }}' },
    run: 'node scripts/deploy/check-code-scanning-gate.cjs',
  });
  expect(nightly.jobs['promote-dev']).toEqual({
    needs: ['hosted-ci', 'extended-tests', 'code-scanning-gate'],
    if: "github.ref == 'refs/heads/main'",
    permissions: { actions: 'read', checks: 'read', contents: 'read' },
    uses: './.github/workflows/deploy.yml',
    with: { environment: 'dev', mode: 'deploy', expected_sha: '${{ github.sha }}' },
  });
  expect(publicCi.jobs['database-pgtap'].strategy.matrix.shard).toEqual([1, 2, 3, 4, 5, 6]);
  expect(publicCi.jobs['ci-gate'].needs).toContain('database-pgtap');
});

test('runs full lint on a schedule without needing an event base SHA', () => {
  const lint = publicCi.jobs.unit;
  const base = lint.steps.find(step => step.name === 'Fetch lint base');
  expect(base.if)
    .toBe("${{ !cancelled() && matrix.shard == 1 && steps.checkout.outcome == 'success' && env.FULL_LINT != 'true' }}");
  expect(publicCi.env.FULL_LINT).toBe("${{ github.event_name == 'schedule' || inputs.full_lint }}");

  const detect = lint.steps.find(step => step.id === 'edge_prep_inputs');
  const prep = lint.steps.find(step => step.id === 'edge_prep');
  const result = spawnSync('bash', ['--noprofile', '--norc', '-ec', `
    git() { return 0; }
    npm() { printf '%s\\n' "$*"; exit 0; }
    GITHUB_OUTPUT=$(mktemp)
    export GITHUB_OUTPUT
    trap 'rm -f -- "$GITHUB_OUTPUT"' EXIT
    ${detect.run}
    cat -- "$GITHUB_OUTPUT"
    ${prep.run}
  `], {
    encoding: 'utf8',
    env: { ...process.env, FULL_LINT: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch', LOCAL_GATE_BASE_SHA: '' },
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout.trim().split('\n')).toEqual(['changed=true', 'run edge:sync-shared']);
});

test('checks managed grants across active migrations when the schedule has no diff base', () => {
  const lint = publicCi.jobs.unit.steps.find(step => step.name === 'Run lint');
  expect(lint.env.MANAGED_GRANTS_LINT_MODE)
    .toBe("${{ env.FULL_LINT == 'true' && 'full' || 'changed' }}");
  const result = spawnSync(process.execPath, ['scripts/ops/ci/lint-supabase-managed-grants.js'], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'schedule',
      GITHUB_EVENT_PATH: '',
      GITHUB_BASE_REF: '',
      LOCAL_GATE_BASE_SHA: '',
      MANAGED_GRANTS_LINT_MODE: 'full',
    },
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout).toMatch(/\b[1-9]\d* active migrations\b/);
});

test('reports only failed, timed-out or cancelled scheduled runs from the same repository', () => {
  expect(reporter.on).toEqual({
    workflow_run: { workflows: [nightly.name, rehearsal.name, performance.name], branches: ['main'], types: ['completed'] },
  });
  expect(reporter.permissions).toEqual({});
  expect(Object.keys(reporter.jobs)).toEqual(['report']);
  expect(reporter.jobs.report.permissions).toEqual({ actions: 'read', contents: 'read', issues: 'write' });
  expect(reporter.jobs.report.if).toBe([
    `contains(fromJSON('["schedule", "workflow_dispatch"]'), github.event.workflow_run.event)`,
    "github.event.workflow_run.head_branch == 'main'",
    'github.event.workflow_run.head_repository.full_name == github.repository',
    "((github.event.workflow_run.path == '.github/workflows/nightly.yml' && " +
      "(github.event.workflow_run.event == 'schedule' || github.event.workflow_run.display_title == 'Scheduled nightly full suite')) || " +
      "(github.event.workflow_run.event == 'schedule' && " +
      "(github.event.workflow_run.path == '.github/workflows/renderer-upgrade-rehearsal.yml' || " +
      "github.event.workflow_run.path == '.github/workflows/load-performance.yml')))",
    `contains(fromJSON('["failure", "timed_out", "cancelled"]'), github.event.workflow_run.conclusion)`,
  ].join(' && '));
  expect(reporter.jobs.report.steps[0].with).toEqual({
    ref: '${{ github.sha }}', 'persist-credentials': false,
    'sparse-checkout': 'scripts/ci-hosted/report-workflow-bug.sh', 'sparse-checkout-cone-mode': false,
  });
});

test('uses the same Bug writer for nightly and dev deployment reports', () => {
  const devReporter = workflow('dev-deploy-bug.yml');
  const writer = 'bash scripts/ci-hosted/report-workflow-bug.sh';
  const checkout = devReporter.jobs.report.steps[0].run;
  expect(checkout).toContain("git sparse-checkout set --no-cone '/scripts/ci-hosted/report-workflow-bug.sh'");
  expect(checkout).toContain('git checkout --quiet --detach "$GITHUB_SHA"');
  expect(reporter.jobs.report.steps.at(-1).run).toBe(writer + ' nightly');
  expect(devReporter.jobs.report.steps.at(-1).run).toBe(writer + ' dev-deploy');
});

function reportScheduledFailure(file, jobs, issues) {
  const mock = [
    'gh() {',
    '  case "${4:-}" in',
    '    repos/*/actions/runs/*/attempts/*/jobs*) [[ "$JOBS_READ_FAILS" == false ]] && printf "%s\\n" "$JOBS" ;;',
    '    repos/*/issues?state=open*) printf "%s\\n" "$ISSUES" ;;',
    '    *) printf "%s\\n" "$@" ;;',
    '  esac',
    '}',
  ].join('\n');
  return spawnSync('bash', ['--noprofile', '--norc', '-c', `${mock}\nexport -f gh\n${reporter.jobs.report.steps.at(-1).run}`], {
    cwd: root, encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'example/repo',
      RUN_ID: '17', RUN_ATTEMPT: '2', RUN_CREATED_AT: '2026-01-01T02:17:00Z',
      WORKFLOW_RUN_PATH: file,
      JOBS: JSON.stringify([jobs]), JOBS_READ_FAILS: String(jobs === undefined), ISSUES: JSON.stringify([issues]),
    },
  });
}

test.each([[false, '/issues'], [true, '/issues/90/comments']])('publishes a bounded nightly Bug (existing: %s)', (exists, endpoint) => {
  const marker = '<!-- masarx-nightly-full-suite-failure -->';
  const prior = [{ number: 12, user: { login: 'example' }, body: marker }];
  const matching = { number: 90, user: { login: 'github-actions[bot]' }, body: marker };
  const jobs = { jobs: [
    { name: 'hosted-ci / Database pgTAP (1/6)', conclusion: 'failure' },
    { name: 'Renderer upgrade', conclusion: 'cancelled' },
    { name: 'https://example.invalid/detail', id: 92, conclusion: 'timed_out' },
    { name: 'Skipped job', conclusion: 'skipped' },
  ] };
  const result = reportScheduledFailure('.github/workflows/nightly.yml', jobs, exists ? [...prior, matching] : prior);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout).toContain(`repos/example/repo${endpoint}\n`);
  expect(result.stdout).toContain('Owner: MasarX QA');
  expect(result.stdout).toContain('Date: 2026-01-01 UTC');
  expect(result.stdout).toContain('/actions/runs/17/attempts/2');
  expect(result.stdout).toContain('`hosted-ci / Database pgTAP (1/6)` (failure)');
  expect(result.stdout).toContain('`Renderer upgrade` (cancelled)');
  expect(result.stdout).toContain('`Job #92` (timed_out)');
  expect(result.stdout).not.toMatch(/example\.invalid|Skipped job/);
  expect(result.stdout.includes('labels[]=bug')).toBe(!exists);
});

test('leaves scheduled promotion-only failures to the DEV reporter', () => {
  const result = reportScheduledFailure('.github/workflows/nightly.yml', { jobs: [
    { name: 'code-scanning-gate', conclusion: 'success' },
    { name: 'promote-dev / database', conclusion: 'failure' },
    { name: 'promote-dev / dev-health', conclusion: 'skipped' },
  ] }, []);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
});

test('records scheduled Tier 3 prerequisite failures in the QA Bug', () => {
  const result = reportScheduledFailure('.github/workflows/nightly.yml', { jobs: [
    { name: 'code-scanning-gate', conclusion: 'failure' },
    { name: 'promote-dev / database', conclusion: 'skipped' },
  ] }, []);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Owner: MasarX QA');
  expect(result.stdout).toContain('`code-scanning-gate` (failure)');
  expect(result.stdout).not.toContain('promote-dev');
});

test.each([
  ['nightly', 'the jobs read fails', 'Nightly full suite failed', '<!-- masarx-nightly-full-suite-failure -->', undefined],
  ['renderer-upgrade-rehearsal', 'the jobs read fails', 'Renderer upgrade rehearsal failed',
    '<!-- masarx-renderer-upgrade-rehearsal-failure -->', undefined],
  ['nightly', 'job details are malformed', 'Nightly full suite failed',
    '<!-- masarx-nightly-full-suite-failure -->', { jobs: ['invalid-job'] }],
])('reports %s when %s', (file, _scenario, title, marker, jobs) => {
  const result = reportScheduledFailure(`.github/workflows/${file}.yml`, jobs, []);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('repos/example/repo/issues\n');
  expect(result.stdout).toContain(`title=${title}`);
  expect(result.stdout).toContain(marker);
  expect(result.stdout).toContain('Date: 2026-01-01 UTC');
  expect(result.stdout).toContain('/actions/runs/17/attempts/2');
  expect(result.stdout).toContain('Failure details unavailable in Actions');
});

test.each([
  ['renderer-upgrade-rehearsal', 'Renderer upgrade rehearsal', false, '/issues'],
  ['renderer-upgrade-rehearsal', 'Renderer upgrade rehearsal', true, '/issues/91/comments'],
  ['load-performance', 'Load performance', false, '/issues'],
  ['load-performance', 'Load performance', true, '/issues/91/comments'],
])('reports a scheduled %s failure (%s, existing: %s)', (workflowId, title, exists, endpoint) => {
  const file = `.github/workflows/${workflowId}.yml`;
  expect(reporter.jobs.report.steps.at(-1).env.WORKFLOW_RUN_PATH).toBe('${{ github.event.workflow_run.path }}');
  const marker = `<!-- masarx-${workflowId}-failure -->`;
  const user = { login: 'github-actions[bot]' };
  const issues = [{ number: 90, user, body: '<!-- masarx-nightly-full-suite-failure -->' }];
  if (exists) issues.push({ number: 91, user, body: marker });
  const result = reportScheduledFailure(file, { jobs: [{ name: 'rehearsal', conclusion: 'failure' }] }, issues);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout).toContain(`repos/example/repo${endpoint}\n`);
  expect(result.stdout).toContain('Owner: MasarX QA');
  expect(result.stdout).toContain('/actions/runs/17/attempts/2');
  expect(result.stdout).toContain('`rehearsal` (failure)');
  expect(result.stdout.includes(`title=${title} failed`)).toBe(!exists);
  expect(result.stdout.includes(marker)).toBe(!exists);
  expect(result.stdout.includes('labels[]=bug')).toBe(!exists);
});
