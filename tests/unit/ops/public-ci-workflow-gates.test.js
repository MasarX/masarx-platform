const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const yaml = require('yaml');
const {
  body, downloadArtifact, fullJobs, fullRunning, readWorkflow, runnerLegReset, shellLines, successfulJobGraph, workflow,
} = require('./public-ci-workflow.fixture');

describe('public CI workflow contract', () => {
  test('hosted policy lint rejects noncompliant uploads before running other checks', () => {
    const lint = workflow.jobs.unit.steps.find(step => step.id === 'lint_run');
    expect(lint.run).toBe('node scripts/ci-hosted/tasks.cjs lint');
    expect(lint['continue-on-error']).toBeUndefined();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-governance-'));
    try {
      const script = 'scripts/ops/ci/actions-artifact-governance-lint.js';
      const policy = 'config/ci/actions-artifact-retention-policy.json';
      for (const file of [script, policy]) {
        fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
        fs.copyFileSync(file, path.join(cwd, file));
      }
      const alias = 'lint:ci:artifact-governance';
      const command = require('../../../package.json').scripts[alias];
      fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { [alias]: command } }));
      fs.mkdirSync(path.join(cwd, '.github/workflows'), { recursive: true });
      fs.writeFileSync(path.join(cwd, '.github/workflows/sample.yml'), [
        'jobs:', '  evidence:', '    runs-on: ubuntu-latest', '    steps:',
        '      - name: Upload evidence', '        uses: actions/upload-artifact@v7',
        '        with:', '          path: report.json', '          retention-days: 8',
        '          include-hidden-files: true',
        '  next:', '    continue-on-error: true', '    runs-on: ubuntu-latest',
        '    steps:', '      - run: echo next',
      ].join('\n'));
      const result = spawnSync(process.execPath, [path.resolve('scripts/ci-hosted/tasks.cjs'), 'lint'], {
        cwd, encoding: 'utf8',
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('retention-days exceeds policy maximum (7 days)');
      expect(result.stderr).toContain('include-hidden-files must be false');
      expect(result.stderr).toContain('missing explicit continue-on-error: true');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('selects light jobs only with the required pull request base helpers', () => {
    const { jobs } = workflow;
    const changes = jobs['append-only'].steps.find(step => step.id === 'changes');
    expect(changes.if).toBe("github.event_name == 'pull_request'");
    expect(changes.run).toContain("git rev-parse --verify 'HEAD^1^{commit}'");
    expect(changes.run).toContain('for file in changes.cjs workspace-tia.cjs');
    expect(changes.run).toContain('git show "$base:scripts/ci-hosted/$file" > "$selector_dir/$file"');
    expect(changes.run).toContain('node "$selector_dir/changes.cjs" "$base"');
    expect(changes.run).toContain('grep -Ex "$gate=(true|false)" <<< "$gates" >> "$GITHUB_OUTPUT"');
    const whitespace = jobs.unit.steps.find(step => step.name === 'Check changed-line whitespace');
    expect(whitespace.if).toBe("${{ !cancelled() && matrix.shard == 1 && steps.lint_base.outcome == 'success' && github.event_name == 'pull_request' }}");
    expect(whitespace.run).toBe('git -c core.whitespace=cr-at-eol diff --check "$LOCAL_GATE_BASE_SHA" HEAD --');
    expect(whitespace['continue-on-error']).toBeUndefined();
    expect(jobs.unit.steps.indexOf(whitespace)).toBeGreaterThan(jobs.unit.steps.findIndex(step => step.id === 'lint_base'));
    const sourceChecks = jobs.unit.steps.find(step => step.name === 'Check changed source lint and formatting');
    expect(sourceChecks.if).toBe("${{ !cancelled() && matrix.shard == 1 && steps.install.outcome == 'success' && steps.lint_base.outcome == 'success' && github.event_name == 'pull_request' }}");
    expect(sourceChecks.run).toBe('node scripts/ci-hosted/tasks.cjs source --base "$LOCAL_GATE_BASE_SHA" --head HEAD');
    expect(sourceChecks['continue-on-error']).toBeUndefined();
    expect(jobs.unit.steps.indexOf(sourceChecks)).toBeGreaterThan(jobs.unit.steps.findIndex(step => step.id === 'install'));
    expect(jobs.unit.steps.indexOf(sourceChecks)).toBeGreaterThan(jobs.unit.steps.findIndex(step => step.id === 'lint_base'));
    expect(jobs['append-only'].outputs).toMatchObject({
      pr_base: '${{ steps.pr-base.outputs.base }}',
      pr_pin_attempt: '${{ steps.pr-base.outputs.attempt }}',
    });
    const prBase = jobs['append-only'].steps.find(step => step.id === 'pr-base');
    expect(prBase).toBeDefined();
    expect(prBase.if).toBe("github.event_name == 'pull_request'");
    expect(jobs['append-only'].steps.indexOf(prBase)).toBeLessThan(jobs['append-only'].steps.indexOf(changes));
    expect(jobs.unit.env.LOCAL_GATE_BASE_SHA).toBeUndefined();
    expect(jobs.unit.steps.find(step => step.id === 'lint_base').env.SELF_GATE_BASE).toBe('${{ steps.self_gate.outputs.base }}');
    expect(Object.keys(jobs['append-only'].outputs).sort()).toEqual(['console_v2_visual', 'console_v2_vitest', 'partition_selection', 'pr_base', 'pr_pin_attempt', 'provenance', 'typecheck', 'ui', 'unit']);
    for (const gate of ['unit', 'ui', 'typecheck', 'console_v2_vitest', 'console_v2_visual']) {
      expect(jobs['append-only'].outputs[gate]).toBe(`\${{ steps.changes.outputs.${gate} }}`);
    }
    expect(jobs.ui.needs).toEqual(['policy-base']);
    expect(jobs.ui.steps.find(step => step.id === 'self_gate').run).toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/self-gate.cjs" --with-tia');
    expect(jobs.unit.steps.find(step => step.id === 'self_gate').run).toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/self-gate.cjs" --with-tia');
  });

  test('rejects a stale merge before publishing a PR pin', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-ci-target-'));
    try {
      const repo = path.join(root, 'repo');
      const checked = path.join(root, 'checked');
      fs.mkdirSync(repo);
      const git = (args, cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      const commit = (filename, source) => {
        const file = path.join(repo, filename);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, source);
        git(['add', '--', filename]);
        git(['commit', '-qm', 'Update ' + filename]);
        return git(['rev-parse', 'HEAD']);
      };
      git(['init', '-q', '-b', 'main']);
      git(['config', 'user.name', 'CI fixture']);
      git(['config', 'user.email', 'fixture@example.invalid']);
      git(['config', 'commit.gpgsign', 'false']);
      git(['config', 'uploadpack.allowFilter', 'true']);
      git(['config', 'uploadpack.allowReachableSHA1InWant', 'true']);
      const base = commit('eslint.config.mjs', 'export default [];\n');
      git(['switch', '-qc', 'pr']);
      const pr = commit('apps/example/index.js', 'debugger;\n');
      git(['switch', '-qc', 'event-merge', base]);
      git(['merge', '--no-ff', '-qm', 'Event merge', pr]);
      const event = git(['rev-parse', 'HEAD']);
      git(['switch', '-q', 'main']);
      git(['worktree', 'add', '--quiet', '--detach', checked, event]);

      const { steps } = workflow.jobs['append-only'];
      const output = path.join(root, 'pin.out');
      const run = (step, env = {}) => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
        cwd: checked,
        encoding: 'utf8',
        env: {
          ...process.env,
          RUNNER_TEMP: root,
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_REPOSITORY: 'repo',
          GITHUB_SERVER_URL: pathToFileURL(root).href,
          GITHUB_WORKFLOW_SHA: event,
          GITHUB_RUN_ATTEMPT: '1',
          GITHUB_OUTPUT: output,
          PR_TARGET: 'main',
          PR_HEAD: pr,
          ...env,
        },
      });
      const checkTree = steps.find(step => step.id === 'pr-workflow-checkout');
      const select = steps.find(step => step.id === 'pr-base');
      expect(select.env.PR_HEAD).toBe('${{ github.event.pull_request.head.sha }}');
      const wrongHead = run(select, { PR_HEAD: base });
      expect(wrongHead.status).toBe(1);
      expect(wrongHead.stderr).toContain('The GitHub merge checkout does not contain the event PR head.');
      expect(fs.existsSync(output)).toBe(false);
      expect(run(checkTree).status).toBe(0);
      expect(run(select).status).toBe(0);
      expect(fs.readFileSync(output, 'utf8')).toBe('base=' + base + '\nattempt=1\n');
      fs.unlinkSync(output);

      const validate = workflow.jobs['ci-gate'].steps.find(step => step.id === 'verdict-base');
      const rerun = pin => run(validate, { GITHUB_RUN_ATTEMPT: '2', PR_PIN_ATTEMPT: '1', VERDICT_BASE: pin });
      const refresh = 'refresh the merge ref and start a new ready-for-review run (DELIVERY.md#refresh-the-pr-merge-ref).';
      expect(rerun(base).status).toBe(0);
      const unavailableTarget = run(validate, {
        GITHUB_RUN_ATTEMPT: '2', PR_PIN_ATTEMPT: '1', VERDICT_BASE: base, PR_TARGET: 'missing-target',
      });
      expect(unavailableTarget.status).toBe(1);
      expect(unavailableTarget.stderr).toContain(
        'Could not verify the target of the re-run. ' +
        'Ask Delivery to ' + refresh,
      );
      commit('apps/example/other.js', 'export const value = 2;\n');
      expect(rerun(base).status).toBe(0);
      let pin = commit('eslint.config.mjs', 'export default [{ rules: { "no-debugger": "error" } }];\n');
      const stale = run(select, { GITHUB_RUN_ATTEMPT: '2' });
      expect(stale.status).toBe(1);
      expect(stale.stderr).toContain('The GitHub merge checkout is behind the current target. Ask Delivery to ' + refresh);
      expect(fs.existsSync(output)).toBe(false);
      expect(git(['rev-parse', 'HEAD'], checked)).toBe(event);

      for (const [filename, source] of Object.entries({
        '.github/workflows/other.yml': 'name: Example\n',
        'config/ci/critical-paths.json': '{}\n',
        'config/docs/ssot-critical-docs.json': '{}\n',
        'scripts/ci-hosted/context-budget-check.cjs': '// Changed context-budget checker\n',
        'scripts/ci-hosted/pr-metadata-check.cjs': '// Changed PR metadata checker\n',
        'scripts/ci-hosted/review-verdict.cjs': '// Changed verdict helper\n',
        'AGENTS.md': '# Changed critical-path documentation\n',
        'CLAUDE.md': ['@', 'AGENTS.md\n'].join(''),
      })) {
        const target = commit(filename, source);
        const unsupported = rerun(pin);
        expect(unsupported.status).toBe(1);
        expect(unsupported.stderr).toContain(
          'The target workflows or PR gate inputs changed. Ask Delivery to ' + refresh,
        );
        pin = target;
      }

      // Delivery verifies the new merge's parents before requesting a ready-for-review run on the same PR head.
      git(['switch', '-qc', 'fresh-event']);
      git(['merge', '--no-ff', '-qm', 'Fresh event merge', pr]);
      const fresh = git(['rev-parse', 'HEAD']);
      expect(git(['rev-parse', 'HEAD^1', 'HEAD^2']).split('\n')).toEqual([pin, pr]);
      git(['checkout', '--quiet', '--detach', fresh], checked);
      const freshRun = { GITHUB_RUN_ATTEMPT: '1', GITHUB_WORKFLOW_SHA: fresh };
      expect(run(checkTree, freshRun).status).toBe(0);
      expect(run(select, freshRun).status).toBe(0);
      expect(fs.readFileSync(output, 'utf8')).toBe('base=' + pin + '\nattempt=1\n');
      expect(run(validate, { ...freshRun, PR_PIN_ATTEMPT: '1', VERDICT_BASE: pin }).status).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('passes the pinned base and original PR identity to the trusted verdict helper', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-verdict-event-'));
    try {
      const original = path.join(root, 'event.json');
      const event = { pull_request: { number: 3, head: { sha: 'a'.repeat(40) }, base: { sha: 'b'.repeat(40) } } };
      fs.writeFileSync(original, JSON.stringify(event));
      const source = workflow.jobs['ci-gate'].steps.find(step => step.id === 'review-verdict').run;
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c',
        'node() { cat "$GITHUB_EVENT_PATH"; }\n' + source], {
        encoding: 'utf8',
        env: { ...process.env, RUNNER_TEMP: root, GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: original, VERDICT_BASE: 'c'.repeat(40) },
      });
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        pull_request: { ...event.pull_request, base: { sha: 'c'.repeat(40) } },
      });
      expect(JSON.parse(fs.readFileSync(original, 'utf8'))).toEqual(event);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('runs full Console V2 Vitest sharded across both Ui Jest shards and skips only when untouched', () => {
    const { jobs } = workflow;
    const step = jobs.ui.steps.find(candidate => candidate.name === 'Run Console v2 Vitest');
    expect(jobs['append-only'].outputs.console_v2_vitest).toBe('${{ steps.changes.outputs.console_v2_vitest }}');
    expect(step.if).toBe(
      "${{ !cancelled() && steps.self_gate.outputs.ui != 'false' && steps.install.outcome == 'success' "
      + "&& (env.FULL_CI == 'true' || steps.self_gate.outputs.console_v2_vitest != 'false') }}",
    );
    const fieldops = jobs.ui.steps.find(candidate => candidate.name === 'Run FieldOps UI tests');
    expect(fieldops.if).toBe("${{ !cancelled() && matrix.shard == 1 && steps.self_gate.outputs.ui != 'false' && steps.install.outcome == 'success' }}");
    expect(fieldops.run).toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/jest.cjs" ui:fieldops');
    for (const runner of [step, fieldops]) expect(runner['continue-on-error']).toBeUndefined();
    expect(step.run).toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/vitest.cjs" ${{ matrix.shard }}/${{ strategy.job-total }}');
  });

  test('calls both Android Detox jobs with read-only access and retains the signed-build smoke', () => {
    const call = workflow.jobs['fieldops-android-detox'];
    expect(call.if).toBe(fullRunning);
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
      "github.event_name != 'pull_request' && ((github.event_name != 'workflow_run' && inputs.run_smoke) || "
      + "(github.event_name == 'workflow_run' && github.event.workflow_run.conclusion == 'success' && "
      + "(github.event.workflow_run.event == 'workflow_dispatch' || github.event.workflow_run.event == 'schedule') && "
      + "github.event.workflow_run.head_branch == 'main' && "
      + "github.event.workflow_run.head_repository.full_name == github.repository))"
    );
    const smoke = detox.jobs.detox.steps;
    const build = smoke.find(step => step.id === 'build');
    const downloads = smoke.filter(step => downloadArtifact.test(step.uses ?? ''));
    expect(downloads.map(step => ({ name: step.name, with: step.with }))).toEqual([{
      name: 'Download signed FieldOps APK pair',
      with: {
        name: '${{ steps.build.outputs.name }}',
        'run-id': '${{ steps.build.outputs.run }}',
        'github-token': '${{ github.token }}',
        path: '${{ env.FIELDOPS_DETOX_APK_DIR }}',
      },
    }]);
    expect(build.env.GH_TOKEN).toBe('${{ github.token }}');
    expect(build.run).toContain(
      'repos/$GITHUB_REPOSITORY/actions/workflows/fieldops-android-ci.yml/runs?branch=main&status=success&per_page=20',
    );
    expect(build.run).toContain('name="fieldops-android-ci-$attempt"');
    const recovery = smoke[smoke.indexOf(downloads[0]) + 1];
    expect(recovery.if).toBe("failure() && steps." + downloads[0].id + ".outcome == 'failure'");
    expect(recovery.run).toContain('dispatch fieldops-android-ci.yml on main');
    expect(detox.jobs['fixture-detox'].if).toBe("github.event_name != 'workflow_run' && inputs.run_writes");
    for (const job of Object.values(detox.jobs)) expect(job['continue-on-error']).not.toBe(true);
  });

  test('shares the locked workspace setup and keeps visual prerequisites first', () => {
    const { jobs } = workflow;
    for (const name of ['unit', 'ui', 'build-console', 'build-portal-landing', 'e2e', 'console-v2-visual', 'visual-baselines']) {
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
    expect(visual.if).toBe("github.event_name == 'workflow_dispatch' && inputs.regenerate_visual_baselines && inputs.suites != 'pgtap' && github.ref == 'refs/heads/main' && github.event.repository.fork == false");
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
    for (const job of [jobs.ui, jobs['build-console'], portal, jobs.e2e, signedIn]) {
      const browser = job.steps.find(step => step.uses === setup);
      expect(browser?.name).toMatch(/^Install (lockfile-selected Chromium|Chromium for signed-in checks)$/);
      expect(browser.with?.warm).toBeUndefined();
      expect(job['runs-on']).toBe('ubuntu-24.04');
    }
    const portalBrowser = portal.steps.find(step => step.uses === setup);
    const portalBuild = portal.steps.find(step => step.name === 'Build present portal');
    expect(portal['timeout-minutes']).toBe(3);
    expect(portalBrowser.if).toBe("steps.subject.outputs.portal == 'true'");
    expect(portal.steps.indexOf(portalBrowser)).toBeLessThan(portal.steps.indexOf(portalBuild));
    expect(portalBuild.env.CI_PORTAL_SPEED).toBe('1');

    const action = readYaml(setup + '/action.yml');
    const [version, restore, install, save] = action.runs.steps;
    expect(version.run).toContain("require('./package-lock.json').packages['node_modules/@playwright/test'].version");
    const browserPath = '${{ runner.temp }}/ms-playwright';
    expect(version.run).toContain('echo "PLAYWRIGHT_BROWSERS_PATH=$RUNNER_TEMP/ms-playwright" >> "$GITHUB_ENV"');
    expect(action.outputs['cache-key'].value).toBe('${{ steps.playwright.outputs.key }}');
    expect(restore.uses).toMatch(/^actions\/cache\/restore@[a-f0-9]{40}$/);
    expect(restore.with).toEqual({
      path: browserPath,
      key: action.outputs['cache-key'].value,
      'lookup-only': '${{ inputs.warm }}',
    });
    expect(install.if).toBe("inputs.keys-only != 'true' && steps.chromium.outputs.cache-hit != 'true'");
    expect(install.run).toBe('node node_modules/@playwright/test/cli.js install chromium');
    expect(save.uses).toBe(restore.uses.replace('/restore@', '/save@'));
    expect(save.if).toBe("inputs.keys-only != 'true' && inputs.warm == 'true' && github.ref == 'refs/heads/main' && github.event.repository.fork == false && steps.chromium.outputs.cache-hit != 'true'");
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

  test('starts the label renderer on the shared backend before Console browser cases', () => {
    const signedIn = readWorkflow(path.basename(workflow.jobs['signed-in-browser'].uses));
    const { steps } = signedIn.jobs.fieldops;
    const backendIndex = steps.findIndex(step => step.id === 'backend');
    const consoleIndex = steps.findIndex(step => step.id === 'console_readiness');
    const labelIndex = steps.findIndex(step => step.id === 'console-label-print');
    expect(shellLines(steps[backendIndex].run)).toContain(
      'node scripts/ci-hosted/disposable-backend.cjs start --download-signer label-designer-assets label-renderer api-caller',
    );
    expect(consoleIndex).toBeGreaterThan(backendIndex);
    expect(labelIndex).toBeGreaterThan(steps.findIndex(step => step.id === 'shipment_build'));
    expect(labelIndex).toBeGreaterThan(backendIndex);
    const journey = steps[labelIndex];
    expect(journey.env.SWEEP_CONSOLE_LABEL_PRINT).toBe('1');
    expect(journey.if).toBe("${{ matrix.shard.name == 'console' && !cancelled() && steps.backend.outcome == 'success' && steps.shipment_build.outcome == 'success' }}");
    const lines = shellLines(journey.run);
    expect(lines.indexOf('node scripts/ci-hosted/console-label-print-fixture.cjs')).toBeGreaterThan(-1);
    expect(lines.indexOf('unset DATABASE_URL DATABASE_URL_DIRECT SUPABASE_SERVICE_ROLE_KEY'))
      .toBeGreaterThan(lines.indexOf('node scripts/ci-hosted/console-label-print-fixture.cjs'));
    expect(lines.findIndex(line => line.includes('node_modules/@playwright/test/cli.js')))
      .toBeGreaterThan(lines.indexOf('unset DATABASE_URL DATABASE_URL_DIRECT SUPABASE_SERVICE_ROLE_KEY'));
    const evidence = steps.find(step => step.name === 'Upload Console label print evidence');
    expect(evidence.if).toBe("${{ !cancelled() && steps.console-label-print.outcome == 'success' }}");
    expect(evidence.with.path.trim().split('\n')).toEqual([
      '${{ runner.temp }}/console-label-print-results/*/ops_admin-console-label-print-*.png',
      '${{ runner.temp }}/console-label-print-results/*/ops_admin-console-label-print-*.json',
    ]);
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
      fieldops: {
        'Run the FieldOps driver journey': `matrix.shard.name == 'fieldops' && ${gate}`,
        'Run the Portal sender journeys': `\${{ matrix.shard.name == 'portal' && !cancelled() && steps.backend.outcome == 'success' && ${gate} }}`,
        'Run Console V2 live-readiness and Label Designer': `\${{ matrix.shard.name == 'console' && !cancelled() && steps.backend.outcome == 'success' && ${gate} }}`,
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

  test('keeps Lint required and reports its outcome separately from Unit Jest', () => {
    const { jobs } = workflow;
    expect(jobs.lint).toBeUndefined();
    expect(jobs.unit.needs).toEqual(['policy-base']);
    expect(jobs.unit.if).toBe(
      "${{ inputs.suites != 'pgtap' && !cancelled() && "
      + "(github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
    );
    expect(jobs.unit.steps.find(step => step.id === 'self_gate').run).toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/self-gate.cjs" --with-tia');
    expect(jobs.unit.steps.find(step => step.id === 'unit_subject').if).toBe("steps.self_gate.outputs.unit != 'false'");
    const unitJest = jobs.unit.steps.find(step => step.id === 'jest_gate');
    expect(unitJest.env.TIA_MODE).toBe('${{ steps.self_gate.outputs.tia_mode }}');
    expect(unitJest.env.TIA_TEST_FILES).toBe('${{ steps.self_gate.outputs.affected_unit_tests }}');
    expect(jobs.unit.outputs.self_gate_unit_1).toBe("${{ matrix.shard == 1 && steps.self_gate.outputs.unit || '' }}");
    expect(jobs.unit.outputs.self_gate_unit_2).toBeUndefined();
    expect(jobs.unit.outputs.self_gate_ui_1).toBe("${{ matrix.shard == 1 && steps.self_gate.outputs.ui || '' }}");
    expect(jobs.unit.outputs.self_gate_ui_2).toBeUndefined();
    expect(jobs.ui.outputs.self_gate_ui_1).toBe("${{ matrix.shard == 1 && steps.self_gate.outputs.ui || '' }}");
    expect(jobs.ui.outputs.self_gate_ui_2).toBe("${{ matrix.shard == 2 && steps.self_gate.outputs.ui || '' }}");
    const gateScript = jobs['ci-gate'].steps[0].run;
    expect(gateScript).toContain("('self_gate_ui_1', expected_ui)");
    expect(gateScript).toContain("for key in ('self_gate_unit_2', 'self_gate_ui_2'):");
    expect(gateScript).toContain("for key in ('self_gate_ui_1', 'self_gate_ui_2'):");
    const appendSteps = jobs['append-only'].steps;
    expect(appendSteps.findIndex(step => step.id === 'pr-metadata-fast'))
      .toBeLessThan(appendSteps.findIndex(step => step.id === 'changes'));
    expect(appendSteps.findIndex(step => step.id === 'whitespace-fast'))
      .toBeLessThan(appendSteps.findIndex(step => step.id === 'changes'));
    expect(jobs.unit.steps.find(step => step.id === 'lint_base').run).toContain('--unshallow origin "$GITHUB_SHA"');
    expect(jobs.unit.steps.find(step => step.id === 'lint_subject').if).toBe('matrix.shard == 1');
    const inventory = jobs.unit.steps.find(step => step.id === 'suite_coverage');
    expect(inventory.run).toBe('node scripts/ci-hosted/suite-coverage.cjs');
    expect(inventory.if)
      .toBe("${{ !cancelled() && matrix.shard == 1 && steps.install.outcome == 'success' && (github.event_name == 'schedule' || steps.lint_base.outcome == 'success') }}");
    const guard = fs.readFileSync(path.resolve(__dirname, '../../../scripts/ci-hosted/suite-coverage.cjs'), 'utf8');
    expect(guard).toContain('partitions[kind] = jestInventory(kind, coveredFiles, logicalShards(kind), listJest)');
    expect(guard).toContain("weightedJestShard(files, shard, lane, base) ?? listJest('--shard=' + shard)");
    expect(guard).toContain("if (lane === 'ui') return checkUiShards(files, assignments).map(fileEvidence)");
    const upload = jobs.unit.steps.find(step => step.name === 'Upload Ui Jest suite inventory');
    expect(upload.if).toBe("${{ !cancelled() && steps.self_gate.outputs.ui != 'false' && steps.suite_coverage.outcome == 'success' }}");
    expect(upload.with).toMatchObject({
      name: 'ui-summary-inventory-${{ github.run_id }}-${{ github.run_attempt }}',
      path: 'ci-reports/ui-inventory.json',
      'if-no-files-found': 'error',
    });
    expect(jobs.unit.steps.indexOf(upload)).toBeGreaterThan(jobs.unit.steps.indexOf(inventory));
    expect(jobs.unit.steps.find(step => step.id === 'lint_run').if)
      .toBe("${{ !cancelled() && matrix.shard == 1 && steps.install.outcome == 'success' && (github.event_name == 'schedule' || steps.lint_base.outcome == 'success') && steps.lint_subject.outputs.present == 'true' }}");
    const summary = jobs.unit.steps.find(step => step.name === 'Report Unit Jest and Lint outcomes');
    expect(summary.env).toMatchObject({
      UNIT: '${{ steps.jest_gate.outcome }}',
      WHITESPACE: '${{ steps.whitespace.outcome }}',
      SOURCE_CHECKS: '${{ steps.source_checks.outcome }}',
      LINT: '${{ steps.lint_run.outcome }}',
    });
    expect(jobs['ci-gate'].needs).toContain('unit');
    expect(jobs['ci-gate'].steps[0].run).not.toContain("'unit': ('unit',)");
  });

  test('sets the ci-gate timeout from its measured rerun p95 under r57 max(3, ceil(p95 * 1.5))', () => {
    const { jobs } = require('../../../.github/ci-timings.json');
    expect(workflow.jobs['ci-gate']['timeout-minutes']).toBe(5);
    expect(workflow.jobs['ci-gate']['timeout-minutes']).toBeLessThanOrEqual(
      Math.max(3, Math.ceil(jobs['ci-gate'].p95_minutes * 1.5)),
    );
  });

  test.each([
    ['append-only'],
    ['unit'],
    ['ui'],
    ['build-console'],
    ['build-portal-landing'],
    ['e2e'],
  ])('sets %s job limit under r57 max(3, ceil(p95 * 1.5)) and keeps step limits bounded', (jobId) => {
    const { jobs, completion_delay_allowance: allowance } = require('../../../.github/ci-timings.json');
    const sample = jobs[jobId];
    const { step_p95_seconds } = allowance.jobs[jobId];
    const job = workflow.jobs[jobId];
    const jobCap = Math.max(3, Math.ceil(sample.p95_minutes * 1.5));
    expect(job['timeout-minutes']).toBeLessThanOrEqual(jobCap);
    const measuredSteps = Object.keys(step_p95_seconds);
    expect(measuredSteps.length).toBeGreaterThan(0);
    for (const name of measuredSteps) {
      const step = job.steps.find(candidate => candidate.name === name);
      const stepSample = sample.steps?.[step.id];
      const cancelled = stepSample?.cancelled_at_limit;
      let censoredFloor = 0;
      if (jobId === 'e2e' && step.id === 'console_a11y') {
        // #2299 / #2299#issuecomment-7638663216 (prior GO #7639421447): the 4m p95 limit stopped the 100-case
        // axe suite at 94/100 at 253s; apply the 25% margin to the recorded right-censored lower bound (253s -> 6m).
        expect(Array.isArray(cancelled) && cancelled.length > 0).toBe(true);
        for (const entry of cancelled) {
          expect(Number.isSafeInteger(entry.run) && entry.run > 0).toBe(true);
          expect(Number.isSafeInteger(entry.job) && entry.job > 0).toBe(true);
          expect(Number.isSafeInteger(entry.elapsed_seconds) && entry.elapsed_seconds > 0).toBe(true);
        }
        censoredFloor = Math.max(...cancelled.map(entry => entry.elapsed_seconds));
      } else {
        expect(cancelled).toBeUndefined();
      }
      const stepP95 = Math.max(step_p95_seconds[name], stepSample?.p95_seconds ?? 0, censoredFloor);
      const stepLimit = Math.ceil(stepP95 * 1.25 / 60);
      const singleShard = allowance.jobs[jobId].merge_group_single_shard;
      const prStepLimit = jobId === 'unit' && name === 'Run subject' && singleShard?.step_p95_seconds?.[name]
        ? `\${{ github.event_name == 'pull_request' && ${Math.ceil(singleShard.step_p95_seconds[name] * 1.25 / 60)} || ${stepLimit} }}`
        : stepLimit;
      expect(step['timeout-minutes']).toBe(prStepLimit);
    }
  });

  test('sets the Lint step limit on Unit Jest shard 1 from the measured Lint step', () => {
    const { completion_delay_allowance: allowance } = require('../../../.github/ci-timings.json');
    const lint = workflow.jobs.unit.steps.find(step => step.id === 'lint_run');
    expect(lint.name).toBe('Run lint');
    expect(lint['timeout-minutes']).toBe(Math.ceil(allowance.jobs.lint.step_p95_seconds[lint.name] * 1.25 / 60));
  });

  test('requires every producer and rejects unexpected skips', () => {
    const result = workflow.jobs['ci-gate'];
    expect(successfulJobGraph('pull_request').gateName).toBe('ci-gate');
    expect(result.if).toBe('always()');
    expect([...result.needs].sort()).toEqual(Object.keys(workflow.jobs).filter(name => name !== 'ci-gate').sort());
    const command = result.steps[0].run;
    expect(command).toContain('good = set(needs) == expected');
    expect(command).toContain("allowed = {'success'}");
    expect(command).toContain("if name == 'visual-baselines' and os.environ['VISUAL_REQUESTED'] != 'true':");
    expect(command).toContain("affected_jobs = {'console-v2-visual': ('console_v2_visual',)}");
    expect(command).toContain("elif name == 'console-v2-visual' and os.environ['VISUAL_INPUT'] == 'true':");
    expect(result.steps[0].env.VISUAL_INPUT).toBe('${{ inputs.regenerate_visual_baselines == true }}');
    expect(result.steps[0].env.AFFECTED_REQUESTED).toBe("${{ github.event_name == 'pull_request' }}");
    expect(command).toContain("gates = selector.get('outputs', {}) if selector.get('result') == 'success' else {}");
    expect(command).toContain("and all(gates.get(gate) == 'false' for gate in affected_jobs[name])):");
    expect(command).toContain('sys.exit(0 if good else 1)');
    const uploadArtifact = 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9';
    for (const [name, job] of Object.entries(workflow.jobs)) {
      expect(job['continue-on-error']).not.toBe(true);
      if (job.uses) continue;
      for (const [index, step] of job.steps.entries()) {
        if (step['continue-on-error'] === true) {
          expect(step.uses).toBe(uploadArtifact);
          expect(step.run).toBeUndefined();
          if (name !== 'database-pgtap' || step.name !== 'Upload pgTAP summary') {
            expect(step.id).toBeTruthy();
            expect(job.steps[index + 1]).toEqual({
              name: 'Require successful upload',
              if: `always() && steps.${step.id}.outcome == 'failure'`,
              run: 'exit 1',
            });
          }
        }
      }
    }
    expect(body).toContain('node scripts/ci-hosted/backend.cjs');
  });

  function producerCheck() {
    const gate = workflow.jobs['ci-gate'];
    const producers = Object.fromEntries(gate.needs.map(name => {
      if (name === 'unit') {
        return [name, {
          result: 'success',
          outputs: {
            self_gate_unit_1: 'true',
            self_gate_ui_1: 'true',
          },
        }];
      }
      if (name === 'ui') {
        return [name, {
          result: 'success',
          outputs: {
            self_gate_ui_1: 'true',
            self_gate_ui_2: 'true',
          },
        }];
      }
      return [name, { result: 'success' }];
    }));
    return function check({ draft = false, full = false, replay = false, regen = false, pgtapOnly = false,
      databasePresent = true, overrides = {}, missing, summary = os.devNull }, expected) {
      const inactiveBuild = replay ? 'database-build' : 'database-replay-build';
      const needs = { ...producers, 'visual-baselines': { result: 'skipped' }, [inactiveBuild]: { result: 'skipped' } };
      if (!full) for (const name of fullJobs) needs[name] = { result: 'skipped' };
      if (draft) for (const name of gate.needs) needs[name] = { result: 'skipped' };
      if (pgtapOnly) {
        for (const name of gate.needs) {
          if (!['policy-base', 'database-replay-build', 'database-pgtap'].includes(name)) needs[name] = { result: 'skipped' };
        }
      }
      if (regen) Object.assign(needs, { 'visual-baselines': { result: 'success' }, 'console-v2-visual': { result: 'skipped' } });
      Object.assign(needs, overrides);
      if (missing) delete needs[missing];
      const result = spawnSync('bash', ['-c', gate.steps[0].run], {
        encoding: 'utf8',
        env: {
          ...process.env,
          NEEDS_JSON: JSON.stringify(needs),
          DRAFT_REQUEST: String(draft),
          DATABASE_REQUESTED: String(full),
          PGTAP_ONLY: String(pgtapOnly),
          DATABASE_PRESENT: String(databasePresent),
          DATABASE_REPLAY_REQUESTED: String(replay),
          AFFECTED_REQUESTED: String(!full),
          VISUAL_REQUESTED: String(regen),
          VISUAL_INPUT: String(regen),
          GITHUB_STEP_SUMMARY: summary,
        },
      });
      expect({ status: result.status, error: result.error, stderr: result.stderr })
        .toEqual({ status: expected, error: undefined, stderr: '' });
      return result.stdout;
    };
  }

  test('fails ci-gate on draft PRs even when every producer skipped', () => {
    const check = producerCheck();
    expect(check({ draft: true }, 1)).toContain('Mark this pull request ready for review');
    check({ draft: true, overrides: { unit: { result: 'success' } } }, 1);
  });

  test('enforces the exact producer results required for ready and full runs', () => {
    const check = producerCheck();
    check({ summary: '' }, 1);
    check({}, 0);
    check({ overrides: { 'database-build': { result: 'success' } } }, 1);
    check({ overrides: { unit: { result: 'skipped' } } }, 1);
    check({ overrides: { ui: { result: 'skipped' } } }, 1);
    check({ overrides: { unit: { result: 'failure' } } }, 1);
    check({ overrides: { ui: { result: 'failure' } } }, 1);
    check({ overrides: {
      unit: { result: 'skipped' },
      'append-only': { result: 'success', outputs: { unit: 'false' } },
    } }, 1);
    check({ overrides: { 'append-only': { result: 'success', outputs: { unit: 'false' } } } }, 1);
    check({ overrides: {
      'append-only': { result: 'success', outputs: { unit: 'false' } },
      unit: {
        result: 'success',
        outputs: { self_gate_unit_1: 'false', self_gate_ui_1: 'true' },
      },
    } }, 0);
    check({ overrides: {
      unit: {
        result: 'success',
        outputs: { self_gate_unit_1: 'true', self_gate_unit_2: 'true', self_gate_ui_1: 'true' },
      },
    } }, 1);
    check({ overrides: {
      unit: {
        result: 'success',
        outputs: { self_gate_unit_1: 'true', self_gate_ui_1: 'true', self_gate_ui_2: 'true' },
      },
    } }, 1);
    check({ overrides: {
      ui: { result: 'success', outputs: { self_gate_ui_1: 'false', self_gate_ui_2: 'true' } },
    } }, 1);
    check({ full: true }, 0);
    check({ full: true, overrides: { unexpected: { result: 'success' } } }, 1);
    // The Console V2 visual comparison blocks the gate unless the trusted selector or a regeneration request skips it.
    check({ overrides: { 'console-v2-visual': { result: 'failure' } } }, 1);
    check({ overrides: { 'console-v2-visual': { result: 'skipped' } } }, 1);
    check({ full: true, overrides: { 'console-v2-visual': { result: 'failure' } } }, 1);
    check({ full: true, overrides: { 'console-v2-visual': { result: 'skipped' } } }, 1);
    check({ overrides: {
      'append-only': { result: 'success', outputs: { console_v2_visual: 'false' } },
      'console-v2-visual': { result: 'skipped' },
    } }, 0);
    check({ overrides: {
      'append-only': { result: 'success', outputs: { console_v2_visual: 'false' } },
      'console-v2-visual': { result: 'failure' },
    } }, 1);
    check({ full: true, regen: true }, 0);
    check({ full: true, regen: true, overrides: { 'console-v2-visual': { result: 'success' } } }, 1);
    check({ full: true, regen: true, overrides: { 'visual-baselines': { result: 'failure' } } }, 1);
    for (const result of ['failure', 'skipped', 'cancelled']) {
      check({ full: true, overrides: { 'append-only': { result } } }, 1);
      check({ overrides: { 'append-only': { result } } }, 1);
    }
    for (const name of fullJobs) {
      check({ full: true, overrides: { [name]: { result: 'skipped' } } }, 1);
    }
    check({ full: true, overrides: { 'database-pgtap': { result: 'cancelled' } } }, 1);
    check({ full: true, overrides: { e2e: { result: 'failure' } } }, 1);
    check({ full: true, missing: 'database-build' }, 1);
    check({ full: true, overrides: { 'database-replay-build': { result: 'success' } } }, 1);
    check({ full: true, replay: true }, 0);
    check({ full: true, replay: true, overrides: { 'database-build': { result: 'success' } } }, 1);
    check({ full: true, replay: true, overrides: { 'database-replay-build': { result: 'skipped' } } }, 1);
    check({ full: true, replay: true, overrides: { 'database-pgtap': { result: 'skipped' } } }, 1);
    const pgtapProof = { full: true, replay: true, pgtapOnly: true };
    check(pgtapProof, 0);
    check({ ...pgtapProof, databasePresent: false }, 1);
    check({ ...pgtapProof, overrides: { 'database-replay-build': { result: 'failure' } } }, 1);
    check({ ...pgtapProof, overrides: { 'database-pgtap': { result: 'skipped' } } }, 1);
    // The pgTAP producers record the run's policy pin, so the gate requires it in this mode too (#2659).
    check({ ...pgtapProof, overrides: { 'policy-base': { result: 'skipped' } } }, 1);
    check({ ...pgtapProof, overrides: { 'policy-base': { result: 'failure' } } }, 1);
    check({ ...pgtapProof, overrides: { unit: { result: 'success' } } }, 1);

    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-one-selector-'));
    const changed = 'tests/unit/affected.test.js';
    const selector = 'scripts/ci-hosted/changes.cjs';
    const selectorFiles = [selector, 'scripts/ci-hosted/workspace-tia.cjs'];
    const git = args => execFileSync('git', args, { cwd: fixture });
    try {
      git(['init', '--quiet']);
      const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet'];
      for (const file of selectorFiles) {
        fs.mkdirSync(path.join(fixture, path.dirname(file)), { recursive: true });
        fs.copyFileSync(path.resolve(__dirname, '../../..', file), path.join(fixture, file));
      }
      git(['add', '--', ...selectorFiles]);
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

      const jest = require.resolve('jest/bin/jest');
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

  test('a relaxed or broken proposal fails separately and cannot narrow the protected selection', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'protected-selection-'));
    const cwd = path.join(root, 'example/project');
    const trusted = path.join(root, 'trusted');
    const steps = workflow.jobs['append-only'].steps;
    const gate = workflow.jobs['ci-gate'].steps;
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { cwd, encoding: 'utf8' }).trim();
    const selector = 'scripts/ci-hosted/changes.cjs';
    const output = path.join(root, 'output');
    const environment = path.join(root, 'env');
    const run = (step, extra = {}) => spawnSync('bash', ['-eo', 'pipefail', '-c', step.run], {
      cwd, encoding: 'utf8', env: {
        ...process.env, ...runnerLegReset, RUNNER_TEMP: root, GITHUB_EVENT_NAME: 'pull_request', GITHUB_OUTPUT: output,
        GITHUB_ENV: environment, GITHUB_REPOSITORY: 'example/project', GITHUB_SERVER_URL: pathToFileURL(root).href,
        GITHUB_RUN_ID: '123', GITHUB_REF: 'refs/pull/1/merge', GITHUB_JOB: 'ci-gate', GITHUB_RUN_ATTEMPT: '2',
        GITHUB_WORKFLOW_REF: 'example/project/.github/workflows/public-ci.yml@refs/pull/1/merge',
        GITHUB_WORKSPACE: trusted, ...extra,
      },
    });
    try {
      fs.mkdirSync(path.join(cwd, 'scripts/ci-hosted'), { recursive: true });
      fs.mkdirSync(path.join(trusted, 'scripts/ci-hosted'), { recursive: true });
      git('init', '-q', '-b', 'main');
      git('config', 'uploadpack.allowFilter', 'true');
      for (const file of ['changes.cjs', 'workspace-tia.cjs']) {
        const source = path.join(__dirname, '../../../scripts/ci-hosted', file);
        fs.copyFileSync(source, path.join(trusted, 'scripts/ci-hosted', file));
        fs.copyFileSync(source, path.join(cwd, 'scripts/ci-hosted', file));
      }
      git('add', '.');
      git('commit', '-qm', 'base');
      const base = git('rev-parse', 'HEAD');
      git('switch', '-qc', 'candidate');
      const candidate = path.join(cwd, selector);
      const original = fs.readFileSync(candidate, 'utf8');
      fs.writeFileSync(candidate, "console.log('unit=false\\nui=false\\ntypecheck=false\\nconsole_v2_vitest=false');");
      git('commit', '-qam', 'propose dropping every check');
      const head = git('rev-parse', 'HEAD');
      git('switch', '-q', 'main');
      git('merge', '--no-ff', '-qm', 'test merge', 'candidate');
      const tested = git('rev-parse', 'HEAD');
      const pin = { GITHUB_SHA: tested, GITHUB_WORKFLOW_SHA: tested, PR_HEAD: head, VERDICT_BASE: base };
      const evidence = gate.find(step => step.id === 'evidence');
      expect(run(evidence, pin).status).toBe(0);
      const context = JSON.parse(fs.readFileSync(environment, 'utf8').split('GATE_PROVENANCE=')[1]);
      expect(context).toMatchObject({ base_sha: base, tested_sha: tested, head_sha: head, run_attempt: '1', producer_job: 'ci-gate', leg: '' });
      expect(run(evidence, { ...pin, VERDICT_BASE: head }).status).toBe(1);
      expect(run(evidence, { ...pin, PR_HEAD: base }).status).toBe(1);
      expect(run(evidence, { ...pin, GITHUB_WORKFLOW_SHA: base }).status).toBe(1);
      fs.writeFileSync(output, '');
      expect(run(steps.find(step => step.id === 'changes')).status).toBe(0);
      const decision = fs.readFileSync(output, 'utf8');
      const selected = Object.fromEntries(decision.trim().split('\n').map(line => line.split('=')));
      expect(selected).toEqual({ unit: 'true', ui: 'true', typecheck: 'true', console_v2_vitest: 'true', console_v2_visual: 'true' });
      const replay = gate.find(step => step.name === 'Recompute required jobs from the protected selector');
      expect(run(replay, { ...pin, SELECTOR: JSON.stringify(selected) }).status).toBe(0);
      expect(run(replay, { ...pin, SELECTOR: JSON.stringify({ ...selected, ui: 'false' }) }).status).toBe(1);
      const propose = () => run(steps.find(step => step.id === 'selector_proposal'), { BASE: base, PROTECTED: JSON.stringify(selected) });
      expect(propose()).toMatchObject({ status: 1, stdout: expect.stringContaining('drops required unit') });
      fs.writeFileSync(candidate, "throw new Error('broken proposal');");
      expect(propose()).toMatchObject({ status: 1, stderr: expect.stringContaining('broken proposal') });
      fs.writeFileSync(candidate, original);
      expect(propose().status).toBe(0);
      expect(fs.readFileSync(output, 'utf8')).toBe(decision);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('rejects a missing or crashing trusted selector despite a passing candidate', () => {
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
      fs.writeFileSync(path.join(fixture, 'scripts/ci-hosted/workspace-tia.cjs'), 'module.exports = {};');
      git(['add', '--', 'scripts/ci-hosted']);
      git([...commit, '-m', 'crashing trusted selector']);
      fs.writeFileSync(path.join(fixture, selector), "console.log('unit=false\\nui=false\\ntypecheck=false\\nconsole_v2_vitest=false');");
      git(['add', '--', selector]);
      git([...commit, '-m', 'candidate']);
      fs.writeFileSync(output, '');
      const selection = workflow.jobs['append-only'].steps.find(step => step.id === 'changes');
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', selection.run], {
        cwd: fixture,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', RUNNER_TEMP: fixture,
          GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('synthetic selector crash');
      expect(fs.readFileSync(output, 'utf8')).toBe('');
      git(['rm', '--quiet', 'scripts/ci-hosted/workspace-tia.cjs']);
      git([...commit, '-m', 'missing required helper']);
      fs.writeFileSync(path.join(fixture, 'scripts/ci-hosted/workspace-tia.cjs'), 'module.exports = {};');
      git(['add', '--', 'scripts/ci-hosted']);
      git([...commit, '-m', 'candidate supplies a replacement']);
      const missing = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', selection.run], {
        cwd: fixture, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: fixture, GITHUB_OUTPUT: output },
      });
      expect(missing.status).toBe(1);
      expect(missing.stdout).toContain('Missing base selector workspace-tia.cjs');
      expect(fs.readFileSync(output, 'utf8')).toBe('');
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('reconstructs the axe timing percentiles from completed and timed-out first attempts', () => {
    const { jobs } = require('../../../.github/ci-timings.json');
    const { sample, runs, p95_seconds: p95, max_completed_seconds: maxCompleted, cancelled_at_limit: cancellations } =
      jobs.e2e.steps.console_a11y;
    expect(sample.merge_group.length).toBeGreaterThan(0);
    expect(sample.main_nightly.length).toBeGreaterThan(0);
    expect(cancellations.length).toBeGreaterThan(0);
    const completed = [...sample.merge_group, ...sample.main_nightly];
    const observations = [...completed, ...cancellations];
    expect(observations).toHaveLength(runs);
    for (const row of observations) {
      expect(Number.isSafeInteger(row.run) && row.run > 0).toBe(true);
      expect(Number.isSafeInteger(row.job) && row.job > 0).toBe(true);
      expect(Number.isSafeInteger(row.elapsed_seconds) && row.elapsed_seconds > 0).toBe(true);
    }
    expect(new Set(observations.map(row => row.run)).size).toBe(runs);
    expect(new Set(observations.map(row => row.job)).size).toBe(runs);
    const elapsed = observations.map(row => row.elapsed_seconds).sort((a, b) => a - b);
    expect(p95).toBe(elapsed[Math.ceil(runs * 0.95) - 1]);
    expect(maxCompleted).toBe(Math.max(...completed.map(row => row.elapsed_seconds)));
  });
});
