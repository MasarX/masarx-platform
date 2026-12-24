'use strict';

const { spawn } = require('node:child_process');
const { errorMonitor, once } = require('node:events');
const http = require('node:http');
const { connect, createServer } = require('node:net');

const owner = require.resolve('../../../scripts/ci-hosted/browser-servers.cjs');
const processRunner = require.resolve('../../../scripts/ci-hosted/process.cjs');
const host = '127.0.0.1';

async function bind(port) {
  const server = createServer().listen(port, host);
  await once(server, 'listening');
  return server;
}

const close = server => new Promise((resolve, reject) =>
  server.close(error => error ? reject(error) : resolve()));

test('the deny proxy survives a reset after rejecting CONNECT and still denies external requests', async () => {
  const { handleRequest, handleConnect } = require('../../../scripts/ci-hosted/deny-egress.cjs');
  const server = http.createServer(handleRequest);
  const reset = jest.fn();
  server.on('connect', handleConnect);
  server.listen(0, host);
  await once(server, 'listening');
  const { port } = server.address();
  const client = connect(port, host);
  try {
    const accepted = once(server, 'connect');
    const reply = once(client, 'data');
    client.write('CONNECT fixture.invalid:443 HTTP/1.1\r\nHost: fixture.invalid\r\n\r\n');
    const [, socket] = await accepted;
    // Observe the reset without installing an error handler on behalf of the proxy.
    socket.once(errorMonitor, reset);
    const closed = new Promise(resolve => socket.once('close', resolve));
    expect((await reply)[0].toString()).toMatch(/^HTTP\/1\.1 403 /);
    client.resetAndDestroy();
    await closed;
    expect(reset).toHaveBeenCalledWith(expect.objectContaining({ code: 'ECONNRESET' }));

    for (const [path, status] of [['/healthz', 200], ['http://fixture.invalid/healthz', 403]]) {
      const request = http.get({ host, port, path, agent: false });
      const [response] = await once(request, 'response');
      response.resume();
      expect(response.statusCode).toBe(status);
    }
  } finally {
    client.destroy();
    await close(server);
  }
});

test.each([
  ['SIGINT', false],
  ['SIGTERM', false],
  ['failure', false],
  ['SIGINT', true],
])('releases the server port on %s before the next step (stubborn descendant: %s)', async (outcome, stubborn) => {
  const lease = await bind(0);
  const { port } = lease.address();
  await close(lease);

  const application = `
    const http = require('node:http');
    if (${stubborn}) {
      process.on('SIGINT', () => {});
      process.on('SIGTERM', () => {});
    }
    http.createServer((_req, res) => res.end(String(process.pid))).listen(${port}, '${host}');
  `;
  const launcher = stubborn ? `
    const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify(application)}], { stdio: 'ignore' });
  ` : application;
  const step = `
    const { once } = require('node:events');
    const { withBrowserServers } = require(${JSON.stringify(owner)});
    const { run } = require(${JSON.stringify(processRunner)});
    withBrowserServers([{
      url: 'http://${host}:${port}/healthz',
      timeout: 8000,
    }], async ({ signal }) => {
      process.send('suite started');
      await once(process, 'message', { signal });
      throw new Error('Synthetic browser failure');
    }, (_server, signal) => run(process.execPath, ['-e', process.argv[1]], {
      signal, verifyGroupExit: true,
    })).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    }).finally(() => process.disconnect());
  `;
  const child = spawn(process.execPath, ['-e', step, launcher], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const exited = once(child, 'close', { signal: AbortSignal.timeout(15_000) });
  const ready = once(child, 'message', { signal: AbortSignal.timeout(10_000) });
  // The fixture sends readiness only after the owner reaches the browser suite.
  let applicationPid;
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  try {
    const [message] = await ready;
    expect(message).toBe('suite started');
    const response = await fetch(`http://${host}:${port}/healthz`, { signal: AbortSignal.timeout(2000) });
    expect(response.ok).toBe(true);
    applicationPid = Number(await response.text());
    expect(applicationPid).toBeGreaterThan(0);
    if (outcome === 'failure') child.send('fail');
    else expect(child.kill(outcome)).toBe(true);

    await expect(exited).resolves.toEqual([1, null]);
    expect(stderr).toContain(outcome === 'failure' ? 'Synthetic browser failure' : `interrupted by ${outcome}`);
    const next = await bind(port);
    await close(next);
    applicationPid = undefined;
  } finally {
    child.kill('SIGTERM');
    await exited.catch(() => {});
    // Clean up only the fixture process if the ownership regression reappears.
    if (applicationPid) {
      try { process.kill(applicationPid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
}, 20_000);

test('refuses an unregistered server command before starting the suite', async () => {
  const { withBrowserServers } = require(owner);
  const lease = await bind(0);
  const { port } = lease.address();
  await close(lease);
  const execute = jest.fn();
  await expect(withBrowserServers([{
    command: 'node --version',
    cwd: process.cwd(),
    url: `http://${host}:${port}/healthz`,
    timeout: 8000,
  }], execute)).rejects.toThrow('Unknown hosted browser server command');
  expect(execute).not.toHaveBeenCalled();
});
