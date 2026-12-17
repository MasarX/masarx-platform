'use strict';
const { readFileSync } = require('node:fs');
const { createServer } = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { run } = require('./process.cjs');
const { runPlaywright } = require('./playwright-terminal.cjs');

const managed = 'HOSTED_BROWSER_SERVERS_OWNED';
const cleanupReserveMs = 15_000;
const browserSuites = {
  'landing-e2e': 'scripts/ci-hosted/playwright.landing.config.cjs',
  'console-a11y': 'scripts/ci-hosted/playwright.console-a11y.config.cjs',
  'console-seed': 'scripts/ci-hosted/playwright.console-seed.config.cjs',
};
const root = path.resolve(__dirname, '../..');
const consoleRoot = path.join(root, 'apps/console-v2');
const consoleHostArgs = ['--host', '127.0.0.1', '--strictPort'];
const serverCommands = {
  egress: 'node scripts/ci-hosted/deny-egress.cjs',
  landing: 'node scripts/frontend/serve-landing.js',
  consoleDev: `npm run dev -- ${consoleHostArgs.join(' ')}`,
  consolePreview: 'npm run preview:e2e',
};

function playwrightWebServers(servers) {
  return process.env[managed] === '1' ? undefined : servers;
}

function assertPortFree({ hostname, port }) {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen({ host: hostname, port: Number(port), exclusive: true }, () => {
      probe.close(error => error ? reject(error) : resolve());
    });
  });
}

function browserServerTarget(url) {
  const target = new URL(url);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port ||
      target.username || target.password) throw new Error('Expected an explicit loopback browser server URL');
  return target;
}

async function startBrowserServer({ command, cwd, env }, signal, { port }) {
  const options = { cwd, env: { BROWSER: 'none', ...process.env, ...env }, signal, verifyGroupExit: true };
  if (cwd === root && command === serverCommands.egress) {
    return run(process.execPath, [path.join(root, 'scripts/ci-hosted/deny-egress.cjs')], options);
  }
  if (cwd === root && command === serverCommands.landing) {
    return run(process.execPath, [path.join(root, 'scripts/frontend/serve-landing.js')], options);
  }
  if (cwd !== consoleRoot || ![serverCommands.consoleDev, serverCommands.consolePreview].includes(command)) {
    throw new Error('Unknown hosted browser server command');
  }
  const vite = path.join(path.dirname(require.resolve('vite/package.json', { paths: [consoleRoot] })), 'bin/vite.js');
  const argv = [vite, '--port', port, ...consoleHostArgs];
  if (command === serverCommands.consolePreview) {
    await run(process.execPath, [vite, 'build'], options);
    argv.splice(1, 0, 'preview');
  }
  return run(process.execPath, argv, options);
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

async function withBrowserServers(servers, execute, startServer = startBrowserServer) {
  const step = new AbortController();
  const { signal } = step;
  const interrupt = name => step.abort(new Error(`Browser step interrupted by ${name}`));
  const processes = [];
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    for (const server of servers) {
      const { url, timeout } = server;
      const target = browserServerTarget(url);
      await assertPortFree(target);
      signal.throwIfAborted();
      const serverStopped = `Browser server ${url} exited before the suite finished`;
      const result = startServer(server, signal, target).then(
        () => { step.abort(new Error(serverStopped)); },
        error => {
          step.abort(new Error(`${serverStopped}: ${error.message}`));
          return error;
        },
      );
      processes.push({ target, result });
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
    const cleanup = await Promise.allSettled(processes.map(async ({ target, result }) => {
      const error = await result;
      if (error?.code === 'PROCESS_GROUP_CLEANUP') throw error;
      await assertPortFree(target);
    }));
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    const failure = cleanup.find(result => result.status === 'rejected');
    if (failure) throw new Error(`Browser server cleanup failed: ${failure.reason.message}`, { cause: failure.reason });
  }
}

function browserTest(suite) {
  if (!Object.hasOwn(browserSuites, suite)) throw new Error('Unknown hosted browser suite');
  const startedAt = performance.now();
  // Charge startup, discovery and execution to the same step, leaving time to stop both groups.
  const { parse } = require('yaml');
  const workflow = parse(readFileSync(path.join(root, '.github/workflows/public-ci.yml'), 'utf8'));
  const steps = workflow.jobs.e2e.steps.filter(step => step.run === 'exec node scripts/ci-hosted/browser-servers.cjs ' + suite);
  const minutes = steps[0]?.['timeout-minutes'];
  if (steps.length !== 1 || !Number.isSafeInteger(minutes) || minutes <= 0) throw new Error('Invalid browser step deadline: ' + suite);
  const timeout = minutes * 60_000 - cleanupReserveMs;
  return options => runPlaywright(browserSuites[suite], { ...options, startedAt, timeout });
}

async function main(suite) {
  const execute = browserTest(suite);
  const { webServer } = require(path.resolve(browserSuites[suite]));
  return withBrowserServers(webServer, execute);
}

module.exports = { browserSuites, browserTest, main, playwrightWebServers, serverCommands, withBrowserServers };

if (require.main === module) main(process.argv[2]).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
