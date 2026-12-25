'use strict';

const dgram = require('node:dgram');
const dns = require('node:dns');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath, URL } = require('node:url');
const { promisify } = require('node:util');

require('../../scripts/ci-hosted/test-selection-guard.cjs').guardJestRetries(globalThis);

function deny(operation) {
  throw new Error(`Jest isolation: blocked ${operation}`);
}

const runnerMutationEnvKeys = new Set([
  'GITHUB_ENV',
  'GITHUB_OUTPUT',
  'GITHUB_PATH',
  'GITHUB_STATE',
  'GITHUB_STEP_SUMMARY',
  'MASARX_RUNTIME_LEASE_DIR',
]);

function clearRunnerPaths() {
  for (const key of runnerMutationEnvKeys) delete process.env[key];
}

// Git overrides take precedence over a fixture's cwd. Capture only inherited values
// so tests can still supply their own temporary repository or index.
const gitPaths = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']);
const hostRunnerEnv = new Map(Object.entries(process.env).filter(([key, value]) => (
  gitPaths.has(key) || (key.startsWith('GITHUB_') && (key === 'GITHUB_TOKEN' || path.isAbsolute(value)))
)));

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

// A check throws to deny a call, or returns replacement arguments.
function checked(original, check, { rejects = false } = {}) {
  function invoke(...args) {
    try {
      args = check.apply(this, args) ?? args;
    } catch (error) {
      if (rejects) return Promise.reject(error);
      throw error;
    }
    return Reflect.apply(original, this, args);
  }
  // Keep Node's promisify contracts: execFile's { stdout, stderr } and dns.lookup's { address, family }.
  for (const key of Object.getOwnPropertySymbols(original)) {
    if (key !== promisify.custom) Object.defineProperty(invoke, key, Object.getOwnPropertyDescriptor(original, key));
  }
  if (original[promisify.custom]) {
    invoke[promisify.custom] = (...args) => original[promisify.custom](...(check(...args) ?? args));
  }
  return invoke;
}

// Discovery skips all hooks. Never stack wrappers (and retain a VM per file)
// when the worker moves to the next suite without running afterAll.
const originalMethod = Symbol.for('jest.isolation.original');
const restore = [];
function guard(target, method, check, options) {
  const original = target[method][originalMethod] ?? target[method];
  target[method] = checked(original, check, options);
  target[method][originalMethod] = original;
  restore.push(() => { target[method] = original; });
}
afterAll(() => {
  for (const undo of restore) undo();
});

function checkHost(host, operation = 'non-loopback network access') {
  if (host == null) return; // Node's client default is localhost.
  if (typeof host !== 'string' || !['127.0.0.1', '::1', '[::1]', 'localhost'].includes(host.toLowerCase())) {
    deny(operation);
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

// Sockets resolve through the guarded dns.lookup, so loopback names keep working. Module-level
// resolve* functions are bound copies, so guard the modules and both Resolver classes.
const dnsMethod = /^(?:lookup|lookupService|resolve\w*|reverse)$/;
for (const [api, rejects] of [[dns, false], [dns.promises, true]]) {
  // Node rebinds the module methods on setServers, replacing the guards. Use a local Resolver instead.
  guard(api, 'setServers', () => deny('global DNS server change'));
  for (const target of [api, api.Resolver.prototype]) {
    for (const method of Object.getOwnPropertyNames(target)) {
      if (dnsMethod.test(method) && typeof target[method] === 'function') {
        guard(target, method, function checkDns(host) {
          checkHost(host, 'non-loopback DNS lookup');
          if (method.startsWith('lookup')) return;
          const servers = (target === api ? api : this).getServers();
          if (!servers.length || !servers.every(server => /^(?:127\.0\.0\.1(?::\d+)?|::1|\[::1\](?::\d+)?)$/.test(server))) {
            deny('non-loopback DNS resolver');
          }
        }, { rejects });
      }
    }
  }
}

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

const browserBinary = /^(?:chromium(?:-browser)?|chrome(?:-headless-shell)?|headless_shell|google-chrome(?:-stable)?|firefox|msedge|webkit|pw_run\.sh)(?:\.exe)?$/i;
const shellBinary = /^(?:sh|bash|dash|zsh|ksh|fish|cmd|powershell|pwsh)(?:\.exe)?$/i;
const baseName = file => String(file ?? '').split(/[\\/]/).pop();

// Split shell command lines into words, so quoted, chained or wrapped browser paths are found too.
function checkCommand(command) {
  for (const word of command.split(/[\s;&|()<>`'"]+/)) {
    if (browserBinary.test(baseName(word))) deny('browser launch');
  }
}

function sanitizeEnv(options) {
  const env = { ...(options?.env ?? process.env) };
  for (const [key, value] of hostRunnerEnv) {
    if (env[key] === value) delete env[key];
  }
  return { ...options, env };
}

// Check (file, [args], [options], [callback]) and pass a copy of options with a sanitized env.
function checkProcess(shellCommand) {
  return (file, ...rest) => {
    const at = !shellCommand && (Array.isArray(rest[0]) || (rest[0] == null && rest.length > 1)) ? 1 : 0;
    const options = rest[at] && typeof rest[at] === 'object' ? rest[at] : undefined;
    const argv = at ? rest[0] ?? [] : [];
    if (shellCommand || options?.shell || shellBinary.test(baseName(file))) {
      checkCommand([file, ...argv].join(' '));
    } else if (browserBinary.test(baseName(file)) || browserBinary.test(baseName(options?.execPath))) {
      deny('browser launch');
    }
    // Replace a given options slot, even an explicit null or undefined, so a later callback keeps its place.
    const replace = options || (at < rest.length && rest[at] == null);
    const next = [...rest];
    next.splice(at, replace ? 1 : 0, sanitizeEnv(options));
    return [file, ...next];
  };
}

const childProcess = require('node:child_process');
for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']) {
  guard(childProcess, method, checkProcess(false));
}
for (const method of ['exec', 'execSync']) {
  guard(childProcess, method, checkProcess(true));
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
