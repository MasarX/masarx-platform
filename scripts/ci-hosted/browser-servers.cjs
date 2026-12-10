'use strict';
const { createConnection } = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { run } = require('./process.cjs');

const managed = 'HOSTED_BROWSER_SERVERS_OWNED';
const landingBrowserTimeout = 165_000;
const browserSuites = {
  'landing-e2e': 'scripts/ci-hosted/playwright.landing.config.cjs',
  'console-a11y': 'scripts/ci-hosted/playwright.console-a11y.config.cjs',
  'console-seed': 'scripts/ci-hosted/playwright.console-seed.config.cjs',
};

function playwrightWebServers(servers) {
  return process.env[managed] === '1' ? undefined : servers;
}

function assertPortFree({ hostname, port }, signal) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: hostname, port: Number(port), signal });
    socket.once('error', error => error.code === 'ECONNREFUSED' ? resolve() : reject(error));
    socket.once('connect', () => {
      socket.destroy();
      reject(new Error(`Browser server port ${port} is already in use`));
    });
  });
}

async function waitForReady(url, timeout, stepSignal) {
  const signal = AbortSignal.any([stepSignal, AbortSignal.timeout(timeout)]);
  try {
    while (!signal.aborted) {
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(1000)]);
      const response = await fetch(url, { signal: requestSignal, redirect: 'manual' }).catch(() => null);
      await response?.body?.cancel();
      if (response?.ok || (response?.status >= 300 && response.status < 400)) return;
      await delay(100, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  stepSignal.throwIfAborted();
  throw new Error(`Browser server ${url} was unavailable after ${timeout}ms`);
}

async function withBrowserServers(servers, execute) {
  const step = new AbortController();
  const { signal } = step;
  const interrupt = name => step.abort(new Error(`Browser step interrupted by ${name}`));
  const processes = [];
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    for (const { command, url, cwd, env, timeout } of servers) {
      await assertPortFree(new URL(url), signal);
      const serverStopped = () => new Error(`Browser server ${url} exited before the suite finished`);
      processes.push(run('bash', ['-c', command], {
        cwd, env: { BROWSER: 'none', ...process.env, ...env }, signal,
      }).then(() => step.abort(serverStopped()), error => step.abort(new Error(`${serverStopped().message}: ${error.message}`))));
      await waitForReady(url, timeout, signal);
    }
    await execute({ signal, env: { ...process.env, [managed]: '1' } });
    signal.throwIfAborted();
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    step.abort(new Error('Browser suite finished'));
    // A step must wait for its server groups to exit before Actions starts the next suite.
    await Promise.all(processes);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

function runBrowserTest(suite, options) {
  return run(process.execPath, [require.resolve('@playwright/test/cli'), 'test', '-c', browserSuites[suite]], options);
}

function runLandingE2e(options) {
  // Leave time to report a Playwright deadline and stop its process group before Actions cancels the step.
  return runBrowserTest('landing-e2e', { timeout: landingBrowserTimeout, ...options });
}

async function main(suite) {
  if (!Object.hasOwn(browserSuites, suite)) throw new Error('Unknown hosted browser suite');
  const { webServer } = require(path.resolve(browserSuites[suite]));
  const startedAt = performance.now();
  return withBrowserServers(webServer, options => suite === 'landing-e2e'
    ? runLandingE2e({ ...options, timeout: Math.max(1, landingBrowserTimeout - (performance.now() - startedAt)) })
    : runBrowserTest(suite, options));
}

module.exports = { browserSuites, playwrightWebServers, runLandingE2e, withBrowserServers };

if (require.main === module) main(process.argv[2]).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
