'use strict';

const dgram = require('node:dgram');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath, URL } = require('node:url');
const { promisify } = require('node:util');

function deny(operation) {
  throw new Error(`Jest isolation: blocked ${operation}`);
}

const runnerMutationEnvKeys = new Set([
  'GITHUB_ENV',
  'GITHUB_OUTPUT',
  'GITHUB_STATE',
  'GITHUB_STEP_SUMMARY',
  'MASARX_RUNTIME_LEASE_DIR',
]);

function clearRunnerPaths() {
  for (const key of runnerMutationEnvKeys) delete process.env[key];
}

// Clear inherited paths before test modules load. Tests can still substitute a synthetic env.
clearRunnerPaths();
beforeEach(clearRunnerPaths);
afterEach(clearRunnerPaths);
process.env = new Proxy(process.env, {
  set(target, key, value) {
    if (runnerMutationEnvKeys.has(key)) deny(`runner variable ${key}`);
    return Reflect.set(target, key, value);
  },
});

function checked(original, check) {
  function invoke(...args) {
    check(...args);
    return Reflect.apply(original, this, args);
  }
  // Preserve execFile's { stdout, stderr } contract when callers promisify it.
  if (original[promisify.custom]) {
    invoke[promisify.custom] = (...args) => {
      check(...args);
      return original[promisify.custom](...args);
    };
  }
  return invoke;
}

// Discovery skips all hooks. Never stack wrappers (and retain a VM per file)
// when the worker moves to the next suite without running afterAll.
const originalMethod = Symbol.for('jest.isolation.original');
const restore = [];
function guard(target, method, check) {
  const original = target[method][originalMethod] ?? target[method];
  target[method] = checked(original, check);
  target[method][originalMethod] = original;
  restore.push(() => { target[method] = original; });
}
afterAll(() => {
  for (const undo of restore) undo();
});

function checkHost(host) {
  if (host == null) return; // Node's client default is localhost.
  if (typeof host !== 'string' || !['127.0.0.1', '::1', '[::1]', 'localhost'].includes(host.toLowerCase())) {
    deny('non-loopback network access');
  }
}

function checkConnection(first, second, third) {
  // net.connect forwards an already normalized [options, callback] to Socket.connect.
  if (Array.isArray(first)) return checkConnection(...first);
  for (const value of [first, second, third]) {
    if (value && typeof value === 'object') checkHost(value.host);
  }
  if (typeof second === 'string') checkHost(second);
}

guard(net.Socket.prototype, 'connect', checkConnection);
guard(require('node:tls'), 'connect', checkConnection);
guard(net.Server.prototype, 'listen', (options, host) => {
  if (typeof options === 'string' && !/^\d+$/.test(options)) return; // Local IPC.
  checkHost((typeof options === 'object' ? options.host : host) ?? '');
});

function checkRequest(input, options) {
  if (typeof input === 'string' || input instanceof URL) {
    checkHost(new URL(input).hostname);
  } else {
    checkHost(input.hostname ?? input.host);
  }
  if (options) {
    checkHost(options.hostname);
    checkHost(options.host);
  }
}

for (const transport of [require('node:http'), require('node:https')]) {
  guard(transport, 'request', checkRequest);
  guard(transport, 'get', checkRequest);
}

guard(dgram.Socket.prototype, 'connect', (port, address) => {
  if (typeof address !== 'function') checkHost(address);
});
guard(dgram.Socket.prototype, 'send', (message, offset, length, port, address) => {
  // send(message, port, address) and send(message, offset, length, port, address).
  const host = typeof length === 'number' ? address : length;
  if (typeof host === 'string') checkHost(host);
});

const fetchImpl = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof Request !== 'undefined' && input instanceof Request ? input.url : input;
  checkHost(new URL(url, globalThis.location?.href).hostname);
  if (!fetchImpl) deny('unmocked fetch in this environment');
  // A loopback response must not redirect the native client to an unchecked URL.
  const redirect = init?.redirect ?? input.redirect;
  return fetchImpl(input, { ...init, redirect: redirect === 'manual' ? 'manual' : 'error' });
};

function isolateModule(name, factory) {
  jest.doMock(name, factory);
  jest.unstable_mockModule(name, () => {
    const api = factory();
    return { ...api, default: api };
  });
}

// Node tests use real device descriptors and defineConfig. Playwright itself cannot load in jsdom.
for (const name of ['playwright', 'playwright-core', '@playwright/test', 'playwright/test']) {
  isolateModule(name, () => {
    const api = typeof document === 'undefined' ? jest.requireActual(name) : { chromium: {}, firefox: {}, webkit: {} };
    for (const browser of [api.chromium, api.firefox, api.webkit]) {
      for (const method of ['launch', 'launchPersistentContext', 'launchServer']) {
        browser[method] = async () => deny('browser launch');
      }
    }
    return api;
  });
}

const childProcess = require('node:child_process');
for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  guard(childProcess, method, file => {
    if (/^(?:chromium(?:-browser)?|chrome(?:-headless-shell)?|google-chrome(?:-stable)?|firefox|msedge|webkit)(?:\.exe)?$/i.test(path.basename(file))) {
      deny('browser launch');
    }
  });
}

const checkout = fs.realpathSync(path.resolve(__dirname, '../..'));
const temp = fs.realpathSync(os.tmpdir());
const scratch = [path.join(checkout, '.tmp'), path.join(checkout, 'tests', '.tmp')];
const realpath = fs.realpathSync.native;

function inside(root, file) {
  return file === root || file.startsWith(root + path.sep);
}

// Resolve existing parents too, so a link in a temporary fixture cannot redirect a new file.
function resolveTarget(file) {
  if (fs.existsSync(file)) return realpath(file);
  const parent = path.dirname(file);
  if (parent === file || fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    deny('unresolved write target');
  }
  return path.join(resolveTarget(parent), path.basename(file));
}

function requireTemporary(file) {
  const allowed = inside(checkout, file)
    ? scratch.some(root => inside(root, file))
    : inside(temp, file) && file !== temp;
  if (!allowed) deny('write outside temporary directories');
}

function filePath(target) {
  return target?.protocol ? fileURLToPath(target) : String(target);
}

function checkWrite(target) {
  if (typeof target === 'number' || typeof target?.fd === 'number') return;
  requireTemporary(resolveTarget(path.resolve(filePath(target))));
}

function checkRemoval(target) {
  const file = filePath(target);
  // rm and unlink remove a final symlink itself, but still traverse links in its parent.
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return requireTemporary(path.join(realpath(path.dirname(file)), path.basename(file)));
  }
  checkWrite(file);
}

function checkOpen(file, flags = 'r') {
  const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
  if (typeof flags === 'number'
    ? flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)
    : typeof flags === 'string' && /[wa+]/.test(flags)) {
    checkWrite(file);
  }
}

// Scope filesystem guards to the suite. The runner writes its own transform cache
// and progress reports outside test scratch space, even during module loading.
const files = { ...fs, promises: { ...fs.promises } };
for (const [method, check] of Object.entries({
  writeFile: checkWrite, appendFile: checkWrite, truncate: checkWrite, open: checkOpen,
  mkdir: checkWrite, mkdtemp: checkWrite, rm: checkRemoval, rmdir: checkWrite, unlink: checkRemoval,
  chmod: checkWrite, chown: checkWrite, utimes: checkWrite,
  link: (_, dest) => checkWrite(dest), symlink: (_, dest) => checkWrite(dest),
  copyFile: (_, dest) => checkWrite(dest), cp: (_, dest) => checkWrite(dest),
  rename: (from, to) => { checkWrite(from); checkWrite(to); },
})) {
  files[method] = checked(fs[method], check);
  files[method + 'Sync'] = checked(fs[method + 'Sync'], check);
  files.promises[method] = async (...args) => {
    check(...args);
    return fs.promises[method](...args);
  };
}
files.createWriteStream = checked(fs.createWriteStream, checkWrite);
for (const name of ['fs', 'node:fs']) {
  isolateModule(name, () => files);
  isolateModule(name + '/promises', () => files.promises);
}
