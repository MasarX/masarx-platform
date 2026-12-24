'use strict';

const dgram = require('node:dgram');
const dns = require('node:dns');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { once } = require('node:events');
const { pathToFileURL } = require('node:url');
const { exec, execFile, execFileSync, execSync, fork, spawn, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');

const networkError = /Jest isolation: blocked non-loopback network access/;
const writeError = /Jest isolation: blocked write outside temporary directories/;
const dnsError = /Jest isolation: blocked non-loopback DNS lookup/;
const browserError = 'Jest isolation: blocked browser launch';
const external = 'https://example.invalid';

test('Unit and UI install isolation before other test setup', () => {
  for (const name of ['unit', 'ui']) {
    const config = require(`../../../config/tooling/jest.config.${name}`);
    expect(config.setupFilesAfterEnv[0]).toBe('<rootDir>/config/tooling/jest.runtime-env-isolation.js');
  }
});

test.each(['GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_PATH', 'GITHUB_STATE', 'GITHUB_STEP_SUMMARY', 'MASARX_RUNTIME_LEASE_DIR'])(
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

test.each([
  ['exec', () => exec('chromium --headless', () => {})],
  ['execSync', () => execSync('"/ms-playwright/chromium_headless_shell-1/chrome-linux/headless_shell" --remote-debugging-pipe')],
  ['sh -c', () => spawn('sh', ['-c', 'cd /ms-playwright && webkit-1/pw_run.sh --inspector-pipe'])],
  ['shell option', () => spawnSync('exec google-chrome --headless', { shell: true })],
  ['cmd wrapper', () => execFileSync('cmd.exe', ['/d', '/s', '/c', 'pw\\chrome-win\\chrome.exe'])],
  ['headless_shell', () => execFile('/ms-playwright/chrome-linux/headless_shell', () => {})],
  ['WebKit pw_run.sh', () => spawn('/ms-playwright/webkit-1/pw_run.sh', ['--inspector-pipe'])],
  ['fork', () => fork(path.resolve('fixture', 'pw_run.sh'))],
  ['fork execPath', () => fork('fixture.js', [], { execPath: '/usr/bin/firefox' })],
])('%s cannot start a browser process', (_, attempt) => {
  expect(attempt).toThrow(browserError);
});

test('Git fixtures leave the invoking repository unchanged', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jest-git-'));
  const parent = path.join(root, 'parent');
  const child = path.join(root, 'child');
  const metadata = path.join(parent, '.git');
  const env = {
    PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: root,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  function snapshot() {
    const refs = fs.readdirSync(path.join(metadata, 'refs'), { recursive: true });
    const files = ['HEAD', 'config', 'index', ...refs.map(file => path.join('refs', file))];
    if (fs.existsSync(path.join(metadata, 'packed-refs'))) files.push('packed-refs');
    return Object.fromEntries(files.filter(file => fs.statSync(path.join(metadata, file)).isFile())
      .map(file => [file, fs.readFileSync(path.join(metadata, file))]));
  }
  try {
    fs.mkdirSync(parent);
    fs.mkdirSync(child);
    git(parent, 'init', '-q', '-b', 'parent');
    fs.writeFileSync(path.join(parent, 'file'), 'parent');
    git(parent, 'add', 'file');
    git(parent, 'commit', '-qm', 'parent');
    const before = snapshot();

    // Start Jest with disposable overrides so the shared setup sees them at module load.
    fs.writeFileSync(path.join(root, 'fixture.test.js'), `
      const { execFileSync } = require('node:child_process');
      test('creates a child commit', () => {
        const cwd = require('node:path').resolve('child');
        const git = (...args) => execFileSync('git', args, { cwd });
        git('init', '-q');
        git('config', 'fixture.name', 'child');
        git('switch', '-qc', 'child');
        execFileSync('git', ['add', 'file'], { cwd, env: { ...process.env } });
        git('commit', '-qm', 'child');
        const env = { ...process.env, GIT_INDEX_FILE: cwd + '/alternate' };
        execFileSync('git', ['read-tree', 'HEAD'], { cwd, env });
      });
    `);
    fs.writeFileSync(path.join(child, 'file'), 'child');
    const config = { rootDir: root, transform: {}, setupFilesAfterEnv: [
      require.resolve('../../../config/tooling/jest.runtime-env-isolation'),
    ] };
    const result = spawnSync(process.execPath, [require.resolve('jest/bin/jest'), '--runInBand',
      '--config', JSON.stringify(config)], {
      cwd: root, encoding: 'utf8', env: { ...env, GIT_DIR: metadata, GIT_COMMON_DIR: metadata, GIT_WORK_TREE: parent,
        GIT_INDEX_FILE: path.join(metadata, 'index') },
    });
    expect(snapshot()).toEqual(before);
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr || 'Fixture Jest process failed');
    expect(git(child, 'show', 'HEAD:file')).toBe('child');
    expect(git(child, 'config', '--local', 'fixture.name')).toBe('child');
    expect(git(child, 'branch', '--show-current')).toBe('child');
    expect(fs.existsSync(path.join(child, 'alternate'))).toBe(true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('subprocesses never inherit host runner paths or the job token', async () => {
  const host = Object.entries(process.env)
    .filter(([key, value]) => key.startsWith('GITHUB_') && (key === 'GITHUB_TOKEN' || path.isAbsolute(value)));
  if (process.env.GITHUB_ACTIONS === 'true') {
    expect(host.map(([key]) => key)).toEqual(expect.arrayContaining(['GITHUB_EVENT_PATH', 'GITHUB_WORKSPACE']));
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jest-isolation-'));
  try {
    const probe = path.join(dir, 'probe.js');
    fs.writeFileSync(probe, `
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('GITHUB_')));
      if (process.send) process.send(env, () => process.disconnect());
      else process.stdout.write(JSON.stringify(env));
    `);
    const synthetic = path.join(dir, 'event.json');
    const options = { encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_PATH: synthetic } };
    const forked = fork(probe);
    let forkEnv;
    forked.once('message', env => { forkEnv = env; });
    const [code, signal] = await once(forked, 'exit');
    if (!forkEnv) throw new Error(`Probe exited without a message (code ${code}, signal ${signal})`);
    const runs = [
      JSON.parse(spawnSync(process.execPath, [probe], { encoding: 'utf8' }).stdout),
      JSON.parse(execFileSync(process.execPath, [probe], options)),
      JSON.parse(execSync(`"${process.execPath}" "${probe}"`, options)),
      JSON.parse((await promisify(exec)(`"${process.execPath}" "${probe}"`)).stdout),
      forkEnv,
    ];
    expect(options.env.GITHUB_EVENT_PATH).toBe(synthetic);
    for (const [index, env] of runs.entries()) {
      // Report leaked names only: values include runner paths and the job token.
      expect([index, host.filter(([key, value]) => env[key] === value).map(([key]) => key)]).toEqual([index, []]);
      if (process.env.GITHUB_ACTIONS) expect(env.GITHUB_ACTIONS).toBe(process.env.GITHUB_ACTIONS);
    }
    expect(runs[1].GITHUB_EVENT_PATH).toBe(synthetic);
    expect(runs[2].GITHUB_EVENT_PATH).toBe(synthetic);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  ['exec', (probe, callback) => exec(`"${process.execPath}" "${probe}"`, undefined, callback)],
  ['execFile', (probe, callback) => execFile(process.execPath, [probe], undefined, callback)],
])('%s keeps its callback after an explicit undefined options slot', async (_, run) => {
  const host = Object.entries(process.env)
    .filter(([key, value]) => key.startsWith('GITHUB_') && (key === 'GITHUB_TOKEN' || path.isAbsolute(value)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jest-isolation-'));
  try {
    const probe = path.join(dir, 'probe.js');
    fs.writeFileSync(probe, `
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('GITHUB_')));
      process.stdout.write(JSON.stringify(env));
    `);
    const callback = jest.fn();
    await once(run(probe, callback), 'close');
    expect(callback).toHaveBeenCalledTimes(1);
    const [error, stdout] = callback.mock.calls[0];
    expect(error).toBeNull();
    const env = JSON.parse(stdout);
    // Report leaked names only: values include runner paths and the job token.
    expect(host.filter(([key, value]) => env[key] === value).map(([key]) => key)).toEqual([]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const dnsQueries = target => Object.getOwnPropertyNames(target)
  .filter(name => /^(?:lookup|resolve|reverse)/.test(name) && typeof target[name] === 'function');

test('callback DNS APIs reject every non-loopback query before contacting a resolver', () => {
  const resolver = new dns.Resolver();
  const queries = [...dnsQueries(dns).map(name => [dns, name]), ...dnsQueries(dns.Resolver.prototype).map(name => [resolver, name])];
  expect(queries.map(([, name]) => name)).toEqual(expect.arrayContaining(['lookup', 'lookupService', 'resolve', 'resolve4', 'resolveTxt', 'reverse']));
  for (const [target, name] of queries) {
    const host = /^(?:lookupService|reverse)$/.test(name) ? '198.51.100.1' : 'example.invalid';
    const args = name === 'lookupService' ? [host, 80] : [host];
    expect(() => target[name](...args, () => {})).toThrow(dnsError);
  }
});

test('dns.promises rejects every non-loopback query, including dns/promises and Resolver', async () => {
  const resolver = new dns.promises.Resolver();
  expect(require('node:dns/promises')).toBe(dns.promises);
  const queries = [...dnsQueries(dns.promises).map(name => [dns.promises, name]), ...dnsQueries(dns.promises.Resolver.prototype).map(name => [resolver, name])];
  expect(queries.length).toBeGreaterThan(10);
  for (const [target, name] of queries) {
    const args = name === 'lookupService' ? ['198.51.100.1', 80] : [name === 'reverse' ? '198.51.100.1' : 'example.invalid'];
    await expect(target[name](...args)).rejects.toThrow(dnsError);
  }
});

test('loopback queries cannot use an external DNS server, even as a fallback', async () => {
  const blocked = /Jest isolation: blocked non-loopback DNS resolver/;
  for (const api of [dns, dns.promises]) {
    expect(() => api.setServers(['invalid'])).toThrow('Jest isolation: blocked global DNS server change');
    // Invalid record type prevents a real query even if the module guard regresses.
    const servers = jest.spyOn(api, 'getServers').mockReturnValue(['127.0.0.1', '192.0.2.1']);
    try {
      if (api === dns) expect(() => api.resolve('localhost', 'INVALID', () => {})).toThrow(blocked);
      else await expect(api.resolve('localhost', 'INVALID')).rejects.toThrow(blocked);
    } finally {
      servers.mockRestore();
    }

    const resolver = new api.Resolver();
    resolver.setServers(['127.0.0.1:5353']);
    // Only the reported list includes an external address. The native resolver stays local.
    resolver.getServers = () => ['[::1]:5353', '192.0.2.1'];
    for (const [method, host] of [['resolve4', 'localhost'], ['reverse', '127.0.0.1']]) {
      if (api === dns) expect(() => resolver[method](host, () => {})).toThrow(blocked);
      else await expect(resolver[method](host)).rejects.toThrow(blocked);
    }
  }
});

test('loopback names still resolve with the promisified lookup contract intact', async () => {
  await expect(promisify(dns.lookup)('localhost', { family: 4 })).resolves.toEqual({ address: '127.0.0.1', family: 4 });
  await expect(dns.promises.lookup('127.0.0.1')).resolves.toEqual({ address: '127.0.0.1', family: 4 });
});

test('test sources cannot load the unguarded fs module through jest', () => {
  const bypass = /\bjest\s*\.\s*(?:requireActual|unmock|dontMock|deepUnmock)\s*(?:<[^>]*>)?\s*\(\s*['"`](?:node:)?fs(?:\/promises)?['"`]/;
  for (const sample of ["jest.requireActual('fs')", 'jest.requireActual<typeof import("fs")>("node:fs")', 'jest.unmock(`fs/promises`)']) {
    expect(bypass.test(sample)).toBe(true);
  }
  expect(bypass.test("jest.requireActual('fs-extra')")).toBe(false);
  const self = path.relative(process.cwd(), __filename).split(path.sep).join('/');
  const sources = execFileSync('git', ['ls-files', '-z', '--', '*.js', '*.cjs', '*.mjs', '*.jsx', '*.ts', '*.tsx'], { encoding: 'utf8' })
    .split('\0').filter(file => file && file !== self && fs.existsSync(file));
  expect(sources.length).toBeGreaterThan(100);
  // Use require('fs') or jest.spyOn on it: both resolve to the guarded copy installed by the isolation setup.
  expect(sources.filter(file => bypass.test(fs.readFileSync(file, 'utf8')))).toEqual([]);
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
