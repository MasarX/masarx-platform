'use strict';

jest.mock('node:child_process', () => ({ ...jest.requireActual('node:child_process'), spawn: jest.fn(), execFileSync: jest.fn() }));

const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { browserTest, main, withBrowserServers } = require('../../../scripts/ci-hosted/browser-servers.cjs');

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
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
        }, { scope: 'worker' }],
      });
      test('finishes before worker shutdown stalls', ({ stalledWorker }) => {});
    `,
    globalTimeoutDivisor: 30,
    title: 'finishes before worker shutdown stalls',
  },
  {
    reason: 'SUITE TIMEOUT (active)',
    spec: `
      base('stalls with a step open', async () => {
        await base.step('Wait for the fixture', () => new Promise(() => {}));
      });
    `,
    globalTimeoutDivisor: 100,
    title: 'stalls with a step open › Wait for the fixture',
  },
])('reports a real Playwright deadline as $reason', ({ reason, spec, globalTimeoutDivisor, title }) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'landing-ci-deadlines-'));
  try {
    const configFile = path.join(dir, 'playwright.config.cjs');
    const testModule = JSON.stringify(require.resolve('@playwright/test'));
    writeFileSync(path.join(dir, 'stalled.spec.js'), `const { test: base } = require(${testModule});\n${spec}`);
    writeFileSync(configFile, `
      const hosted = require(${JSON.stringify(config)});
      process.env.PWTEST_CHILD_PROCESS_TIMEOUT = String(Number(process.env.PWTEST_CHILD_PROCESS_TIMEOUT) / 30);
      module.exports = { ...hosted, testDir: __dirname, outputDir: 'results', webServer: undefined,
        globalTimeout: hosted.globalTimeout / ${globalTimeoutDivisor}, reporter: [[${JSON.stringify(reporter)}]] };
    `);
    const env = { ...process.env };
    delete env.JEST_WORKER_ID;
    delete env.PLAYWRIGHT_JSON_OUTPUT_NAME;
    const result = spawnSync(process.execPath, [cli, 'test', '-c', configFile], {
      cwd: dir, env, encoding: 'utf8', timeout: 9_000, killSignal: 'SIGKILL',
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
});

test('keeps the interrupted step in the suite-timeout diagnostic', () => {
  const reporterInstance = new (require(reporter))();
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const result = { workerIndex: 0, parallelIndex: 0 };
  const test = { location: { file: path.join(process.cwd(), 'stalled.spec.js'), line: 3, column: 7 }, titlePath: () => ['', '', '', 'stalls'] };
  const step = { category: 'test.step', title: 'Wait for the fixture' };
  try {
    reporterInstance.onTestBegin(test, result);
    reporterInstance.onStepBegin(test, result, step);
    reporterInstance.onStepEnd(test, result, step);
    reporterInstance.onError(new Error('Timed out waiting 1s for the fixture to run'));
    expect(error).toHaveBeenCalledWith(expect.stringContaining('stalls › Wait for the fixture'));
  } finally {
    error.mockRestore();
    log.mockRestore();
  }
});

const terminal = require.resolve('../../../scripts/ci-hosted/playwright-terminal.cjs');
const runLandingE2e = () => browserTest('landing-e2e')();
const makeChild = pid => Object.assign(new EventEmitter(), {
  pid, stdout: new PassThrough(), stderr: new PassThrough(), kill: jest.fn(),
});

function completeListing(child, project = { retries: 0, repeatEach: 1 }) {
  child.stdout.emit('data', JSON.stringify({
    config: { rootDir: path.resolve('tests/landing-e2e'), projects: [project] }, errors: [], stats: { skipped: 1 },
    suites: [{ file: 'example.spec.ts', specs: [{ id: 'a', title: 'a', file: 'example.spec.ts', tests: [{ projectName: 'landing' }] }] }],
  }));
  child.emit('close', 0);
}

test('terminates a hung Playwright process inside the hosted step limit without retrying', async () => {
  jest.useFakeTimers();
  const child = makeChild(1234);
  const listing = makeChild(1235);
  const killGroup = jest.spyOn(process, 'kill').mockReturnValue(true);
  const killSignals = process.platform === 'win32' ? child.kill : killGroup;
  const killArgs = signal => process.platform === 'win32' ? [signal] : [-child.pid, signal];
  spawn.mockReset().mockReturnValueOnce(listing).mockReturnValueOnce(child);
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const failure = expect(runLandingE2e()).rejects.toThrow('Process exceeded 165000ms');
    expect(execFileSync).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenNthCalledWith(1, process.execPath, [
      cli, 'test', '-c', 'scripts/ci-hosted/playwright.landing.config.cjs', '--list', '--reporter=json,' + terminal, '--forbid-only',
    ], expect.any(Object));
    completeListing(listing);
    await jest.advanceTimersByTimeAsync(0);
    expect(spawn).toHaveBeenNthCalledWith(2, process.execPath, [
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
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith(
      'PLAYWRIGHT-TERMINAL planned=1 executed=0 failed MISSING_TERMINAL_REPORT MISSING_TEST_IDS PLAYWRIGHT_EXIT_NONZERO');
  } finally {
    log.mockRestore();
    killGroup.mockRestore();
    jest.useRealTimers();
  }
});

test.each([
  { elapsedMs: 312.25, listingMs: 0, expectedTimeout: 164_687 },
  { elapsedMs: 312.25, listingMs: 20_000, expectedTimeout: 144_687 },
  { elapsedMs: 164_998.5, listingMs: 0, expectedTimeout: 1 },
  { elapsedMs: 165_000.5, listingMs: 0, expectedSpawns: 2 },
  { elapsedMs: 164_998.5, listingMs: 1, expectedSpawns: 3 },
])('bounds the Landing CLI after $elapsedMs ms startup and $listingMs ms discovery', async ({
  elapsedMs, listingMs, expectedTimeout, expectedSpawns,
}) => {
  jest.useFakeTimers({ doNotFake: ['nextTick'] });
  const servers = [makeChild(2001), makeChild(2002)];
  const listing = makeChild(2003);
  const playwright = makeChild(2004);
  const exited = new Set();
  const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
    ok: true,
    body: { cancel: jest.fn().mockResolvedValue(undefined) },
  });
  let now = 1000;
  const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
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
    .mockImplementationOnce(() => {
      now += elapsedMs;
      return servers[1];
    })
    .mockImplementationOnce(() => {
      Promise.resolve().then(() => {
        now += listingMs;
        exited.add(listing.pid);
        completeListing(listing);
      });
      return listing;
    })
    .mockImplementationOnce(() => {
      onPlaywrightSpawn();
      return playwright;
    });
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const killSignals = process.platform === 'win32' ? playwright.kill : killGroup;
  const playwrightKillArgs = signal => process.platform === 'win32' ? [signal] : [-playwright.pid, signal];
  try {
    const handled = main('landing-e2e').then(
      () => new Error('Expected Landing CLI run to time out'),
      error => error,
    );
    await Promise.race([playwrightSpawned, handled]);
    if (expectedSpawns) {
      expect(spawn).toHaveBeenCalledTimes(expectedSpawns);
      const error = await handled;
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain('Playwright step deadline exhausted');
      if (expectedSpawns === 3) expect(log).toHaveBeenCalledWith(
        'PLAYWRIGHT-TERMINAL planned=1 executed=0 failed MISSING_TERMINAL_REPORT MISSING_TEST_IDS PLAYWRIGHT_EXIT_NONZERO');
      return;
    }
    expect(spawn).toHaveBeenCalledTimes(4);
    expect(spawn).toHaveBeenNthCalledWith(4, process.execPath, [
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

test.each([
  { name: 'retries', project: { retries: 1, repeatEach: 1 } },
  { name: 'repeatEach', project: { retries: 0, repeatEach: 2 } },
])('a deadline-bound listing with project $name launches no test and keeps one attempt', async ({ project }) => {
  jest.useFakeTimers();
  const listing = makeChild(4001);
  spawn.mockReset().mockReturnValueOnce(listing);
  const kill = jest.spyOn(process, 'kill').mockReturnValue(true);
  try {
    const pending = runLandingE2e();
    expect(spawn).toHaveBeenNthCalledWith(1, process.execPath, expect.arrayContaining(['--list', '--reporter=json,' + terminal]),
      expect.any(Object));
    completeListing(listing, project);
    await expect(pending).rejects.toThrow('Invalid Playwright attempt settings in scripts/ci-hosted/playwright.landing.config.cjs');
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    kill.mockRestore();
    jest.useRealTimers();
  }
});

test.each([['--retries=1'], ['--repeat-each', '2'], ['--retries', '0', '--repeat-each=3']])(
  'refuses attempt options %p before a cancellable, deadline-bound listing starts', async (...args) => {
    const { runPlaywright } = require(terminal);
    spawn.mockReset();
    const controller = new AbortController();
    await expect(runPlaywright('scripts/ci-hosted/playwright.landing.config.cjs', { args, timeout: 1_000, signal: controller.signal }))
      .rejects.toThrow('Unauthorized test attempt option');
    expect(spawn).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
  });

test('an aborted signal wins before attempt options are read', async () => {
  const { runPlaywright } = require(terminal);
  spawn.mockReset();
  const controller = new AbortController();
  controller.abort(new Error('cancelled before discovery'));
  await expect(runPlaywright('scripts/ci-hosted/playwright.landing.config.cjs', { args: ['--retries=1'], timeout: 1_000, signal: controller.signal }))
    .rejects.toThrow('cancelled before discovery');
  expect(spawn).not.toHaveBeenCalled();
});

test.each(['stdout', 'stderr'])('stops discovery when %s exceeds the listing buffer', async stream => {
  const listing = makeChild(3001);
  spawn.mockReset().mockReturnValueOnce(listing);
  const kill = jest.spyOn(process, 'kill').mockReturnValue(true);
  try {
    const pending = runLandingE2e();
    listing[stream].emit('data', 'é'.repeat(4 * 1024 * 1024 + 1));
    expect(kill).toHaveBeenCalledWith(-listing.pid, 'SIGTERM');
    listing.emit('close', null, 'SIGTERM');
    await expect(pending).rejects.toThrow(`${stream} exceeded 8388608 bytes`);
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    kill.mockRestore();
  }
});

test.each(['SIGINT', 'SIGTERM'])('cancels blocked discovery on %s and releases both ports before returning', async name => {
  const { once } = require('node:events');
  const { createServer } = require('node:http');
  const host = '127.0.0.1';
  const servers = [0, 1].map(() => createServer((_request, response) => response.end('ready')));
  const listen = async (server, port) => {
    server.listen(port, host);
    await once(server, 'listening');
    return server.address().port;
  };
  const close = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  const ports = await Promise.all(servers.map(server => listen(server, 0)));
  await Promise.all(servers.map(close));
  const specs = ports.map((port, index) => ({ url: `http://${host}:${port}/`, timeout: 8000, index }));
  let listing;
  spawn.mockReset().mockImplementationOnce((command, args, options) => {
    // Signal only after the detached listing child is alive and blocked on IPC.
    listing = jest.requireActual('node:child_process').spawn(command, [
      '-e', "process.on('message', () => {}); process.send('listing');",
    ], { ...options, stdio: [...options.stdio, 'ipc'] });
    listing.once('message', () => process.emit(name, name));
    return listing;
  });
  try {
    await expect(withBrowserServers(specs, browserTest('landing-e2e'), async ({ index }, signal) => {
      await listen(servers[index], ports[index]);
      await once(signal, 'abort');
      await close(servers[index]);
    })).rejects.toThrow(`Browser step interrupted by ${name}`);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0][1]).toContain('--list');
    expect(listing.signalCode).toBe('SIGINT');
    await expect(Promise.all(servers.map((server, index) => listen(server, ports[index])))).resolves.toEqual(ports);
  } finally {
    if (listing && !listing.signalCode && listing.exitCode === null) listing.kill('SIGKILL');
    await Promise.all(servers.filter(server => server.listening).map(close));
  }
});

test.each([
  ['landing-e2e', 0, 120_000],
  ['landing-e2e', 100_000.25, 64_999],
  ['console-a11y', 300_000.25, 44_999],
  ['console-seed', 0, 105_000],
])('bounds blocked %s discovery after %s ms startup', async (suite, startup, limit) => {
  jest.useFakeTimers();
  const listing = makeChild(4001);
  spawn.mockReset().mockReturnValueOnce(listing);
  const kill = jest.spyOn(process, 'kill').mockReturnValue(true);
  try {
    const execute = browserTest(suite);
    const now = jest.spyOn(performance, 'now').mockReturnValue(startup);
    const pending = execute();
    now.mockRestore();
    expect(spawn.mock.calls[0][1]).toContain('--list');
    await jest.advanceTimersByTimeAsync(limit - 1);
    expect(kill).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(kill).toHaveBeenCalledWith(-listing.pid, 'SIGTERM');
    listing.emit('close', null, 'SIGTERM');
    await expect(pending).rejects.toThrow(`Process exceeded ${limit}ms`);
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    kill.mockRestore();
    jest.useRealTimers();
  }
});
