'use strict';
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { PassThrough } = require('node:stream');
jest.mock('node:child_process', () => ({ spawn: jest.fn() }));
const { execFileSync } = jest.requireActual('node:child_process');
const { spawn } = require('node:child_process');
const { run } = require('../../../scripts/ci-hosted/process.cjs');
const { bounded, checkConfig, checkOverrides, checkRunnerDeadline, measuredLimit, runnerDeadline } = require('../../../scripts/ci-hosted/test-deadlines.cjs');

const file = 'fixture.test.ts';
const config = timeout => 'defineConfig({test:{testTimeout: 500, hookTimeout: ' + timeout + ', teardownTimeout: 500}})';
const sample = { measured_at: '2026-12-01', runs: 25, p95_minutes: 4.1 };

test('accepts explicit finite deadlines, including the measured p95 margin', () => {
  expect(measuredLimit(sample, '2026-12-15')).toBe(7 * 60000);
  checkConfig(file, config(500), true);
  checkConfig('scripts/ci-hosted/playwright.landing.config.cjs', 'defineConfig({timeout: 500, globalTimeout: 150000})', false);
  checkConfig(file, "defineConfig({timeout: 500, globalTimeout: require('./scripts/ci-hosted/test-deadlines.cjs').runnerDeadline('e2e')})", false);
  checkOverrides(file, 'jest.setTimeout(500); test.setTimeout(1_000); vi.setConfig({hookTimeout:900});', 1000);
  expect(() => measuredLimit(sample, '2027-01-06')).toThrow(/stale/);
  expect(() => measuredLimit({ ...sample, runs: 0 }, '2026-12-15')).toThrow();
});

test('Console V2 Playwright configs load as ES modules with their measured global timeouts', () => {
  const jobs = { e2e: 'e2e', a11y: 'e2e', visual: 'extended-tests' };
  const files = Object.keys(jobs).map(suite => `apps/console-v2/playwright.${suite}.config.ts`);
  // Use Node's native loader so Jest's CommonJS transform cannot supply a missing require.
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
    for (const file of process.argv.slice(1)) {
      const { default: config } = await import('./' + file);
      console.log(config.globalTimeout);
    }
  `, ...files], { encoding: 'utf8', timeout: 10000 });
  expect(result.trim().split(/\r?\n/).map(Number)).toEqual(Object.values(jobs).map(job => runnerDeadline(job)));
  for (const configFile of files) checkConfig(configFile, readFileSync(configFile, 'utf8'), false);
});

test('ES module configs require a direct call to the imported deadline helper', () => {
  const configFile = 'apps/console-v2/playwright.e2e.config.ts';
  const helper = '../../scripts/ci-hosted/test-deadlines.cjs';
  const source = `import { runnerDeadline } from '${helper}';\n`;
  const check = (value, prefix = source) => checkConfig(configFile,
    prefix + `defineConfig({timeout: 500, globalTimeout: ${value}})`, false);
  for (const value of ['60000', '0', 'Infinity', 'undefined', "runnerDeadline('e2e') || 0",
    'runnerDeadline(job)', `require('${helper}').runnerDeadline('e2e')`]) {
    expect(() => check(value)).toThrow(/globalTimeout/);
  }
  for (const prefix of ['', source.replace('import', 'import type'), source.replace(helper, './test-deadlines.cjs')]) {
    expect(() => check("runnerDeadline('e2e')", prefix)).toThrow(/globalTimeout/);
  }
  expect(() => checkConfig(configFile, source + 'defineConfig({timeout: 500})', false)).toThrow(/globalTimeout/);
});

test.each([undefined, null, 0, -1, Infinity, NaN, 1.5, 10001])('rejects invalid deadline %s', value => {
  expect(() => bounded(value, 10000, 'runner')).toThrow();
  expect(() => checkConfig(file, config(value), true)).toThrow();
  for (const source of ['jest.setTimeout(' + value + ')', 'test.setTimeout(' + value + ')',
    'vi.setConfig({testTimeout:' + value + '})']) {
    expect(() => checkOverrides(file, source, 10000)).toThrow();
  }
});

test('rejects absent hooks, unbounded runners and reused timeout exceptions', () => {
  expect(() => checkConfig(file, 'defineConfig({test:{testTimeout:1}})', true)).toThrow();
  expect(() => checkConfig(file, 'defineConfig({timeout:1})', false)).toThrow();
  const previous = 'jest.setTimeout(15000);';
  expect(() => checkOverrides(file, previous.repeat(2), 10000, previous)).toThrow();
  expect(() => checkOverrides(file, 'jest.setTimeout(0)', 10000, 'jest.setTimeout(0)')).toThrow();
});

test.each(['setup', 'test', 'teardown'])('hung %s reports sanitized active context without waiting', async phase => {
  jest.useFakeTimers();
  const kill = jest.spyOn(process, 'kill').mockReturnValue(true);
  try {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), pid: 123, kill: jest.fn() });
    spawn.mockReturnValueOnce(child);
    const value = ['synthetic', 'value'].join('-');
    const pending = run('node', [], { timeout: 500, env: { GITHUB_JOB: 'unit', API_TOKEN: value },
      active: () => ({ file, phase: phase + ' ' + value }) });
    jest.advanceTimersByTime(500);
    child.emit('close', null, 'SIGTERM');
    await expect(pending).rejects.toMatchObject({ failure: { timeout: true,
      active: { job: 'unit', file, phase: phase + ' [REDACTED]' } } });
    await expect(pending).rejects.toThrow(/Process exceeded 500ms/);
    await expect(pending).rejects.not.toThrow(value);
  } finally {
    kill.mockRestore();
    jest.useRealTimers();
  }
});

test('checks Detox runner retries in global and configuration-specific options and the hosted command', () => {
  const { checkDetoxAttempts } = require('../../../scripts/ci-hosted/test-deadlines.cjs');
  const check = (testRunner, local, flags = '') => checkDetoxAttempts({
    testRunner, configurations: { device: { testRunner: local } },
  }, 'npm exec -- detox test --configuration device ' + flags);
  for (const value of [1, -1, '0', null]) {
    expect(() => check({ retries: value })).toThrow(/attempt/);
    expect(() => check({}, { retries: value })).toThrow(/attempt/);
  }
  expect(() => check({}, {}, '--retries=1')).toThrow(/attempt/);
  check({}, { retries: 0 }, '--retries=0');
});

describe('checkRunnerDeadline evidence-backed cap increases', () => {
  const today = '2026-12-29';
  const priorHistory = {
    measured_at: '2026-12-14',
    jobs: {
      ui: {
        measured_at: '2026-12-14',
        runs: 25,
        status: 'sampled',
        p95_minutes: 10.283333,
        max_minutes: 10.4,
        reason: 'Prior 25-run sample.',
      },
    },
  };
  const calibrated = (overrides = {}) => ({
    measured_at: '2026-12-14',
    jobs: {
      ui: {
        measured_at: '2026-12-29',
        runs: 25,
        status: 'sampled',
        p95_minutes: 16.133333,
        max_minutes: 16.133333,
        reason: 'Fresh measured cold-cache shard-2 sample.',
        ...overrides,
      },
    },
  });
  const workflow = minutes => ({ jobs: { ui: { 'timeout-minutes': minutes } } });

  test('permits an unchanged or tightened deadline without workflow lookup', () => {
    expect(checkRunnerDeadline('ui', priorHistory, priorHistory, today, () => {
      throw new Error('should not read workflow');
    })).toBe(16 * 60000);
    expect(checkRunnerDeadline('ui', calibrated({ p95_minutes: 8, max_minutes: 9 }), priorHistory, today, () => {
      throw new Error('should not read workflow');
    })).toBe(12 * 60000);
  });

  test('permits an evidence-backed measured cap increase aligned with the workflow job timeout', () => {
    expect(checkRunnerDeadline('ui', calibrated(), priorHistory, today, workflow(25))).toBe(25 * 60000);
  });

  test.each([
    ['same measured_at date', { measured_at: '2026-12-14' }, 25, /newer measured_at/],
    ['smaller sample size', { runs: 10 }, 25, /sample size/],
    ['projected status', { status: 'projected' }, 25, /sampled measurement/],
    ['unsampled status', { status: 'unsampled' }, 25, /sampled measurement/],
    ['missing max_minutes', { max_minutes: undefined }, 25, /max_minutes/],
    ['max_minutes below p95_minutes', { max_minutes: 15 }, 25, /max_minutes/],
    ['blank reason', { reason: '   ' }, 25, /measurement basis/],
    ['unchanged reason', { reason: 'Prior 25-run sample.' }, 25, /measurement basis/],
    ['workflow job timeout still at prior cap', {}, 16, /Invalid or inflated deadline/],
    ['arbitrary >2x inflated cap even with updated workflow', { p95_minutes: 25, max_minutes: 25 }, 38, /Invalid or inflated deadline/],
  ])('rejects unbacked or inflated increase: %s', (_label, overrides, workflowMinutes, pattern) => {
    expect(() => checkRunnerDeadline('ui', calibrated(overrides), priorHistory, today, workflow(workflowMinutes)))
      .toThrow(pattern);
  });
});
