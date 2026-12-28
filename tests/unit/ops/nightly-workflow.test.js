const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve } = require('node:path');
const { parse } = require('yaml');

const root = resolve(__dirname, '../../..');
const workflow = file => parse(readFileSync(resolve(root, '.github/workflows', file), 'utf8'));
const main = workflow('main.yml');
const scheduled = workflow('scheduled-security-health.yml');
const { jobs } = main;
const artifactRetention = require('../../../config/ci/actions-artifact-retention-policy.json');

const sha = 'a'.repeat(40);
const suiteOptions = { suites: 'all', regenerate_visual_baselines: false, reuse_database_replay: false };

// Run the real admission step, with the shell option that would hide case differences.
function admit({ jobs: { admit: job } }, { event, ref, refType = 'branch', schedule = '', head = sha, inputs = {} }) {
  const dir = mkdtempSync(resolve(tmpdir(), 'admit-lane-'));
  const [output, summary] = ['output', 'summary'].map(name => resolve(dir, name));
  const [step] = job.steps;
  // GitHub renders an absent input as an empty string.
  const context = { ...(event === 'workflow_dispatch' ? inputs : {}) };
  const render = text => text.replace(/\$\{\{ (inputs\.(\w+)|github\.event\.schedule) \}\}/g,
    (_match, path, name) => String((name ? context[name] : schedule) ?? ''));
  try {
    writeFileSync(output, '');
    const result = spawnSync('bash', ['--noprofile', '--norc', '-O', 'nocasematch', '-eo', 'pipefail', '-c', step.run], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, GITHUB_EVENT_NAME: event,
        GITHUB_REF: ref, GITHUB_REF_TYPE: refType, GITHUB_SHA: head,
        ...Object.fromEntries(Object.entries(step.env).map(([name, value]) => [name, render(value)])),
      },
    });
    expect(result.error).toBeUndefined();
    const lane = /^lane=(.*)$/m.exec(readFileSync(output, 'utf8'))?.[1];
    expect(result.status).toBe(lane ? 0 : 1);
    return lane ?? result.stderr.trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const dispatch = (operation, ref = 'refs/heads/main', extra = {}) => ({
  event: 'workflow_dispatch', ref, inputs: { ...suiteOptions, operation, ...extra },
});
const topic = 'refs/heads/diagnostics';
const releaseTag = 'refs/tags/v1.2.3';
const tag = { refType: 'tag' };

test.each([
  ['a main push', { event: 'push', ref: 'refs/heads/main' }, 'train'],
  ['a release candidate tag', { event: 'push', ref: 'refs/tags/v1.2.3-rc.4', ...tag }, 'staging'],
  ['a version tag', { event: 'push', ref: releaseTag, ...tag }, 'snapshot'],
  ['the six-hourly schedule', { event: 'schedule', ref: 'refs/heads/main', schedule: '17 */6 * * *' }, 'nightly'],
  ['the Android schedule', { event: 'schedule', ref: 'refs/heads/main', schedule: '41 3 * * 1,4' }, 'fieldops-android'],
  ['a manual deploy', dispatch('deploy'), 'train'],
  ['a manual deploy pinned to its commit', dispatch('deploy', undefined, { expected_sha: sha }), 'train'],
  ['CI on a topic branch', dispatch('hosted-ci', topic, { suites: 'pgtap' }), 'hosted-ci'],
  ['pinned extended tests on a topic branch', dispatch('extended-tests', topic, { expected_sha: sha }), 'extended-tests'],
  ['pinned extended tests on a branch that differs from main by case', dispatch('extended-tests', 'refs/heads/MAIN', { expected_sha: sha }),
    'extended-tests'],
  ['a DEV dry run', dispatch('dev-dry-run'), 'dev-dry-run'],
  ['a production preflight', { ...dispatch('production-preflight', releaseTag, { expected_sha: sha }), ...tag }, 'production-preflight'],
])('main.yml admits %s to one lane', (_label, run, lane) => {
  expect(admit(main, run)).toBe(lane);
});

test.each([
  ['a branch push', { event: 'push', ref: topic }, 'Only main'],
  ['a push to a case variant of main', { event: 'push', ref: 'refs/heads/Main' }, 'Only main'],
  ['a candidate numbered zero', { event: 'push', ref: 'refs/tags/v1.2.3-rc.0', ...tag }, 'Only main'],
  ['a candidate with a suffix', { event: 'push', ref: 'refs/tags/v1.2.3-rc.1-x', ...tag }, 'Only main'],
  ['a version with a leading zero', { event: 'push', ref: 'refs/tags/v01.2.3', ...tag }, 'Only main'],
  ['an unknown schedule', { event: 'schedule', ref: 'refs/heads/main', schedule: '0 0 * * *' }, 'Unknown schedule'],
  ['a deploy from a branch', dispatch('deploy', topic), 'only on main'],
  ['a deploy from a case variant of main', dispatch('deploy', 'refs/heads/MAIN'), 'only on main'],
  ['a deploy from a version tag', { ...dispatch('deploy', releaseTag), ...tag }, 'only on main'],
  ['a deploy pinned to another commit', dispatch('deploy', undefined, { expected_sha: 'b'.repeat(40) }), 'must equal'],
  ['a pin that differs only by case', dispatch('extended-tests', topic, { expected_sha: sha.toUpperCase() }), 'must equal'],
  ['unpinned extended tests off main', dispatch('extended-tests', topic), 'require expected_sha'],
  ['CI on a tag', { ...dispatch('hosted-ci', releaseTag), ...tag }, 'only on a branch'],
  ['suite options on a deploy', dispatch('deploy', undefined, { suites: 'pgtap' }), 'operation=hosted-ci'],
  ['a production preflight on main', dispatch('production-preflight', undefined, { expected_sha: sha }), 'version tag'],
  ['an unpinned production preflight', { ...dispatch('production-preflight', releaseTag), ...tag }, 'version tag'],
  ['a production preflight on a candidate', { ...dispatch('production-preflight', 'refs/tags/v1.2.3-rc.1', { expected_sha: sha }), ...tag },
    'version tag'],
  ['an unknown operation', dispatch('example'), 'Unknown operation'],
  ['another event', { event: 'pull_request', ref: 'refs/pull/1/merge' }, 'Unexpected event'],
])('main.yml refuses %s', (_label, run, message) => {
  expect(admit(main, run)).toContain(message);
});

const manualDiagnostics = scheduled.on.workflow_dispatch.inputs.operation.options;
test.each([
  ['the daily security schedule', { event: 'schedule', ref: 'refs/heads/main', schedule: '17 4 * * *' }, 'security-health'],
  ['the daily database schedule', { event: 'schedule', ref: 'refs/heads/main', schedule: '41 5 * * *' }, 'dev-database-size'],
  ...manualDiagnostics.map(operation => [`operation ${operation}`, { event: 'workflow_dispatch', ref: 'refs/heads/main', inputs: { operation } },
    operation]),
  ['an isolated proof on a branch', { event: 'workflow_dispatch', ref: topic, inputs: { operation: 'console-v2-auth-stack' } }, 'console-v2-auth-stack'],
])('the scheduled workflow admits %s', (_label, run, lane) => {
  expect(admit(scheduled, run)).toBe(lane);
});

test('the scheduled workflow keeps every shared-environment operation on main', () => {
  const branchOnly = manualDiagnostics.filter(operation =>
    admit(scheduled, { event: 'workflow_dispatch', ref: topic, inputs: { operation } }) === operation);
  expect(branchOnly.sort()).toEqual(['console-v2-auth-stack', 'console-v2-worker', 'fieldops-ios-a11y', 'load-performance', 'renderer-rehearsal']);
  for (const [id, job] of Object.entries(scheduled.jobs)) {
    if (!job.environment || id === 'admit') continue;
    for (const [, lane] of job.if.matchAll(/lane == '([\w-]+)'/g)) expect(branchOnly).not.toContain(lane);
  }
  expect(admit(scheduled, { event: 'schedule', ref: 'refs/heads/main', schedule: '43 2 * * *' })).toContain('Unknown event or schedule');
});

test('schedules only the lanes that are active today', () => {
  expect(main.on.schedule).toEqual([{ cron: '17 */6 * * *' }, { cron: '41 3 * * 1,4' }]);
  // Seven retired schedules stay manual. Their workflows were disabled on 2026-12-18.
  expect(scheduled.on.schedule).toEqual([{ cron: '17 4 * * *' }, { cron: '41 5 * * *' }]);
});

test('every operation has a job and every lane a job names can be admitted', () => {
  for (const { on, jobs: all } of [main, scheduled]) {
    const named = new Set(Object.values(all).flatMap(job => [...String(job.if ?? '').matchAll(/lane == '([\w-]+)'/g)].map(([, lane]) => lane)));
    const { run } = all.admit.steps[0];
    const operations = on.workflow_dispatch.inputs.operation.options.map(name => (name === 'deploy' ? 'train' : name));
    for (const operation of operations) expect([...named]).toContain(operation);
    for (const lane of named) expect(run).toMatch(new RegExp(`(?:^|[ |=(])${lane}(?:[ |);]|$)`, 'm'));
  }
});

const lanes = id => [...jobs[id].if.matchAll(/needs\.admit\.outputs\.lane == '([\w-]+)'/g)].map(([, lane]) => lane);

test('runs the full suite before any promotion and leaves the suites without write access or secrets', () => {
  expect(lanes('ci-gate')).toEqual(['train', 'nightly', 'hosted-ci']);
  expect(lanes('extended-tests')).toEqual(['train', 'nightly', 'extended-tests']);
  const suites = ['extended-tests', 'main-gate', ...jobs['ci-gate'].needs.filter(id => id !== 'admit'), 'ci-gate'];
  for (const id of suites) {
    expect(jobs[id].environment).toBeUndefined();
    for (const permission of Object.values(jobs[id].permissions ?? {})) expect(permission).toBe('read');
    expect(JSON.stringify(jobs[id])).not.toMatch(/\bsecrets\./);
  }
  const ancestors = id => [].concat(jobs[id].needs ?? []).flatMap(need => [need, ...ancestors(need)]);
  for (const id of ['build-bundle', 'database', 'console', 'console-v2', 'portal', 'landing', 'ingress', 'publish-dev-images']) {
    expect(lanes(id)).toEqual(['train']);
    expect(ancestors(id)).toContain('main-gate');
  }
  expect(jobs['extended-tests']['timeout-minutes']).toBe(46);
  expect(jobs['extended-tests'].name).toBe('Extended local browser and Edge tests (${{ matrix.shard }})');
  expect(jobs['extended-tests'].strategy).toEqual({
    'fail-fast': false,
    matrix: { shard: ['console', 'portal-fieldops-v2'] },
  });
  expect(jobs['extended-tests'].steps.at(-2)).toMatchObject({
    env: {
      NIGHTLY_DISPATCH_SHA: '${{ inputs.expected_sha }}',
      NIGHTLY_WORKSPACE_CACHED: '1',
    },
    run: 'bash scripts/ci/nightly-full.sh --hosted-extended=${{ matrix.shard }}',
  });
});

test('one deploy train runs at a time and a waiting push is replaced by a newer one', () => {
  expect(main.concurrency['cancel-in-progress']).toBe(false);
  expect(main.concurrency.queue).toBeUndefined();
  for (const text of ["github.ref == 'refs/heads/main' && 'main-train'", "inputs.operation == 'deploy' && 'main-train'",
    "contains(github.ref, '-rc.') && 'deploy-stg'", "format('main-{0}', github.run_id)"]) expect(main.concurrency.group).toContain(text);
});

test('always uploads only redacted extended suite diagnostics with policy retention', () => {
  const upload = jobs['extended-tests'].steps.at(-1);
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
  const job = jobs['console-route-screenshots'];
  expect(lanes('console-route-screenshots')).toEqual(['nightly', 'extended-tests']);
  // Runs after the suites free their runners, whatever their result.
  expect(job.if).toContain('!cancelled()');
  expect(job.needs).toEqual(['admit', 'main-gate', 'extended-tests']);
  expect(job.permissions).toEqual({ contents: 'read' });
  for (const id of ['main-gate', 'ci-gate']) expect(jobs[id].needs).not.toContain('console-route-screenshots');
  // No suite enters the capture.
  for (const [id, other] of Object.entries(jobs)) {
    if (id !== 'console-route-screenshots') expect(JSON.stringify(other)).not.toContain('SWEEP_CONSOLE_ROTATION');
  }
  const [capture, admission, upload] = job.steps.slice(-4);
  expect(capture.env).toEqual({ SWEEP_CONSOLE_JOURNEYS: '1', SWEEP_CONSOLE_ROTATION: '1', FORCE_COLOR: '0' });
  expect(capture.if).toBeUndefined();
  expect(capture.shell).toBe('bash');
  expect(capture.run).toContain('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"');
  expect(capture.run).toContain('for locale in en ar');
  expect(capture.run).toContain('--output="$RUNNER_TEMP/console-rotation-results/$locale"');
  expect(admission.if).toBeUndefined();
  expect(admission.env).toEqual({ EXPECTED_SHA: '${{ github.sha }}' });
  expect(admission.run).toContain('node scripts/ci-hosted/console-rotation-captures.cjs');
  expect(admission.run).toContain('EXPECTED_SHA');
  expect(admission.run).toContain('"$RUNNER_TEMP/console-rotation-results" "$RUNNER_TEMP/console-rotation-upload"');
  expect(upload.if).toBeUndefined();
  expect(upload.with.name).toBe('console-route-screenshots-${{ inputs.expected_sha || github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}');
  expect(upload.with.path.trim().split('\n')).toEqual([
    '${{ runner.temp }}/console-rotation-upload/*.png',
    '${{ runner.temp }}/console-rotation-upload/*.json',
  ]);
  expect(upload.with['if-no-files-found']).toBe('error');
  const retention = artifactRetention.rules.find(({ pattern }) => new RegExp(pattern).test(upload.with.name));
  expect(upload.with['retention-days']).toBeGreaterThan(3);
  expect(upload.with['retention-days'] * 24).toBeLessThanOrEqual(retention.max_age_hours);
});

test('nothing depends on the screenshot capture', () => {
  for (const job of Object.values(jobs)) expect([].concat(job.needs ?? [])).not.toContain('console-route-screenshots');
});

test.each([
  ['success', 'success', 0], ['failure', 'success', 1], ['success', 'failure', 1], ['skipped', 'success', 1], ['success', 'cancelled', 1],
])('the main gate reports hosted CI %s and extended tests %s as exit %i', (hosted, extended, status) => {
  const gate = jobs['main-gate'];
  expect(gate).toMatchObject({ needs: ['admit', 'ci-gate', 'extended-tests'], 'timeout-minutes': 3, permissions: {} });
  // A skipped gate would leave no evidence of the failure.
  expect(gate.if).toContain('always()');
  const [step] = gate.steps;
  expect(step.env).toEqual({ HOSTED: '${{ needs.ci-gate.result }}', EXTENDED: '${{ needs.extended-tests.result }}' });
  const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
    encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: '/dev/null', HOSTED: hosted, EXTENDED: extended },
  });
  expect(result.status).toBe(status);
  expect(jobs['database-pgtap'].strategy.matrix.shard).toEqual([1, 2, 3, 4, 5, 6]);
  expect(jobs['ci-gate'].needs).toContain('database-pgtap');
});

test('image publication requires the protected canonical main branch and this attempt of the gate', () => {
  const { 'dev-image-gate': gate, 'publish-dev-images': publish } = jobs;
  for (const text of ["needs.main-gate.result == 'success'", "github.repository == 'MasarX/masarx-platform'",
    "github.ref == 'refs/heads/main'", 'github.ref_protected']) expect(gate.if).toContain(text);
  expect(gate.permissions).toEqual({ actions: 'read', checks: 'read', contents: 'read' });
  expect(publish.if).toContain("needs.dev-image-gate.result == 'success'");
  expect(publish.if).toContain('needs.dev-image-gate.outputs.attempt == github.run_attempt');
  expect(publish.permissions).toEqual({ contents: 'read', packages: 'write', 'id-token': 'write', attestations: 'write' });
});

test('the CodeQL alert gate runs after both analyses in the daily security lane', () => {
  expect(scheduled.jobs['code-scanning-gate']).toMatchObject({
    name: 'code-scanning-gate', needs: ['admit', 'codeql'], if: "needs.admit.outputs.lane == 'security-health'",
    permissions: { contents: 'read', 'security-events': 'read' },
  });
  expect(scheduled.jobs['code-scanning-gate'].steps.at(-1).run).toBe('node scripts/deploy/check-code-scanning-gate.cjs');
});
test('partitions all hosted-extended suites 1-to-1 across the 2 matrix shards with zero overlap', () => {
  const shards = jobs['extended-tests'].strategy.matrix.shard;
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

test.each(['schedule', 'push'])('runs full lint on a %s without needing an event base SHA', event => {
  const lint = jobs.unit;
  const base = lint.steps.find(step => step.name === 'Fetch lint base');
  expect(base.if)
    .toBe("${{ !cancelled() && matrix.shard == 1 && steps.checkout.outcome == 'success' && github.event_name == 'workflow_dispatch' }}");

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
    env: { ...process.env, GITHUB_EVENT_NAME: event, LOCAL_GATE_BASE_SHA: '' },
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout.trim().split('\n')).toEqual(['changed=true', 'run edge:sync-shared']);
});

test('checks managed grants across active migrations when the schedule has no diff base', () => {
  const lint = jobs.unit.steps.find(step => step.name === 'Run lint');
  expect(lint.env.MANAGED_GRANTS_LINT_MODE)
    .toBe("${{ github.event_name != 'workflow_dispatch' && 'full' || 'changed' }}");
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
