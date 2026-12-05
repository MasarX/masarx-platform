const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const os = require('node:os');
const { runInNewContext } = require('node:vm');
const yaml = require('yaml');
const {
  countHostedJobs, matrixAxisWidth, workflowEvents,
} = require('../../../scripts/ci-hosted/hosted-workflow-budget.cjs');
const { PGTAP_SHARD_COUNT } = require('../../../scripts/ci-hosted/database-result.cjs');

const body = fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows/public-ci.yml'), 'utf8');
const workflow = yaml.parse(body);
const workflowDir = path.resolve(__dirname, '../../../.github/workflows');
const readWorkflow = file => yaml.parse(fs.readFileSync(path.join(workflowDir, file), 'utf8'));
const readyTypes = ['opened', 'synchronize', 'reopened', 'ready_for_review'];
const fullJobs = [
  'database-build', 'database-pgtap', 'build-console', 'build-portal-landing', 'e2e',
  'signed-in-browser', 'fieldops-android-detox',
];
const fullEvent = "${{ github.event_name != 'pull_request' }}";

describe('public CI workflow contract', () => {
  test('validates pull requests and merge groups with read-only permissions', () => {
    expect(workflow.name).toBe('ci');
    expect(workflow.on.pull_request.types).toEqual(readyTypes);
    expect(workflow.on.merge_group.types).toContain('checks_requested');
    expect(workflow.on.push).toBeUndefined();
    expect(Object.hasOwn(workflow.on, 'workflow_call')).toBe(true);
    expect(workflow.on.workflow_dispatch).toBeDefined();
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.concurrency['cancel-in-progress']).toBe("${{ github.event_name == 'pull_request' }}");
  });

  test('reports the unqualified base branch for merge-group payloads', () => {
    const expression = workflow.env.CI_BASE_BRANCH.slice(3, -2);
    for (const branch of ['dev', 'main', 'release/trunk']) {
      for (const baseRef of [`refs/heads/${branch}`, branch]) {
        const github = {
          event_name: 'merge_group',
          event: {
            pull_request: { base: {} },
            repository: { default_branch: branch },
            merge_group: { base_ref: baseRef },
          },
          ref_name: `gh-readonly-queue/${branch}/synthetic`,
        };
        expect(runInNewContext(expression, {
          github,
          format: (template, value) => template.replace('{0}', value),
          startsWith: (value, prefix) => value.startsWith(prefix),
        }, { timeout: 1000 })).toBe(branch);
      }
    }
  });

  test('keeps trusted test execution, non-cancelling shards and helper selfchecks', () => {
    expect(workflow.jobs.unit.strategy['fail-fast']).toBe(false);
    for (const lane of ['unit', 'ui']) {
      expect(workflow.jobs[lane].steps.some(step => step.run === `node scripts/ci-hosted/base-guard.cjs jest.cjs ${lane}`)).toBe(true);
    }
    const unit = workflow.jobs.unit.steps;
    const installDeno = unit.find(step => step.name === 'Install pinned Deno');
    const runUnit = unit.find(step => step.name === 'Run subject');
    expect(installDeno.uses).toBe('./.github/actions/pinned-deno');
    expect(installDeno.with).toBeUndefined();
    expect(installDeno.if).toBe(runUnit.if);
    expect(unit.indexOf(installDeno)).toBeLessThan(unit.indexOf(runUnit));
    const appendOnly = workflow.jobs['append-only'].steps;
    const installPolicy = appendOnly.find(step => step.name === 'Check candidate install policy with base code');
    expect(installPolicy.run).toBe('node scripts/ci-hosted/base-guard.cjs install-policy.cjs');
    expect(installPolicy.if).toBe("github.event_name == 'pull_request' || github.event_name == 'merge_group'");
    const checks = appendOnly.find(step => step.name === 'Check proposed helper behavior');
    expect(checks.run).toContain('node scripts/ci-hosted/selfcheck.cjs');
    expect(checks.run).toContain('node scripts/ci-hosted/shard-selfcheck.cjs');
    expect(checks.run).toContain('node scripts/ci-hosted/database-selfcheck.cjs');
  });

  test('restores the exact pinned Deno archive before verifying it and saves only opted-in, verified misses on main', () => {
    const use = workflow.jobs.unit.steps.find(step => step.name === 'Install pinned Deno').uses;
    expect(use).toBe('./.github/actions/pinned-deno');
    const action = yaml.parse(fs.readFileSync(path.resolve(__dirname, '../../..', use, 'action.yml'), 'utf8'));
    const [pin, verified] = action.runs.steps;
    expect(pin.run).toContain('bash scripts/edge/install-pinned-deno.sh --print-sha256');
    expect(verified.uses).toBe('./.github/actions/ci-verified-cache');
    expect(verified.with).toEqual({
      path: '${{ runner.temp }}/deno.zip',
      key: 'deno-${{ runner.os }}-${{ runner.arch }}-${{ steps.pin.outputs.sha256 }}',
      run: 'bash scripts/edge/install-pinned-deno.sh',
      warm: '${{ inputs.save }}',
    });
    expect(action.inputs.save.default).toBe('false');

    const helper = yaml.parse(fs.readFileSync(path.resolve(__dirname, '../../..', verified.uses, 'action.yml'), 'utf8'));
    const [policy, restore, verify, save] = helper.runs.steps;
    expect(policy.env.WARM).toBe("${{ inputs.warm == 'true' && github.ref == 'refs/heads/main' && github.event.repository.fork == false && (github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') }}");
    expect(restore.uses).toBe('actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
    expect(restore.with).toEqual({
      path: '${{ inputs.path }}',
      key: '${{ inputs.key }}',
      'lookup-only': "${{ inputs.lookup-only == 'true' && steps.policy.outputs.warm == 'true' }}",
    });
    expect(verify.env.VERIFIED_CACHE_COMMAND).toBe('${{ inputs.run }}');
    expect(verify.run).toBe('bash -euo pipefail -c "$VERIFIED_CACHE_COMMAND"');
    expect(verify.if).toBeUndefined();
    expect(save.uses).toBe(restore.uses.replace('/restore@', '/save@'));
    expect(save.with).toEqual({
      path: restore.with.path,
      key: '${{ steps.archive.outputs.cache-primary-key }}',
    });
    expect(save.if).toBe("steps.policy.outputs.warm == 'true' && steps.archive.outputs.cache-hit != 'true' && steps.archive.outputs.cache-primary-key != ''");
  });

  test.each([
    ['verified hit', 'fixture Deno', 'invalid download', 0, ['OK', 'unpacked']],
    ['cache miss', null, 'fixture Deno', 0, ['downloaded', 'OK', 'unpacked']],
    ['corrupt hit', 'invalid cache', 'fixture Deno', 0, ['FAILED', 'downloaded', 'OK', 'unpacked']],
    ['corrupt download', null, 'invalid download', 1, ['downloaded', 'FAILED']],
  ])('verifies the Deno archive before unpacking on a %s', (_name, cached, download, status, events) => {
    const installer = path.resolve(__dirname, '../../../scripts/edge/install-pinned-deno.sh');
    const digest = createHash('sha256').update('fixture Deno').digest('hex');
    const script = fs.readFileSync(installer, 'utf8').replace(/^sha256=[a-f0-9]{64}$/m, 'sha256=' + digest);
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-deno-'));
    try {
      if (cached !== null) fs.writeFileSync(path.join(fixture, 'deno.zip'), cached);
      const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
      const result = spawnSync(bash, ['--noprofile', '--norc', '-s'], {
        cwd: fixture,
        input: String.raw`
curl() {
  printf 'downloaded\n'
  while (( $# > 1 )); do shift; done
  printf '%s' "$DOWNLOAD" > "$1"
}
unzip() { printf 'unpacked\n'; }
` + script,
        env: { ...process.env, BASH_ENV: '', LC_ALL: 'C', RUNNER_TEMP: '.', GITHUB_PATH: 'github-path', DOWNLOAD: download },
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(status);
      expect(result.stdout.match(/downloaded|unpacked|OK|FAILED/g)).toEqual(events);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('keeps two unit shards, one UI job and grouped app checks', () => {
    const { jobs } = workflow;
    const shard = '${{ matrix.shard }}/${{ strategy.job-total }}';
    expect(jobs.unit.strategy.matrix.shard).toEqual([1, 2]);
    expect(jobs.unit.env.JEST_SHARD).toBe(shard);
    expect(jobs.ui.strategy).toBeUndefined();
    expect(jobs.ui.env?.JEST_SHARD).toBeUndefined();
    expect(jobs.ui.steps.at(-1).run).toContain('for subject in apps/console apps/portal apps/fieldops; do');
    expect(jobs.ui.steps.at(-1).run).toContain('node scripts/ci-hosted/tasks.cjs typecheck "$subject" || result=$?');
    const consoleSteps = jobs['build-console'].steps;
    const legacyBuildIndex = consoleSteps.findIndex(step => step.name === 'Build present console');
    const liveBuildIndex = consoleSteps.findIndex(step => step.name === 'Build Console V2 in live mode');
    const budgetIndex = consoleSteps.findIndex(step => step.name === 'Check live Console V2 bundle size');
    expect(consoleSteps[legacyBuildIndex]?.run).toBe('node scripts/ci-hosted/tasks.cjs build apps/console');
    expect(consoleSteps[liveBuildIndex]?.run).toBe(
      `export VITE_SUPABASE_ANON_KEY="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"\n`
      + 'npm run build --workspace @masarx/console-v2\n',
    );
    expect(consoleSteps[budgetIndex]?.run).toBe('npm run check:bundle-size --workspace @masarx/console-v2');
    expect(liveBuildIndex).toBeGreaterThan(legacyBuildIndex);
    expect(budgetIndex).toBeGreaterThan(liveBuildIndex);
    const [portalBuild, landingInstall, landingBuild] = jobs['build-portal-landing'].steps.slice(-3);
    expect(portalBuild.run).toBe('node scripts/ci-hosted/tasks.cjs build apps/portal');
    expect(landingInstall).toMatchObject({
      id: 'landing_install',
      if: "${{ !cancelled() && steps.subject.outputs.landing == 'true' && steps.setup_node.outcome == 'success' }}",
      run: 'npm run ci:install:landing',
    });
    expect(landingBuild).toMatchObject({
      if: "${{ !cancelled() && steps.landing_install.outcome == 'success' }}",
      run: 'node scripts/ci-hosted/tasks.cjs build landing',
    });
    expect(workflow.env.JEST_RETRY_TIMES).toBe('0');
    const landing = fs.readFileSync(path.resolve(__dirname, '../../../scripts/ci-hosted/playwright.landing.config.cjs'), 'utf8');
    expect(landing).toMatch(/^  retries: 0,$/m);
  });

  test('caps PR matrices and leaves full-suite matrices uncapped', () => {
    const workflows = new Map(fs.readdirSync(workflowDir).filter(file => /\.ya?ml$/.test(file))
      .map(file => [file, readWorkflow(file)]));
    const prWorkflows = new Set([...workflows].filter(([, { on }]) => workflowEvents(on).includes('pull_request'))
      .map(([file]) => file));
    for (const file of prWorkflows) {
      for (const [id, { if: condition, uses, strategy }] of Object.entries(workflows.get(file).jobs)) {
        const runsOnPr = condition !== fullEvent;
        if (runsOnPr && uses?.startsWith('./.github/workflows/')) prWorkflows.add(path.basename(uses));
        const limit = strategy?.['max-parallel'];
        if (!runsOnPr || !strategy?.matrix) {
          expect(limit).toBeUndefined();
          continue;
        }
        const fullWidth = matrixAxisWidth(strategy.matrix, `${file}/${id}`);
        expect(limit).toBe(`\${{ github.event_name == 'pull_request' && 1 || ${fullWidth} }}`);
      }
    }
  });

  test('keeps only the PR graph light and runs the full graph on branch dispatch', () => {
    const largestGraphs = Object.fromEntries(['pull_request', 'merge_group', 'schedule', 'workflow_dispatch']
      .map(event => [event, countHostedJobs(workflow.jobs, event, name => readWorkflow(path.basename(name)))]));
    expect(largestGraphs).toEqual({ pull_request: 6, merge_group: 19, schedule: 19, workflow_dispatch: 20 });
    expect(Math.max(...Object.values(largestGraphs))).toBeLessThanOrEqual(20);
    for (const name of fullJobs) expect(workflow.jobs[name].if).toBe(fullEvent);
    expect(workflow.jobs.ui.env.FULL_CI).toBe(fullEvent);
    expect(workflow.jobs.ui.steps.find(step => step.id === 'chromium').if)
      .toBe("${{ !cancelled() && env.UI_REQUESTED == 'true' && steps.install.outcome == 'success' && env.FULL_CI == 'true' }}");
  });

  test('keeps landing specs on the hosted test timeout and logs the active case', () => {
    const configFile = path.resolve(__dirname, '../../../scripts/ci-hosted/playwright.landing.config.cjs');
    const configModule = { exports: {} };
    const env = { PLAYWRIGHT_JSON_OUTPUT_NAME: 'landing.json' };
    runInNewContext(fs.readFileSync(configFile, 'utf8'), {
      module: configModule,
      __dirname: path.dirname(configFile),
      process: { env },
      require: name => name === '@playwright/test' ? { defineConfig: config => config } : require(name),
    });
    const config = configModule.exports;
    expect(config.timeout).toBe(60_000);
    expect(config.globalTimeout).toBe(150_000);
    expect(env.PWTEST_CHILD_PROCESS_TIMEOUT).toBe('15000');
    expect(config.reporter).toEqual([
      ['list', { printFailuresInline: true }],
      ['./playwright.landing-progress.cjs'],
      ['json'],
    ]);

    const timeoutOverrides = fs.readdirSync(config.testDir)
      .filter(file => file.endsWith('.ts'))
      .filter(file => /\btest\.(?:setTimeout|slow)\s*\(/.test(
        fs.readFileSync(path.join(config.testDir, file), 'utf8'),
      ));
    expect(timeoutOverrides).toEqual([]);

    const Reporter = require(path.resolve(path.dirname(configFile), config.reporter[1][0]));
    const reporter = new Reporter();
    const testCase = {
      location: { file: path.resolve('tests/landing-e2e/example.spec.ts'), line: 12, column: 5 },
      titlePath: () => ['', 'landing', 'example.spec.ts', 'public tracking', 'checks keyboard focus'],
    };
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const worker = { parallelIndex: 1 };
      reporter.onTestBegin(testCase, worker);
      reporter.onStepBegin(testCase, worker, { category: 'test.step', title: 'Tab through results' });
      reporter.onStepBegin(testCase, worker, { category: 'pw:api', title: 'keyboard.press' });
      const file = path.join('tests', 'landing-e2e', 'example.spec.ts');
      expect(log.mock.calls).toEqual([
        [`[landing worker 1] START ${file}:12:5 › public tracking › checks keyboard focus`],
        ['[landing worker 1] STEP Tab through results'],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  test('skips draft PR jobs and triggers the full PR selection on ready for review', () => {
    const draftGuards = {
      'codeql.yml': ['analyze'],
      'console-v2-auth-stack.yml': ['stack'],
      'public-ci.yml': ['append-only', 'lint'],
      'renderer-upgrade-rehearsal.yml': ['rehearsal'],
      'verify-console-v2-worker.yml': ['console-v2-worker'],
      'verify-prebuilt.yml': ['prebuilt'],
    };
    const pullRequestWorkflows = fs.readdirSync(workflowDir)
      .filter(file => /\.ya?ml$/.test(file) && workflowEvents(readWorkflow(file).on).includes('pull_request'));
    expect(pullRequestWorkflows.sort()).toEqual(Object.keys(draftGuards).sort());
    for (const [file, guards] of Object.entries(draftGuards)) {
      const definition = readWorkflow(file);
      expect(definition.on.pull_request.types).toEqual(readyTypes);
      for (const id of guards) expect(definition.jobs[id].if).toContain('!github.event.pull_request.draft');
    }
    expect(workflow.jobs.lint.if).toBe(workflow.jobs['append-only'].if);
    for (const id of ['unit', 'ui']) {
      expect(workflow.jobs[id].needs).toBe('append-only');
      expect(workflow.jobs[id].if).toContain("needs.append-only.result != 'skipped'");
    }
    expect(readWorkflow('codeql.yml').jobs['cache-maintenance'].if)
      .toBe("always() && (github.event_name == 'schedule' || github.event_name == 'push')");
    expect(workflow.jobs['visual-baselines'].if).toBe("github.event_name == 'workflow_dispatch' && inputs.regenerate_visual_baselines");
    expect(workflow.jobs['ci-gate'].steps.find(step => step.id === 'verdict-base').if).toBe(
      "${{ !cancelled() && env.DRAFT_REQUEST != 'true' && (github.event_name == 'pull_request' || github.event_name == 'merge_group') }}",
    );
  });

  test('runs six independent from-zero pgTAP shards in the full suite', () => {
    const build = workflow.jobs['database-build'];
    const shards = workflow.jobs['database-pgtap'];
    expect(PGTAP_SHARD_COUNT).toBe(6);
    expect(shards.strategy.matrix.shard).toEqual(Array.from({ length: PGTAP_SHARD_COUNT }, (_, index) => index + 1));
    expect(shards.strategy['fail-fast']).toBe(false);
    expect(shards.env.PGTAP_SHARD).toBe('${{ matrix.shard }}/${{ strategy.job-total }}');
    for (const job of [build, shards]) {
      expect(job.if).toBe(fullEvent);
      expect(job['timeout-minutes']).toBe(20);
      expect(job.steps.find(step => step.id === 'subject').run).toBe('node scripts/ci-hosted/tasks.cjs detect database');
      expect(job.steps.find(step => step.run === 'node scripts/ci-hosted/backend.cjs').if).toBe("steps.subject.outputs.present == 'true'");
    }
  });

  test('requires the hosted k6 stage and its evidence in the full database build', () => {
    const build = workflow.jobs['database-build'];
    expect(build.if).toBe(fullEvent);
    expect(build.env.LOAD_PERFORMANCE_REQUESTED).toBe(fullEvent);
    expect(workflow.jobs['ci-gate'].needs).toContain('database-build');
    const upload = build.steps.find(step => step.name === 'Upload k6 performance evidence');
    expect(build.steps.indexOf(upload)).toBeGreaterThan(build.steps.findIndex(step => step.id === 'qualification'));
    expect(upload).toMatchObject({
      if: "${{ !cancelled() && env.LOAD_PERFORMANCE_REQUESTED == 'true' }}",
      with: { path: 'ci-reports/load-performance.json', 'if-no-files-found': 'error' },
    });
  });

  test('keeps pgTAP summary upload failures separate from shard test failures', () => {
    const steps = workflow.jobs['database-pgtap'].steps;
    const qualification = steps.find(step => step.id === 'qualification');
    const upload = steps.find(step => step.id === 'pgtap-summary-upload');
    const report = steps.find(step => step.name === 'Report pgTAP summary upload failure');
    expect(qualification['continue-on-error']).toBeUndefined();
    expect(upload).toMatchObject({ if: 'always()', 'continue-on-error': true });
    expect(steps.indexOf(upload)).toBeGreaterThan(steps.indexOf(qualification));
    expect(steps.indexOf(report)).toBeGreaterThan(steps.indexOf(upload));
    expect(report.if).toBe("${{ !cancelled() && steps.pgtap-summary-upload.outcome == 'failure' }}");
    expect(report.run).toContain('echo "::warning::$message"');
    expect(report.run).toContain('echo "$message" >> "$GITHUB_STEP_SUMMARY"');
  });

  test('restores warmed dependency caches before pgTAP without moving cold installs out of the backend', () => {
    const steps = workflow.jobs['database-pgtap'].steps;
    const setup = steps.find(step => step.uses?.startsWith('actions/setup-node@'));
    const restore = steps.find(step => step.id === 'install');
    const qualify = steps.find(step => step.id === 'qualification');
    expect(setup.with['node-version-file']).toBe('.nvmrc');
    expect(setup.with['package-manager-cache']).toBe(false);
    expect(restore.uses).toBe('./.github/actions/ci-workspace-dependencies');
    expect(restore.if).toBe(qualify.if);
    expect(restore.with).toEqual({ 'restore-only': 'true' });
    expect(steps.indexOf(setup)).toBeLessThan(steps.indexOf(restore));
    expect(steps.indexOf(restore)).toBeLessThan(steps.indexOf(qualify));
    expect(qualify.env).toEqual({
      NPM_CONFIG_CACHE: '${{ runner.temp }}/npm-cache',
      WORKSPACE_CACHE_HIT: '${{ steps.install.outputs.workspace-cache-hit }}',
    });
    const action = yaml.parse(fs.readFileSync(path.resolve(__dirname,
      '../../../.github/actions/ci-workspace-dependencies/action.yml'), 'utf8'));
    const install = action.runs.steps.find(step => step.name === 'Ensure pinned npm and locked dependencies');
    const save = action.runs.steps.find(step => step.uses?.startsWith('actions/cache/save@'));
    expect(action.inputs['restore-only'].default).toBe('false');
    expect(action.outputs['workspace-cache-hit'].value).toContain('steps.workspace.outputs.cache-hit');
    expect(install.if).toBe("inputs.restore-only != 'true'");
    expect(save.if).toContain("inputs.restore-only != 'true'");
  });

  test('selects light jobs from the pull request base and runs all light checks when selection is unavailable', () => {
    const { jobs } = workflow;
    const changes = jobs['append-only'].steps.find(step => step.id === 'changes');
    expect(changes.if).toBe("github.event_name == 'pull_request'");
    expect(changes.run).toContain("git rev-parse --verify 'HEAD^1^{commit}'");
    expect(changes.run).toContain('git show "$base:scripts/ci-hosted/changes.cjs" > "$RUNNER_TEMP/changes.cjs"');
    expect(changes.run).toContain('node "$RUNNER_TEMP/changes.cjs" "$base"');
    expect(changes.run).toContain('printf \'%s\\n\' "$gates" >> "$GITHUB_OUTPUT"');
    const whitespace = jobs.lint.steps.find(step => step.name === 'Check changed-line whitespace');
    expect(whitespace.if).toBe("github.event_name == 'pull_request'");
    expect(whitespace.run).toBe('git diff --check "$LOCAL_GATE_BASE_SHA" HEAD --');
    expect(whitespace['continue-on-error']).toBeUndefined();
    const format = jobs.lint.steps.find(step => step.name === 'Check changed Console V2 formatting');
    expect(format.if).toBe("github.event_name == 'pull_request'");
    expect(format['continue-on-error']).toBeUndefined();
    expect(jobs.lint.steps.indexOf(format)).toBeGreaterThan(jobs.lint.steps.findIndex(step => step.id === 'install'));
    const affected = { unit: ['unit'], ui: ['ui', 'typecheck'] };
    expect(Object.keys(jobs['append-only'].outputs).sort()).toEqual(['console_v2_vitest', 'typecheck', 'ui', 'unit']);
    for (const [name, gates] of Object.entries(affected)) {
      const outputs = gates.map(gate => `needs.append-only.outputs.${gate} != 'false'`).join(' || ');
      expect(jobs[name].needs).toBe('append-only');
      expect(jobs[name].if).toBe(
        `\${{ !cancelled() && needs.append-only.result != 'skipped' && (needs.append-only.result != 'success' || ${outputs}) }}`,
      );
      for (const gate of gates) expect(jobs['append-only'].outputs[gate]).toBe(`\${{ steps.changes.outputs.${gate} }}`);
    }
  });

  test('skips Console V2 Vitest only on a successful light selection with an explicit false output', () => {
    const { jobs } = workflow;
    const step = jobs.ui.steps.find(candidate => candidate.name === 'Run Console v2 Vitest');
    expect(jobs['append-only'].outputs.console_v2_vitest).toBe('${{ steps.changes.outputs.console_v2_vitest }}');
    expect(step.if).toBe(
      "${{ !cancelled() && env.UI_REQUESTED == 'true' && steps.install.outcome == 'success' "
      + "&& (env.FULL_CI == 'true' || needs.append-only.result != 'success' "
      + "|| needs.append-only.outputs.console_v2_vitest != 'false') }}",
    );
  });

  test('calls both Android Detox jobs with read-only access and retains the signed-build smoke', () => {
    const call = workflow.jobs['fieldops-android-detox'];
    expect(call.if).toBe(fullEvent);
    expect(call.with).toEqual({ run_smoke: true, run_writes: true });
    expect(call.uses).toBe('./.github/workflows/fieldops-android-detox.yml');
    expect(call.permissions).toEqual({ actions: 'read', contents: 'read' });
    const detox = yaml.parse(fs.readFileSync(path.resolve(__dirname, '../../..', call.uses), 'utf8'));
    expect(detox.on).toEqual({
      workflow_call: { inputs: {
        run_smoke: { type: 'boolean', default: true },
        run_writes: { type: 'boolean', default: true },
      } },
      workflow_run: { workflows: ['FieldOps Android CI'], branches: ['main'], types: ['completed'] },
    });
    expect(Object.keys(detox.jobs)).toEqual(['detox', 'fixture-detox']);
    expect(detox.jobs.detox.permissions).toEqual(call.permissions);
    expect(detox.jobs.detox.if).toBe(
      "(github.event_name != 'workflow_run' && inputs.run_smoke) || "
      + "(github.event_name == 'workflow_run' && github.event.workflow_run.conclusion == 'success' && "
      + "github.event.workflow_run.event == 'workflow_dispatch' && "
      + "github.event.workflow_run.head_repository.full_name == github.repository)"
    );
    expect(detox.jobs['fixture-detox'].if).toBe("github.event_name != 'workflow_run' && inputs.run_writes");
    for (const job of Object.values(detox.jobs)) expect(job['continue-on-error']).not.toBe(true);
  });

  test('shares the locked workspace setup and keeps visual prerequisites first', () => {
    const { jobs } = workflow;
    for (const name of ['lint', 'unit', 'ui', 'build-console', 'build-portal-landing', 'e2e', 'visual-baselines']) {
      const setup = jobs[name].steps.find(step => step.uses?.startsWith('actions/setup-node@'));
      const install = jobs[name].steps.find(step => step.id === 'install');
      expect(setup.uses).toMatch(/^actions\/setup-node@[a-f0-9]{40}$/);
      expect(setup.with['package-manager-cache']).toBe(false);
      expect(setup.with['node-version-file']).toBe('.nvmrc');
      expect(install.uses).toBe('./.github/actions/ci-workspace-dependencies');
      const subject = name === 'build-portal-landing' ? 'portal' : 'present';
      expect(install.if).toBe(`steps.subject.outputs.${subject} == 'true'`);
      expect(install.with?.save).toBeUndefined();
    }
    const visual = jobs['visual-baselines'];
    expect(visual.if).toBe("github.event_name == 'workflow_dispatch' && inputs.regenerate_visual_baselines");
    expect(visual.steps.findIndex(step => step.run === 'node scripts/ci-hosted/tasks.cjs visual-preflight'))
      .toBeLessThan(visual.steps.findIndex(step => step.id === 'install'));
  });

  test('shares the exact Chromium cache across browser jobs and keeps the portal speed check', () => {
    const root = path.resolve(__dirname, '../../..');
    const readYaml = file => yaml.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    const setup = './.github/actions/ci-chromium';
    const { jobs } = workflow;
    const portal = jobs['build-portal-landing'];
    const signedIn = readYaml(jobs['signed-in-browser'].uses).jobs.fieldops;
    for (const job of [jobs.ui, jobs['build-console'], portal, jobs.e2e, jobs['visual-baselines'], signedIn]) {
      const browser = job.steps.find(step => step.uses === setup);
      expect(browser?.name).toMatch(/^Install (lockfile-selected Chromium|Chromium for signed-in checks)$/);
      expect(browser.with?.warm).toBeUndefined();
      expect(job['runs-on']).toBe('ubuntu-24.04');
    }
    const portalBrowser = portal.steps.find(step => step.uses === setup);
    const portalBuild = portal.steps.find(step => step.name === 'Build present portal');
    expect(portal['timeout-minutes']).toBe(8);
    expect(portalBrowser.if).toBe("steps.subject.outputs.portal == 'true'");
    expect(portal.steps.indexOf(portalBrowser)).toBeLessThan(portal.steps.indexOf(portalBuild));
    expect(portalBuild.env.CI_PORTAL_SPEED).toBe('1');

    const [version, restore, install, save] = readYaml(setup + '/action.yml').runs.steps;
    expect(version.run).toContain("require('./package-lock.json').packages['node_modules/@playwright/test'].version");
    const browserPath = '${{ runner.temp }}/ms-playwright';
    expect(version.run).toContain(`echo "PLAYWRIGHT_BROWSERS_PATH=${browserPath}" >> "$GITHUB_ENV"`);
    expect(restore.uses).toMatch(/^actions\/cache\/restore@[a-f0-9]{40}$/);
    expect(restore.with).toEqual({
      path: browserPath,
      key: 'playwright-${{ runner.os }}-${{ runner.arch }}-${{ steps.playwright.outputs.version }}-chromium',
      'lookup-only': '${{ inputs.warm }}',
    });
    expect(install.if).toBe("steps.chromium.outputs.cache-hit != 'true'");
    expect(install.run).toBe('node node_modules/@playwright/test/cli.js install chromium');
    expect(save.uses).toBe(restore.uses.replace('/restore@', '/save@'));
    expect(save.if).toBe("inputs.warm == 'true' && steps.chromium.outputs.cache-hit != 'true'");
    expect(save.with).toEqual({
      path: restore.with.path,
      key: '${{ steps.chromium.outputs.cache-primary-key }}',
    });

    const warmer = readYaml('.github/workflows/warm-ci-npm-cache.yml').jobs.warm;
    expect(warmer.if).toBe("github.ref == 'refs/heads/main'");
    const browserWarm = warmer.steps.find(step => step.uses === setup);
    expect(browserWarm).toMatchObject({ uses: setup, with: { warm: 'true' } });
    expect(warmer.steps.indexOf(browserWarm)).toBeLessThan(warmer.steps.findIndex(step =>
      step.uses === './.github/actions/ci-chromium-dependencies'));
  });

  test('requires Chromium before running browser steps and reports installation failures', () => {
    const signedIn = yaml.parse(fs.readFileSync(
      path.resolve(__dirname, '../../..', workflow.jobs['signed-in-browser'].uses), 'utf8',
    ));
    const jobs = { ...workflow.jobs, ...signedIn.jobs };
    const setup = './.github/actions/ci-chromium';
    const gate = "steps.chromium.outcome == 'success'";
    const gatedSteps = {
      ui: {
        'Capture signed-in previews': `\${{ !cancelled() && ${gate} }}`,
        'Run Next.js Console and Portal signed-in journeys': `\${{ !cancelled() && ${gate} }}`,
      },
      'build-console': { 'Build and measure Console V2': gate },
      'build-portal-landing': { 'Build present portal': `steps.subject.outputs.portal == 'true' && ${gate}` },
      e2e: {
        'Run browser tests: synthetic local landing suite': `steps.subject.outputs.present == 'true' && ${gate}`,
        'Run browser tests: Console V2 seed-mode axe suite': `\${{ !cancelled() && steps.console.outputs.present == 'true' && ${gate} }}`,
        'Run browser tests: Console V2 seed-mode E2E': `\${{ !cancelled() && steps.console.outputs.present == 'true' && ${gate} }}`,
      },
      'visual-baselines': { 'Regenerate visual baselines': gate },
      fieldops: {
        'Run the FieldOps driver journey': gate,
        'Run the Portal sender journeys': '${{ !cancelled() && steps.backend.outcome == \'success\' && ' + gate + ' }}',
      },
    };
    expect(Object.entries(jobs).filter(([, job]) => job.steps?.some(step => step.uses === setup))
      .map(([name]) => name).sort()).toEqual(Object.keys(gatedSteps).sort());
    for (const [job, conditions] of Object.entries(gatedSteps)) {
      const { steps } = jobs[job];
      const installIndex = steps.findIndex(step => step.uses === setup);
      expect(steps[installIndex]).toMatchObject({ id: 'chromium', name: 'Install lockfile-selected Chromium' });
      expect(steps[installIndex]['continue-on-error']).toBeUndefined();
      expect(steps[installIndex + 1]).toEqual({
        name: 'Report Chromium install failure',
        if: "${{ failure() && steps.chromium.outcome == 'failure' }}",
        run: "echo '::error::Install lockfile-selected Chromium failed (#1404). Browser steps require a successful install.'\nexit 1\n",
      });
      for (const [name, condition] of Object.entries(conditions)) {
        const index = steps.findIndex(step => step.name === name);
        expect(index).toBeGreaterThan(installIndex + 1);
        expect(steps[index].if).toBe(condition);
      }
    }
  });

  test('sets the ci-gate timeout from its measured p95', () => {
    const { jobs } = require('../../../.github/ci-timings.json');
    expect(workflow.jobs['ci-gate']['timeout-minutes']).toBe(Math.ceil(jobs['ci-gate'].p95_minutes * 1.25));
  });

  test.each([
    'append-only',
    'lint',
    'unit',
    'ui',
    'build-console',
    'build-portal-landing',
    'e2e',
  ])('sets %s job and step limits from the measured completion-delay sample', jobId => {
    const { jobs, completion_delay_allowance: allowance } = require('../../../.github/ci-timings.json');
    const { merge_group, pull_request, step_p95_seconds } = allowance.jobs[jobId];
    const runtimeP95 = Math.max(merge_group?.runtime_p95_seconds ?? 0, pull_request.runtime_p95_seconds);
    const p95 = Math.max(
      jobs[jobId].p95_minutes ?? 0,
      jobs[jobId].completion_delay_sample?.p95_minutes ?? 0,
      (merge_group?.elapsed_p95_seconds ?? 0) / 60,
      pull_request.elapsed_p95_seconds / 60,
      (runtimeP95 + allowance.max_delay_seconds) / 60,
    );
    const job = workflow.jobs[jobId];
    expect(job['timeout-minutes']).toBe(Math.ceil(p95 * 1.25));
    expect(Object.keys(step_p95_seconds).length).toBeGreaterThan(0);
    for (const [name, stepP95] of Object.entries(step_p95_seconds)) {
      const step = job.steps.find(candidate => candidate.name === name);
      expect(step['timeout-minutes']).toBe(Math.ceil(stepP95 * 1.25 / 60));
    }
  });

  test('requires every producer and rejects unexpected skips', () => {
    const result = workflow.jobs['ci-gate'];
    expect(result.name).toBe('ci-gate');
    expect(result.if).toBe('always()');
    expect([...result.needs].sort()).toEqual(Object.keys(workflow.jobs).filter(name => name !== 'ci-gate').sort());
    const command = result.steps[0].run;
    expect(command).toContain('good = set(needs) == expected');
    expect(command).toContain("allowed = {'success'}");
    expect(command).toContain("if name == 'visual-baselines' and os.environ['VISUAL_REQUESTED'] != 'true':");
    expect(command).toContain("'ui': ('ui', 'typecheck')");
    expect(result.steps[0].env.AFFECTED_REQUESTED).toBe("${{ github.event_name == 'pull_request' }}");
    expect(command).toContain("gates = selector.get('outputs', {}) if selector.get('result') == 'success' else {}");
    expect(command).toContain("and all(gates.get(gate) == 'false' for gate in affected_jobs[name])):");
    expect(command).toContain('sys.exit(0 if good else 1)');
    const downloadAction = 'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333';
    const optionalTransfers = {
      'database-pgtap/Upload pgTAP summary': 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
      'ci-gate/Download build report': downloadAction,
      'ci-gate/Download all pgTAP reports': downloadAction,
    };
    for (const [name, job] of Object.entries(workflow.jobs)) {
      expect(job['continue-on-error']).not.toBe(true);
      if (job.uses) continue;
      for (const step of job.steps) {
        if (step['continue-on-error'] === true) {
          expect(step.uses).toBe(optionalTransfers[`${name}/${step.name}`]);
          expect(step.run).toBeUndefined();
        }
      }
    }
    expect(body).toContain('node scripts/ci-hosted/backend.cjs');
  });

  test('enforces the exact producer results required for draft, ready and full runs', () => {
    const gate = workflow.jobs['ci-gate'];
    const producers = Object.fromEntries(gate.needs.map(name => [name, { result: 'success' }]));
    function check({ draft = false, full = false, overrides = {}, missing }, expected) {
      const needs = { ...producers, 'visual-baselines': { result: 'skipped' } };
      if (!full) for (const name of fullJobs) needs[name] = { result: 'skipped' };
      if (draft) for (const name of gate.needs) needs[name] = { result: 'skipped' };
      Object.assign(needs, overrides);
      if (missing) delete needs[missing];
      const result = spawnSync('bash', ['-c', gate.steps[0].run], {
        encoding: 'utf8',
        env: {
          ...process.env,
          NEEDS_JSON: JSON.stringify(needs),
          DRAFT_REQUEST: String(draft),
          DATABASE_REQUESTED: String(full),
          AFFECTED_REQUESTED: String(!full),
          VISUAL_REQUESTED: 'false',
          GITHUB_STEP_SUMMARY: '',
        },
      });
      expect({ status: result.status, error: result.error, stderr: result.stderr })
        .toEqual({ status: expected, error: undefined, stderr: '' });
    }
    check({ draft: true }, 0);
    check({ draft: true, overrides: { lint: { result: 'success' } } }, 1);
    check({}, 0);
    check({ overrides: { 'database-build': { result: 'success' } } }, 1);
    check({ overrides: { unit: { result: 'skipped' } } }, 1);
    check({ overrides: { ui: { result: 'skipped' } } }, 1);
    check({ overrides: {
      unit: { result: 'skipped' },
      'append-only': { result: 'success', outputs: { unit: 'false' } },
    } }, 0);
    check({ full: true }, 0);
    for (const name of fullJobs) {
      check({ full: true, overrides: { [name]: { result: 'skipped' } } }, 1);
    }
    check({ full: true, overrides: { 'database-pgtap': { result: 'cancelled' } } }, 1);
    check({ full: true, overrides: { e2e: { result: 'failure' } } }, 1);
    check({ full: true, missing: 'database-build' }, 1);

    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-one-selector-'));
    const changed = 'tests/unit/affected.test.js';
    const selector = 'scripts/ci-hosted/changes.cjs';
    const git = args => execFileSync('git', args, { cwd: fixture });
    try {
      git(['init', '--quiet']);
      const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet'];
      fs.mkdirSync(path.join(fixture, path.dirname(selector)), { recursive: true });
      fs.copyFileSync(path.resolve(__dirname, '../../..', selector), path.join(fixture, selector));
      git(['add', '--', selector]);
      git([...commit, '-m', 'trusted selector base']);
      fs.mkdirSync(path.join(fixture, path.dirname(changed)), { recursive: true });
      fs.writeFileSync(path.join(fixture, changed),
        "test('fails the affected unit assertion', () => expect(false).toBe(true));\n");
      git(['add', '--', changed]);
      git([...commit, '-m', 'affected unit test']);

      const selection = workflow.jobs['append-only'].steps.find(step => step.id === 'changes');
      const output = path.join(fixture, 'github-output');
      const selected = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', selection.run], {
        cwd: fixture,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', RUNNER_TEMP: fixture, GITHUB_OUTPUT: output },
      });
      expect({ status: selected.status, stderr: selected.stderr }).toEqual({ status: 0, stderr: '' });
      const outputs = Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n')
        .map(line => line.split('=')));
      expect(outputs).toMatchObject({ unit: 'true', ui: 'false', typecheck: 'false' });

      const jest = path.resolve(__dirname, '../../../node_modules/jest/bin/jest.js');
      const failed = spawnSync(process.execPath, [
        jest, '--config', JSON.stringify({ rootDir: fixture, transform: {} }), '--runInBand',
        '--runTestsByPath', changed,
      ], { cwd: fixture, encoding: 'utf8', timeout: 10000 });
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain('fails the affected unit assertion');

      const overrides = {
        'append-only': { result: 'success', outputs },
        ui: { result: 'skipped' },
      };
      check({ overrides: { ...overrides, unit: { result: 'skipped' } } }, 1);
      check({ overrides: { ...overrides, unit: { result: failed.status === 0 ? 'success' : 'failure' } } }, 1);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }, 15000);

  test('reports a trusted selector crash and leaves all light checks enabled', () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-one-selector-crash-'));
    const selector = 'scripts/ci-hosted/changes.cjs';
    const git = args => execFileSync('git', args, { cwd: fixture });
    const output = path.join(fixture, 'github-output');
    const summary = path.join(fixture, 'github-summary');
    try {
      git(['init', '--quiet']);
      const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet'];
      fs.mkdirSync(path.join(fixture, path.dirname(selector)), { recursive: true });
      fs.writeFileSync(path.join(fixture, selector),
        "console.log('unit=false'); throw new Error('synthetic selector crash');\n");
      git(['add', '--', selector]);
      git([...commit, '-m', 'crashing trusted selector']);
      git([...commit, '--allow-empty', '-m', 'candidate']);
      fs.writeFileSync(output, '');
      const selection = workflow.jobs['append-only'].steps.find(step => step.id === 'changes');
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', selection.run], {
        cwd: fixture,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', RUNNER_TEMP: fixture,
          GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('synthetic selector crash');
      expect(fs.readFileSync(output, 'utf8')).toBe('');
      expect(fs.readFileSync(summary, 'utf8')).toContain('Affected selector failed (exit 1); running all light checks.');
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('checks PR whitespace and Console V2 formatting against the checkout merge base', () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-one-format-'));
    const consoleDir = 'apps/console-v2';
    const changed = path.join(consoleDir, 'src', 'fixture with spaces.ts');
    const baseOnly = path.join(consoleDir, 'src', 'base-only.ts');
    const githubEnv = path.join(fixture, 'github-env');
    const git = args => execFileSync('git', args, { cwd: fixture });
    const { steps } = workflow.jobs.lint;
    const run = (name, base) => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', steps.find(step => step.name === name).run], {
      cwd: fixture,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_ENV: githubEnv,
        RUNNER_TEMP: fixture,
        LOCAL_GATE_BASE_SHA: base,
      },
    });
    try {
      const checkout = steps.find(step => step.uses?.startsWith('actions/checkout@'));
      expect(checkout.with.ref).toBe('${{ github.sha }}');
      expect(checkout.with['fetch-depth']).toBe("${{ github.event_name == 'pull_request' && 2 || 1 }}");
      git(['init', '--quiet']);
      const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
      const commit = [...identity, 'commit', '--quiet'];
      git([...commit, '--allow-empty', '-m', 'base']);
      const eventBase = git(['rev-parse', 'HEAD']).toString().trim();
      git(['switch', '--quiet', '-c', 'candidate']);
      fs.mkdirSync(path.join(fixture, path.dirname(changed)), { recursive: true });
      fs.copyFileSync(path.resolve(__dirname, '../../..', consoleDir, '.prettierrc.json'),
        path.join(fixture, consoleDir, '.prettierrc.json'));
      fs.symlinkSync(path.resolve(__dirname, '../../../node_modules'), path.join(fixture, 'node_modules'), 'junction');
      fs.writeFileSync(path.join(fixture, changed), 'export const example = "format";\n');
      git(['add', '--', changed]);
      git([...commit, '-m', 'unformatted Console V2 change']);

      git(['switch', '--quiet', '--detach', eventBase]);
      fs.mkdirSync(path.join(fixture, path.dirname(baseOnly)), { recursive: true });
      fs.writeFileSync(path.join(fixture, baseOnly), 'export const base = "format"; \n');
      git(['add', '--', baseOnly]);
      git([...commit, '-m', 'unformatted change already on base']);
      const mergeBase = git(['rev-parse', 'HEAD']).toString().trim();
      git([...identity, 'merge', '--quiet', '--no-ff', '-m', 'PR merge', 'candidate']);

      const resolved = run('Fetch lint base', eventBase);
      expect({ status: resolved.status, stderr: resolved.stderr }).toEqual({ status: 0, stderr: '' });
      const lintEnv = fs.readFileSync(githubEnv, 'utf8');
      expect(lintEnv).toBe(`LOCAL_GATE_BASE_SHA=${mergeBase}\n`);
      const lintBase = lintEnv.trim().split('=')[1];
      const whitespace = run('Check changed-line whitespace', lintBase);
      expect({ status: whitespace.status, stdout: whitespace.stdout, stderr: whitespace.stderr })
        .toEqual({ status: 0, stdout: '', stderr: '' });

      const result = run('Check changed Console V2 formatting', lintBase);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('fixture with spaces.ts');
      expect(result.stderr).toContain('Code style issues found');
      expect(result.stderr).not.toContain('base-only.ts');

      const shallow = path.join(fixture, 'shallow');
      git(['init', '--quiet', shallow]);
      git(['-C', shallow, 'fetch', '--quiet', '--depth=2', fixture, 'HEAD']);
      git(['-C', shallow, 'checkout', '--quiet', '--detach', 'FETCH_HEAD']);
      const staleBase = spawnSync('git', ['cat-file', '-e', `${eventBase}^{commit}`], { cwd: shallow });
      expect(staleBase.status).not.toBe(0);

      const eventPath = path.join(fixture, 'event.json');
      fs.writeFileSync(eventPath, JSON.stringify({ pull_request: { base: { sha: eventBase } } }));
      const managedGrants = spawnSync(process.execPath,
        [path.resolve(__dirname, '../../../scripts/ops/ci/lint-supabase-managed-grants.js')], {
          cwd: shallow,
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_EVENT_PATH: eventPath,
            LOCAL_GATE_BASE_SHA: lintBase,
            MANAGED_GRANTS_LINT_MODE: 'changed',
          },
        });
      expect({ status: managedGrants.status, stderr: managedGrants.stderr }).toEqual({ status: 0, stderr: '' });
      expect(managedGrants.stdout).toContain('OK: 0 changed migrations');
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('requires full-suite database coverage inside ci-gate after the trusted review verdict', () => {
    const gate = workflow.jobs['ci-gate'];
    const base = gate.steps.find(step => step.id === 'verdict-base');
    const baseCheckout = gate.steps.find(step => step.id === 'verdict-checkout');
    const checkout = gate.steps.find(step => step.id === 'database-checkout');
    const verdict = gate.steps.find(step => step.run === 'node scripts/ci-hosted/review-verdict.cjs');
    expect(gate.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
    expect(gate.env.DATABASE_REQUESTED).toBe(fullEvent);
    expect(gate.env.DRAFT_REQUEST).toBe("${{ github.event_name == 'pull_request' && github.event.pull_request.draft }}");
    expect(checkout.if).toBe("${{ always() && env.DATABASE_REQUESTED == 'true' }}");
    expect(checkout.with).toMatchObject({ ref: '${{ github.sha }}', 'persist-credentials': false });
    expect(checkout.with['sparse-checkout'].split('\n')).toEqual(expect.arrayContaining([
      'supabase/tests/pgtap',
      'tests/integration',
    ]));
    expect(baseCheckout.with).toMatchObject({
      ref: '${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha }}',
      'persist-credentials': false,
    });
    expect(baseCheckout.with.ref).toBe(base.env.VERDICT_BASE);
    expect(gate.steps.indexOf(checkout)).toBeGreaterThan(gate.steps.indexOf(verdict));
    expect(gate.steps.some(step => /^actions\/cache[/@]/.test(step.uses ?? ''))).toBe(false);
    const setupNode = gate.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
    expect(setupNode.with['package-manager-cache']).toBe(false);
    expect(setupNode.with.cache).toBeUndefined();
    const downloads = gate.steps.filter(step => step.uses?.startsWith('actions/download-artifact@'));
    expect(downloads.map(step => step.with.pattern)).toEqual([
      'backend-summary-${{ github.run_id }}-*',
      'pgtap-summary-*-${{ github.run_id }}-*',
    ]);
    const aggregate = gate.steps.at(-1);
    expect(aggregate.if).toBe("${{ always() && steps.database-checkout.outcome == 'success' }}");
    expect(aggregate['continue-on-error']).toBeUndefined();
    expect(aggregate.env).toEqual({
      HOSTED_INTEGRATION_REQUIRED: 'true',
      BUILD_RESULT: '${{ needs.database-build.result }}',
      DATABASE_PRESENT: '${{ needs.database-build.outputs.present }}',
      PGTAP_RESULT: '${{ needs.database-pgtap.result }}',
    });
    expect(aggregate.run).toBe('node scripts/ci-hosted/database-result.cjs');
  });

  test('shares UI setup while keeping typecheck selection independent', () => {
    const ui = workflow.jobs.ui;
    const detect = ui.steps.find(step => step.id === 'typecheck-subject');
    expect(ui.permissions ?? workflow.permissions).toEqual({ contents: 'read' });
    expect(ui.env.UI_REQUESTED)
      .toBe("${{ needs.append-only.result != 'success' || needs.append-only.outputs.ui != 'false' }}");
    expect(detect.if)
      .toBe("${{ !cancelled() && (needs.append-only.result != 'success' || needs.append-only.outputs.typecheck != 'false') }}");
    expect(detect.run).toBe('node scripts/ci-hosted/tasks.cjs detect typecheck');
    expect(ui.steps.find(step => step.id === 'subject').if)
      .toBe("env.UI_REQUESTED == 'true' || steps.typecheck-subject.outputs.present == 'true'");
    expect(ui.steps.at(-1).if)
      .toBe("${{ !cancelled() && steps.install.outcome == 'success' && steps.typecheck-subject.outputs.present == 'true' }}");
    expect(ui.steps.at(-1)['continue-on-error']).toBeUndefined();
  });

  test('uploads screened Landing and Console V2 Playwright output only after a suite fails', () => {
    const { steps, 'timeout-minutes': timeout } = workflow.jobs.e2e;
    const landing = steps.find(step => step.run === 'node scripts/ci-hosted/tasks.cjs landing-e2e');
    const consoleSeed = steps.find(step => step.run === 'node scripts/ci-hosted/tasks.cjs console-seed');
    const screen = steps.find(step => step.name === 'Screen Playwright failure output');
    const upload = steps.find(step => step.name === 'Upload Playwright failure output');
    // Same limit the completion-delay test derives from .github/ci-timings.json (#1483).
    expect(timeout).toBe(12);
    expect(landing.id).toBe('landing_e2e');
    expect(landing['timeout-minutes']).toBe(3);
    expect(consoleSeed.id).toBe('console_seed_e2e');
    expect(screen).toEqual({
      name: 'Screen Playwright failure output',
      id: 'playwright_failure_screen',
      if: "${{ failure() && (steps.landing_e2e.outcome == 'failure' || steps.console_seed_e2e.outcome == 'failure') }}",
      run: 'node scripts/ci-hosted/privacy-check.cjs --stage-artifacts "$RUNNER_TEMP/playwright-failures" ' +
        "'test-results/landing/**/error-context.md' 'test-results/console-seed/**/error-context.md'",
    });
    expect(upload).toEqual({
      name: 'Upload Playwright failure output',
      if: "${{ failure() && steps.playwright_failure_screen.outcome == 'success' }}",
      uses: 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
      with: {
        name: 'playwright-failures-${{ github.run_id }}-${{ github.run_attempt }}',
        path: '${{ runner.temp }}/playwright-failures',
        'if-no-files-found': 'ignore',
        'retention-days': 1,
        'include-hidden-files': false,
      },
    });
    expect(steps.indexOf(screen)).toBeGreaterThan(steps.indexOf(consoleSeed));
    expect(steps.indexOf(upload)).toBeGreaterThan(steps.indexOf(screen));
  });

  test('reviews pull request dependencies at high severity inside the required append-only job', () => {
    const appendOnly = workflow.jobs['append-only'];
    const review = appendOnly.steps.find(step => step.name === 'Review dependency changes');
    const privacy = appendOnly.steps.find(step => step.name === 'Check candidate commits and added content');
    expect(appendOnly.steps.indexOf(privacy)).toBeLessThan(appendOnly.steps.indexOf(review));
    expect(appendOnly.permissions ?? workflow.permissions).toEqual({ contents: 'read' });
    expect(review).toEqual({
      name: 'Review dependency changes',
      if: "github.event_name == 'pull_request' && !cancelled()",
      'timeout-minutes': 1,
      uses: expect.stringMatching(/^actions\/dependency-review-action@[a-f0-9]{40}$/),
      with: { 'fail-on-severity': 'high' },
    });
    expect(workflow.jobs['ci-gate'].needs).toContain('append-only');
  });

  test('scans both required CodeQL categories on pull requests and full events', () => {
    const codeql = readWorkflow('codeql.yml');
    const { analyze } = codeql.jobs;
    expect(codeql.on.pull_request).toEqual({
      branches: ['main'],
      types: ['opened', 'synchronize', 'reopened', 'ready_for_review'],
    });
    expect(codeql.on.merge_group.types).toEqual(['checks_requested']);
    expect(codeql.on.push.branches).toEqual(['main']);
    expect(codeql.on.schedule).toHaveLength(1);
    expect(codeql.concurrency.group).toBe('codeql-${{ github.event_name }}-${{ github.event.pull_request.number || github.ref }}');
    expect(codeql.concurrency['cancel-in-progress']).toBe("${{ github.event_name == 'pull_request' }}");
    expect(codeql.jobs.changes).toBeUndefined();
    expect(analyze.needs).toBeUndefined();
    expect(analyze.if).toBe("${{ !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}");
    expect(analyze.strategy.matrix).toEqual({
      language: ['javascript-typescript', 'actions'],
    });
    expect(analyze.strategy['max-parallel']).toBe("${{ github.event_name == 'pull_request' && 1 || 2 }}");
    expect(analyze.steps.find(step => step.uses?.startsWith('github/codeql-action/analyze@')).with.category)
      .toBe('/language:${{ matrix.language }}');
  });

  test('routes the Console V2 Worker check from build and imported workspace inputs', () => {
    const paths = readWorkflow('verify-console-v2-worker.yml').on.pull_request.paths;
    expect(paths.indexOf('apps/console-v2/**')).toBeLessThan(paths.indexOf('!apps/console-v2/scripts/lint-capabilities.mjs'));
    expect(paths).toEqual(expect.arrayContaining(['packages/api/**', 'packages/auth/**', 'packages/config/**', 'packages/ui/**']));
  });
});
