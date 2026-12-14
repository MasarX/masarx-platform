'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCHEMA_VERSION = 'masarx-test-cache.v1';
const LOCAL_REQUIRE_RE = /(?:^|[^\w$])require(?:\.resolve)?\s*\(\s*['"](\.[^'"\r\n]+)['"]\s*\)/gm;
const RESOLVE_EXTS = ['', '.cjs', '.js', '.mjs', '.json'];

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function toPosix(filePath) {
  return String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function hashFile(root, relPath) {
  const full = path.join(root, relPath);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
  return sha256(fs.readFileSync(full));
}

function expandLocalDependencies(root, seedFiles = []) {
  const collected = new Set();
  const queue = [...new Set(seedFiles.map(toPosix).filter(Boolean))];
  while (queue.length) {
    const rel = queue.shift();
    if (collected.has(rel)) continue;
    collected.add(rel);
    const full = path.join(root, rel);
    if (!/\.[cm]?js$/i.test(rel) || !fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    let source;
    try {
      source = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    LOCAL_REQUIRE_RE.lastIndex = 0;
    let match;
    while ((match = LOCAL_REQUIRE_RE.exec(source)) !== null) {
      const base = toPosix(path.posix.normalize(path.posix.join(path.posix.dirname(rel), match[1])));
      if (base.startsWith('../')) continue;
      for (const ext of RESOLVE_EXTS) {
        const candidate = `${base}${ext}`;
        const fullCand = path.join(root, candidate);
        if (fs.existsSync(fullCand) && fs.statSync(fullCand).isFile()) {
          if (!collected.has(candidate)) queue.push(candidate);
          break;
        }
      }
    }
  }
  return [...collected].sort();
}

function computeContentKey({
  root = process.cwd(),
  target,
  command = '',
  inputFiles = [],
  expandDeps = true,
  nodeVersion = process.version,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  if (!target) throw new Error('Cache target is required');
  const resolvedInputs = expandDeps
    ? expandLocalDependencies(root, inputFiles)
    : [...new Set(inputFiles.map(toPosix).filter(Boolean))].sort();
  const manifest = [];
  for (const rel of resolvedInputs) {
    const digest = hashFile(root, rel);
    manifest.push([rel, digest ?? 'MISSING']);
  }
  const payload = JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    target,
    command,
    runtime: { nodeVersion, platform, arch },
    inputs: manifest,
  });
  return sha256(payload);
}

function canWriteCache(env = process.env, { readOnly = false } = {}) {
  if (readOnly || env.TEST_CACHE_READ_ONLY === '1') return false;
  if (env.GITHUB_EVENT_NAME === 'pull_request') return false;
  if (env.GITHUB_ACTIONS === 'true') {
    const trustedEvent = ['push', 'schedule', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME);
    return trustedEvent && env.GITHUB_REF === 'refs/heads/main';
  }
  return true;
}

function entryDigest({ schemaVersion, key, target, exitCode, summary }) {
  return sha256(JSON.stringify({ schemaVersion, key, target, exitCode, summary }));
}

function readCacheEntry(cacheDir, key, target) {
  const filePath = path.join(cacheDir, `${key}.json`);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (
      raw.schemaVersion !== SCHEMA_VERSION ||
      raw.key !== key ||
      raw.target !== target ||
      raw.exitCode !== 0
    ) {
      return null;
    }
    const expected = entryDigest(raw);
    if (raw.digest !== expected) return null;
    return raw;
  } catch {
    return null;
  }
}

function writeCacheEntry(cacheDir, { key, target, summary }) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const record = {
    schemaVersion: SCHEMA_VERSION,
    key,
    target,
    exitCode: 0,
    summary: String(summary || ''),
    createdAt: new Date().toISOString(),
  };
  record.digest = entryDigest(record);
  const dest = path.join(cacheDir, `${key}.json`);
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, dest);
  return record;
}

function runCachedTask({
  root = process.cwd(),
  cacheDir = path.join(root, '.tmp', 'test-cache'),
  target,
  command,
  args = [],
  inputFiles = [],
  env = process.env,
  readOnly = false,
  executor = null,
} = {}) {
  const cmdString = [command, ...args].join(' ').trim();
  const key = computeContentKey({ root, target, command: cmdString, inputFiles });
  const cached = readCacheEntry(cacheDir, key, target);
  if (cached) {
    return {
      key,
      target,
      cacheHit: true,
      executed: false,
      wroteCache: false,
      exitCode: 0,
      summary: cached.summary,
      stderr: '',
    };
  }

  const execResult = executor
    ? executor()
    : spawnSync(command, args, { cwd: root, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const exitCode = execResult.error ? 1 : (execResult.status ?? 1);
  const summary = String(execResult.stdout || '').trim().slice(0, 4000);
  const stderr = String(execResult.stderr || '').trim().slice(0, 4000);
  let wroteCache = false;
  if (exitCode === 0 && canWriteCache(env, { readOnly })) {
    writeCacheEntry(cacheDir, { key, target, summary });
    wroteCache = true;
  }

  return {
    key,
    target,
    cacheHit: false,
    executed: true,
    wroteCache,
    exitCode,
    summary,
    stderr,
  };
}

function verifyHits({ root = process.cwd() } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-test-cache-verify-'));
  try {
    const cacheDir = path.join(tmp, 'cache');
    const realTargetScript = 'scripts/ci-hosted/shard-selfcheck.cjs';
    if (!fs.existsSync(path.join(root, realTargetScript))) {
      throw new Error(`Real verification target missing: ${realTargetScript}`);
    }
    const baseEnv = { ...process.env };
    const mainEnv = { ...baseEnv, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' };
    const prEnv = { ...baseEnv, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/1/merge' };
    const inputFiles = expandLocalDependencies(root, [realTargetScript]);

    // 1. Cold run of the real repo selfcheck on main -> miss + execute + write.
    const t0 = performance.now();
    const cold = runCachedTask({
      root,
      cacheDir,
      target: 'shard-selfcheck',
      command: process.execPath,
      args: [realTargetScript],
      inputFiles,
      env: mainEnv,
    });
    const coldMs = Math.round(performance.now() - t0);
    if (
      cold.cacheHit !== false ||
      cold.executed !== true ||
      cold.wroteCache !== true ||
      cold.exitCode !== 0 ||
      !cold.summary.includes('PASS:')
    ) {
      throw new Error(`Cold real-command pass failed contract: ${JSON.stringify(cold)}`);
    }

    // 2. Warm run on PR (read-only) with identical inputs -> HIT, zero execution.
    const t1 = performance.now();
    const warm = runCachedTask({
      root,
      cacheDir,
      target: 'shard-selfcheck',
      command: process.execPath,
      args: [realTargetScript],
      inputFiles,
      env: prEnv,
    });
    const warmMs = Math.round(performance.now() - t1);
    if (
      warm.cacheHit !== true ||
      warm.executed !== false ||
      warm.wroteCache !== false ||
      warm.key !== cold.key ||
      warm.summary !== cold.summary
    ) {
      throw new Error(`Warm hit failed contract: ${JSON.stringify(warm)}`);
    }

    // 3. Input change on PR -> MISS, executes real command, does NOT write cache (PR read-only).
    const mutated = runCachedTask({
      root,
      cacheDir,
      target: 'shard-selfcheck',
      command: process.execPath,
      args: [realTargetScript],
      inputFiles: [...inputFiles, 'package.json'],
      env: prEnv,
    });
    if (
      mutated.cacheHit !== false ||
      mutated.executed !== true ||
      mutated.wroteCache !== false ||
      mutated.exitCode !== 0 ||
      mutated.key === cold.key
    ) {
      throw new Error(`Invalidation/PR-readonly failed contract: ${JSON.stringify(mutated)}`);
    }

    // 4. Real failing command on main -> NEVER cached.
    const failed = runCachedTask({
      root,
      cacheDir,
      target: 'shard-selfcheck-fail',
      command: process.execPath,
      args: ['-e', 'process.exit(1)'],
      inputFiles,
      env: mainEnv,
    });
    if (failed.exitCode !== 1 || failed.wroteCache !== false) {
      throw new Error(`Failure must never be cached: ${JSON.stringify(failed)}`);
    }

    return {
      ok: true,
      schemaVersion: SCHEMA_VERSION,
      target: 'shard-selfcheck',
      command: `node ${realTargetScript}`,
      inputCount: inputFiles.length,
      coldKey: cold.key,
      coldMs,
      warmHit: warm.cacheHit,
      warmMs,
      invalidatedKey: mutated.key,
      prReadOnlyEnforced: !mutated.wroteCache,
      failureNotCached: !failed.wroteCache,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function parseRunArgs(argv) {
  const sep = argv.indexOf('--');
  const flagPart = sep === -1 ? argv : argv.slice(0, sep);
  const cmdPart = sep === -1 ? [] : argv.slice(sep + 1);
  const opts = { target: '', cacheDir: '', inputs: [] };
  for (let i = 0; i < flagPart.length; i++) {
    const arg = flagPart[i];
    if (arg === '--target' && flagPart[i + 1]) opts.target = flagPart[++i];
    else if (arg === '--cache-dir' && flagPart[i + 1]) opts.cacheDir = flagPart[++i];
    else if (arg === '--inputs' && flagPart[i + 1]) {
      opts.inputs.push(...flagPart[++i].split(',').map(s => s.trim()).filter(Boolean));
    }
  }
  return { ...opts, command: cmdPart[0] || '', args: cmdPart.slice(1) };
}

function main(argv = process.argv.slice(2)) {
  if (argv.includes('--verify-hits')) {
    const report = verifyHits();
    console.log(JSON.stringify(report));
    return report;
  }
  if (argv.includes('--run')) {
    const opts = parseRunArgs(argv);
    if (!opts.target || !opts.command) {
      throw new Error('Usage: node scripts/ci-hosted/test-cache.cjs --run --target <name> [--cache-dir <dir>] [--inputs f1,f2] -- <cmd> [args...]');
    }
    const result = runCachedTask({
      root: process.cwd(),
      cacheDir: opts.cacheDir || path.join(process.cwd(), '.tmp', 'test-cache'),
      target: opts.target,
      command: opts.command,
      args: opts.args,
      inputFiles: opts.inputs,
      env: process.env,
    });
    if (result.summary) console.log(result.summary);
    if (result.stderr) console.error(result.stderr);
    console.log(JSON.stringify({
      target: result.target,
      key: result.key.slice(0, 12),
      cacheHit: result.cacheHit,
      executed: result.executed,
      wroteCache: result.wroteCache,
      exitCode: result.exitCode,
    }));
    process.exitCode = result.exitCode;
    return result;
  }
  console.error('Usage: node scripts/ci-hosted/test-cache.cjs (--verify-hits | --run --target <name> -- <cmd> [args...])');
  process.exitCode = 1;
  return null;
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

module.exports = {
  SCHEMA_VERSION,
  expandLocalDependencies,
  computeContentKey,
  canWriteCache,
  readCacheEntry,
  writeCacheEntry,
  runCachedTask,
  verifyHits,
  parseRunArgs,
};
