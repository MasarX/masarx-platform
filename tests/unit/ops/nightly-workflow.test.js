const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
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
const branchJobs = ['extended-tests', 'console-route-screenshots'];
const fullSuite = ['hosted-ci', 'extended-tests', 'codeql', 'code-scanning-gate', 'nightly-gate', 'promote-dev', 'publish-dev-images', 'console-route-screenshots'];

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
  // A job that also runs after failed needs still routes by its ref and mode clauses.
  const afterNeeds = /^\$\{\{ !cancelled\(\) && \((.+)\) \}\}$/.exec(condition);
  if (afterNeeds) return canRun(afterNeeds[1], context);
  return condition.split(' || ').some(clause => clause.split(' && ').every(comparison => {
    if (comparison === 'github.ref_protected') return context.github.ref_protected;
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
  const jobs = suiteJobs(ref, inputs);
  const github = { ref, repository: 'MasarX/masarx-platform', ref_protected: true, ...options?.github };
  for (const id of ['promote-dev', 'publish-dev-images', 'console-route-screenshots']) {
    if (canRun(nightly.jobs[id].if, { github, needs })) jobs.push(id);
  }
  return {
    // GitHub also treats concurrency group names as case-insensitive.
    group: expressionValue(tier3.concurrency.group, { needs }).toLowerCase(),
    jobs,
  };
}

test.each([
  ['scheduled main', 'refs/heads/main', { event: 'schedule', pin: '' }, fullSuite],
  ['manual main', 'refs/heads/main', { pin: '' }, fullSuite],
  ['manual MAIN without a pin', 'refs/heads/MAIN', { pin: '' }, []],
  ['pinned MAIN', 'refs/heads/MAIN', {}, branchJobs],
  ['pinned Main', 'refs/heads/Main', {}, branchJobs],
  ['pinned branch', 'refs/heads/diagnostics', {}, branchJobs],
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
  expect(nightly.jobs.tier3.secrets).toBeUndefined();
  expect(Object.keys(nightly.jobs)).toEqual(['classify-ref', 'tier3', 'promote-dev', 'publish-dev-images', 'console-route-screenshots']);
  expect(Object.keys(suite.on)).toEqual(['workflow_call']);
  expect(suite.permissions).toEqual({});
  for (const [id, job] of Object.entries(suite.jobs)) {
    expect(job.secrets).toBeUndefined();
    if (id === 'nightly-gate') {
      expect(job.permissions).toEqual({});
    } else {
      expect(job.permissions.contents).toBe('read');
      if (job !== suite.jobs.codeql) {
        for (const permission of Object.values(job.permissions)) expect(permission).toBe('read');
      }
    }
  }
  expect(suite.jobs['hosted-ci'].uses).toBe('./.github/workflows/public-ci.yml');
  expect(suite.jobs['hosted-ci'].permissions.actions).toBe('read');
  expect(publicCi.on.workflow_call).toBeNull();
  expect(publicCi.jobs['append-only'].steps.find(step => step.id === 'changes').if)
    .toBe("github.event_name == 'pull_request'");
  expect(publicCi.jobs['signed-in-browser'].uses).toBe('./.github/workflows/signed-in-browser.yml');
  expect(Object.values(suite.jobs).map(job => job.uses).filter(Boolean))
    .toEqual(['./.github/workflows/public-ci.yml', './.github/workflows/codeql.yml']);
  expect(rehearsal.on.schedule).toEqual([{ cron: '37 0 * * *' }]);
  expect(rehearsal.jobs.rehearsal.if).toBe(
    "(github.event_name != 'pull_request' || !github.event.pull_request.draft) && "
    + "(github.event_name != 'schedule' || github.ref == 'refs/heads/main')",
  );
  expect(reporter.on.workflow_run.workflows).toEqual([nightly.name, rehearsal.name, performance.name]);
  expect(workflow('renderer-upgrade-rehearsal.yml').on.workflow_call).toBeNull();
  expect(suite.jobs['extended-tests']['timeout-minutes']).toBe(46);
  expect(suite.jobs['extended-tests'].name).toBe('Extended local browser and Edge tests (${{ matrix.shard }})');
  expect(suite.jobs['extended-tests'].strategy).toEqual({
    'fail-fast': false,
    matrix: { shard: ['console', 'portal-fieldops-v2'] },
  });
  expect(suite.jobs['extended-tests'].steps.at(-2)).toMatchObject({
    env: {
      NIGHTLY_DISPATCH_SHA: '${{ inputs.expected_sha }}',
      NIGHTLY_WORKSPACE_CACHED: '1',
    },
    run: 'bash scripts/ci/nightly-full.sh --hosted-extended=${{ matrix.shard }}',
  });
  const mergeGate = publicCi.jobs['ci-gate'];
  expect(mergeGate.name).toBe("${{ github.event_name == 'workflow_dispatch' && inputs.suites == 'pgtap' && 'pgTAP dispatch gate' || 'ci-gate' }}");
  for (const job of [...Object.keys(nightly.jobs), ...Object.keys(suite.jobs)]) expect(mergeGate.needs).not.toContain(job);
  expect(Object.keys(suite.jobs)).not.toContain('ci-gate');
  expect(Object.values(suite.jobs).map(job => job.name)).not.toContain('ci-gate');
});

test('always uploads only redacted extended suite diagnostics with policy retention', () => {
  const upload = suite.jobs['extended-tests'].steps.at(-1);
  expect(upload).toMatchObject({
    if: '${{ always() }}',
    uses: expect.stringMatching(/^actions\/upload-artifact@[a-f0-9]{40}$/),
    'continue-on-error': true,
    with: {
      name: 'nightly-extended-diagnostics-${{ matrix.shard }}-${{ github.run_id }}-${{ github.run_attempt }}',
      path: 'ci-reports/nightly-extended/summary.txt\nci-reports/nightly-extended/outcomes.jsonl\n',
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

test('captures the Design rotation screenshots only in the nightly run and uploads only the admitted set', () => {
  const job = nightly.jobs['console-route-screenshots'];
  expect(job.if).toBe("${{ !cancelled() && (needs.classify-ref.outputs.mode == 'main' || needs.classify-ref.outputs.mode == 'branch') }}");
  // Runs after Tier 3 frees its runners, whatever its result.
  expect(job.needs).toEqual(['classify-ref', 'tier3']);
  expect(job.permissions).toEqual({ contents: 'read' });
  expect(job.secrets).toBeUndefined();
  expect(suite.jobs['console-route-screenshots']).toBeUndefined();
  expect(suite.jobs['nightly-gate'].needs).not.toContain('console-route-screenshots');
  // Plain CI dispatches, pull requests and merge runs never enter the capture.
  expect(JSON.stringify(publicCi)).not.toContain('SWEEP_CONSOLE_ROTATION');
  expect(JSON.stringify(publicCi)).not.toContain('console-route-screenshots');
  const [capture, admit, upload] = job.steps.slice(-4);
  expect(capture.env).toEqual({ SWEEP_CONSOLE_JOURNEYS: '1', SWEEP_CONSOLE_ROTATION: '1', FORCE_COLOR: '0' });
  expect(capture.if).toBeUndefined();
  expect(capture.shell).toBe('bash');
  expect(capture.run).toContain('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"');
  expect(capture.run).toContain('for locale in en ar');
  expect(capture.run).toContain('--output="$RUNNER_TEMP/console-rotation-results/$locale"');
  expect(admit.if).toBeUndefined();
  expect(admit.env).toEqual({ EXPECTED_SHA: '${{ github.sha }}' });
  expect(admit.run).toContain('node scripts/ci-hosted/console-rotation-captures.cjs');
  expect(admit.run).toContain('"$RUNNER_TEMP/console-rotation-results" "$RUNNER_TEMP/console-rotation-upload"');
  expect(upload.if).toBeUndefined();
  expect(upload.with.name).toBe('console-route-screenshots-${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}');
  expect(upload.with.path.trim().split('\n')).toEqual([
    '${{ runner.temp }}/console-rotation-upload/*.png',
    '${{ runner.temp }}/console-rotation-upload/*.json',
  ]);
  expect(upload.with['if-no-files-found']).toBe('error');
  const retention = artifactRetention.rules.find(({ pattern }) => new RegExp(pattern).test(upload.with.name));
  expect(upload.with['retention-days']).toBeGreaterThan(3);
  expect(upload.with['retention-days'] * 24).toBeLessThanOrEqual(retention.max_age_hours);
});

test('keeps a failed screenshot capture from skipping DEV promotion or image publication', () => {
  // A job inside tier3 fails tier3 and skips every job that needs it, so the capture stays a sibling.
  const job = nightly.jobs['console-route-screenshots'];
  expect(job.uses).toBeUndefined();
  expect(JSON.stringify(suite)).not.toContain('SWEEP_CONSOLE_ROTATION');
  const promotionJobs = ['promote-dev', 'publish-dev-images'];
  const ancestors = id => [].concat(nightly.jobs[id].needs ?? []).flatMap(need => [need, ...ancestors(need)]);
  for (const id of promotionJobs) {
    expect(ancestors(id)).not.toContain('console-route-screenshots');
    expect(nightly.jobs[id].if).not.toContain('console-route-screenshots');
    expect(JSON.stringify(nightly.jobs[id].with ?? {})).not.toContain('console-route-screenshots');
    // Promotion still waits for Tier 3 alone.
    expect(nightly.jobs[id].needs).toEqual(['classify-ref', 'tier3']);
  }
  expect(job.needs.filter(need => promotionJobs.includes(need))).toEqual([]);
});

test('requires the hosted suite, extended tests and exact-commit CodeQL before DEV promotion', () => {
  expect(suite.jobs.codeql.permissions).toEqual({ actions: 'write', contents: 'read', 'security-events': 'write' });
  const gate = suite.jobs['code-scanning-gate'];
  expect(gate.needs).toEqual(['codeql']);
  expect(gate.needs).not.toContain('extended-tests');
  expect(gate.permissions).toEqual({ contents: 'read', 'security-events': 'read' });
  expect(gate.steps[0].with).toEqual({ ref: '${{ github.sha }}', 'persist-credentials': false });
  expect(gate.steps.at(-1)).toMatchObject({
    env: { GH_TOKEN: '${{ github.token }}', EXPECTED_SHA: '${{ inputs.expected_sha }}' },
    run: 'node scripts/deploy/check-code-scanning-gate.cjs',
  });
  expect(suite.jobs['nightly-gate']).toMatchObject({
    needs: ['hosted-ci', 'extended-tests', 'code-scanning-gate'],
    if: "github.ref == 'refs/heads/main' && inputs.mode == 'main'",
    'runs-on': 'ubuntu-24.04',
    'timeout-minutes': 3,
    permissions: {},
  });
  expect(publicCi.jobs['database-pgtap'].strategy.matrix.shard).toEqual([1, 2, 3, 4, 5, 6]);
  expect(publicCi.jobs['ci-gate'].needs).toContain('database-pgtap');
});

test.each([{ ref_protected: false }, { repository: 'fork/masarx-platform' }])(
  'image publication refuses untrusted main contexts %j', github => {
    expect(evaluateNightly('refs/heads/main', { github }).jobs).not.toContain('publish-dev-images');
  },
);

test('only the main DEV calls inherit secrets after Tier 3 succeeds', () => {
  expect(nightly.jobs['publish-dev-images']).toEqual({
    needs: ['classify-ref', 'tier3'],
    if: "github.ref == 'refs/heads/main' && needs.classify-ref.outputs.mode == 'main' && github.repository == 'MasarX/masarx-platform' && github.ref_protected",
    permissions: { actions: 'read', checks: 'read', contents: 'read', packages: 'write',
      'id-token': 'write', attestations: 'write' },
    uses: './.github/workflows/dev-container-images.yml',
    secrets: 'inherit',
  });
  expect(suite.jobs['promote-dev']).toBeUndefined();
  expect(nightly.jobs['promote-dev']).toEqual({
    needs: ['classify-ref', 'tier3'],
    if: "github.ref == 'refs/heads/main' && needs.classify-ref.outputs.mode == 'main'",
    permissions: { actions: 'read', checks: 'read', contents: 'read' },
    uses: './.github/workflows/deploy.yml',
    secrets: 'inherit',
    with: { environment: 'dev', mode: 'deploy', expected_sha: '${{ github.sha }}' },
  });
  expect(workflow('deploy.yml').jobs.database.if).toContain(
    "github.workflow_ref == format('{0}/.github/workflows/nightly.yml@refs/heads/main', github.repository)",
  );
});

test('partitions all hosted-extended suites 1-to-1 across the 2 matrix shards with zero overlap', () => {
  const shards = suite.jobs['extended-tests'].strategy.matrix.shard;
  expect(shards).toEqual(['console', 'portal-fieldops-v2']);
  const fullScript = readFileSync(resolve(root, 'scripts/ci/nightly-full.sh'), 'utf8');
  const suitesScript = readFileSync(resolve(root, 'scripts/ci/nightly-suites.sh'), 'utf8');
  for (const shard of shards) {
    expect(fullScript).toContain(shard);
    expect(suitesScript).toContain(`shard_includes ${shard}`);
  }
  expect(suitesScript).toContain('E2E_PROJECTS=console');
  expect(suitesScript).toContain('--project=console');
  expect(suitesScript).toContain('E2E_PROJECTS=portal,a11y,shared');
  expect(suitesScript).toContain('--project=portal --project=a11y --project=shared');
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

test.each(['', 'tier3 / '])('records scheduled %scode-scanning-gate failures in the QA Bug', prefix => {
  const result = reportScheduledFailure('.github/workflows/nightly.yml', { jobs: [
    { name: prefix + 'code-scanning-gate', conclusion: 'failure' },
    { name: 'promote-dev / database', conclusion: 'skipped' },
  ] }, []);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Owner: MasarX QA');
  expect(result.stdout).toContain('`' + prefix + 'code-scanning-gate` (failure)');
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
