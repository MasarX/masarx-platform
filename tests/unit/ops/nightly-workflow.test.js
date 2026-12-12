const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve } = require('node:path');
const { parse } = require('yaml');

const root = resolve(__dirname, '../../..');
const workflow = file => parse(readFileSync(resolve(root, '.github/workflows', file), 'utf8'));
const nightly = workflow('nightly.yml');
const suite = workflow('nightly-suite.yml');
const publicCi = workflow('public-ci.yml');
const rehearsal = workflow('renderer-upgrade-rehearsal.yml');
const performance = workflow('load-performance.yml');
const reporter = workflow('nightly-bug.yml');
const artifactRetention = require('../../../config/ci/actions-artifact-retention-policy.json');

const sha = 'a'.repeat(40);
const fullSuite = ['hosted-ci', 'extended-tests', 'codeql', 'code-scanning-gate', 'promote-dev'];

function classifyRef(ref, { event = 'workflow_dispatch', pin = sha, refType = 'branch', head = sha } = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), 'nightly-ref-'));
  const file = resolve(dir, 'output');
  const job = nightly.jobs['classify-ref'];
  const [step] = job.steps;
  try {
    writeFileSync(file, '');
    const result = spawnSync('bash', ['--noprofile', '--norc', '-O', 'nocasematch', '-c', step.run], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: file,
        GITHUB_REF: ref,
        GITHUB_REF_TYPE: refType,
        GITHUB_EVENT_NAME: event,
        GITHUB_SHA: head,
        NIGHTLY_DISPATCH_SHA: expressionValue(step.env.NIGHTLY_DISPATCH_SHA, { inputs: { expected_sha: pin } }),
      },
    });
    expect(result.error).toBeUndefined();
    const outputs = Object.fromEntries(readFileSync(file, 'utf8').trim().split('\n')
      .filter(Boolean).map(line => line.split('=')));
    const steps = { [step.id]: { outputs } };
    return {
      status: result.status,
      error: result.stderr,
      outputs: Object.fromEntries(Object.entries(job.outputs)
        .map(([name, expr]) => [name, expressionValue(expr, { steps })])),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function expressionValue(expression, context) {
  const path = expression.replace(/^\$\{\{|\}\}$/g, '').trim();
  if (!/^[\w.-]+$/.test(path)) throw new Error(`Unsupported Actions context lookup: ${expression}`);
  return path.split('.').reduce((value, key) => value?.[key], context) ?? '';
}

function canRun(condition, context) {
  if (condition === undefined) return true;
  return condition.split(' || ').some(clause => clause.split(' && ').every(comparison => {
    const match = /^([\w.-]+) == '([^']+)'$/.exec(comparison);
    if (!match) throw new Error(`Unsupported Actions job condition: ${clause}`);
    return expressionValue(match[1], context).toLowerCase() === match[2].toLowerCase();
  }));
}

function suiteJobs(ref, inputs) {
  return Object.keys(suite.jobs).filter(id => canRun(suite.jobs[id].if, { github: { ref }, inputs }));
}

function evaluateNightly(ref, options) {
  const route = classifyRef(ref, options);
  const tier3 = nightly.jobs.tier3;
  const needs = { 'classify-ref': { outputs: route.outputs } };
  const selected = canRun(tier3.if, { needs });
  expect(selected).toBe(route.status === 0);
  if (!selected) {
    expect(route.status).toBe(1);
    expect(route.error).toContain('pinned to the branch commit');
    return { jobs: [] };
  }
  const inputs = {
    mode: expressionValue(tier3.with.mode, { needs }),
    expected_sha: options?.pin ?? sha,
  };
  return {
    // GitHub also treats concurrency group names as case-insensitive.
    group: expressionValue(tier3.concurrency.group, { needs }).toLowerCase(),
    jobs: suiteJobs(ref, inputs),
  };
}

test.each([
  ['scheduled main', 'refs/heads/main', { event: 'schedule', pin: '' }, fullSuite],
  ['manual main', 'refs/heads/main', { pin: '' }, fullSuite],
  ['manual MAIN without a pin', 'refs/heads/MAIN', { pin: '' }, []],
  ['pinned MAIN', 'refs/heads/MAIN', {}, ['extended-tests']],
  ['pinned Main', 'refs/heads/Main', {}, ['extended-tests']],
  ['pinned branch', 'refs/heads/diagnostics', {}, ['extended-tests']],
  ['branch SHA mismatch', 'refs/heads/diagnostics', { pin: 'b'.repeat(40) }, []],
  ['branch pin differs only by case', 'refs/heads/diagnostics', { pin: sha.toUpperCase() }, []],
  ['scheduled case variant', 'refs/heads/Main', { event: 'schedule' }, []],
  ['pinned tag', 'refs/tags/main', { refType: 'tag' }, []],
])('routes %s using the executed ref guard and Actions expression semantics', (_label, ref, options, jobs) => {
  const result = evaluateNightly(ref, options);
  expect(result.jobs).toEqual(jobs);
  if (jobs === fullSuite) expect(result.group).toBe('tier3-main');
  else if (jobs.length) expect(result.group).toBe('tier3-extended-' + createHash('sha256').update(ref).digest('hex'));
  else expect(result.group).toBeUndefined();
});

test('excludes main-only jobs on a topic ref even if the planner has to allow main mode', () => {
  expect(suiteJobs('refs/heads/diagnostics', { mode: 'main' })).toEqual(['extended-tests']);
});

test('separates case-variant branches at the same SHA and serializes the same ref across SHAs', () => {
  const lower = evaluateNightly('refs/heads/diagnostics').group;
  const upper = evaluateNightly('refs/heads/Diagnostics').group;
  expect(lower).not.toBe(upper);
  const newSha = 'b'.repeat(40);
  expect(evaluateNightly('refs/heads/diagnostics', { pin: newSha, head: newSha }).group).toBe(lower);
});

test('runs the complete hosted suite only on main and allows disposable branch diagnostics', () => {
  expect(nightly.on).toEqual({
    schedule: [{ cron: '17 */6 * * *' }],
    workflow_dispatch: { inputs: { expected_sha: {
      description: 'Commit SHA for branch verification (required off main) or main promotion (optional)', type: 'string',
    } } },
  });
  expect(nightly.permissions).toEqual({});
  expect(nightly.concurrency).toBeUndefined();
  expect(nightly.jobs['classify-ref'].permissions).toBeUndefined();
  expect(nightly.jobs.tier3).toMatchObject({
    needs: 'classify-ref',
    uses: './.github/workflows/nightly-suite.yml',
    concurrency: { 'cancel-in-progress': false },
  });
  expect(Object.keys(nightly.jobs)).toEqual(['classify-ref', 'tier3']);
  expect(Object.keys(suite.on)).toEqual(['workflow_call']);
  expect(suite.permissions).toEqual({});
  for (const job of Object.values(suite.jobs)) {
    expect(job.secrets).toBeUndefined();
    expect(job.permissions.contents).toBe('read');
    if (job !== suite.jobs.codeql) {
      for (const permission of Object.values(job.permissions)) expect(permission).toBe('read');
    }
  }
  expect(suite.jobs['hosted-ci'].uses).toBe('./.github/workflows/public-ci.yml');
  expect(suite.jobs['hosted-ci'].permissions.actions).toBe('read');
  expect(publicCi.on.workflow_call).toBeNull();
  expect(publicCi.jobs['append-only'].steps.find(step => step.id === 'changes').if)
    .toBe("github.event_name == 'pull_request'");
  expect(publicCi.jobs['signed-in-browser'].uses).toBe('./.github/workflows/signed-in-browser.yml');
  expect(Object.values(suite.jobs).map(job => job.uses).filter(Boolean))
    .toEqual(['./.github/workflows/public-ci.yml', './.github/workflows/codeql.yml', './.github/workflows/deploy.yml']);
  expect(rehearsal.on.schedule).toEqual([{ cron: '37 0 * * *' }]);
  expect(rehearsal.jobs.rehearsal.if).toBe(
    "(github.event_name != 'pull_request' || !github.event.pull_request.draft) && "
    + "(github.event_name != 'schedule' || github.ref == 'refs/heads/main')",
  );
  expect(reporter.on.workflow_run.workflows).toEqual([nightly.name, rehearsal.name, performance.name]);
  expect(workflow('renderer-upgrade-rehearsal.yml').on.workflow_call).toBeNull();
  expect(suite.jobs['extended-tests'].steps.at(-2)).toMatchObject({
    env: { NIGHTLY_DISPATCH_SHA: '${{ inputs.expected_sha }}' },
    run: 'bash scripts/ci/nightly-full.sh --hosted-extended',
  });
  const mergeGate = publicCi.jobs['ci-gate'];
  expect(mergeGate.name).toBe('ci-gate');
  for (const job of [...Object.keys(nightly.jobs), ...Object.keys(suite.jobs)]) expect(mergeGate.needs).not.toContain(job);
  expect(Object.keys(suite.jobs)).not.toContain('ci-gate');
  expect(Object.values(suite.jobs).map(job => job.name)).not.toContain('ci-gate');
});

test('topic diagnostics isolate the exact topic checkout from the protected workflow and keep extended evidence', () => {
  const topic = workflow('nightly-topic.yml');
  const prior = suite.jobs['extended-tests'];
  const job = topic.jobs['extended-tests'];
  expect(topic.permissions).toEqual({});
  expect(Object.keys(topic.on)).toEqual(['workflow_dispatch']);
  expect(Object.keys(topic.jobs)).toEqual(['extended-tests']);
  expect(job.permissions).toEqual({ contents: 'read' });
  expect(job['cache-mode']).toBe('none');
  expect(job['runs-on']).toBe(prior['runs-on']);
  expect(job['timeout-minutes']).toBe(prior['timeout-minutes']);
  expect(JSON.stringify(topic)).not.toMatch(/secrets|github\.token|environment|deploy\.yml|promote-dev/i);
  const [guard, trusted, node, cli, checkout, testStep, upload] = job.steps;
  expect(trusted.with).toEqual({ ref: '${{ github.sha }}', path: 'workflow', 'persist-credentials': false });
  expect(guard.id).toBe('pin');
  expect(checkout.with).toEqual({ ref: '${{ steps.pin.outputs.sha }}', path: 'candidate', 'persist-credentials': false });
  expect(trusted.uses).toBe(prior.steps[0].uses);
  expect(checkout.uses).toBe(trusted.uses);
  expect(node.uses).toBe(prior.steps[1].uses);
  expect(node.with).toEqual({ 'node-version-file': 'workflow/.nvmrc', 'package-manager-cache': false });
  expect(cli.run).toBe(prior.steps[2].run);
  expect(cli['working-directory']).toBe('workflow');
  expect(testStep.run).toBe('bash workflow/scripts/ci/nightly-full.sh --hosted-topic');
  expect(testStep.env).toEqual({ NIGHTLY_DISPATCH_SHA: '${{ inputs.expected_sha }}', NIGHTLY_TOPIC_REF: '${{ inputs.topic_ref }}' });
  expect(upload).toEqual({ ...prior.steps.at(-1), with: { ...prior.steps.at(-1).with,
    path: prior.steps.at(-1).with.path.replace(/^ci-reports/gm, 'candidate/ci-reports') } });

  const inputs = { workflow_sha: 'b'.repeat(40), expected_sha: sha, topic_ref: 'refs/heads/Main' };
  inputs.ref_digest = createHash('sha256').update(inputs.topic_ref).digest('hex');
  expect(job.concurrency).toEqual({ group: 'tier3-extended-${{ inputs.ref_digest }}', 'cancel-in-progress': false });
  const env = Object.fromEntries(Object.entries(guard.env).map(([k, expr]) => [k, expressionValue(expr, { inputs })]));
  const execute = overrides => {
    const dir = mkdtempSync(resolve(tmpdir(), 'topic-pin-'));
    const output = resolve(dir, 'output');
    try {
      writeFileSync(output, '');
      const result = spawnSync('bash', ['--noprofile', '--norc', '-O', 'nocasematch', '-c', [
        'git() { if [[ $1 == ls-remote ]]; then printf "%s\\t%s\\n" "$TIP" "$REMOTE_REF"; else command git "$@"; fi; }',
        guard.run,
      ].join('\n')], { encoding: 'utf8', env: {
        PATH: process.env.PATH, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main',
        GITHUB_SERVER_URL: 'synthetic', GITHUB_REPOSITORY: 'example/project', GITHUB_SHA: inputs.workflow_sha,
        TIP: sha, REMOTE_REF: inputs.topic_ref, GITHUB_OUTPUT: output, ...env, ...overrides,
      } });
      return { ...result, pin: readFileSync(output, 'utf8') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const valid = execute({});
  expect(valid.status).toBe(0);
  expect(valid.pin).toBe(`sha=${inputs.expected_sha}\n`);
  expect(valid.stdout).toContain(`Workflow refs/heads/main at ${inputs.workflow_sha}, testing ${inputs.topic_ref} at ${sha}`);
  for (const change of [
    { REF_DIGEST: 'wrong' }, { GITHUB_SHA: sha }, { GITHUB_REF: 'refs/heads/Main' }, { TOPIC_REF: 'refs/heads/main' },
    { TOPIC_REF: 'refs/tags/v1' }, { TOPIC_REF: 'refs/heads/..' }, { EXPECTED_SHA: 'short' },
    { TIP: inputs.workflow_sha }, { REMOTE_REF: 'refs/heads/main' },
  ]) {
    const rejected = execute(change);
    expect(rejected.status).toBe(1);
    expect(rejected.pin).toBe('');
  }
});

test('topic launcher verifies both checkout heads before entering the isolated extended suite', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'topic-diagnostic-'));
  const workflowSha = 'b'.repeat(40);
  const launcher = 'scripts/ci/nightly-full.sh';
  try {
    mkdirSync(resolve(dir, 'workflow/scripts/ci'), { recursive: true });
    mkdirSync(resolve(dir, 'candidate'));
    copyFileSync(resolve(root, launcher), resolve(dir, 'workflow', launcher));
    writeFileSync(resolve(dir, 'git'), [
      '#!/bin/bash',
      '[[ "$*" == "rev-parse HEAD" ]] || exit 1',
      `case "$PWD" in */candidate) echo ${sha} ;; */workflow) echo ${workflowSha} ;; *) exit 1 ;; esac`,
    ].join('\n'), { mode: 0o700 });
    writeFileSync(resolve(dir, 'workflow/scripts/ci/nightly-suites.sh'), [
      'set -eu',
      `[[ "$PWD" == */candidate && "$NIGHTLY_EXPECTED_SHA" == ${sha} && "$NIGHTLY_WORKFLOW_SHA" == ${workflowSha} ]]`,
      '[[ "$NIGHTLY_TOPIC_REF" == refs/heads/Main && "$NIGHTLY_HOSTED_EXTENDED" == 1 ]]',
      '[[ -z ${PRIVATE_FIXTURE+x} && -z ${GITHUB_ENV+x} && "$HOME" == "$NIGHTLY_JOB/home" ]]',
    ].join('\n'));
    const command = workflow('nightly-topic.yml').jobs['extended-tests'].steps.at(-2).run;
    const execute = changes => spawnSync('bash', ['-c', command], { cwd: dir, env: {
      PATH: dir + ':' + process.env.PATH, GITHUB_EVENT_NAME: 'workflow_dispatch', RUNNER_ENVIRONMENT: 'github-hosted',
      GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: workflowSha,
      NIGHTLY_TOPIC_REF: 'refs/heads/Main', NIGHTLY_DISPATCH_SHA: sha, PRIVATE_FIXTURE: 'discard', GITHUB_ENV: 'discard',
      ...changes,
    } });
    expect(execute({}).status).toBe(0);
    for (const change of [{ NIGHTLY_DISPATCH_SHA: workflowSha }, { GITHUB_SHA: sha },
      { GITHUB_REF: 'refs/heads/Main' }, { RUNNER_ENVIRONMENT: 'other' }]) expect(execute(change).status).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('always uploads only redacted extended suite diagnostics with policy retention', () => {
  const upload = suite.jobs['extended-tests'].steps.at(-1);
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
  expect(suite.jobs.codeql.permissions).toEqual({ actions: 'write', contents: 'read', 'security-events': 'write' });
  const gate = suite.jobs['code-scanning-gate'];
  expect(gate.needs).toEqual(['hosted-ci', 'extended-tests', 'codeql']);
  expect(gate.permissions).toEqual({ contents: 'read', 'security-events': 'read' });
  expect(gate.steps[0].with).toEqual({ ref: '${{ github.sha }}', 'persist-credentials': false });
  expect(gate.steps.at(-1)).toMatchObject({
    env: { GH_TOKEN: '${{ github.token }}', EXPECTED_SHA: '${{ inputs.expected_sha }}' },
    run: 'node scripts/deploy/check-code-scanning-gate.cjs',
  });
  expect(suite.jobs['promote-dev']).toMatchObject({
    needs: ['hosted-ci', 'extended-tests', 'code-scanning-gate'],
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
    .toBe("${{ !cancelled() && matrix.shard == 1 && steps.checkout.outcome == 'success' && github.event_name != 'schedule' }}");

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
    env: { ...process.env, GITHUB_EVENT_NAME: 'schedule', LOCAL_GATE_BASE_SHA: '' },
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout.trim().split('\n')).toEqual(['changed=true', 'run edge:sync-shared']);
});

test('checks managed grants across active migrations when the schedule has no diff base', () => {
  const lint = publicCi.jobs.unit.steps.find(step => step.name === 'Run lint');
  expect(lint.env.MANAGED_GRANTS_LINT_MODE)
    .toBe("${{ github.event_name == 'schedule' && 'full' || 'changed' }}");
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
    "github.event.workflow_run.event == 'schedule'",
    "github.event.workflow_run.head_branch == 'main'",
    'github.event.workflow_run.head_repository.full_name == github.repository',
    "(github.event.workflow_run.path == '.github/workflows/nightly.yml' || " +
      "github.event.workflow_run.path == '.github/workflows/renderer-upgrade-rehearsal.yml' || " +
      "github.event.workflow_run.path == '.github/workflows/load-performance.yml')",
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

test.each(['', 'tier3 / '])('leaves scheduled %spromotion-only failures to the DEV reporter', prefix => {
  const result = reportScheduledFailure('.github/workflows/nightly.yml', { jobs: [
    { name: prefix + 'code-scanning-gate', conclusion: 'success' },
    { name: prefix + 'promote-dev / database', conclusion: 'failure' },
    { name: prefix + 'promote-dev / dev-health', conclusion: 'skipped' },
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
