'use strict';

jest.mock('node:child_process', () => ({ ...jest.requireActual('node:child_process'), spawn: jest.fn(), execFileSync: jest.fn() }));

const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { main, runLandingE2e } = require('../../../scripts/ci-hosted/browser-servers.cjs');

const cli = require.resolve('@playwright/test/cli');
const config = require.resolve('../../../scripts/ci-hosted/playwright.landing.config.cjs');
const reporter = require.resolve('../../../scripts/ci-hosted/playwright.landing-progress.cjs');

test.each([
  {
    reason: 'WORKER SHUTDOWN TIMEOUT (last completed)',
    spec: `
      const test = base.extend({
        stalledWorker: [async ({}, use) => {
          await use();
          // Block the heartbeat during teardown, with a finite fallback if Playwright misses it.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
        }, { scope: 'worker' }],
      });
      test('finishes before worker shutdown stalls', ({ stalledWorker }) => {});
    `,
    title: 'finishes before worker shutdown stalls',
  },
  {
    reason: 'SUITE TIMEOUT (active)',
    spec: `
      base('stalls with a step open', async () => {
        await base.step('Wait for the fixture', () => new Promise(() => {}));
      });
    `,
    title: 'stalls with a step open › Wait for the fixture',
  },
])('reports a real Playwright deadline as $reason', ({ reason, spec, title }) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'landing-ci-deadlines-'));
  try {
    const configFile = path.join(dir, 'playwright.config.cjs');
    const testModule = JSON.stringify(require.resolve('@playwright/test'));
    writeFileSync(path.join(dir, 'stalled.spec.js'), `const { test: base } = require(${testModule});\n${spec}`);
    writeFileSync(configFile, `
      const hosted = require(${JSON.stringify(config)});
      process.env.PWTEST_CHILD_PROCESS_TIMEOUT = String(Number(process.env.PWTEST_CHILD_PROCESS_TIMEOUT) / 30);
      module.exports = { ...hosted, testDir: __dirname, outputDir: 'results', webServer: undefined,
        globalTimeout: hosted.globalTimeout / 20, reporter: [[${JSON.stringify(reporter)}]] };
    `);
    const env = { ...process.env };
    delete env.JEST_WORKER_ID;
    delete env.PLAYWRIGHT_JSON_OUTPUT_NAME;
    const result = spawnSync(process.execPath, [cli, 'test', '-c', configFile], {
      cwd: dir, env, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL',
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/START stalled\.spec\.js:\d+:\d+ › /);
    expect(result.stderr).toMatch(/stalled\.spec\.js:\d+:\d+ › /);
    expect(result.stderr).toContain(reason);
    expect(result.stderr).toContain(title);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test('terminates a hung Playwright process inside the hosted step limit without retrying', async () => {
  jest.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    pid: 1234, stdout: new PassThrough(), stderr: new PassThrough(), kill: jest.fn(),
  });
  const killGroup = jest.spyOn(process, 'kill').mockReturnValue(true);
  const killSignals = process.platform === 'win32' ? child.kill : killGroup;
  const killArgs = signal => process.platform === 'win32' ? [signal] : [-child.pid, signal];
  spawn.mockReturnValueOnce(child);
  // The runner lists the selected cases before it starts Playwright (#2371).
  execFileSync.mockReturnValueOnce(JSON.stringify({
    config: { rootDir: path.resolve('tests/landing-e2e') }, errors: [], stats: { skipped: 1 },
    suites: [{ file: 'example.spec.ts', specs: [{ id: 'a', title: 'a', file: 'example.spec.ts', tests: [{ projectName: 'landing' }] }] }],
  }));
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const failure = expect(runLandingE2e()).rejects.toThrow('Process exceeded 165000ms');
    expect(execFileSync).toHaveBeenCalledWith(process.execPath, [
      cli, 'test', '-c', 'scripts/ci-hosted/playwright.landing.config.cjs', '--list', '--reporter=json', '--forbid-only',
    ], expect.any(Object));
    expect(spawn).toHaveBeenCalledWith(process.execPath, [
      cli, 'test', '-c', 'scripts/ci-hosted/playwright.landing.config.cjs',
    ], expect.any(Object));
    await jest.advanceTimersByTimeAsync(164_999);
    expect(killSignals).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(killSignals).toHaveBeenNthCalledWith(1, ...killArgs('SIGTERM'));
    await jest.advanceTimersByTimeAsync(5_000);
    expect(killSignals).toHaveBeenNthCalledWith(2, ...killArgs('SIGKILL'));
    child.emit('close', null, 'SIGKILL');
    await failure;
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      'PLAYWRIGHT-TERMINAL planned=1 executed=0 failed MISSING_TERMINAL_REPORT MISSING_TEST_IDS PLAYWRIGHT_EXIT_NONZERO');
  } finally {
    log.mockRestore();
    killGroup.mockRestore();
    jest.useRealTimers();
  }
});

test.each([
  { elapsedMs: 312.25, expectedTimeout: 164_687 },
  { elapsedMs: 165_000.5, expectedTimeout: 1 },
])('rounds the remaining Landing CLI deadline down to a safe integer after $elapsedMs ms startup', async ({ elapsedMs, expectedTimeout }) => {
  jest.useFakeTimers({ doNotFake: ['nextTick'] });
  const makeChild = pid => Object.assign(new EventEmitter(), {
    pid, stdout: new PassThrough(), stderr: new PassThrough(), kill: jest.fn(),
  });
  const servers = [makeChild(2001), makeChild(2002)];
  const playwright = makeChild(2003);
  const exited = new Set();
  const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
    ok: true,
    body: { cancel: jest.fn().mockResolvedValue(undefined) },
  });
  const nowSpy = jest.spyOn(performance, 'now')
    .mockReturnValueOnce(1000)
    .mockReturnValueOnce(1000 + elapsedMs)
    .mockReturnValue(1000 + elapsedMs);
  const killGroup = jest.spyOn(process, 'kill').mockImplementation((target, signal) => {
    const pid = Math.abs(target);
    if (signal === 0) {
      if (exited.has(pid)) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      return true;
    }
    const server = servers.find(child => child.pid === pid);
    if (server && !exited.has(pid)) {
      exited.add(pid);
      Promise.resolve().then(() => server.emit('close', null, signal));
    }
    return true;
  });
  let onPlaywrightSpawn;
  const playwrightSpawned = new Promise(resolve => { onPlaywrightSpawn = resolve; });
  spawn.mockReset();
  spawn
    .mockReturnValueOnce(servers[0])
    .mockReturnValueOnce(servers[1])
    .mockImplementationOnce(() => {
      onPlaywrightSpawn();
      return playwright;
    });
  execFileSync.mockReturnValueOnce(JSON.stringify({
    config: { rootDir: path.resolve('tests/landing-e2e') }, errors: [], stats: { skipped: 1 },
    suites: [{ file: 'example.spec.ts', specs: [{ id: 'a', title: 'a', file: 'example.spec.ts', tests: [{ projectName: 'landing' }] }] }],
  }));
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const killSignals = process.platform === 'win32' ? playwright.kill : killGroup;
  const playwrightKillArgs = signal => process.platform === 'win32' ? [signal] : [-playwright.pid, signal];
  try {
    const handled = main('landing-e2e').then(
      () => new Error('Expected Landing CLI run to time out'),
      error => error,
    );
    await Promise.race([playwrightSpawned, handled]);
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(spawn).toHaveBeenNthCalledWith(3, process.execPath, [
      cli, 'test', '-c', 'scripts/ci-hosted/playwright.landing.config.cjs',
    ], expect.any(Object));
    if (expectedTimeout > 1) {
      await jest.advanceTimersByTimeAsync(expectedTimeout - 1);
      expect(killSignals).not.toHaveBeenCalledWith(...playwrightKillArgs('SIGTERM'));
    }
    await jest.advanceTimersByTimeAsync(1);
    expect(killSignals).toHaveBeenCalledWith(...playwrightKillArgs('SIGTERM'));
    playwright.emit('close', null, 'SIGTERM');
    const error = await handled;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain(`Process exceeded ${expectedTimeout}ms`);
    expect(log).toHaveBeenCalledWith(
      'PLAYWRIGHT-TERMINAL planned=1 executed=0 failed MISSING_TERMINAL_REPORT MISSING_TEST_IDS PLAYWRIGHT_EXIT_NONZERO');
  } finally {
    log.mockRestore();
    killGroup.mockRestore();
    nowSpy.mockRestore();
    fetchSpy.mockRestore();
    jest.useRealTimers();
  }
});
