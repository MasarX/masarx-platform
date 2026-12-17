const fs = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');

jest.mock('../../../scripts/ci-hosted/target-policy.cjs', () => ({ git: jest.fn(), targetFile: () => '' }));

const workflowPath = path.resolve(__dirname, '../../../.github/workflows/main-fast-guard.yml');
const workflow = yaml.parse(fs.readFileSync(workflowPath, 'utf8'));

describe('main fast guard', () => {
  test('coalesces every main push without joining other workflow triggers', () => {
    expect(workflow.on).toEqual({ push: { branches: ['main'] } });
    expect(workflow.concurrency).toEqual({ group: 'main-fast-guard-${{ github.ref }}', 'cancel-in-progress': true });
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  test('runs only the four independent guard checks', () => {
    expect(Object.keys(workflow.jobs)).toEqual(['build', 'typecheck', 'fast-integration', 'targeted-pgtap']);
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      expect(job.needs).toBeUndefined();
      const install = job.steps.find(step => step.id === 'install');
      expect(install).toMatchObject({
        uses: './.github/actions/ci-workspace-dependencies',
      });
      if (jobId === 'targeted-pgtap') {
        expect(install.with).toEqual({ 'restore-only': 'true' });
      } else {
        expect(install.with).toBeUndefined();
      }
    }
  });

  test('names failed or cancelled checks and caps work steps below the job deadline', () => {
    const { main_fast_guard: sample } = require('../../../.github/ci-timings.json');
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      const cap = Math.max(3, Math.ceil(sample.jobs[jobId].p95_minutes * 1.5));
      expect(job['timeout-minutes']).toBeGreaterThan(0);
      expect(job['timeout-minutes']).toBeLessThanOrEqual(cap);
      const summary = job.steps.at(-1);
      expect(summary).toMatchObject({
        if: '${{ failure() || cancelled() }}',
        env: { STATUS: '${{ job.status }}' },
        run: expect.stringContaining('"$GITHUB_STEP_SUMMARY"'),
      });
      expect(summary.run).toContain('"$STATUS" "$GITHUB_JOB"');
      for (const step of job.steps.slice(0, -1).filter(step => step.id === 'install' || step.run)) {
        expect(step['timeout-minutes']).toBeGreaterThan(0);
        expect(step['timeout-minutes']).toBeLessThan(job['timeout-minutes']);
      }
    }
  });
});

const integrationFiles = [
  'tests/integration/api-caller-auth.test.js',
  'tests/integration/label/layout-lint.test.js',
];

function assertGuard(candidate) {
  expect(candidate.permissions).toEqual({ contents: 'read' });
  expect(candidate.env.NPM_CONFIG_IGNORE_SCRIPTS).toBe('true');
  const { build, 'fast-integration': integration, 'targeted-pgtap': targetedPgtap } = candidate.jobs;
  expect(build.strategy).toEqual({ 'fail-fast': false, matrix: { surface: ['console', 'portal-landing'] } });
  for (const [surface, commands] of [
    ['console', ['build apps/console', 'build --workspace @masarx/console-v2']],
    ['portal-landing', ['build apps/portal', 'build landing']],
  ]) {
    const condition = `\${{ !cancelled() && steps.install.outcome == 'success' && matrix.surface == '${surface}' }}`;
    const runs = build.steps.filter(step => step.if === condition).map(step => step.run.trim());
    for (const command of commands) expect(runs.some(run => run.endsWith(command))).toBe(true);
  }
  for (const [jobId, job] of Object.entries(candidate.jobs)) {
    if (jobId === 'targeted-pgtap') {
      expect(job.permissions).toEqual({ contents: 'read', actions: 'read' });
    } else {
      expect(job.permissions).toBeUndefined();
    }
    expect(job.if).toBeUndefined();
    expect(job['timeout-minutes']).toBeLessThanOrEqual(job === build ? 4 : job === targetedPgtap ? 10 : 3);
    for (const item of [job, ...job.steps]) {
      expect(item['continue-on-error'] ?? false).toBe(false);
      expect(item.env?.NPM_CONFIG_IGNORE_SCRIPTS ?? 'true').toBe('true');
    }
  }
  const selectIndex = targetedPgtap.steps.findIndex(step => step.id === 'select');
  const setupNodeIndex = targetedPgtap.steps.findIndex(step => step.uses?.startsWith('actions/setup-node@'));
  const installIndex = targetedPgtap.steps.findIndex(step => step.id === 'install');
  const imagesIndex = targetedPgtap.steps.findIndex(step => step.uses === './.github/actions/ci-pgtap-images');
  const runIndex = targetedPgtap.steps.findIndex(step => step.id === 'pgtap');
  expect(selectIndex).toBeGreaterThan(-1);
  expect(selectIndex).toBeLessThan(setupNodeIndex);
  expect(setupNodeIndex).toBeLessThan(installIndex);
  expect(installIndex).toBeLessThan(imagesIndex);
  expect(imagesIndex).toBeLessThan(runIndex);
  expect(targetedPgtap.steps[selectIndex]).toMatchObject({
    env: { BEFORE: '${{ github.event.before }}', GITHUB_TOKEN: '${{ github.token }}' },
    run: 'node scripts/ci-hosted/tier2-pgtap.cjs select "$BEFORE"',
  });
  expect(targetedPgtap.steps[selectIndex].if).toBeUndefined();
  expect(targetedPgtap.steps[imagesIndex]).toMatchObject({
    if: "${{ !cancelled() && steps.select.outputs.run == 'true' }}",
    with: { integration: 'false' },
  });
  expect(targetedPgtap.steps[runIndex]).toMatchObject({
    if: "${{ !cancelled() && steps.select.outputs.run == 'true' }}",
    env: {
      PGTAP_ONLY_FILES: '${{ steps.select.outputs.files }}',
      NPM_CONFIG_CACHE: '${{ runner.temp }}/npm-cache',
      WORKSPACE_CACHE_HIT: '${{ steps.install.outputs.workspace-cache-hit }}',
      TIER2_PGTAP_JOB_TIMEOUT_MINUTES: '10',
    },
    run: 'node scripts/ci-hosted/tier2-pgtap.cjs run',
  });
  expect(integration.env.JEST_RETRY_TIMES).toBe('0');
  const [checkout, migrations] = integration.steps;
  expect(checkout.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
  expect(checkout.with).toEqual({
    ref: '${{ github.sha }}',
    'persist-credentials': false,
    'fetch-depth': "${{ github.job == 'fast-integration' && 2 || 1 }}",
  });
  expect(migrations).toMatchObject({
    env: { BEFORE: '${{ github.event.before }}' },
    run: 'node scripts/ci-hosted/migrations.cjs --push "$BEFORE"',
  });
  for (const step of integration.steps.slice(0, -1)) expect(step.if).toBeUndefined();
  const run = integration.steps.at(-2).run.replace(/\\\s+/g, '').trim();
  expect(run).toBe(['node scripts/ci-hosted/jest.cjs integration --runTestsByPath', ...integrationFiles].join(' '));
}

describe('main fast guard enforcement', () => {
  test('keeps every leg blocking and checks migrations before installing dependencies', () => {
    assertGuard(workflow);
  });

  test.each([
    ['removed Console leg', jobs => jobs.build.strategy.matrix.surface.shift()],
    ['removed Portal and Landing leg', jobs => jobs.build.strategy.matrix.surface.pop()],
    ['excluded matrix leg', jobs => { jobs.build.strategy.matrix.exclude = [{ surface: 'console' }]; }],
    ['missing build command', jobs => { jobs.build.steps = jobs.build.steps.filter(step => !step.run?.endsWith('build landing')); }],
    ['removed migration check', jobs => jobs['fast-integration'].steps.splice(1, 1)],
    ['conditional migration check', jobs => { jobs['fast-integration'].steps[1].if = 'false'; }],
    ['optional migration check', jobs => { jobs['fast-integration'].steps[1]['continue-on-error'] = true; }],
    ['optional build', jobs => { jobs.build['continue-on-error'] = true; }],
    ['optional integration run', jobs => { jobs['fast-integration'].steps.at(-2)['continue-on-error'] = true; }],
    ['write permission', jobs => { jobs.typecheck.permissions = { contents: 'write' }; }],
    ['targeted pgTAP write permission', jobs => { jobs['targeted-pgtap'].permissions = { contents: 'write', actions: 'read' }; }],
    ['optional targeted pgTAP run', jobs => { jobs['targeted-pgtap'].steps.find(step => step.id === 'pgtap')['continue-on-error'] = true; }],
    ['enabled npm scripts', jobs => { jobs.build.env.NPM_CONFIG_IGNORE_SCRIPTS = 'false'; }],
    ['inflated job deadline', jobs => { jobs['fast-integration']['timeout-minutes'] = 5; }],
    ['inflated targeted pgTAP deadline', jobs => { jobs['targeted-pgtap']['timeout-minutes'] = 11; }],
  ])('rejects a workflow with %s', (_label, mutate) => {
    const candidate = structuredClone(workflow);
    mutate(candidate.jobs);
    expect(() => assertGuard(candidate)).toThrow();
  });
});

describe('main push migration check', () => {
  const { git } = require('../../../scripts/ci-hosted/target-policy.cjs');
  const { checkPush } = require('../../../scripts/ci-hosted/migrations.cjs');
  const parent = 'a'.repeat(40);
  const latest = 'supabase/migrations/20261201090000_landed.sql';
  const older = 'supabase/migrations/20261201080000_stale.sql';
  const next = 'supabase/migrations/20261201100000_next.sql';

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    git.mockReset().mockReturnValueOnce(parent);
  });
  afterEach(() => jest.restoreAllMocks());

  function delta(status, file, baseFile = latest) {
    git.mockReturnValueOnce(baseFile + '\0')
      .mockReturnValueOnce([status, file, ''].join('\0'))
      .mockReturnValueOnce(status === 'D' ? '' : `100644 blob abc\t${file}\0`)
      .mockReturnValueOnce(Buffer.from('abc blob 1\nx\n'));
  }

  test.each([
    ['out-of-order addition', 'A', older, 'Migration order check failed'],
    ['modification', 'M', latest, 'Migration append-only check failed'],
    ['deletion', 'D', latest, 'Migration append-only check failed'],
  ])('fails on %s after a squash lands', (_label, status, file, error) => {
    delta(status, file);
    expect(() => checkPush(parent)).toThrow(error);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(file));
  });

  test.each([['regular', parent], ['empty', ''], ['zero', '0'.repeat(40)]])(
    'accepts a strictly newer migration with a %s before SHA', (_label, before) => {
      delta('A', next);
      checkPush(before);
      expect(git).toHaveBeenCalledWith(['rev-parse', '--verify', 'HEAD~1^{commit}']);
      expect(git).toHaveBeenCalledWith(['diff', '--no-renames', '--name-status', '-z', parent, 'HEAD', '--', 'supabase/migrations/']);
    },
  );

  test('checks both commits when a push adds migrations in reverse order', () => {
    const base = 'b'.repeat(40);
    const head = 'c'.repeat(40);
    git.mockReturnValueOnce('false').mockReturnValueOnce(`${parent}\n${head}\n`).mockReturnValueOnce(base);
    delta('A', next, older);
    git.mockReturnValueOnce(next + '\0').mockReturnValueOnce(['A', latest, ''].join('\0'));
    expect(() => checkPush(base)).toThrow('Migration order check failed');
    expect(git).toHaveBeenCalledWith(['diff', '--no-renames', '--name-status', '-z', parent, head, '--', 'supabase/migrations/']);
  });
});

describe('main fast integration execution proof', () => {
  const { collectedIds, evaluate } = require('../../../scripts/ci-hosted/jest.cjs');
  const { fileWall } = require('../../../scripts/ci-hosted/file-cost.cjs');
  const root = path.resolve(__dirname, '../../..');
  function report(collecting) {
    return {
      success: true, wasInterrupted: false, numTotalTestSuites: 2, numTotalTests: 3,
      fileWalls: collecting ? undefined : Object.fromEntries(integrationFiles.map(file => [path.join(root, file), fileWall(10, 20)])),
      testResults: integrationFiles.map((file, index) => ({
        name: path.join(root, file), status: collecting ? 'skipped' : 'passed',
        assertionResults: (index ? ['layout'] : ['access', 'claims']).map(fullName => ({
          fullName, status: collecting ? 'pending' : 'passed',
        })),
      })),
    };
  }
  function verify(result) {
    const expectedIds = collectedIds(report(true), integrationFiles, root);
    return evaluate(result, new Set(), 0, root, { expectedFiles: integrationFiles, expectedIds });
  }

  test('accepts the exact collected assertions in either suite order', () => {
    const result = report(false);
    result.testResults.reverse();
    expect(verify(result)).toMatchObject({ ok: true, cases: 3, skipped: 0 });
  });

  test.each([
    ['missing execution timings', result => { delete result.fileWalls; }, 'INVALID_FILE_WALL_TIMES'],
    ['zero execution', result => { result.testResults = []; }, 'NO_EXECUTED_ASSERTIONS'],
    ['missing file', result => result.testResults.pop(), 'MISSING_TEST_FILES'],
    ['skipped case', (_, test) => { test.status = 'pending'; }, 'UNAUTHORIZED_SKIPS'],
    ['interrupted run', result => { result.wasInterrupted = true; }, 'INTERRUPTED_OR_INCOMPLETE_RUN'],
    ['same-count substitution', (_, test) => { test.fullName = 'different'; }, 'MISSING_TEST_IDS'],
    ['duplicate for missing', (_, test) => { test.fullName = 'claims'; }, 'DUPLICATE_TEST_IDENTITIES'],
  ])('rejects %s even on exit zero', (_label, mutate, reason) => {
    const result = report(false);
    mutate(result, result.testResults[0].assertionResults[0]);
    expect(verify(result)).toMatchObject({ ok: false, reasons: expect.arrayContaining([reason]) });
  });

  test('refuses an incomplete discovery pass', () => {
    const inventory = report(true);
    inventory.testResults.pop();
    expect(() => collectedIds(inventory, integrationFiles, root)).toThrow('Incomplete Jest collection');
  });
});
