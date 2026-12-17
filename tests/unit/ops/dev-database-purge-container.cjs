'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const repo = path.resolve(__dirname, '../../..');
const postgres = 'postgres@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9';
const gcrMirror = `mirror.gcr.io/library/${postgres}`;
const ecrMirror = `public.ecr.aws/docker/library/${postgres}`;
const pullMirrors = [gcrMirror, ecrMirror];
const cachedImages = [gcrMirror, ecrMirror, postgres];
const defaultLockDir = path.join(tmpdir(), 'dev-purge-postgres-pull-97fb5337.lock');
const defaultPollMs = 200;
const defaultStaleLockMs = 120_000;
const defaultLockTimeoutMs = 180_000;
const defaultPullTimeoutMs = 90_000;
const defaultRetryDelaysMs = [1_000, 2_000];
const cutoff = Date.UTC(2025, 0, 2) / 1000;
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

function paceAttempt(ms) {
  if (!(ms > 0)) return;
  // eslint-disable-next-line no-restricted-syntax -- Pace cross-worker pull lock polling and registry pull backoff while waiting on Docker image state.
  Atomics.wait(waitBuffer, 0, 0, ms);
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

function findCachedImage(docker, images = cachedImages) {
  return images.find((ref) => docker(['image', 'inspect', ref]).status === 0);
}

function readLockOwner(lockDir) {
  try {
    return JSON.parse(readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
  } catch {
    return null;
  }
}

function tryAcquireLock(lockDir, ownerToken, now) {
  try {
    mkdirSync(lockDir);
  } catch (error) {
    if (error && error.code === 'EEXIST') return false;
    throw error;
  }
  const ownerPath = path.join(lockDir, 'owner.json');
  const tempPath = path.join(lockDir, `owner.${ownerToken}.tmp`);
  try {
    writeFileSync(tempPath, JSON.stringify({
      pid: process.pid,
      token: ownerToken,
      createdAt: now(),
    }));
    renameSync(tempPath, ownerPath);
  } catch (error) {
    rmSync(lockDir, { recursive: true, force: true });
    throw error;
  }
  return true;
}

function releaseLock(lockDir, ownerToken) {
  const owner = readLockOwner(lockDir);
  if (owner && owner.token === ownerToken) {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

function isLockStale(lockDir, { staleLockMs, now, isPidAlive }) {
  let stats;
  try {
    stats = statSync(lockDir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
  const owner = readLockOwner(lockDir);
  if (owner && Number.isInteger(owner.pid) && !isPidAlive(owner.pid)) {
    return true;
  }
  const createdAt = owner && Number.isFinite(owner.createdAt) ? owner.createdAt : stats.mtimeMs;
  return now() - createdAt >= staleLockMs;
}

function reclaimStaleLock(lockDir, options) {
  if (!isLockStale(lockDir, options)) return false;
  const staleDir = `${lockDir}.stale-${process.pid}-${randomUUID()}`;
  try {
    renameSync(lockDir, staleDir);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTEMPTY' || error.code === 'EEXIST')) {
      return false;
    }
    throw error;
  }
  rmSync(staleDir, { recursive: true, force: true });
  return true;
}

function pullFromMirrors(docker, {
  mirrors = pullMirrors,
  retryDelaysMs = defaultRetryDelaysMs,
  pullTimeoutMs = defaultPullTimeoutMs,
  pace = paceAttempt,
} = {}) {
  const failures = [];
  for (let round = 0; round <= retryDelaysMs.length; round += 1) {
    for (const ref of mirrors) {
      let result;
      try {
        result = docker(['pull', ref], {}, pullTimeoutMs);
      } catch (error) {
        if (error && error.code === 'ETIMEDOUT') {
          failures.push(`round ${round + 1} ${ref}: timed out after ${pullTimeoutMs}ms`);
          continue;
        }
        throw error;
      }
      if (result.status === 0) return ref;
      const detail = `${result.stderr || ''}${result.stdout || ''}`.trim();
      failures.push(`round ${round + 1} ${ref} (exit ${result.status}): ${detail}`);
    }
    if (round < retryDelaysMs.length) {
      pace(retryDelaysMs[round]);
    }
  }
  throw new Error(`Failed to pull pinned PostgreSQL image from mirrors:\n${failures.join('\n')}`);
}

function ensureImage(docker, {
  images = cachedImages,
  mirrors = pullMirrors,
  lockDir = defaultLockDir,
  pollMs = defaultPollMs,
  staleLockMs = defaultStaleLockMs,
  lockTimeoutMs = defaultLockTimeoutMs,
  pullTimeoutMs = defaultPullTimeoutMs,
  retryDelaysMs = defaultRetryDelaysMs,
  pace = paceAttempt,
  now = Date.now,
  isPidAlive = defaultIsPidAlive,
} = {}) {
  const cached = findCachedImage(docker, images);
  if (cached) return cached;

  const parentDir = path.dirname(lockDir);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true });
  }
  const ownerToken = `${process.pid}-${randomUUID()}`;
  const deadline = now() + lockTimeoutMs;

  while (true) {
    if (tryAcquireLock(lockDir, ownerToken, now)) {
      try {
        const cachedUnderLock = findCachedImage(docker, images);
        if (cachedUnderLock) return cachedUnderLock;
        return pullFromMirrors(docker, { mirrors, retryDelaysMs, pullTimeoutMs, pace });
      } finally {
        releaseLock(lockDir, ownerToken);
      }
    }

    const warmed = findCachedImage(docker, images);
    if (warmed) return warmed;

    if (reclaimStaleLock(lockDir, { staleLockMs, now, isPidAlive })) {
      continue;
    }

    if (now() >= deadline) {
      throw new Error(`Timed out waiting for PostgreSQL image pull lock at ${lockDir}`);
    }

    pace(pollMs);
  }
}

function rehearse(scenario, epoch = cutoff) {
  const underJest = typeof test === 'function';
  const root = underJest ? repo : path.resolve(process.argv[2] || repo);
  const dir = mkdtempSync(path.join(tmpdir(), 'dev-purge-postgres-'));
  const dockerConfig = path.join(dir, 'docker-config');
  const name = `dev-purge-${randomUUID()}`;
  let started = false;
  let volume;
  const docker = (args, env = {}, timeout = 60_000) => {
    const result = spawnSync('docker', ['--host', 'unix:///var/run/docker.sock', ...args], {
      encoding: 'utf8', timeout, env: { ...process.env, ...env, DOCKER_CONFIG: dockerConfig },
    });
    if (result.error) throw result.error;
    return result;
  };
  try {
    mkdirSync(dockerConfig);
    const scripts = path.join(dir, 'scripts/deploy');
    mkdirSync(scripts, { recursive: true });
    for (const file of readdirSync(path.join(root, 'scripts/deploy'))) {
      if (/^dev-database-purge-.*\.sql$/.test(file)) cpSync(path.join(root, 'scripts/deploy', file), path.join(scripts, file));
    }
    writeFileSync(path.join(scripts, 'dev-database-size.sh'), `#!/bin/bash
set -eu
counter=/tmp/purge-metric-count
calls=$(cat "$counter" 2>/dev/null || echo 0)
printf '%s' "$((calls + 1))" > "$counter"
if [[ -r /tmp/purge-wal-at && "$calls" -eq "$(cat /tmp/purge-wal-at)" ]]; then
  psql -XqAt -U postgres -v ON_ERROR_STOP=1 \
    -c "INSERT INTO public.purge_wal_noise SELECT repeat(md5(i::text), 16) FROM generate_series(1, 16000) i" >/dev/null
fi
if [[ -r /tmp/purge-metric-cutoff && "$calls" -ge "$(cat /tmp/purge-metric-cutoff)" ]]; then
  echo -1
else
  echo 900000000
fi
`);
    // Run the case beside PostgreSQL. Each psql still opens a separate session,
    // but hundreds of short queries no longer each need a Docker exec.
    const runner = 'tests/unit/ops/dev-database-purge-cases.cjs';
    for (const file of [runner, 'config/dev/database-size.json',
      'scripts/deploy/dev-database-size.cjs']) {
      cpSync(path.join(repo, file), path.join(dir, file));
    }
    // The scenarios reference migration filenames literally. Stage those fixtures
    // and the target revision's receipt migration instead of the full SQL history.
    const cases = readFileSync(path.join(repo, runner), 'utf8');
    const migrations = 'supabase/migrations';
    for (const file of readdirSync(path.join(repo, migrations))) {
      if (file.endsWith('.sql') && cases.includes(file)) cpSync(path.join(repo, migrations, file), path.join(dir, migrations, file));
    }
    for (const file of readdirSync(path.join(root, migrations))) {
      if (file.endsWith('_dev_fixture_purge_receipts.sql')) {
        cpSync(path.join(root, migrations, file), path.join(dir, migrations, file));
      }
    }
    cpSync(path.join(root, 'scripts/deploy/dev-database-size.sh'), path.join(scripts, 'driver.sh'));
    // Reuse any locally cached mirror of the pinned digest; on a cache miss,
    // serialize pulls across Jest workers so only one worker contacts registries.
    const resolvedImage = ensureImage(docker);
    // Initialize and run the server on its local Unix socket, with no network or host database access.
    // Keep the anonymous volume and its cleanup checks. Back it with tmpfs so
    // repeated fixture resets avoid host disk contention without disabling WAL.
    const start = docker(['run', '-d', '--pull=never',
      '--mount', 'type=volume,dst=/var/lib/postgresql/data,volume-opt=type=tmpfs,volume-opt=device=tmpfs,volume-opt=o=size=192m',
      '--memory=512m', '--cpus=1', '--pids-limit=128', '--name', name, '--network', 'none',
      '-e', 'POSTGRES_INITDB_ARGS=--no-sync', '-e', 'POSTGRES_PASSWORD', resolvedImage,
      'postgres', '-c', 'listen_addresses=', '-c', 'jit=off'], { POSTGRES_PASSWORD: randomUUID() });
    assert.equal(start.status, 0, start.stderr);
    started = true;
    const mounts = docker(['inspect', '--format', '{{range .Mounts}}{{.Type}} {{.Name}}{{end}}', name]);
    assert.match(mounts.stdout.trim(), /^volume [a-f0-9]{64}$/);
    volume = mounts.stdout.trim().split(' ')[1];
    const copied = docker(['cp', `${dir}/.`, `${name}:/work`]);
    assert.equal(copied.status, 0, copied.stderr);
    const node = docker(['cp', process.execPath, `${name}:/usr/local/bin/node`]);
    assert.equal(node.status, 0, node.stderr);
    // Wait for the final server, after the initialization server has exited.
    const ready = docker(['exec', name, 'bash', '-c',
      'until grep -qx postgres /proc/1/comm && pg_isready -q -U postgres -h /var/run/postgresql; do sleep .1; done']);
    assert.equal(ready.status, 0, ready.stderr);
    const result = docker(['exec', '-w', '/work', name, 'node', runner,
      scenario, String(epoch), String(cutoff)]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
  } finally {
    try {
      if (started) {
        const removed = docker(['rm', '-fv', name]);
        assert.equal(removed.status, 0, removed.stderr);
        assert.match(docker(['container', 'inspect', '--format', '{{.Name}}', name]).stderr, /no such/i);
        if (volume) assert.match(docker(['volume', 'inspect', '--format', '{{.Name}}', volume]).stderr, /no such/i);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

module.exports = {
  rehearse,
  cutoff,
  ensureImage,
  pullMirrors,
  cachedImages,
  defaultLockDir,
};
