'use strict';

const {
  assertMainWorkflowContract, coverageErrors, nightlyPlan, verifyNightlyPlan, verifyBrowserInventory,
} = require('../../../scripts/ci-hosted/suite-coverage.cjs');

const plan = nightlyPlan();
const extended = ({ main }) => main.jobs['extended-tests'];
const producer = input => extended(input).steps.find(step => step.run?.includes('nightly-full.sh'));

test('requires the scheduled, gated nightly jobs and both browser shards', () => {
  expect(() => verifyNightlyPlan(plan)).not.toThrow();
  expect(require('../../../config/ci/test-suite-quarantine.json')).toEqual([]);
});

test('requires full CI coverage and keeps main off pull_request triggers', () => {
  const valid = { on: { push: {} }, jobs: { 'ci-gate': { env: { FULL_CI_REQUESTED: 'true' } } } };
  expect(() => assertMainWorkflowContract(valid)).not.toThrow();
  expect(() => assertMainWorkflowContract({ ...valid, on: { pull_request: {} } }))
    .toThrow('main.yml must not define a pull_request trigger');
  expect(() => assertMainWorkflowContract({ ...valid, jobs: { 'ci-gate': { env: { FULL_CI_REQUESTED: 'false' } } } }))
    .toThrow('ci-gate must require FULL_CI_REQUESTED to be true');
});

test.each([
  ['schedule', input => { delete input.main.on.schedule; }],
  ['suite lane', input => { extended(input).if = extended(input).if.replace("'train'", "'other'"); }],
  ['matrix shard', input => { extended(input).strategy.matrix.shard.pop(); }],
  ['command step', input => { extended(input).steps = extended(input).steps.filter(step => step !== producer(input)); }],
  ['gate dependency', input => { input.main.jobs['main-gate'].needs = ['admit', 'ci-gate']; }],
  ['gate success condition', input => { input.main.jobs['main-gate'].steps[0].run = 'true'; }],
  ['optional job', input => { extended(input)['continue-on-error'] = true; }],
  ['optional step', input => { producer(input)['continue-on-error'] = true; }],
  ['skipped step', input => { producer(input).if = 'false'; }],
  ['launcher', input => { input.full = input.full.replace('nightly-suites.sh', 'missing.sh'); }],
  ['filtered script', input => { input.scripts['test:e2e'] += ' --grep @smoke'; }],
  ['hidden Vitest filter', input => { input.visual.test += ' -t narrow'; }],
  ['extra seed filter', input => { input.visual['test:e2e:console:seed'] += ' --grep smoke'; }],
  ['hidden browser filter', input => { input.runner = input.runner.replace('test:a11y --', 'test:a11y -- --grep smoke'); }],
  ['unrelated visual config', input => { input.visual['test:visual:update'] = 'playwright test'; }],
])('rejects broken nightly wiring: %s', (_label, mutate) => {
  const input = JSON.parse(JSON.stringify(plan));
  mutate(input);
  expect(() => verifyNightlyPlan(input)).toThrow();
});

test.each([
  'local reporters=list,json', 'nightly-browser-reporter.cjs', '--forbid-only --retries=0',
  '--project=console', '--project=portal', '--project=a11y', '--project=shared',
  'npm run test:e2e:fieldops --', 'npm run test:e2e:fieldops-mobile --', 'FIELDOPS_PWA_SMOKE=1',
  "find apps/console-v2/tests/visual", 'node scripts/ci-hosted/tasks.cjs visual-compare', 'if has_console_v2_visual_specs; then', 'browser-accounts "$browser_accounts"',
])('requires the executable nightly command containing %s', command => {
  const runner = plan.runner.replace(command, 'removed');
  expect(() => verifyNightlyPlan({ ...plan, runner })).toThrow();
});

test.each([
  'tests/e2e/unknown.spec.ts', 'tests/fieldops-e2e/nested/unknown.spec.ts',
  'apps/console-v2/tests/visual/new.spec.ts', 'apps/console-v2/tests/visual/nested/new.spec.mjs',
])('rejects a missing spec even with another file listed: %s', spec => {
  expect(() => verifyBrowserInventory([spec], new Set(['tests/e2e/other.spec.ts']))).toThrow(spec);
  expect(() => verifyBrowserInventory([spec], new Set([spec]))).not.toThrow();
});

test('an expired exemption blocks even when its selector still matches', () => {
  const file = 'tests/example/new.test.js';
  const row = { owner: 'MasarX QA', reason: 'Example', expires: '2026-12-17', match: [file] };
  expect(coverageErrors([file], new Set(), [row], '2026-12-18')).toEqual(['Expired quarantine (2026-12-17): ' + file]);
});

describe('nightly fixture for role-generated Playwright cases', () => {
  const { browserAccounts, seedBrowserAccounts, runBrowserAccounts } = require('../../../scripts/ci/nightly-local.cjs');
  const { origin, ports } = require('../../../scripts/ci-hosted/preview-sweep-fixture.cjs');
  const status = {
    API_URL: origin(ports.fixture), DB_URL: 'postgresql://127.0.0.1:54322/postgres',
    ANON_KEY: 'listing', SERVICE_ROLE_KEY: 'fixture',
  };

  test('refuses remote identity provisioning', async () => {
    await expect(seedBrowserAccounts({ ...status, API_URL: 'https://example.invalid' }, 'unused'))
      .rejects.toThrow('remote_dsn_rejected');
  });

  test('lists the same role-generated cases with fresh passwords', () => {
    const first = browserAccounts();
    const second = browserAccounts();
    expect(first.mode).toBe('ephemeral');
    expect(first.users).toEqual(second.users);
    expect(first.users.map(user => [user.user_type, user.scope_type])).toEqual([
      ['super_admin', 'platform'], ['ops_admin', 'tenant'], ['client_admin', 'client'], ['sender_user', 'sender'],
      ['account_manager', 'tenant'], ['client_admin', 'client'],
    ]);
    expect(first.users.map(user => user.email.split('-')[0])).toEqual([
      'super_admin', 'ops_admin', 'client_admin', 'sender_user', 'account_manager', 'client_reader',
    ]);
    expect(first.password.length).toBeGreaterThanOrEqual(32);
    expect(first.password === second.password).toBe(false);
  });

  test('publishes only after all scoped users and their shipments have been provisioned', async () => {
    const result = { status: 'shipment_created', shipment_id: 'shipment', workflow_run_id: 'run' };
    const existing = { resource: 'shipments', id: 'existing', href: '/console/resources/shipments' };
    const navigation = { apps: { console: { sections: [{ items: [existing] }] }, portal: { sections: [] } } };
    const capabilities = ['labels.read', 'shipments.read'];
    const readerCapabilities = jest.fn(() => capabilities);
    const labelJobId = jest.fn(() => 'job');
    const query = jest.fn(async (sql, args) => {
      if (sql.includes('ui_me_v1')) return { rows: [{ capabilities: readerCapabilities() }] };
      if (sql.includes('FROM public.settings')) return { rows: [{ value: structuredClone(navigation), schema_version: 1 }] };
      if (sql.includes('ui_create_shipment_v1')) return { rows: [{ result }] };
      if (sql.includes('request_label_generation')) return { rows: [{ id: labelJobId() }] };
      if (sql.includes('ui_list_resource_v1')) {
        return { rows: [{ payload: { items: [{ id: { labels: 'label', label_jobs: 'job' }[args[0]] ?? 'shipment' }] } }] };
      }
      return { rows: [] };
    });
    const setAuthContext = jest.fn();
    const db = { connect: jest.fn(), end: jest.fn(), query };
    const createUser = jest.fn();
    const setFixtureUserPolicyCapabilities = jest.fn();
    const createLabel = jest.fn(async () => ({ id: 'label' }));
    let userId = 0;
    const provision = jest.fn(async () => ({ data: { user: { id: 'synthetic-' + ++userId } } }));
    jest.doMock('pg', () => ({ Client: jest.fn(() => db) }));
    jest.doMock('@supabase/supabase-js', () => ({
      createClient: () => ({ auth: { admin: { createUser: provision } } }),
    }));
    jest.doMock('../../integration/helpers/tenant-utils', () => ({
      createOrganization: () => ({ id: 'organization' }), createClient: () => ({ id: 'client', slug: 'nightly' }),
      createSender: () => 'sender', createUser, setAuthContext, createLabel, setFixtureUserPolicyCapabilities,
      withFixtureAdminContext: (client, operation) => operation(client),
    }));
    const write = jest.spyOn(require('node:fs'), 'writeFileSync').mockImplementation(() => {});
    try {
      await seedBrowserAccounts(status, 'manifest');
      expect(createUser.mock.calls.map(call => call[3])).toEqual([
        { id: 'synthetic-1', userType: 'super_admin', accessScopeType: 'platform', accessScopeId: null },
        { id: 'synthetic-2', userType: 'ops_admin', accessScopeType: 'tenant', accessScopeId: null },
        { id: 'synthetic-3', userType: 'client_admin', accessScopeType: 'client', accessScopeId: 'client' },
        { id: 'synthetic-4', userType: 'sender_user', accessScopeType: 'sender', accessScopeId: 'sender' },
        { id: 'synthetic-5', userType: 'account_manager', accessScopeType: 'tenant', accessScopeId: null, provisionRbac: false },
        { id: 'synthetic-6', userType: 'client_admin', accessScopeType: 'client', accessScopeId: 'client', provisionRbac: false },
      ]);
      expect(setFixtureUserPolicyCapabilities.mock.calls).toEqual([
        [db, 'organization', 'synthetic-5', ['shipments.read', 'labels.read'], { scopeType: 'tenant', scopeId: 'organization' }],
        [db, 'organization', 'synthetic-6', ['shipments.read', 'labels.read'], { scopeType: 'client', scopeId: 'client' }],
      ]);
      expect(query.mock.calls.map(([sql]) => sql.trim().split('(')[0])).toEqual([
        'BEGIN', expect.stringContaining('FROM public.settings'), 'SELECT public.upsert_settings_value_v1',
        'SELECT public.ui_create_shipment_v1', 'SELECT public.request_label_generation',
        ...Array(8).fill('SELECT public.ui_list_resource_v1'),
        'SELECT public.ui_me_v1', 'SELECT public.ui_list_resource_v1',
        'SELECT public.ui_list_resource_v1', 'SELECT public.ui_me_v1', 'SELECT public.ui_list_resource_v1',
        'SELECT public.ui_list_resource_v1', 'COMMIT',
      ]);
      const { console, portal } = JSON.parse(query.mock.calls[2][1][0]).apps;
      expect(console.sections[0].items).toEqual([existing]);
      expect(console.sections[1].items.map(item => item.resource)).toEqual(['labels']);
      expect(portal.sections[0].items.map(item => item.resource)).toEqual(['shipments', 'labels']);
      expect(query.mock.calls[3][1].slice(0, 2)).toEqual(['client', 'sender']);
      expect(createLabel).toHaveBeenCalledWith(db, { shipmentId: 'shipment' });
      expect(query.mock.calls.filter(([sql]) => sql.includes('ui_list_resource_v1')).map(([, args]) => args[0])).toEqual([
        'shipments', 'labels', 'shipments', 'labels', 'shipments', 'labels', 'shipments', 'shipments', 'labels',
        'shipments', 'labels', 'label_jobs',
      ]);
      expect(setAuthContext.mock.calls.map(([, id]) => id)).toEqual([
        'synthetic-2', 'synthetic-1', 'synthetic-1', 'synthetic-2', 'synthetic-2',
        'synthetic-3', 'synthetic-3', 'synthetic-4', 'synthetic-5', 'synthetic-5', 'synthetic-6', 'synthetic-6',
        'synthetic-6',
      ]);
      expect(write).toHaveBeenCalledWith('manifest', expect.any(String), { mode: 0o600, flag: 'wx' });
      const manifest = JSON.parse(write.mock.calls[0][1]);
      expect(manifest).toMatchObject({
        mode: 'ephemeral', organization: { id: 'organization' }, clients: [{ id: 'client', slug: 'nightly' }],
        senders: [{ id: 'sender', client_slug: 'nightly' }],
      });
      expect(manifest.users.map(user => user.user_type)).toEqual(browserAccounts().users.map(user => user.user_type));
      expect(manifest.users.map(user => user.auth_user_id)).toEqual(createUser.mock.calls.map(call => call[3].id));
      expect(manifest.users.every(user => user.email.endsWith('@example.invalid'))).toBe(true);
      expect(new Set(manifest.users.map(user => user.email)).size).toBe(6);
      expect(manifest.users.map(user => user.email)).toEqual(provision.mock.calls.map(([user]) => user.email));
      expect(provision.mock.calls.every(([user]) => user.password === manifest.password && user.email_confirm)).toBe(true);
      provision.mockResolvedValueOnce({ error: true });
      await expect(seedBrowserAccounts(status, 'manifest')).rejects.toThrow('Could not provision');
      query.mockRejectedValueOnce(new Error('fixture failure'));
      await expect(seedBrowserAccounts(status, 'manifest')).rejects.toThrow('fixture failure');
      result.status = 'failed';
      await expect(seedBrowserAccounts(status, 'manifest')).rejects.toThrow('Incomplete nightly browser shipment workflow');
      result.status = 'shipment_created';
      result.shipment_id = 'missing';
      await expect(seedBrowserAccounts(status, 'manifest')).rejects.toThrow('Missing nightly browser shipment sample');
      result.shipment_id = 'shipment';
      createLabel.mockResolvedValueOnce({ id: 'missing' });
      await expect(seedBrowserAccounts(status, 'manifest')).rejects.toThrow('Missing nightly browser label sample');
      labelJobId.mockReturnValueOnce('missing');
      await expect(seedBrowserAccounts(status, 'manifest')).rejects.toThrow('Missing nightly browser label job sample');
      capabilities.push('settings.request');
      await expect(seedBrowserAccounts(status, 'manifest')).rejects.toThrow('Unexpected nightly browser reader permissions');
      capabilities.pop();
      for (const grants of [['shipments.read'], ['*', 'labels.read'], [...capabilities, 'labels.download']]) {
        readerCapabilities.mockReturnValueOnce(capabilities).mockReturnValueOnce(grants);
        await expect(runBrowserAccounts(status, 'manifest')).rejects.toEqual(
          new Error('Nightly browser role provisioning failed at check ui_me_v1 for client reader: unexpected capabilities'));
      }
      const sensitive = manifest.users[5].email + ' ' + manifest.password;
      setFixtureUserPolicyCapabilities.mockResolvedValueOnce().mockRejectedValueOnce(
        Object.assign(new Error(sensitive), { severity: 'ERROR', code: '42501', detail: sensitive }));
      await expect(runBrowserAccounts(status, 'manifest')).rejects.toEqual(
        new Error('Nightly browser role provisioning failed at assign policy for client reader: SQLSTATE 42501'));
      provision.mockRejectedValueOnce(Object.assign(new Error(sensitive), { severity: 'ERROR', code: sensitive }));
      await expect(runBrowserAccounts(status, 'manifest')).rejects.toEqual(
        new Error('Nightly browser role provisioning failed at create Auth account for super_admin: operation error'));
      expect(write).toHaveBeenCalledTimes(1);
      expect(db.end).toHaveBeenCalledTimes(13);
    } finally {
      write.mockRestore();
    }
  });
});

describe('Playwright browser legs reconcile selected and terminal test IDs (#2371)', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { parse } = require('yaml');
  const { checkTerminalLegs } = require('../../../scripts/ci-hosted/suite-coverage.cjs');
  const { playwrightCases, reconcile, runPlaywright, summary } = require('../../../scripts/ci-hosted/playwright-terminal.cjs');

  const config = 'scripts/ci-hosted/example.config.cjs';
  const rootDir = path.resolve('tests/example');
  const report = (rows, extra = {}) => ({
    config: { rootDir }, errors: [], stats: {}, ...extra,
    suites: [{ file: 'a.spec.ts', specs: rows.map(([id, test]) => ({ id, title: 'case ' + id, file: 'a.spec.ts', tests: [test] })), suites: [] }],
  });
  const listed = ids => report(ids.map(id => [id, { projectName: 'chromium', results: [] }]), { stats: { skipped: ids.length } });
  const passed = (extra = {}) => ({ projectName: 'chromium', expectedStatus: 'passed', status: 'expected', results: [{ status: 'passed' }], ...extra });
  const planned = playwrightCases(listed(['a', 'b']), config, config);
  const reasons = (rows, exitCode = 0, extra) => reconcile(planned, report(rows, extra), exitCode, config).reasons;

  test('accepts exactly one passed terminal result for every selected ID', () => {
    expect(reconcile(planned, report([['b', passed()], ['a', passed()]]), 0, config))
      .toEqual({ planned: 2, executed: 2, reasons: [] });
  });

  test.each([
    ['missing', [['a', passed()]], ['MISSING_TEST_IDS']],
    ['unexpected', [['a', passed()], ['b', passed()], ['c', passed()]], ['UNEXPECTED_TEST_IDS']],
    ['other project', [['a', passed()], ['b', passed({ projectName: 'firefox' })]], ['MISSING_TEST_IDS', 'UNEXPECTED_TEST_IDS']],
    ['duplicate', [['a', passed()], ['a', passed()], ['b', passed()]], ['DUPLICATE_TEST_IDS']],
    ['skipped', [['a', passed()], ['b', passed({ status: 'skipped', results: [{ status: 'skipped' }] })]],
      ['MISSING_TEST_IDS', 'SKIPPED_TEST_IDS']],
    ['never started', [['a', passed()], ['b', passed({ status: 'skipped', results: [] })]], ['MISSING_TEST_IDS', 'SKIPPED_TEST_IDS']],
    ['interrupted', [['a', passed()], ['b', passed({ status: 'unexpected', results: [{ status: 'interrupted' }] })]],
      ['INTERRUPTED_TEST_IDS', 'MISSING_TEST_IDS']],
    ['retried', [['a', passed()], ['b', passed({ status: 'flaky', results: [{ status: 'failed' }, { status: 'passed' }] })]],
      ['MISSING_TEST_IDS', 'RETRIED_TEST_IDS']],
    ['failed', [['a', passed()], ['b', passed({ status: 'unexpected', results: [{ status: 'timedOut' }] })]], ['FAILED_TEST_IDS']],
    ['expected failure', [['a', passed()], ['b', passed({ expectedStatus: 'failed', results: [{ status: 'failed' }] })]],
      ['FAILED_TEST_IDS']],
  ])('rejects %s browser IDs', (_label, rows, expected) => {
    expect(reasons(rows)).toEqual(expected);
  });

  test('rejects effective Playwright project attempts even with one passing result', () => {
    const rows = [['a', passed()], ['b', passed()]];
    for (const options of [{ retries: 1 }, { repeatEach: 2 }, { repeatEach: 0 }, { retries: '0' }]) {
      const config = { rootDir, projects: [{ retries: 0, repeatEach: 1, ...options }] };
      expect(reasons(rows, 0, { config })).toContain('INVALID_PLAYWRIGHT_ATTEMPTS');
      expect(() => playwrightCases({ ...listed(['a', 'b']), config }, 'ui', 'en')).toThrow(/Playwright attempt/);
    }
    expect(reasons([['a', passed()], ['b', passed({ results: [{ status: 'passed', retry: 1 }] })]]))
      .toContain('RETRIED_TEST_IDS');
  });

  test('rejects run errors, a non-zero exit and a missing or malformed report', () => {
    const rows = [['a', passed()], ['b', passed()]];
    expect(reasons(rows, 0, { errors: [{ message: 'Timed out waiting 150s for the test suite to run' }] })).toEqual(['RUN_ERRORS']);
    expect(reasons(rows, 1)).toEqual(['PLAYWRIGHT_EXIT_NONZERO']);
    expect(reconcile(planned, null, 1, config).reasons)
      .toEqual(['MISSING_TERMINAL_REPORT', 'MISSING_TEST_IDS', 'PLAYWRIGHT_EXIT_NONZERO']);
    expect(reconcile(planned, { errors: [] }, 0, config).reasons).toEqual(['INVALID_TERMINAL_REPORT', 'MISSING_TEST_IDS']);
    expect(reconcile([], report([]), 0, config).reasons).toEqual(['EMPTY_PLANNED_TEST_IDS']);
    expect(reconcile([...planned, planned[0]], report(rows), 0, config).reasons).toEqual(['DUPLICATE_PLANNED_TEST_IDS']);
  });

  const workflowText = fs.readFileSync('.github/workflows/main.yml', 'utf8');
  const ci = parse(workflowText);
  const tasks = fs.readFileSync('scripts/ci-hosted/tasks.cjs', 'utf8');
  const browserServers = fs.readFileSync('scripts/ci-hosted/browser-servers.cjs', 'utf8');

  test('every public-ci browser leg uses the reconciling runner and prints its summary', () => {
    expect(() => checkTerminalLegs(ci, tasks, browserServers)).not.toThrow();
    const filters = [...workflowText.matchAll(/-e '\/(\^PLAYWRIGHT-TERMINAL [^']+)\/p'/g)].map(match => new RegExp(match[1]));
    const legs = ci.jobs.ui.steps.filter(step => step.run?.includes('scripts/ci-hosted/playwright-terminal.cjs -c'));
    expect(legs.map(step => step.id)).toEqual(['preview-sweep', 'console-journeys']);
    expect(filters).toHaveLength(legs.length);
    for (const filter of filters) {
      expect(summary({ planned: 24, executed: 24, reasons: [] })).toMatch(filter);
      expect(summary({ planned: 24, executed: 23, reasons: ['MISSING_TEST_IDS', 'SKIPPED_TEST_IDS'] })).toMatch(filter);
      expect('PLAYWRIGHT-TERMINAL planned=1 executed=1 failed case title').not.toMatch(filter);
    }
  });

  test.each([
    ['direct CLI', 'node node_modules/@playwright/test/cli.js test -c scripts/ci-hosted/preview-sweep.config.cjs 2>&1 |'],
    ['playwright cli alias', 'node node_modules/playwright/cli.js test -c scripts/ci-hosted/preview-sweep.config.cjs'],
    ['quoted CLI path', 'node "node_modules/@playwright/test/cli.js" test -c scripts/ci-hosted/preview-sweep.config.cjs'],
    ['single-quoted CLI alias', "node 'node_modules/playwright/cli.js' test -c scripts/ci-hosted/preview-sweep.config.cjs"],
    ['npx', 'npx playwright test --project=console'],
    ['npx scoped package', 'npx @playwright/test test -c scripts/ci-hosted/preview-sweep.config.cjs'],
    ['npm script', 'npm run test:e2e -- --project=console'],
    ['npm run-script', 'npm run-script test:e2e'],
    ['npm workspace flag before run', 'npm --workspace @masarx/console-v2 run test:e2e:console:seed'],
    ['npm short workspace flag before run', 'npm -w @masarx/console-v2 run test:visual'],
    ['npm prefix flag before run', 'npm --prefix apps/console-v2 run test:a11y'],
    ['version-pinned npx alias', 'npx playwright@1.65.1 test -c scripts/ci-hosted/preview-sweep.config.cjs'],
    ['version-pinned scoped package', 'npx @playwright/test@1.65.1 test -c scripts/ci-hosted/preview-sweep.config.cjs'],
    ['backtick-quoted CLI path', 'node `node_modules/playwright/cli.js` test -c scripts/ci-hosted/preview-sweep.config.cjs'],
    ['npm exec separator', 'npm exec playwright -- test -c scripts/ci-hosted/preview-sweep.config.cjs'],
    ['npm exec version-pinned separator', 'npm exec playwright@1.65.1 -- test -c scripts/ci-hosted/preview-sweep.config.cjs'],
    ['npm exec repeated separator', 'npm exec playwright -- -- test -c scripts/ci-hosted/preview-sweep.config.cjs'],
    ['npm exec scoped package separator', 'npm exec @playwright/test -- test -c scripts/ci-hosted/preview-sweep.config.cjs'],
    ['npm x alias separator', 'npm x playwright -- test -c scripts/ci-hosted/preview-sweep.config.cjs'],
    ['pnpm run script', 'pnpm run test:e2e'],
  ])('rejects a public-ci browser leg that bypasses reconciliation: %s', (_label, run) => {
    const mutated = structuredClone(ci);
    mutated.jobs.ui.steps.push({ run });
    expect(() => checkTerminalLegs(mutated, tasks)).toThrow('without terminal-ID reconciliation in ui');
  });

  test.each([
    ['terminal runner', 'node scripts/ci-hosted/playwright-terminal.cjs -c scripts/ci-hosted/preview-sweep.config.cjs'],
    ['browser install', 'node node_modules/@playwright/test/cli.js install chromium'],
  ])('allows non-bypass public-ci Playwright commands: %s', (_label, run) => {
    const mutated = structuredClone(ci);
    mutated.jobs.ui.steps.push({ run });
    expect(() => checkTerminalLegs(mutated, tasks)).not.toThrow();
  });

  test.each([
    ['direct CLI with -c', "run(process.execPath, [require.resolve('@playwright/test/cli'), 'test', '-c', config]);"],
    ['flag between test and -c', "run(process.execPath, [require.resolve('@playwright/test/cli'), 'test', '--workers=1', '-c', config]);"],
    ['option before test', "run(process.execPath, [require.resolve('@playwright/test/cli'), '-c', config, 'test']);"],
    ['default config without -c', "run(process.execPath, [require.resolve('@playwright/test/cli'), 'test']);"],
    ['aliased verb', "const verb = 'test'; run(process.execPath, [require.resolve('@playwright/test/cli'), verb, '-c', config]);"],
    ['playwright cli alias', "run(process.execPath, [require.resolve('playwright/cli'), 'test', '-c', config]);"],
    ['npx playwright', "run('npx', ['playwright', 'test']);"],
    ['npmScript test:e2e', "npmScript('test:e2e');"],
    ['npmScript test:a11y', "npmScript('test:a11y', 'apps/console-v2');"],
    ['npmScript test:visual', "npmScript('test:visual', 'apps/console-v2');"],
    ['npmScript test:e2e:console:seed', "npmScript('test:e2e:console:seed', 'apps/console-v2');"],
    ['bin path alias', "run('node_modules/.bin/playwright', ['test', '-c', config]);"],
    ['version-pinned npx', "run('npx', ['playwright@1.65.1', 'test']);"],
    ['template-literal quoting', 'run(`npx`, [`playwright`, `test`]);'],
    ['shell string', "spawnSync('npx playwright test', { shell: true });"],
    ['template-literal scoped CLI', 'run(process.execPath, [require.resolve(`@playwright/test/cli`), `test`]);'],
    ['second visual image run', "await visualRun('test:visual', []);"],
    ['unpinned Playwright image', "const otherImage = 'mcr.microsoft.com/playwright:v1.65.1-noble';"],
  ])('rejects a tasks.cjs browser command that bypasses reconciliation: %s', (_label, snippet) => {
    const bypass = tasks + '\n' + snippet + '\n';
    expect(() => checkTerminalLegs(ci, bypass, browserServers)).toThrow('tasks.cjs runs Playwright without terminal-ID reconciliation');
  });

  test('rejects a browser-servers.cjs command that bypasses reconciliation', () => {
    const bypass = browserServers + "\nrun(process.execPath, [require.resolve('@playwright/test/cli'), 'test', '-c', config]);\n";
    expect(() => checkTerminalLegs(ci, tasks, bypass)).toThrow('browser-servers.cjs runs Playwright without terminal-ID reconciliation');
  });

  describe('with a real Playwright run', () => {
    let dir;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'playwright-terminal-')); });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
    const write = spec => {
      const testModule = JSON.stringify(require.resolve('@playwright/test'));
      fs.writeFileSync(path.join(dir, 'example.spec.js'), `const { test } = require(${testModule});\n${spec}`);
      const file = path.join(dir, 'playwright.config.cjs');
      fs.writeFileSync(file, `module.exports = { testDir: __dirname, outputDir: 'results', retries: 0, workers: 1,
        reporter: [['line'], ...(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME ? [['json']] : [])] };`);
      return file;
    };
    const env = () => {
      const copy = { ...process.env };
      delete copy.JEST_WORKER_ID;
      delete copy.PLAYWRIGHT_JSON_OUTPUT_NAME;
      return copy;
    };

    test('proves every listed case reached a terminal result', async () => {
      const file = write("test('first', () => {});\ntest('second', () => {});");
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await expect(runPlaywright(file, { env: env() })).resolves.toEqual({ planned: 2, executed: 2, reasons: [] });
        expect(log).toHaveBeenCalledWith('PLAYWRIGHT-TERMINAL planned=2 executed=2 ok');
      } finally {
        log.mockRestore();
      }
    }, 60_000);

    test('fails a listed case that skips at runtime even when Playwright exits 0', async () => {
      const file = write("test('first', () => {});\ntest('second', () => { test.skip(true, 'runtime'); });");
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await expect(runPlaywright(file, { env: env() })).rejects.toThrow('MISSING_TEST_IDS, SKIPPED_TEST_IDS');
        expect(log).toHaveBeenCalledWith('PLAYWRIGHT-TERMINAL planned=2 executed=1 failed MISSING_TEST_IDS SKIPPED_TEST_IDS');
      } finally {
        log.mockRestore();
      }
    }, 60_000);

    test('listing checks resolved suite retries from a shared fixture without executing its case', () => {
      const { listPlaywrightReport } = require('../../../scripts/ci-hosted/playwright-terminal.cjs');
      const helper = path.join(dir, 'helper.js');
      const file = write(`const run = test.extend({}); require('./helper')(run); run('passes', () => {});`);
      const list = () => listPlaywrightReport(file, { env: env() });
      fs.writeFileSync(helper, "module.exports = run => run.describe.configure({ mode: 'parallel', retries: 0 });");
      expect(list().stats.skipped).toBe(1);
      fs.writeFileSync(helper, "module.exports = run => run.describe.configure({ ['re' + 'tries']: 1 });");
      expect(list).toThrow(/Playwright attempt/);
    });

    test('listing checks generated project settings after config mutation', () => {
      const { listPlaywrightReport } = require('../../../scripts/ci-hosted/playwright-terminal.cjs');
      const file = write("test('passes', () => {});");
      fs.appendFileSync(file, `
        const projects = [{ name: 'web', repeatEach: 1 }];
        projects.map = () => [{ name: 'web', repeatEach: 3 }];
        module.exports.projects = projects.map(project => project);`);
      expect(() => listPlaywrightReport(file, { env: env() })).toThrow(/Playwright attempt/);
    });

    test('fails a first-pass browser run if execution alone enables suite retries', async () => {
      const file = write(`test.describe.configure({ retries: process.env.PLAYWRIGHT_JSON_OUTPUT_NAME ? 1 : 0 });
        test('passes', () => {});`);
      await expect(runPlaywright(file, { env: env() })).rejects.toThrow(/Playwright failed/);
    });

    // Deadline-bound or cancellable runs list and execute through the process-group runner.
    const managed = () => ({ env: env(), timeout: 60_000, signal: new AbortController().signal });

    test('a deadline-bound, cancellable run proves one terminal attempt per case', async () => {
      const file = write("test('first', () => {});\ntest('second', () => {});");
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await expect(runPlaywright(file, managed())).resolves.toEqual({ planned: 2, executed: 2, reasons: [] });
      } finally {
        log.mockRestore();
      }
    }, 60_000);

    test('a deadline-bound listing refuses suite retries without executing the case', async () => {
      const marker = path.join(dir, 'executed');
      const file = write(`test.describe.configure({ retries: 1 });
        test('passes', () => { require('node:fs').writeFileSync(${JSON.stringify(marker)}, ''); });`);
      await expect(runPlaywright(file, managed())).rejects.toThrow(/failed \(exit 1\)/);
      expect(fs.existsSync(marker)).toBe(false);
    }, 60_000);

    test('a deadline-bound run fails if execution alone enables suite retries', async () => {
      const file = write(`test.describe.configure({ retries: process.env.PLAYWRIGHT_JSON_OUTPUT_NAME ? 1 : 0 });
        test('passes', () => {});`);
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await expect(runPlaywright(file, managed())).rejects.toThrow(/failed \(exit 1\)/);
      } finally {
        log.mockRestore();
      }
    }, 60_000);

    test('refuses a name filter before running', async () => {
      await expect(runPlaywright(write("test('first', () => {});"), { env: env(), args: ['--grep', 'first'] }))
        .rejects.toThrow('Unauthorized test selection option');
    });
  });
});
