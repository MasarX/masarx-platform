'use strict';
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
jest.mock('node:child_process', () => ({ spawn: jest.fn() }));
const { spawn } = require('node:child_process');
const { run } = require('../../../scripts/ci-hosted/process.cjs');
const { bounded, checkConfig, checkOverrides, measuredLimit } = require('../../../scripts/ci-hosted/test-deadlines.cjs');

const file = 'fixture.test.ts';
const config = timeout => 'defineConfig({test:{testTimeout: 500, hookTimeout: ' + timeout + ', teardownTimeout: 500}})';
const sample = { measured_at: '2026-12-01', runs: 25, p95_minutes: 4.1 };

test('accepts explicit finite deadlines, including the measured p95 margin', () => {
  expect(measuredLimit(sample, '2026-12-15')).toBe(7 * 60000);
  checkConfig(file, config(500), true);
  checkConfig(file, 'defineConfig({timeout: 500, globalTimeout: 60000})', false);
  checkOverrides(file, 'jest.setTimeout(500); test.setTimeout(1_000); vi.setConfig({hookTimeout:900});', 1000);
  expect(() => measuredLimit(sample, '2027-01-06')).toThrow(/stale/);
  expect(() => measuredLimit({ ...sample, runs: 0 }, '2026-12-15')).toThrow();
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
