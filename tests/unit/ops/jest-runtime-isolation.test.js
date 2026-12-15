'use strict';

const dgram = require('node:dgram');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { once } = require('node:events');
const { pathToFileURL } = require('node:url');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');

const networkError = /Jest isolation: blocked non-loopback network access/;
const writeError = /Jest isolation: blocked write outside temporary directories/;
const external = 'https://example.invalid';

test('Unit and UI install isolation before other test setup', () => {
  for (const name of ['unit', 'ui']) {
    const config = require(`../../../config/tooling/jest.config.${name}`);
    expect(config.setupFilesAfterEnv[0]).toBe('<rootDir>/config/tooling/jest.runtime-env-isolation.js');
  }
});

test.each(['GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_STATE', 'GITHUB_STEP_SUMMARY', 'MASARX_RUNTIME_LEASE_DIR'])(
  'rejects accidental writes to %s in the runner environment',
  key => {
    expect(process.env[key]).toBeUndefined();
    expect(() => { process.env[key] = 'fixture'; }).toThrow(`Jest isolation: blocked runner variable ${key}`);
    expect(process.env[key]).toBeUndefined();
  },
);

test.each([
  ['http.request', () => http.request('http://example.invalid')],
  ['https.request', () => https.request(external)],
  ['http.get options', () => http.get({ hostname: 'localhost.example.invalid' })],
  ['https.get URL', () => https.get(new URL(external))],
  ['request host override', () => http.request('http://localhost', { hostname: 'example.invalid' })],
  ['net.connect', () => net.connect({ host: '198.51.100.1', port: 80 })],
  ['net.createConnection', () => net.createConnection(80, 'example.invalid')],
  ['Socket.connect', () => new net.Socket().connect(80, 'example.invalid')],
  ['tls.connect', () => tls.connect(443, { host: 'example.invalid' })],
  ['wildcard server', () => http.createServer().listen(0, '0.0.0.0')],
  ['implicit wildcard server', () => net.createServer().listen(0)],
])('%s fails before DNS or connection setup', (_, attempt) => {
  expect(attempt).toThrow(networkError);
});

test('UDP rejects connected and both unconnected send signatures', () => {
  const socket = dgram.createSocket('udp4');
  try {
    expect(() => socket.connect(80, 'example.invalid')).toThrow(networkError);
    expect(() => socket.send('x', 80, 'example.invalid')).toThrow(networkError);
    expect(() => socket.send('x', 0, 1, 80, 'example.invalid')).toThrow(networkError);
  } finally {
    socket.close();
  }
});

test.each(['localhost', '127.0.0.1', '[::1]'])('accepts the loopback host %s', host => {
  const agent = { addRequest: jest.fn() };
  const request = http.request(`http://${host}/`, { agent });
  request.destroy();
  expect(agent.addRequest).toHaveBeenCalledTimes(1);
});

test('fetch guards strings, URLs and Request objects, including after a mock is restored', async () => {
  const guarded = globalThis.fetch;
  const spy = jest.spyOn(globalThis, 'fetch').mockResolvedValue('mocked');
  try {
    await expect(fetch(external)).resolves.toBe('mocked');
    globalThis.fetch = async () => 'substituted';
    await expect(fetch(external)).resolves.toBe('substituted');
  } finally {
    spy.mockRestore();
  }
  expect(globalThis.fetch).toBe(guarded);
  for (const input of [external, new URL(external), new Request(external)]) {
    await expect(fetch(input)).rejects.toThrow(networkError);
  }
});

test('loopback HTTP works and native fetch does not follow an external redirect', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') res.writeHead(302, { location: external });
    res.end('local');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    await expect(fetch(origin).then(reply => reply.text())).resolves.toBe('local');
    const [reply] = await once(http.get(origin), 'response');
    reply.resume();
    expect(reply.statusCode).toBe(200);
    await expect(fetch(origin + '/redirect')).rejects.toThrow();
    expect((await fetch(origin + '/redirect', { redirect: 'manual' })).status).toBe(302);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test.each(['playwright', '@playwright/test'])('%s blocks browser launches', async name => {
  const { chromium, firefox, webkit } = require(name);
  for (const browser of [chromium, firefox, webkit]) {
    await expect(browser.launch()).rejects.toThrow('Jest isolation: blocked browser launch');
    await expect(browser.launchPersistentContext('')).rejects.toThrow('Jest isolation: blocked browser launch');
  }
});

test('ES modules receive the browser and file guards too', async () => {
  const { chromium } = await import('playwright');
  await expect(chromium.launchServer()).rejects.toThrow('Jest isolation: blocked browser launch');
  const { open } = await import('node:fs/promises');
  await expect(open('jest-isolation-probe', 'w')).rejects.toThrow(writeError);
});

test('direct browser processes are blocked without breaking local subprocesses', async () => {
  expect(() => spawn(path.resolve('fixture', 'chromium'))).toThrow('Jest isolation: blocked browser launch');
  const result = await promisify(execFile)(process.execPath, ['--version']);
  expect(result.stdout.trim()).toBe(process.version);
});

test('temporary writes and checkout reads work, including file URLs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jest-isolation-'));
  try {
    const target = pathToFileURL(path.join(dir, 'example'));
    await fs.promises.writeFile(target, 'local');
    expect(fs.readFileSync(target, 'utf8')).toBe('local');
    expect(fs.readFileSync(__filename, 'utf8')).toContain('jest-isolation-');
    const link = path.join(dir, 'checkout');
    fs.symlinkSync(process.cwd(), link, 'junction');
    const throughLink = path.join(link, 'forbidden');
    expect(() => fs.writeFileSync(throughLink, '')).toThrow(writeError);
    expect(() => fs.rmSync(throughLink, { force: true })).toThrow(writeError);
    await expect(fs.promises.unlink(throughLink)).rejects.toThrow(writeError);
    fs.rmSync(link, { recursive: true });
    expect(fs.existsSync(link)).toBe(false);
    fs.symlinkSync(process.cwd(), link, 'junction');
    await fs.promises.unlink(pathToFileURL(link));
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.existsSync(__filename)).toBe(true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects checkout and non-temporary writes before changing files', async () => {
  const target = path.resolve('jest-isolation-probe');
  expect(() => fs.writeFileSync(target, '')).toThrow(writeError);
  expect(() => fs.appendFile(pathToFileURL(target), '', () => {})).toThrow(writeError);
  expect(() => fs.createWriteStream(target)).toThrow(writeError);
  expect(() => fs.openSync(target, fs.constants.O_WRONLY)).toThrow(writeError);
  expect(() => fs.mkdirSync(path.join(os.homedir(), 'jest-isolation-probe'))).toThrow(writeError);
  await expect(fs.promises.writeFile(target, '')).rejects.toThrow(writeError);
});
