'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCHEMA_VERSION = 'masarx-test-cache.v2';
const SHARD_CHECK = 'scripts/ci-hosted/shard-selfcheck.cjs';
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
    const source = fs.readFileSync(full, 'utf8');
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
  nodeOptions = process.env.NODE_OPTIONS || '',
  platform = process.platform,
  arch = process.arch,
} = {}) {
  if (!target) throw new Error('Cache target is required');
  const executable = Array.isArray(command) ? command[0] : command;
  if (!executable || !inputFiles.length || inputFiles.some(file => !file?.trim()) || !nodeVersion || !platform || !arch) {
    throw new Error('Cache command, inputs and toolchain are required');
  }
  const resolvedInputs = expandDeps
    ? expandLocalDependencies(root, inputFiles)
    : [...new Set(inputFiles.map(toPosix).filter(Boolean))].sort();
  const manifest = [];
  for (const rel of resolvedInputs) {
    const digest = hashFile(root, rel);
    if (!digest) throw new Error(`Missing cache input: ${rel}`);
    manifest.push([rel, digest]);
  }
  const payload = JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    target,
    command,
    runtime: { nodeVersion, platform, arch, nodeOptions, versions: process.versions },
    toolchain: ['.nvmrc', 'package.json', 'package-lock.json'].map(file => hashFile(root, file)),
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

function normalizeOutcomes(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const ids = new Set();
  for (const row of rows) {
    if (typeof row?.id !== 'string' || !row.id.trim() || ids.has(row.id)
      || !['passed', 'failed'].includes(row.status)) return null;
    ids.add(row.id);
  }
  return rows.map(({ id, status }) => ({ id, status })).sort((a, b) => a.id < b.id ? -1 : 1);
}

function entryDigest({ schemaVersion, key, target, exitCode, summary, outcomes }) {
  return sha256(JSON.stringify({ schemaVersion, key, target, exitCode, summary, outcomes }));
}

function inspectEntry(filePath, key, target) {
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (raw.schemaVersion !== SCHEMA_VERSION || raw.key !== key || raw.target !== target
      || raw.exitCode !== 0 || typeof raw.summary !== 'string' || raw.digest !== entryDigest(raw)) {
      return { reason: 'integrity' };
    }
    const outcomes = normalizeOutcomes(raw.outcomes);
    if (!outcomes || outcomes.some(row => row.status !== 'passed')) return { reason: 'invalid-proof' };
    return { cached: { ...raw, outcomes } };
  } catch {
    return { reason: 'integrity' };
  }
}

function readCacheEntry(cacheDir, key, target) {
  return inspectEntry(path.join(cacheDir, `${key}.json`), key, target).cached || null;
}

function writeCacheEntry(cacheDir, { key, target, summary, outcomes }) {
  outcomes = normalizeOutcomes(outcomes);
  if (!outcomes || outcomes.some(row => row.status !== 'passed')) throw new Error('Missing passing per-ID proof');
  fs.mkdirSync(cacheDir, { recursive: true });
  const record = {
    schemaVersion: SCHEMA_VERSION,
    key,
    target,
    exitCode: 0,
    summary: String(summary || ''),
    outcomes,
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
  verifyHits = false,
} = {}) {
  const shardCheck = !executor && [process.execPath, 'node'].includes(command)
    && args.length === 1 && args[0] === SHARD_CHECK;
  const key = computeContentKey({
    root, target, command: [command, ...args], nodeOptions: env.NODE_OPTIONS || '',
    inputFiles: shardCheck ? [...inputFiles, SHARD_CHECK] : inputFiles,
  });
  const file = path.join(cacheDir, `${key}.json`);
  const { cached, reason } = inspectEntry(file, key, target);
  const hit = cached && {
    key, target, cacheHit: true, executed: false, wroteCache: false, exitCode: 0,
    summary: cached.summary, stderr: '', outcomes: cached.outcomes, alert: false, discrepancies: [],
  };
  const expected = !shardCheck || (cached?.outcomes.length === 1 && cached.outcomes[0].id === SHARD_CHECK);
  if (hit && expected && !verifyHits) return hit;

  // The sample is the uncached execution. Never retry a failing sample to get green.
  const execResult = executor
    ? executor()
    : spawnSync(command, args, { cwd: root, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const exitCode = execResult.error ? 1 : (execResult.status ?? 1);
  const summary = String(execResult.stdout || '').trim().slice(0, 4000);
  const stderr = String(execResult.stderr || '').trim().slice(0, 4000);
  // This assertion script has one native ID. Other executors must supply explicit terminal rows.
  const outcomes = shardCheck && (exitCode || summary.startsWith('PASS:'))
    ? [{ id: SHARD_CHECK, status: exitCode ? 'failed' : 'passed' }]
    : normalizeOutcomes(execResult.outcomes);
  const clean = { key, target, cacheHit: false, executed: true, wroteCache: false, exitCode,
    summary, stderr, outcomes, alert: false, discrepancies: [] };
  if (hit && exitCode === 0 && JSON.stringify(cached.outcomes) === JSON.stringify(outcomes)) {
    return { ...hit, executed: true, verified: true };
  }
  const writable = canWriteCache(env, { readOnly });
  if (reason || hit) {
    if (writable) fs.rmSync(file, { force: true });
    const discrepancy = { key, target, alert: true, reason: reason || 'outcome-mismatch',
      cached: cached?.outcomes ?? null, clean: outcomes, exitCode };
    const dir = env.RUNNER_TEMP || path.join(root, '.tmp');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'test-cache-discrepancies.jsonl'), `${JSON.stringify(discrepancy)}\n`);
    return { ...clean, alert: true, discrepancies: [discrepancy] };
  }
  if (exitCode === 0 && writable && outcomes?.every(row => row.status === 'passed')) {
    writeCacheEntry(cacheDir, { key, target, summary, outcomes });
    clean.wroteCache = true;
  }
  return clean;
}

function verifyCacheHit(options) {
  return runCachedTask({ ...options, verifyHits: true });
}

function verifyHits({ root = process.cwd() } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-test-cache-verify-'));
  try {
    const cacheDir = path.join(tmp, 'cache');
    const realTargetScript = SHARD_CHECK;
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

function reportAlert(result) {
  if (result.alert) console.error(`::warning title=Cache verification failed::${result.key} ${result.discrepancies[0].reason}`);
}

function main(argv = process.argv.slice(2)) {
  const flags = argv.slice(0, argv.includes('--') ? argv.indexOf('--') : argv.length);
  if (flags.includes('--verify-hits') && !flags.includes('--run')) {
    const report = verifyHits();
    // Sample the actual restored helper entry from the preceding hosted --run step.
    const sample = verifyCacheHit({
      cacheDir: parseRunArgs(flags).cacheDir || path.join(process.env.RUNNER_TEMP || '.tmp', 'ci-hosted-test-cache'),
      target: report.target, command: 'node', args: [SHARD_CHECK],
    });
    report.sample = sample;
    report.ok = !sample.alert && sample.exitCode === 0 && Boolean(sample.outcomes);
    reportAlert(sample);
    process.exitCode = sample.exitCode || (sample.outcomes ? 0 : 1);
    console.log(JSON.stringify(report));
    return report;
  }
  if (flags.includes('--run')) {
    const opts = parseRunArgs(argv);
    if (!opts.target || !opts.command) {
      throw new Error('Usage: node scripts/ci-hosted/test-cache.cjs --run [--verify-hits] --target <name> [--cache-dir <dir>] --inputs f1,f2 -- <cmd> [args...]');
    }
    const result = runCachedTask({
      root: process.cwd(),
      cacheDir: opts.cacheDir || path.join(process.cwd(), '.tmp', 'test-cache'),
      target: opts.target,
      command: opts.command,
      args: opts.args,
      inputFiles: opts.inputs,
      verifyHits: flags.includes('--verify-hits'),
      env: process.env,
    });
    reportAlert(result);
    if (result.summary) console.log(result.summary);
    if (result.stderr) console.error(result.stderr);
    console.log(JSON.stringify({
      target: result.target,
      key: result.key,
      cacheHit: result.cacheHit,
      executed: result.executed,
      wroteCache: result.wroteCache,
      exitCode: result.exitCode,
      outcomes: result.outcomes,
      verified: result.verified,
      alert: result.alert,
      discrepancies: result.discrepancies,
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
  verifyCacheHit,
  verifyHits,
  parseRunArgs,
};
