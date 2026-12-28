const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { matrixAxisValues } = require('../../../scripts/ci-hosted/hosted-workflow-budget.cjs');
const {
  databaseCheckoutCondition, fullEvent, readWorkflow, runnerLegReset, workflow, workflowSource,
} = require('./public-ci-workflow.fixture');

describe('public CI workflow contract', () => {
  test('accepts a CRLF edit and rejects trailing spaces, tabs and conflict markers', () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-one-whitespace-'));
    const file = 'example.txt';
    const git = args => execFileSync('git', args, { cwd: fixture, encoding: 'utf8' });
    const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet'];
    const whitespace = workflow.jobs.unit.steps.find(step => step.name === 'Check changed-line whitespace');
    const writeCommit = (contents, message) => {
      fs.writeFileSync(path.join(fixture, file), contents);
      git(['add', '--', file]);
      git([...commit, '-m', message]);
    };
    try {
      git(['init', '--quiet']);
      git(['config', 'core.autocrlf', 'false']);
      writeCommit('existing line\r\n', 'base with CRLF');
      const base = git(['rev-parse', 'HEAD']).trim();
      const check = () => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', whitespace.run], {
        cwd: fixture,
        encoding: 'utf8',
        env: { ...process.env, LOCAL_GATE_BASE_SHA: base },
      });

      writeCommit('changed line\r\n', 'preserve CRLF');
      const clean = check();
      expect({ status: clean.status, stdout: clean.stdout, stderr: clean.stderr })
        .toEqual({ status: 0, stdout: '', stderr: '' });

      for (const [contents, message, diagnostic] of [
        ['changed line \r\n', 'add trailing space', 'trailing whitespace'],
        ['changed line\t\r\n', 'add trailing tab', 'trailing whitespace'],
        ['<<<<<<< HEAD\r\n', 'add conflict marker', 'leftover conflict marker'],
      ]) {
        writeCommit(contents, message);
        const result = check();
        expect(result.status).toBeGreaterThan(0);
        expect(result.stdout).toContain(`${file}:1: ${diagnostic}`);
      }
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('checks PR whitespace, lint and formatting against the verified PR base', () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-one-format-'));
    const shallow = path.join(fixture, 'shallow');
    const consoleDir = 'apps/console-v2';
    const changed = path.join(consoleDir, 'src', 'fixture with spaces.ts');
    const baseOnly = path.join(consoleDir, 'src', 'base-only.ts');
    const githubEnv = path.join(fixture, 'github-env');
    const git = args => execFileSync('git', args, { cwd: fixture });
    const { steps } = workflow.jobs.unit;
    const run = (name, base) => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', steps.find(step => step.name === name).run], {
      cwd: shallow,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_ENV: githubEnv,
        RUNNER_TEMP: fixture,
        LOCAL_GATE_BASE_SHA: base,
        SELF_GATE_BASE: base,
      },
    });
    try {
      const checkout = steps.find(step => step.uses?.startsWith('actions/checkout@'));
      expect(checkout.with.ref).toBeUndefined();
      expect(checkout.with['fetch-depth']).toBe(2);
      git(['init', '--quiet']);
      const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
      const commit = [...identity, 'commit', '--quiet'];
      git([...commit, '--allow-empty', '-m', 'base']);
      const eventBase = git(['rev-parse', 'HEAD']).toString().trim();
      git(['switch', '--quiet', '-c', 'candidate']);
      fs.mkdirSync(path.join(fixture, path.dirname(changed)), { recursive: true });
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

      git(['init', '--quiet', shallow]);
      git(['-C', shallow, 'remote', 'add', 'origin', fixture]);
      git(['-C', shallow, 'fetch', '--quiet', '--depth=1', 'origin', 'HEAD']);
      git(['-C', shallow, 'checkout', '--quiet', '--detach', 'FETCH_HEAD']);
      fs.copyFileSync(path.resolve(__dirname, '../../..', consoleDir, '.prettierrc.json'),
        path.join(shallow, consoleDir, '.prettierrc.json'));
      fs.mkdirSync(path.join(shallow, 'scripts/ci-hosted'), { recursive: true });
      for (const file of ['tasks', 'process', 'diagnostics', 'console-v2-format', 'playwright-terminal',
        'test-selection-guard', 'shard-completeness']) {
        const helper = `scripts/ci-hosted/${file}.cjs`;
        fs.copyFileSync(path.resolve(__dirname, '../../..', helper), path.join(shallow, helper));
      }
      fs.copyFileSync(path.resolve(__dirname, '../../../eslint.config.mjs'), path.join(shallow, 'eslint.config.mjs'));
      fs.symlinkSync(path.resolve(__dirname, '../../../node_modules'), path.join(shallow, 'node_modules'), 'junction');

      const missingBase = spawnSync('git', ['cat-file', '-e', `${mergeBase}^{commit}`], { cwd: shallow });
      expect(missingBase.status).not.toBe(0);
      const resolved = run('Fetch lint base', mergeBase);
      expect(resolved.status).toBe(0);
      expect(resolved.stdout).toContain(`Lint base: ${mergeBase}`);
      const lintEnv = fs.readFileSync(githubEnv, 'utf8');
      expect(lintEnv).toBe(`LOCAL_GATE_BASE_SHA=${mergeBase}\n`);
      const lintBase = lintEnv.trim().split('=')[1];
      const whitespace = run('Check changed-line whitespace', lintBase);
      expect({ status: whitespace.status, stdout: whitespace.stdout, stderr: whitespace.stderr })
        .toEqual({ status: 0, stdout: '', stderr: '' });

      const result = run('Check changed source lint and formatting', lintBase);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('fixture with spaces.ts');
      expect(result.stderr).toContain('Code style issues found');
      expect(result.stderr).not.toContain('base-only.ts');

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

  test.each(['unit', 'ui'])('proposed %s diagnostics reuse the subject Jest cache', lane => {
    const { steps } = workflow.jobs[lane];
    const subject = steps.find(step => step.id === 'jest_gate');
    const capture = steps.find(step => step.name === 'Check proposed test-result capture');
    expect(subject.env.JEST_CACHE_DIR).toBe('${{ runner.temp }}/jest-cache-' + lane);
    expect(capture.env.JEST_CACHE_DIR).toBe(subject.env.JEST_CACHE_DIR);
  });

  test('pins PR partition verification to the base and keeps physical legs separate from Jest arguments', () => {
    const { unit, ui, 'append-only': selector, 'ci-gate': gate } = workflow.jobs;
    const { prLayout } = require('../../../scripts/ci-hosted/shard-completeness.cjs');
    for (const [suite, job] of [['unit', unit], ['ui', ui], ['vitest', ui]]) {
      expect([...new Set(prLayout[suite].legs)])
        .toEqual(matrixAxisValues(job.strategy.matrix.shard, 'pull_request').map(String));
      expect(matrixAxisValues(job.strategy.matrix.shard, 'schedule').map(String))
        .toEqual(prLayout[suite].legs.map((_, index) => String(index + 1)));
      expect(job.env.RUNNER_LEG).toBe('${{ matrix.shard }}');
      expect(job.steps.find(step => step.id === 'evidence').run).toContain('const leg = process.env.RUNNER_LEG');
      expect(job.steps.find(step => step.id === 'jest_gate').env.PR_PARTITION_PROOF).toBe("${{ github.event_name == 'pull_request' }}");
    }
    expect(selector.steps.find(step => step.id === 'partition_selector').run)
      .toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/self-gate.cjs" --with-tia --partition-plan');
    expect(selector.outputs.partition_selection).toBe('${{ steps.partition_selector.outputs.partition_selection }}');
    expect(unit.outputs.partition_inventory).toBe("${{ matrix.shard == 1 && steps.suite_coverage.outputs.partition_inventory || '' }}");
    for (const key of ['jest_1', 'jest_plan']) expect(unit.outputs[key]).toBe(ui.outputs[key]);
    expect(unit.outputs.jest_2).toBeUndefined();
    expect(ui.outputs.jest_2).toBe("${{ matrix.shard == 2 && steps.jest_gate.outputs.reports || '' }}");
    const verify = gate.steps.find(step => step.run === 'node scripts/ci-hosted/test-selection-guard.cjs --verify-pr');
    expect(verify.if).toBe("${{ !cancelled() && steps.verdict-checkout.outcome == 'success' }}");
    expect(verify['continue-on-error']).toBeUndefined();
    expect(verify.env).toEqual({
      SELECTOR: '${{ toJSON(needs.append-only.outputs) }}',
      UNIT_SHARDS: '${{ toJSON(needs.unit.outputs) }}',
      UI_SHARDS: '${{ toJSON(needs.ui.outputs) }}',
    });
  });

  test('requires durable Ui Jest evidence even when the matrix reports success', () => {
    const check = workflow.jobs['ci-gate'].steps.find(step => step.name === 'Require complete Ui Jest shard results');
    expect(check.if).toBe("${{ !cancelled() && env.DRAFT_REQUEST != 'true' && steps.evidence.outcome == 'success' && inputs.suites != 'pgtap' }}");
    expect(check.env.UI_SHARD_COUNT).toBe('${{ needs.ui.outputs.shard_count }}');
    const producer = workflow.jobs.ui.steps.find(step => step.id === 'ui_coverage');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-shard-'));
    const sha = 'a'.repeat(40);
    const provenance = (producer_job, leg = '') => ({
      schema: 1, repo: 'example/project', base_sha: 'b'.repeat(40), head_sha: 'c'.repeat(40), tested_sha: sha,
      workflow: 'example/project/.github/workflows/ci.yml@refs/pull/2/merge', workflow_sha: sha,
      run_id: '1', run_attempt: '1', producer_job, leg,
    });
    const matrix = (job, legs = ['1', '2']) => Object.fromEntries(
      legs.map(leg => ['provenance_' + leg, JSON.stringify(provenance(job, leg))]),
    );
    const selector = { provenance: JSON.stringify(provenance('append-only')), pr_pin_attempt: '1',
      pr_base: provenance('append-only').base_sha, unit: 'true', ui: 'true', console_v2_vitest: 'true', typecheck: 'true' };
    const env = { ...process.env, GITHUB_RUN_ID: '1', GITHUB_SHA: sha, GITHUB_EVENT_NAME: 'pull_request', UI_REQUESTED: 'true',
      GATE_PROVENANCE: JSON.stringify(provenance('ci-gate')), SELECTOR: JSON.stringify(selector), UNIT_SHARDS: JSON.stringify(matrix('unit', ['1'])) };
    const reports = path.join(cwd, 'ci-reports');
    const output = path.join(cwd, 'output');
    const first = 'tests/ui/first.test.tsx';
    const extra = 'tests/ui/extra.test.tsx';
    const second = 'tests/ui/second.test.tsx';
    const evidence = files => ({
      count: files.length,
      digest: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
    });
    const inventory = { provenance: provenance('unit', '1'), run: '1', sha, shards: [evidence([extra, first]), evidence([second])] };
    function recordShard(index, files, { ok = true, reportSha = sha, statuses = ['started', 'finished'] } = {}) {
      fs.writeFileSync(output, '');
      fs.writeFileSync(path.join(reports, 'jest-results.ui.' + index + '-of-2.json'),
        JSON.stringify({ lane: 'ui', shard: index + '/2', sha: reportSha, ok, suites: files.map(file => ({ file })) }));
      fs.writeFileSync(path.join(reports, 'ui-progress.jsonl'),
        files.flatMap(file => statuses.map(status => JSON.stringify({ file, status }))).join('\n'));
      return spawnSync('bash', ['-c', producer.run], {
        cwd,
        encoding: 'utf8',
        env: { ...env, GATE_PROVENANCE: JSON.stringify(provenance('ui', String(index))), GITHUB_OUTPUT: output, JEST_SHARD: index + '/2', GITHUB_RUN_ATTEMPT: '1' },
      });
    }
    const jobOutput = () => fs.readFileSync(output, 'utf8').trim().replace(/^report=/, '');
    function verify(shards, expected = inventory, attempt = '1', overrides = {}) {
      return spawnSync('bash', ['-c', check.run], {
        cwd,
        encoding: 'utf8',
        env: {
          ...env,
          GITHUB_RUN_ATTEMPT: attempt,
          UI_SHARD_COUNT: '2',
          UI_INVENTORY: expected ? JSON.stringify(expected) : '',
          UI_SHARDS: JSON.stringify({ ...matrix('ui'), ...shards }), ...overrides,
        },
      });
    }
    try {
      const helper = 'scripts/ci-hosted/ui-jest-coverage.cjs';
      for (const dir of [reports, path.join(cwd, path.dirname(helper))]) fs.mkdirSync(dir, { recursive: true });
      for (const file of [helper, 'scripts/ci-hosted/shard-completeness.cjs']) {
        fs.copyFileSync(path.resolve(__dirname, '../../..', file), path.join(cwd, file));
      }
      expect(recordShard(1, [first, extra]).status).toBe(0);
      const ui_shard_1 = jobOutput();
      expect(verify({ ui_shard_1 }).stderr).toContain('Missing Ui Jest report for shard 2/2');
      expect(recordShard(2, [extra]).status).toBe(0);
      const overlapping = { ui_shard_1, ui_shard_2: jobOutput() };
      expect(verify(overlapping).stderr).toContain('Ui Jest suite inventory mismatch for shard 2/2');
      expect(recordShard(2, [second, second]).stderr).toContain('Empty, duplicate or invalid Ui Jest files');
      expect(jobOutput()).toBe('');
      expect(recordShard(2, [second], { statuses: [] }).stderr).toContain('Incomplete Ui Jest progress for shard 2/2: started');
      expect(recordShard(2, [second], { statuses: ['started'] }).stderr).toContain('Incomplete Ui Jest progress for shard 2/2: finished');
      expect(recordShard(2, [second], { ok: false }).stderr).toContain('Invalid Ui Jest report for shard 2/2');
      expect(jobOutput()).toBe('');
      expect(recordShard(2, [second], { reportSha: 'b'.repeat(40) }).stderr).toContain('Invalid Ui Jest report for shard 2/2');
      expect(jobOutput()).toBe('');
      expect(recordShard(2, [second]).status).toBe(0);
      const shards = { ui_shard_1, ui_shard_2: jobOutput() };
      expect(verify(shards, null).stderr).toContain('Missing Ui Jest suite inventory');
      expect(verify(shards, { ...inventory, sha: 'b'.repeat(40) }).stderr).toContain('Invalid Ui Jest suite inventory');
      expect(verify(shards, { ...inventory, shards: [evidence([extra, first])] }).stderr).toContain('Invalid Ui Jest suite inventory');
      expect(verify(shards, { ...inventory, shards: [evidence([extra, first]), evidence([second, 'tests/ui/omitted.test.tsx'])] })
        .stderr).toContain('Ui Jest suite inventory mismatch for shard 2/2');
      expect(verify(shards, { ...inventory, shards: [evidence([extra, first]), evidence(['tests/ui/omitted.test.tsx'])] })
        .stderr).toContain('Ui Jest suite inventory mismatch for shard 2/2');
      expect(verify(shards).status).toBe(0);
      for (const key of [...Object.keys(inventory.provenance), 'extra']) {
        const swapped = record => ({ ...record, provenance: { ...record.provenance, [key]: 'wrong' } });
        expect(verify(shards, swapped(inventory)).stderr).toContain('Invalid Ui Jest suite inventory');
        const forged = JSON.stringify(swapped(JSON.parse(shards.ui_shard_1)));
        expect(verify({ ...shards, ui_shard_1: forged }).stderr).toContain('Invalid Ui Jest report');
      }
      expect(verify({ ...shards, ui_shard_3: ui_shard_1 }).status).toBe(1);
      expect(verify({ ...shards, provenance_2: matrix('unit').provenance_2 }).status).toBe(1);
      expect(verify(shards, inventory, '1', { UNIT_SHARDS: JSON.stringify(matrix('unit', ['1', '2'])) }).stderr)
        .toContain('Unexpected unit provenance');
      expect(verify(shards, inventory, '1', { GITHUB_EVENT_NAME: 'schedule', UNIT_SHARDS: JSON.stringify(matrix('unit', ['1'])) }).status)
        .toBe(1);
      expect(verify(shards, inventory, '1', { GITHUB_EVENT_NAME: 'schedule', UNIT_SHARDS: JSON.stringify(matrix('unit', ['1', '2'])) }).status)
        .toBe(0);
      expect(verify(shards, inventory, '2', { SELECTOR: JSON.stringify({ ...selector, pr_pin_attempt: '2' }) }).status).toBe(1);
      expect(verify(shards, inventory, '2', { UNIT_SHARDS: '{}' }).status).toBe(1);
      const later = { ...JSON.parse(ui_shard_1), provenance: { ...provenance('ui', '1'), run_attempt: '2' } };
      expect(verify({ ...shards, ui_shard_1: JSON.stringify(later) }, inventory, '2').status).toBe(0);
      const rerunSelector = {
        ...selector,
        provenance: JSON.stringify({ ...provenance('append-only'), run_attempt: '2' }),
        pr_pin_attempt: '2',
      };
      expect(verify(shards, inventory, '2', { SELECTOR: JSON.stringify(rerunSelector) }).status).toBe(0);
      const future = { ...later, provenance: { ...later.provenance, run_attempt: '3' } };
      expect(verify({ ...shards, ui_shard_1: JSON.stringify(future) }, inventory, '2').status).toBe(1);
      const mismatchedRerun = { ...later, provenance: { ...later.provenance, run_id: '2' } };
      expect(verify({ ...shards, ui_shard_1: JSON.stringify(mismatchedRerun) }, inventory, '2').status).toBe(1);

      fs.rmSync(reports, { recursive: true });
      fs.rmSync(output);
      expect(verify(shards, inventory, '2').status).toBe(0);
      expect(verify(overlapping, inventory, '2').stderr).toContain('Ui Jest suite inventory mismatch for shard 2/2');
      expect(verify({ ui_shard_1 }, inventory, '2').stderr).toContain('Missing Ui Jest report for shard 2/2');
      expect(verify(shards, null, '2').stderr).toContain('Missing Ui Jest suite inventory');
      expect(verify({ ...shards, ui_shard_2: ui_shard_1 }, inventory, '2').stderr).toContain('Invalid Ui Jest report for shard 2/2');
      for (const [changes, error] of [
        [{ run: '2' }, 'Invalid Ui Jest report'],
        [{ sha: 'b'.repeat(40) }, 'Invalid Ui Jest report'],
        [{ digest: 'a'.repeat(64) }, 'Ui Jest suite inventory mismatch'],
        [{ count: 0 }, 'Ui Jest suite inventory mismatch'],
      ]) {
        const ui_shard_2 = JSON.stringify({ ...JSON.parse(shards.ui_shard_2), ...changes });
        const rerun = verify({ ...shards, ui_shard_2 }, inventory, '2');
        expect(rerun.status).toBe(1);
        expect(rerun.stderr).toContain(error);
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('keeps one pinned policy commit across branch-dispatch jobs while the default branch moves (#2659)', () => {
    const { databaseResult } = require('../../../scripts/ci-hosted/database-result.cjs');
    const jobs = workflow.jobs;
    const evidenceJobs = Object.keys(jobs).filter(name => jobs[name].steps?.some(step => step.id === 'evidence'));
    expect(evidenceJobs.sort()).toEqual(['append-only', 'ci-gate', 'database-build', 'database-pgtap',
      'database-replay-build', 'ui', 'unit']);
    for (const name of evidenceJobs) {
      expect(jobs[name].needs).toContain('policy-base');
      expect(jobs[name].steps.find(step => step.id === 'evidence').env.POLICY_BASE)
        .toBe('${{ needs.policy-base.outputs.base }}');
    }
    expect(jobs['policy-base'].if).toBe("${{ github.event_name != 'pull_request' && !cancelled() }}");
    expect(jobs['policy-base'].needs).toBeUndefined();
    expect(jobs['ci-gate'].steps[0].run).toContain("full_jobs = {'policy-base', ");
    expect(jobs['ci-gate'].env.GATE_ATTEMPT)
      .toBe("${{ github.event_name == 'pull_request' && (needs.append-only.outputs.pr_pin_attempt || needs.database-replay-build.outputs.attempt || needs.database-build.outputs.attempt) || github.run_attempt }}");

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-pin-'));
    const cwd = path.join(root, 'example/project');
    const output = path.join(root, 'output');
    const environment = path.join(root, 'env');
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { cwd, encoding: 'utf8' }).trim();
    const run = (source, extra) => {
      fs.writeFileSync(output, '');
      fs.writeFileSync(environment, '');
      return spawnSync('bash', ['-eo', 'pipefail', '-c', source], {
        cwd, encoding: 'utf8', env: {
          ...process.env, ...runnerLegReset, RUNNER_TEMP: root, GITHUB_OUTPUT: output, GITHUB_ENV: environment, GITHUB_REPOSITORY: 'example/project',
          GITHUB_SERVER_URL: pathToFileURL(root).href.replace(/\/$/, ''), GITHUB_EVENT_NAME: 'workflow_dispatch',
          GITHUB_RUN_ID: '50088097148', GITHUB_RUN_ATTEMPT: '1', DEFAULT_BRANCH: 'main', PR_HEAD: '', POLICY_BASE: '', ...extra,
        },
      });
    };
    const outputs = () => Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n')
      .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    const evidence = jobs['ci-gate'].steps.find(step => step.id === 'evidence').run;
    expect(jobs['ci-gate'].steps.find(step => step.id === 'evidence').env.PGTAP_ONLY).toBe('${{ inputs.suites == \'pgtap\' }}');
    expect(evidence).toContain("PGTAP_ONLY !== 'true' && base_sha !== process.env.VERDICT_BASE");
    expect(evidence).toContain('workflow_sha !== tested_sha');
    expect(evidence).toContain("const validAttempt = value => /^[1-9]\\d*$/.test(value || '');");
    expect(evidence).toContain("BigInt(GATE_ATTEMPT) <= BigInt(attempt)");
    const pinStep = jobs['policy-base'].steps.find(step => step.id === 'pin').run;
    try {
      fs.mkdirSync(cwd, { recursive: true });
      git('init', '-q', '-b', 'main');
      git('config', 'uploadpack.allowFilter', 'true');
      git('commit', '-q', '--allow-empty', '-m', 'policy before the run');
      const pinned = git('rev-parse', 'HEAD');
      git('switch', '-qc', 'topic');
      git('commit', '-q', '--allow-empty', '-m', 'branch under test');
      const tested = git('rev-parse', 'HEAD');
      const dispatch = { GITHUB_REF: 'refs/heads/topic', GITHUB_SHA: tested, GITHUB_WORKFLOW_SHA: tested,
        GITHUB_WORKFLOW_REF: 'example/project/.github/workflows/public-ci.yml@refs/heads/topic' };

      expect(run(pinStep, dispatch).status).toBe(0);
      expect(outputs()).toEqual({ base: pinned });
      // The pin fails closed and writes no output: no fallback commit, retry or ignored error.
      for (const [extra, error] of [
        [{ DEFAULT_BRANCH: 'bad..name' }, 'Invalid default branch.'],
        [{ DEFAULT_BRANCH: 'absent' }, 'Could not resolve the default branch.'],
        [{ GITHUB_REPOSITORY: 'example/absent' }, 'Could not resolve the default branch.'],
        [{ GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'main' }, 'Invalid policy commit.'],
      ]) {
        const failed = run(pinStep, { ...dispatch, ...extra });
        expect(failed).toMatchObject({ status: 1, stderr: expect.stringContaining('::error::' + error) });
        expect(fs.readFileSync(output, 'utf8')).toBe('');
      }
      const produce = (job, leg = {}) => {
        const result = run(evidence, { ...dispatch, POLICY_BASE: pinned, GITHUB_JOB: job, ...leg });
        expect(result.stderr).toBe('');
        return JSON.parse(outputs().provenance);
      };
      // Producers start while the default branch is still at the pinned commit.
      const selector = produce('append-only');
      const unit = ['1', '2'].map(leg => produce('unit', { RUNNER_LEG: leg }));
      const ui = ['1', '2'].map(leg => produce('ui', { RUNNER_LEG: leg }));
      const build = produce('database-build');
      const pgtap = [1, 2, 3, 4, 5, 6].map(index => produce('database-pgtap', { PGTAP_SHARD: index + '/6' }));
      // Another PR merges before ci-gate starts, as #2654 did in run 50088097148.
      const advanced = git('commit-tree', '-p', pinned, '-m', 'merged during branch CI', pinned + '^{tree}');
      git('update-ref', 'refs/heads/main', advanced);
      expect(run(pinStep, dispatch).status).toBe(0);
      expect(outputs()).toEqual({ base: advanced });
      // A shard that resolved the default branch on its own would record the newer commit.
      const later = produce('database-pgtap', { PGTAP_SHARD: '5/6', POLICY_BASE: advanced });
      expect(later.base_sha).toBe(advanced);

      const gateRun = run(evidence, { ...dispatch, POLICY_BASE: pinned, GITHUB_JOB: 'ci-gate' });
      expect(gateRun.stderr).toBe('');
      const context = JSON.parse(fs.readFileSync(environment, 'utf8').trim().replace(/^GATE_PROVENANCE=/, ''));
      expect(context).toMatchObject({ base_sha: pinned, head_sha: tested, tested_sha: tested, run_attempt: '1', producer_job: 'ci-gate' });
      for (const record of [selector, ...unit, ...ui, build, ...pgtap]) {
        expect(record).toEqual({ ...context, producer_job: record.producer_job, leg: record.leg });
      }

      // The gate accepts only a pin that the default branch contains, and the default-branch run pins its tested commit.
      for (const [pin, error] of [[tested, 'Policy pin is not on the default branch'], ['f'.repeat(40), 'Policy pin is not on the default branch'],
        ['', 'Invalid evidence base'], ['main', 'Invalid evidence base']]) {
        expect(run(evidence, { ...dispatch, POLICY_BASE: pin, GITHUB_JOB: 'ci-gate' }).stderr).toContain(error);
      }
      expect(run(evidence, { ...dispatch, GITHUB_JOB: 'append-only' }).stderr).toContain('Invalid evidence base');
      const onMain = { GITHUB_REF: 'refs/heads/main', GITHUB_WORKFLOW_REF: 'example/project/.github/workflows/public-ci.yml@refs/heads/main' };
      git('switch', '-q', 'main');
      const mainRun = { ...onMain, GITHUB_SHA: advanced, GITHUB_WORKFLOW_SHA: advanced };
      expect(run(pinStep, mainRun).status).toBe(0);
      expect(outputs()).toEqual({ base: advanced });
      expect(run(evidence, { ...mainRun, POLICY_BASE: advanced, GITHUB_JOB: 'ci-gate' }).stderr).toBe('');
      expect(JSON.parse(outputs().provenance)).toMatchObject({ base_sha: advanced, tested_sha: advanced });
      expect(run(evidence, { ...mainRun, POLICY_BASE: pinned, GITHUB_JOB: 'ci-gate' }).stderr)
        .toContain('Wrong default-branch policy pin');
      expect(run(evidence, { ...mainRun, GITHUB_JOB: 'append-only' }).stderr).toContain('Wrong default-branch policy pin');
      expect(run(evidence, { GITHUB_EVENT_NAME: 'pull_request', POLICY_BASE: pinned, GITHUB_JOB: 'unit', GITHUB_REF: 'refs/pull/1/merge',
        GITHUB_SHA: advanced, GITHUB_WORKFLOW_SHA: advanced,
        GITHUB_WORKFLOW_REF: 'example/project/.github/workflows/public-ci.yml@refs/pull/1/merge' }).stderr)
        .toContain('Unexpected policy pin');
      git('switch', '-q', 'topic');

      // Consistent evidence passes the gate's Ui Jest and database checks; any mismatch still fails.
      const uiCheck = jobs['ci-gate'].steps.find(step => step.name === 'Require complete Ui Jest shard results').run;
      const shard = files => ({ count: files.length, digest: createHash('sha256').update(JSON.stringify(files)).digest('hex') });
      const shards = [shard(['tests/ui/first.test.tsx']), shard(['tests/ui/second.test.tsx'])];
      const inventory = { provenance: unit[0], run: '50088097148', sha: tested, shards };
      const report = index => ({ ...shards[index], provenance: ui[index], run: '50088097148', sha: tested, shard: `${index + 1}/2` });
      const legs = records => Object.fromEntries(records.map(record => ['provenance_' + record.leg, JSON.stringify(record)]));
      const gate = (changes = {}) => {
        const values = { selector: { provenance: JSON.stringify(selector) }, unit: legs(unit), ui: legs(ui),
          reports: [report(0), report(1)], inventory, ...changes };
        return run(uiCheck, { ...dispatch, GATE_PROVENANCE: JSON.stringify(context), UI_REQUESTED: 'true', UI_SHARD_COUNT: '2',
          SELECTOR: JSON.stringify(values.selector), UNIT_SHARDS: JSON.stringify(values.unit), UI_INVENTORY: JSON.stringify(values.inventory),
          UI_SHARDS: JSON.stringify({ ...values.ui, ui_shard_1: JSON.stringify(values.reports[0]), ui_shard_2: JSON.stringify(values.reports[1]) }) });
      };
      expect(gate()).toMatchObject({ status: 0, stdout: expect.stringContaining('Ui Jest completed 2 shards') });
      const swap = (record, key, value) => ({ ...record, [key]: value });
      for (const [changes, error] of [
        [{ selector: { provenance: JSON.stringify(swap(selector, 'producer_job', 'unit')) } }, 'Invalid selector provenance'],
        [{ selector: { provenance: JSON.stringify(swap(selector, 'base_sha', advanced)) } }, 'Invalid selector provenance'],
        [{ unit: legs([unit[0], swap(unit[1], 'run_attempt', '2')]) }, 'Invalid unit provenance'],
        [{ unit: legs([unit[0], swap(unit[1], 'base_sha', advanced)]) }, 'Invalid unit provenance'],
        [{ ui: { provenance_1: JSON.stringify(ui[1]), provenance_2: JSON.stringify(ui[0]) } }, 'Invalid ui provenance'],
        [{ inventory: swap(inventory, 'sha', advanced) }, 'Invalid Ui Jest suite inventory'],
        [{ inventory: swap(inventory, 'provenance', swap(unit[0], 'tested_sha', advanced)) }, 'Invalid Ui Jest suite inventory'],
        [{ reports: [report(0), swap(report(1), 'digest', 'a'.repeat(64))] }, 'Ui Jest suite inventory mismatch for shard 2/2'],
        [{ reports: [report(0), swap(report(1), 'provenance', ui[0])] }, 'Invalid Ui Jest report for shard 2/2'],
      ]) {
        expect(gate(changes)).toMatchObject({ status: 1, stderr: expect.stringContaining(error) });
      }

      const wall = { source: 'file-wall', start: 10, end: 20, durationMs: 10 };
      const built = { provenance: build, sha: tested, ok: true, migrations: 2, migrationTotal: 2, migrationFailed: 0, migrationNotRun: 0,
        lint: { ok: true, findings: [], ignored: 0 },
        stages: require('../../../scripts/ci-hosted/rollback.cjs').rollbackChecks.map(name => ({ name, status: 'passed' })) };
      const shardReport = (record, index) => ({ provenance: record, sha: tested, shard: `${index + 1}/6`, migrations: 2,
        migrationFailed: 0, migrationNotRun: 0, ok: true, run: 1, passed: 1, failed: 0, selected: [`${index}.sql`], notRun: [],
        files: [{ file: `${index}.sql`, status: 'passed', ...wall }] });
      const database = (reports, buildReport = built, attempt = '1', gateAttempt, extra = {}) => databaseResult(buildReport, reports, pgtap.map((_, index) => `${index}.sql`), {
        BUILD_RESULT: 'success', DATABASE_PRESENT: 'true', PGTAP_RESULT: 'success', DATABASE_REPLAY_REQUESTED: 'false',
        GITHUB_SHA: tested, GITHUB_RUN_ID: '50088097148', GITHUB_RUN_ATTEMPT: attempt, GITHUB_REPOSITORY: 'example/project',
        GITHUB_WORKFLOW_REF: dispatch.GITHUB_WORKFLOW_REF, GITHUB_WORKFLOW_SHA: tested, GATE_ATTEMPT: gateAttempt,
        GITHUB_EVENT_NAME: 'pull_request', PR_HEAD: tested,
        GATE_PROVENANCE: JSON.stringify(context),
        ...extra,
      }).ok;
      const reports = pgtap.map(shardReport);
      expect(database(reports)).toBe(true);
      expect(database(reports.map((row, index) => index === 4 ? shardReport(later, 4) : row))).toBe(false);
      expect(database(reports.map((row, index) => index === 0 ? shardReport(pgtap[1], 0) : row))).toBe(false);
      expect(database(reports.map((row, index) => index === 2 ? { ...row, sha: advanced } : row))).toBe(false);
      expect(database(reports, { ...built, provenance: swap(build, 'producer_job', 'database-replay-build') })).toBe(false);
      expect(database(reports, built, '2')).toBe(false);
      expect(database(reports, built, '2', '1')).toBe(true);
      const rerunReports = reports.map((row, index) => index === 4
        ? shardReport({ ...pgtap[4], run_attempt: '2' }, 4) : row);
      expect(database(rerunReports, built, '2', '1')).toBe(true);
      expect(database(reports, built, '2', '2')).toBe(false);
      expect(database(reports, built, '3', '2')).toBe(false);
      expect(database(reports, built, '3', '1')).toBe(true);
      expect(database(reports, built, '2', undefined, { GITHUB_EVENT_NAME: 'push', PR_HEAD: '', GATE_PROVENANCE: JSON.stringify(context) })).toBe(false);
      expect(database(reports, built, '2', undefined, { GITHUB_EVENT_NAME: 'push', GATE_PROVENANCE: JSON.stringify({ ...context, run_attempt: '2' }) })).toBe(false);
      expect(database(reports, built, '1', undefined, { GITHUB_EVENT_NAME: 'pull_request', PR_HEAD: 'bad' })).toBe(false);
      expect(database(reports.slice(1))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('requires full-suite database coverage inside ci-gate after the base selector checks', () => {
    const gate = workflow.jobs['ci-gate'];
    const base = gate.steps.find(step => step.id === 'verdict-base');
    const baseCheckout = gate.steps.find(step => step.id === 'verdict-checkout');
    const checkout = gate.steps.find(step => step.id === 'database-checkout');
    expect(gate.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
    expect(gate.env.DATABASE_REQUESTED).toBe(fullEvent);
    expect(gate.env.DRAFT_REQUEST).toBe("${{ github.event_name == 'pull_request' && github.event.pull_request.draft }}");
    expect(checkout.if).toBe(databaseCheckoutCondition);
    expect(checkout.with).toMatchObject({ ref: '${{ github.sha }}', 'persist-credentials': false });
    expect(checkout.with['sparse-checkout'].split('\n')).toEqual(expect.arrayContaining([
      'supabase/tests/pgtap',
      'tests/integration',
    ]));
    expect(baseCheckout.with).toMatchObject({
      ref: '${{ env.VERDICT_BASE }}',
      'persist-credentials': false,
    });
    expect(gate.env.VERDICT_BASE).toBe('${{ needs.append-only.outputs.pr_base }}');
    expect(base.env.PR_PIN_ATTEMPT).toBe('${{ needs.append-only.outputs.pr_pin_attempt }}');
    expect(baseCheckout.if).toBe('${{ !cancelled() && steps.verdict-base.outcome == \'success\' }}');
    expect(gate.steps.indexOf(checkout)).toBeGreaterThan(gate.steps.indexOf(baseCheckout));
    expect(gate.steps.some(step => /^actions\/cache[/@]/.test(step.uses ?? ''))).toBe(false);
    const setupNode = gate.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
    expect(setupNode.with['package-manager-cache']).toBe(false);
    expect(setupNode.with.cache).toBeUndefined();
    expect(gate.env.DATABASE_PRESENT).toBe('${{ needs.database-build.outputs.present || needs.database-replay-build.outputs.present }}');
    expect(gate.steps.find(step => step.name === 'Run tests: require database build and complete shard coverage').env.PR_HEAD)
      .toBe('${{ github.event.pull_request.head.sha }}');
    expect(fs.readFileSync(require.resolve('../../../scripts/ci-hosted/database-result.cjs'), 'utf8'))
      .toContain("const expectedHead = env.GITHUB_EVENT_NAME === 'pull_request' ? env.PR_HEAD : env.GITHUB_SHA;");
    const downloads = gate.steps.filter(step => step.uses?.startsWith('actions/download-artifact@'));
    expect(downloads.map(step => step.with['artifact-ids'])).toEqual([
      '${{ steps.database-inputs.outputs.build }}',
      '${{ steps.database-inputs.outputs.shards }}',
    ]);
    expect(checkout.with.path).toBe('tested');
    expect(checkout.with['sparse-checkout']).not.toContain('scripts/');
    const inputs = gate.steps.find(step => step.id === 'database-inputs');
    expect(inputs.env.SHARD_IDS).toBe('${{ toJSON(needs.database-pgtap.outputs) }}');
    expect(inputs.run).toContain('node scripts/ci-hosted/database-result.cjs --artifact-ids');
    const verify = (shards, build = '100') => spawnSync(process.execPath, ['scripts/ci-hosted/database-result.cjs', '--artifact-ids'], {
      env: { ...process.env, GITHUB_OUTPUT: os.devNull, SHARD_IDS: JSON.stringify(shards), BUILD_ID: build },
    }).status;
    const ids = Object.fromEntries(workflow.jobs['database-pgtap'].strategy.matrix.shard.map(n => ['summary_' + n, String(n)]));
    expect(verify(ids)).toBe(0);
    expect(verify(ids, '')).toBe(1);
    expect(verify(ids, ids.summary_1)).toBe(1);
    expect(verify({ ...ids, summary_1: undefined })).toBe(1);
    expect(verify({ ...ids, summary_2: ids.summary_1 })).toBe(1);
    expect(verify({ ...ids, extra: '42' })).toBe(1);
    for (const step of downloads) {
      expect(step.with['digest-mismatch']).toBe('error');
      expect(step['continue-on-error']).toBeUndefined();
      expect(step.if).toBe("${{ always() && steps.database-inputs.outcome == 'success' && env.DATABASE_PRESENT == 'true' }}");
    }
    const uiCheck = gate.steps.find(step => step.name === 'Require complete Ui Jest shard results');
    expect(uiCheck.env).toEqual({
      SELECTOR: '${{ toJSON(needs.append-only.outputs) }}',
      UNIT_SHARDS: '${{ toJSON(needs.unit.outputs) }}',
      UI_SHARD_COUNT: '${{ needs.ui.outputs.shard_count }}',
      UI_INVENTORY: '${{ needs.unit.outputs.ui_inventory }}',
      UI_SHARDS: '${{ toJSON(needs.ui.outputs) }}',
    });
    const aggregate = gate.steps.at(-1);
    expect(aggregate.if).toBe("${{ always() && steps.database-inputs.outcome == 'success' }}");
    expect(aggregate['continue-on-error']).toBeUndefined();
    expect(aggregate.env).toEqual({
      DATABASE_INVENTORY_ROOT: 'tested',
      HOSTED_INTEGRATION_REQUIRED: 'true',
      BUILD_RESULT: "${{ env.DATABASE_REPLAY_REQUESTED == 'true' && needs.database-replay-build.result || needs.database-build.result }}",
      PGTAP_RESULT: '${{ needs.database-pgtap.result }}',
      PR_HEAD: '${{ github.event.pull_request.head.sha }}',
    });
    expect(aggregate.run).toBe('node scripts/ci-hosted/database-result.cjs');
  });

  test('requires run-bound Ui Jest job outputs and keeps the diagnostic uploads at one day', () => {
    const { unit, ui, 'ci-gate': gate } = workflow.jobs;
    const check = gate.steps.find(step => step.name === 'Require complete Ui Jest shard results');
    expect(check['continue-on-error']).toBeUndefined();
    const producer = ui.steps.find(step => step.id === 'ui_coverage');
    expect(producer).toEqual({
      name: 'Record Ui Jest shard coverage',
      id: 'ui_coverage',
      if: "${{ !cancelled() && steps.self_gate.outputs.ui != 'false' && steps.jest_gate.outcome == 'success' }}",
      run: 'node scripts/ci-hosted/ui-jest-coverage.cjs',
    });
    expect(ui.steps.indexOf(producer)).toBe(ui.steps.findIndex(step => step.id === 'jest_gate') + 1);
    expect(ui.outputs).toEqual({
      jest_plan: "${{ matrix.shard == 1 && steps.jest_gate.outputs.plan || '' }}",
      jest_1: "${{ matrix.shard == 1 && steps.jest_gate.outputs.reports || '' }}",
      jest_2: "${{ matrix.shard == 2 && steps.jest_gate.outputs.reports || '' }}",
      fieldops_1: "${{ matrix.shard == 1 && steps.fieldops.outputs.reports || '' }}",
      vitest_1: "${{ matrix.shard == 1 && steps.vitest.outputs.reports || '' }}",
      vitest_2: "${{ matrix.shard == 2 && steps.vitest.outputs.reports || '' }}",
      provenance_1: "${{ matrix.shard == 1 && steps.evidence.outputs.provenance || '' }}",
      provenance_2: "${{ matrix.shard == 2 && steps.evidence.outputs.provenance || '' }}",
      shard_count: '${{ strategy.job-total }}',
      ...Object.fromEntries(ui.strategy.matrix.shard.map(index => [
        `ui_shard_${index}`, `\${{ matrix.shard == ${index} && steps.ui_coverage.outputs.report || '' }}`,
      ])),
      ...Object.fromEntries(ui.strategy.matrix.shard.map(index => [
        `self_gate_ui_${index}`, `\${{ matrix.shard == ${index} && steps.self_gate.outputs.ui || '' }}`,
      ])),
    });
    expect(unit.outputs.ui_inventory).toBe("${{ matrix.shard == 1 && steps.suite_coverage.outputs.ui_inventory || '' }}");
    expect(unit.steps.find(step => step.name === 'Upload Ui Jest suite inventory').with['retention-days']).toBe(1);
    expect(ui.steps.find(step => step.name === 'Upload ui-summary').with['retention-days']).toBe(1);
  });

  test.each([
    ['GITHUB_RUN_ID', undefined],
    ['GITHUB_RUN_ID', '01'],
    ['GITHUB_SHA', undefined],
    ['GITHUB_SHA', 'A'.repeat(40)],
  ])('rejects invalid Ui Jest run context when %s is %p', (key, value) => {
    const gate = workflow.jobs['ci-gate'].steps.find(step => step.name === 'Require complete Ui Jest shard results');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-context-'));
    const output = path.join(cwd, 'output');
    const env = {
      ...process.env, GITHUB_RUN_ID: '1', GITHUB_SHA: 'a'.repeat(40), JEST_SHARD: '1/2',
      UI_REQUESTED: 'true', GITHUB_OUTPUT: output, [key]: value,
    };
    const context = { run: env.GITHUB_RUN_ID, sha: env.GITHUB_SHA };
    const coverage = { count: 1, digest: 'b'.repeat(64) };
    const options = { cwd, env, encoding: 'utf8' };
    const invalidContext = { status: 1, stderr: expect.stringContaining('Invalid Ui Jest run ID or checkout SHA') };
    try {
      fs.mkdirSync(path.join(cwd, 'ci-reports'));
      const file = 'tests/ui/first.test.tsx';
      fs.writeFileSync(path.join(cwd, 'ci-reports/jest-results.ui.1-of-2.json'),
        JSON.stringify({ lane: 'ui', shard: '1/2', sha: context.sha, ok: true, suites: [{ file }] }));
      fs.writeFileSync(path.join(cwd, 'ci-reports/ui-progress.jsonl'),
        ['started', 'finished'].map(status => JSON.stringify({ file, status })).join('\n'));
      const producers = ['ui-jest-coverage.cjs', 'suite-coverage.cjs'].map(script =>
        spawnSync(process.execPath, [path.resolve(__dirname, '../../../scripts/ci-hosted', script)], options));
      const verified = spawnSync('bash', ['-c', gate.run], {
        ...options,
        env: {
          ...env, UI_SHARD_COUNT: '2',
          UI_INVENTORY: JSON.stringify({ ...context, shards: [coverage, coverage] }),
          UI_SHARDS: JSON.stringify({
            ui_shard_1: JSON.stringify({ ...context, ...coverage, shard: '1/2' }),
            ui_shard_2: JSON.stringify({ ...context, ...coverage, shard: '2/2' }),
          }),
        },
      });
      expect([...producers, verified]).toMatchObject([invalidContext, invalidContext, invalidContext]);
      expect(fs.existsSync(output)).toBe(false);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test.each([undefined, '01/2'])('rejects an invalid Ui Jest shard identifier %p', shard => {
    const script = path.resolve(__dirname, '../../../scripts/ci-hosted/ui-jest-coverage.cjs');
    const result = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_RUN_ID: '1', GITHUB_SHA: 'a'.repeat(40), JEST_SHARD: shard },
    });
    expect(result).toMatchObject({ status: 1, stderr: expect.stringContaining('Invalid Ui Jest shard identifier') });
  });

  test('shares UI setup while keeping always-on typecheck at t=0', () => {
    const ui = workflow.jobs.ui;
    const detect = ui.steps.find(step => step.id === 'typecheck-subject');
    const typecheck = ui.steps.find(step => step.name === 'Typecheck present apps in parallel');
    expect(ui.permissions ?? workflow.permissions).toEqual({ contents: 'read' });
    expect(ui.needs).toEqual(['policy-base']);
    expect(ui.steps.find(step => step.id === 'self_gate').run).toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/self-gate.cjs" --with-tia');
    expect(detect.if).toBe('${{ !cancelled() && matrix.shard == 1 }}');
    expect(detect.run).toBe('node scripts/ci-hosted/tasks.cjs detect typecheck');
    expect(ui.steps.find(step => step.id === 'subject').if)
      .toBe("steps.self_gate.outputs.ui != 'false' || steps.typecheck-subject.outputs.present == 'true'");
    expect(typecheck.if)
      .toBe("${{ !cancelled() && steps.install.outcome == 'success' && steps.typecheck-subject.outputs.present == 'true' }}");
    expect(typecheck['continue-on-error']).toBeUndefined();
  });

  test.each([
    ['rejects a passing suite without a report', 0, false, 1],
    ['prints the summary for a passing suite with a report', 0, true, 0],
    ['preserves the suite failure without a report', 23, false, 0],
  ])('Landing speed reporting %s', (_name, suiteStatus, hasReport, reportStatus) => {
    const { steps, env, 'continue-on-error': allowFailure } = workflow.jobs.e2e;
    const suite = steps.find(step => step.id === 'landing_e2e');
    const reporter = steps.find(step => step.name === 'Report Landing speed measurements');
    expect(steps.indexOf(reporter)).toBe(steps.indexOf(suite) + 1);
    expect(reporter.if).toBe("${{ !cancelled() && (steps.landing_e2e.outcome == 'success' || steps.landing_e2e.outcome == 'failure') }}");
    expect(reporter.env.LANDING_E2E_OUTCOME).toBe('${{ steps.landing_e2e.outcome }}');
    expect([allowFailure, suite['continue-on-error'], reporter['continue-on-error']]).toEqual([
      undefined, undefined, undefined,
    ]);
    expect(workflow.jobs['ci-gate'].needs).toContain('e2e');

    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-speed-report-'));
    try {
      const p75 = { lcpMs: 1000, inpMs: 30 };
      const summary = {
        screen: 'landing-speed-p75', route: '/', viewport: '1440x900', sampleCount: 2, p75,
        budget: { lcpMs: 2500, inpMs: 200, toleranceRatio: 0.1 },
        limit: { lcpMs: 2750, inpMs: 220 },
      };
      if (hasReport) {
        const { sampleCount, ...evidence } = summary;
        const directory = path.join(fixture, env.SPEED_EVIDENCE_DIR);
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'speed--root.json'),
          JSON.stringify({ ...evidence, runs: Array(sampleCount).fill(p75) }));
      }
      const run = (source, stepEnv = {}) => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', source], {
        cwd: fixture, encoding: 'utf8', timeout: 5000, windowsHide: true,
        env: { ...process.env, ...env, ...stepEnv, BASH_ENV: '' },
      });

      // Stub the browser command. Actions records the two real shell steps independently.
      const stubBin = path.join(fixture, 'bin');
      fs.mkdirSync(stubBin, { recursive: true });
      fs.writeFileSync(path.join(stubBin, 'node'), '#!/usr/bin/env bash\nexit "$FIXTURE_SUITE_STATUS"\n', { mode: 0o755 });
      const producer = run(suite.run,
        { FIXTURE_SUITE_STATUS: String(suiteStatus), PATH: `${stubBin}${path.delimiter}${process.env.PATH}` });
      expect(producer.error).toBeUndefined();
      expect(producer.status).toBe(suiteStatus);
      const result = run(reporter.run, { LANDING_E2E_OUTCOME: producer.status === 0 ? 'success' : 'failure' });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(reportStatus);
      expect(result.stderr).toBe(reportStatus === 1 ? 'Missing Landing speed measurements.\n' : '');
      if (hasReport) {
        const lines = result.stdout.trimEnd().split('\n');
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0])).toEqual(summary);
      } else {
        expect(result.stdout).toBe('');
      }
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('uploads Landing and Console V2 Playwright failure output only after a suite fails', () => {
    const { steps, 'timeout-minutes': timeout } = workflow.jobs.e2e;
    const landing = steps.find(step => step.run === 'exec node scripts/ci-hosted/browser-servers.cjs landing-e2e');
    const consoleSeed = steps.find(step => step.run === 'exec node scripts/ci-hosted/browser-servers.cjs console-seed');
    const upload = steps.find(step => step.name === 'Upload Playwright failure output');
    // Ratcheted under r57 max(3, ceil(p95 * 1.5)) from .github/ci-timings.json.
    expect(timeout).toBe(10);
    expect(landing.id).toBe('landing_e2e');
    expect(landing['timeout-minutes']).toBe(3);
    expect(consoleSeed.id).toBe('console_seed_e2e');
    expect(upload).toEqual({
      name: 'Upload Playwright failure output',
      id: 'upload_playwright_failures',
      'continue-on-error': true,
      if: "${{ failure() && (steps.landing_e2e.outcome == 'failure' || steps.console_seed_e2e.outcome == 'failure') }}",
      uses: 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
      with: {
        name: 'playwright-failures-${{ github.run_id }}-${{ github.run_attempt }}',
        path: 'test-results/landing/**/error-context.md\ntest-results/console-seed/**/error-context.md\n',
        'if-no-files-found': 'ignore',
        'retention-days': 1,
        'include-hidden-files': false,
      },
    });
    expect(steps.indexOf(upload)).toBeGreaterThan(steps.indexOf(consoleSeed));
  });

  test('reviews pull request dependencies at high severity inside the required append-only job', () => {
    const appendOnly = workflow.jobs['append-only'];
    const review = appendOnly.steps.find(step => step.name === 'Review dependency changes');
    expect(review).toBeDefined();
    expect(appendOnly.permissions ?? workflow.permissions).toEqual({ contents: 'read' });
    expect(review).toEqual({
      name: 'Review dependency changes',
      if: "github.event_name == 'pull_request' && !cancelled() && steps.pr-base.outputs.base != ''",
      'timeout-minutes': 1,
      uses: expect.stringMatching(/^actions\/dependency-review-action@[a-f0-9]{40}$/),
      with: {
        'fail-on-severity': 'high',
        'base-ref': '${{ steps.pr-base.outputs.base }}',
        'head-ref': '${{ github.event.pull_request.head.sha }}',
      },
    });
    expect(workflow.jobs['ci-gate'].needs).toContain('append-only');
  });

  test('scans both CodeQL categories from the consolidated scheduled workflow', () => {
    const scheduled = readWorkflow('scheduled-security-health.yml');
    const { codeql } = scheduled.jobs;
    expect(Object.keys(scheduled.on)).toEqual(['schedule', 'workflow_dispatch']);
    expect(workflowSource('scheduled-security-health.yml')).not.toContain('pull_request');
    expect(scheduled.on.schedule).toHaveLength(1);
    expect(scheduled.on.workflow_dispatch.inputs.deep_checks).toMatchObject({ type: 'boolean', default: true });
    expect(scheduled.permissions).toEqual({});
    expect(scheduled.concurrency.group).toBe('scheduled-security-health-${{ github.ref }}');
    expect(scheduled.concurrency['cancel-in-progress']).toBe(false);
    expect(codeql.if).toContain("github.repository == 'MasarX/masarx-platform'");
    expect(codeql.if).toContain("github.ref == 'refs/heads/main'");
    expect(codeql.permissions).toEqual({ contents: 'read', 'security-events': 'write' });
    expect(codeql.strategy['max-parallel']).toBeUndefined();
    expect(codeql.steps.map(step => step.uses)).toEqual([
      expect.stringMatching(/^actions\/checkout@[a-f0-9]{40}$/),
      expect.stringMatching(/^github\/codeql-action\/init@[a-f0-9]{40}$/),
      expect.stringMatching(/^github\/codeql-action\/analyze@[a-f0-9]{40}$/),
    ]);
    expect(codeql.needs).toBeUndefined();
    expect(codeql.strategy.matrix).toEqual({
      language: ['javascript-typescript', 'actions'],
    });
    expect(codeql.steps.find(step => step.uses?.startsWith('github/codeql-action/analyze@')).with.category)
      .toBe('/language:${{ matrix.language }}');
    const deepHealth = scheduled.jobs['deep-health-security'];
    const securityGates = deepHealth.steps.find(step => step.name === 'Run repository security gates').run;
    expect(securityGates).toContain('--audit-file "$RUNNER_TEMP/npm-audit.json"');
    expect(securityGates).toContain('--baseline-file config/ci/security-audit-baseline.json');
    expect(securityGates).toContain('--summary-file "$RUNNER_TEMP/security-scan-summary.json"');
  });

  test('keeps the Console V2 Worker check reusable after PR trigger consolidation', () => {
    expect(readWorkflow('verify-console-v2-worker.yml').on).toEqual({ workflow_dispatch: null });
  });

  test('sets the Console V2 Worker timeout from the measured p95 under r57 max(3, ceil(p95 * 1.5))', () => {
    const { verify_console_v2_worker: sample } = require('../../../.github/ci-timings.json');
    const job = readWorkflow(path.basename(sample.workflow)).jobs['console-v2-worker'];
    expect(job['timeout-minutes']).toBe(Math.max(3, Math.ceil(sample.jobs['console-v2-worker'].p95_minutes * 1.5)));
  });

  test('loads the database result from the files that ci-gate checks out', () => {
    const { with: checkout } = workflow.jobs['ci-gate'].steps.find(step => step.id === 'database-policy');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-gate-checkout-'));
    try {
      for (const file of checkout['sparse-checkout'].trim().split('\n')) {
        fs.cpSync(file, path.join(root, file), { recursive: true });
      }
      const load = spawnSync(process.execPath, ['-e', "require('./scripts/ci-hosted/database-result.cjs')"], { cwd: root, encoding: 'utf8' });
      expect(load).toMatchObject({ status: 0, stderr: '' });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
