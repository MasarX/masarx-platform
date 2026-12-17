const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { matrixAxisValues } = require('../../../scripts/ci-hosted/hosted-workflow-budget.cjs');
const {
  databaseCheckoutCondition, fullEvent, readWorkflow, workflow, workflowSource,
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
      expect(verify({ ...shards, ui_shard_1: JSON.stringify(later) }, inventory, '2').status).toBe(1);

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

  test('requires full-suite database coverage inside ci-gate after the trusted review verdict', () => {
    const gate = workflow.jobs['ci-gate'];
    const base = gate.steps.find(step => step.id === 'verdict-base');
    const baseCheckout = gate.steps.find(step => step.id === 'verdict-checkout');
    const metadata = gate.steps.find(step => step.id === 'pr-metadata');
    const contextBudget = gate.steps.find(step => step.id === 'context-budget');
    const checkout = gate.steps.find(step => step.id === 'database-checkout');
    const verdict = gate.steps.find(step => step.id === 'review-verdict');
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
    expect(verdict.run).toContain('jq --arg base "$VERDICT_BASE" \'.pull_request.base.sha = $base\'');
    expect(verdict.run.trimEnd().split('\n').at(-1)).toBe('node scripts/ci-hosted/review-verdict.cjs');
    expect(baseCheckout.if).toBe('${{ !cancelled() && steps.verdict-base.outcome == \'success\' }}');
    expect(metadata.if).toBe('${{ !cancelled() && github.event_name == \'pull_request\' && steps.verdict-checkout.outcome == \'success\' }}');
    expect(metadata['continue-on-error']).toBeUndefined();
    expect(metadata.run).toContain('[[ -s scripts/ci-hosted/pr-metadata-check.cjs && ! -L scripts/ci-hosted/pr-metadata-check.cjs ]]');
    expect(metadata.run).not.toContain('git fetch');
    expect(metadata.run).toContain('node scripts/ci-hosted/pr-metadata-check.cjs');
    expect(gate.steps.indexOf(metadata)).toBeGreaterThan(gate.steps.indexOf(baseCheckout));
    expect(gate.steps.indexOf(metadata)).toBeLessThan(gate.steps.indexOf(checkout));
    expect(contextBudget.if).toBe('${{ !cancelled() && steps.verdict-checkout.outcome == \'success\' }}');
    expect(contextBudget['continue-on-error']).toBeUndefined();
    expect(contextBudget.env).toEqual({
      GITHUB_TOKEN: '${{ github.token }}',
      CONTEXT_BUDGET_BASE: '${{ env.VERDICT_BASE }}',
    });
    expect(contextBudget.run).toContain('[[ -s scripts/ci-hosted/context-budget-check.cjs && ! -L scripts/ci-hosted/context-budget-check.cjs ]]');
    expect(contextBudget.run).not.toContain('git fetch');
    expect(contextBudget.run).toContain('node scripts/ci-hosted/context-budget-check.cjs');
    expect(gate.steps.indexOf(contextBudget)).toBeGreaterThan(gate.steps.indexOf(baseCheckout));
    expect(gate.steps.indexOf(contextBudget)).toBeLessThan(gate.steps.indexOf(checkout));
    expect(verdict.if).toBe('${{ !cancelled() && steps.verdict-checkout.outcome == \'success\' }}');
    expect(gate.steps.indexOf(checkout)).toBeGreaterThan(gate.steps.indexOf(verdict));
    expect(gate.steps.some(step => /^actions\/cache[/@]/.test(step.uses ?? ''))).toBe(false);
    const setupNode = gate.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
    expect(setupNode.with['package-manager-cache']).toBe(false);
    expect(setupNode.with.cache).toBeUndefined();
    expect(gate.env.DATABASE_PRESENT).toBe('${{ needs.database-build.outputs.present || needs.database-replay-build.outputs.present }}');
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
    expect(ui.needs).toBeUndefined();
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

  test('uploads screened Landing and Console V2 Playwright output only after a suite fails', () => {
    const { steps, 'timeout-minutes': timeout } = workflow.jobs.e2e;
    const landing = steps.find(step => step.run === 'exec node scripts/ci-hosted/browser-servers.cjs landing-e2e');
    const consoleSeed = steps.find(step => step.run === 'exec node scripts/ci-hosted/browser-servers.cjs console-seed');
    const screen = steps.find(step => step.name === 'Screen Playwright failure output');
    const upload = steps.find(step => step.name === 'Upload Playwright failure output');
    // Ratcheted under r57 max(3, ceil(p95 * 1.5)) from .github/ci-timings.json.
    expect(timeout).toBe(10);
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
      id: 'upload_playwright_failures',
      'continue-on-error': true,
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

  test('scans both CodeQL categories on main, scheduled, manual and nightly runs', () => {
    const codeql = readWorkflow('codeql.yml');
    const { analyze } = codeql.jobs;
    expect(Object.keys(codeql.on)).toEqual(['push', 'schedule', 'workflow_dispatch', 'workflow_call']);
    expect(workflowSource('codeql.yml')).not.toContain('pull_request');
    expect(codeql.on.push.branches).toEqual(['main']);
    expect(codeql.on.schedule).toHaveLength(1);
    expect(codeql.on.workflow_call).toBeNull();
    expect(codeql.concurrency.group).toBe('codeql-${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}');
    expect(codeql.concurrency['cancel-in-progress']).toBe(false);
    expect(codeql.jobs.changes).toBeUndefined();
    expect(codeql.jobs['cache-maintenance'].steps[0].with).toEqual({
      ref: 'refs/heads/main', 'persist-credentials': false,
    });
    expect(analyze.steps.map(step => step.uses)).toEqual([
      expect.stringMatching(/^actions\/checkout@[a-f0-9]{40}$/),
      expect.stringMatching(/^github\/codeql-action\/init@[a-f0-9]{40}$/),
      expect.stringMatching(/^github\/codeql-action\/analyze@[a-f0-9]{40}$/),
    ]);
    expect(analyze.needs).toBeUndefined();
    expect(analyze.if).toBe('${{ !cancelled() }}');
    expect(analyze.strategy.matrix).toEqual({
      language: ['javascript-typescript', 'actions'],
    });
    expect(analyze.strategy['max-parallel']).toBe("${{ github.workflow != 'CodeQL' && 1 || 2 }}");
    expect(analyze.steps.find(step => step.uses?.startsWith('github/codeql-action/analyze@')).with.category)
      .toBe('/language:${{ matrix.language }}');
  });

  test('routes the Console V2 Worker check from build and imported workspace inputs', () => {
    const paths = readWorkflow('verify-console-v2-worker.yml').on.pull_request.paths;
    expect(paths.indexOf('apps/console-v2/**')).toBeLessThan(paths.indexOf('!apps/console-v2/scripts/lint-capabilities.mjs'));
    expect(paths).toEqual(expect.arrayContaining(['packages/api/**', 'packages/auth/**', 'packages/config/**', 'packages/ui/**']));
  });

  test('sets the Console V2 Worker timeout from the measured p95 under r57 max(3, ceil(p95 * 1.5))', () => {
    const { verify_console_v2_worker: sample } = require('../../../.github/ci-timings.json');
    const job = readWorkflow(path.basename(sample.workflow)).jobs['console-v2-worker'];
    expect(job['timeout-minutes']).toBe(Math.max(3, Math.ceil(sample.jobs['console-v2-worker'].p95_minutes * 1.5)));
  });

  test('uses PR-only concurrency cancellation in pr-hygiene.yml', () => {
    const hygiene = readWorkflow('pr-hygiene.yml');
    expect(hygiene.concurrency).toEqual({
      group: '${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}',
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
    });
  });
});
