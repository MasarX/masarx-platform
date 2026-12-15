'use strict';

const {
  coverageErrors, nightlyPlan, verifyNightlyPlan, verifyBrowserInventory,
} = require('../../../scripts/ci-hosted/suite-coverage.cjs');

const plan = nightlyPlan();
const extended = ({ suite }) => suite.jobs['extended-tests'];
const producer = input => extended(input).steps.find(step => step.run?.includes('nightly-full.sh'));

test('requires the scheduled, gated nightly jobs and both browser shards', () => {
  expect(() => verifyNightlyPlan(plan)).not.toThrow();
  expect(require('../../../config/ci/test-suite-quarantine.json')).toEqual([]);
});

test.each([
  ['schedule', input => { delete input.nightly.on.schedule; }],
  ['workflow call', input => { input.nightly.jobs.tier3.uses = './unrelated.yml'; }],
  ['matrix shard', input => { extended(input).strategy.matrix.shard.pop(); }],
  ['command step', input => { extended(input).steps = extended(input).steps.filter(step => step !== producer(input)); }],
  ['gate dependency', input => { input.suite.jobs['nightly-gate'].needs = ['hosted-ci']; }],
  ['gate success condition', input => { input.suite.jobs['nightly-gate'].if = 'always()'; }],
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
  '--project=console', '--project=portal', '--project=a11y', '--project=shared',
  'npm run test:e2e:fieldops --', 'npm run test:e2e:fieldops-mobile --', 'FIELDOPS_PWA_SMOKE=1',
  "find apps/console-v2/tests/visual", 'console_v2 true test:visual --', 'if has_console_v2_visual_specs; then', 'browser-accounts "$browser_accounts"',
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
  const { seedBrowserAccounts } = require('../../../scripts/ci/nightly-local.cjs');
  const { origin, ports } = require('../../../scripts/ci-hosted/preview-sweep-fixture.cjs');
  const status = {
    API_URL: origin(ports.fixture), DB_URL: 'postgresql://127.0.0.1:54322/postgres',
    ANON_KEY: 'listing', SERVICE_ROLE_KEY: 'fixture',
  };

  test('refuses remote identity provisioning', async () => {
    await expect(seedBrowserAccounts({ ...status, API_URL: 'https://example.invalid' }, 'unused'))
      .rejects.toThrow('remote_dsn_rejected');
  });

  test('publishes only after both scoped users have been provisioned', async () => {
    const db = { connect: jest.fn(), end: jest.fn() };
    const createUser = jest.fn();
    const provision = jest.fn().mockResolvedValue({ data: { user: { id: 'synthetic' } } });
    jest.doMock('pg', () => ({ Client: jest.fn(() => db) }));
    jest.doMock('@supabase/supabase-js', () => ({
      createClient: () => ({ auth: { admin: { createUser: provision } } }),
    }));
    jest.doMock('../../integration/helpers/tenant-utils', () => ({
      createOrganization: () => ({ id: 'organization' }), createClient: () => ({ id: 'client' }),
      createSender: () => 'sender', createUser,
    }));
    const write = jest.spyOn(require('node:fs'), 'writeFileSync').mockImplementation(() => {});
    try {
      await seedBrowserAccounts(status, 'manifest');
      expect(createUser.mock.calls.map(call => call[3])).toEqual([
        { id: 'synthetic', userType: 'ops_admin', accessScopeType: 'tenant', accessScopeId: null },
        { id: 'synthetic', userType: 'sender_user', accessScopeType: 'sender', accessScopeId: 'sender' },
      ]);
      expect(write).toHaveBeenCalledWith('manifest', expect.any(String), { mode: 0o600, flag: 'wx' });
      const manifest = JSON.parse(write.mock.calls[0][1]);
      expect(manifest.users.map(user => user.email)).toEqual(provision.mock.calls.map(([user]) => user.email));
      expect(provision.mock.calls.every(([user]) => user.password === manifest.password)).toBe(true);
      provision.mockResolvedValueOnce({ error: true });
      await expect(seedBrowserAccounts(status, 'manifest')).rejects.toThrow('Could not provision');
      expect(write).toHaveBeenCalledTimes(1);
      expect(db.end).toHaveBeenCalledTimes(2);
    } finally {
      write.mockRestore();
    }
  });
});
