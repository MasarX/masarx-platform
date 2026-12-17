'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  EPHEMERAL_TUNING,
  isDisposableHostedCi,
  assertDisposableLoopbackTarget,
  assertDisposableCiEnvironment,
  assertDisposableCiDatabaseTarget,
  configureHostedEphemeralTuning,
  tmpfsVolumeCreateArgs,
  cleanupHostedTmpfsDir,
  prepareHostedTmpfsVolume,
} = require('./db-ephemeral.cjs');
const { cloneHostedDatabases, disableHostedAutovacuum } = require('./backend.cjs');
const { shardFiles } = require('./pgtap.cjs');
const { integrationInventory, integrationShardFiles } = require('./integration.cjs');
const { PGTAP_SHARD_COUNT } = require('./database-result.cjs');
const { verifyShardPartition } = require('./shard-completeness.cjs');

const hostedEnv = Object.freeze({
  GITHUB_ACTIONS: 'true',
  RUNNER_ENVIRONMENT: 'github-hosted',
  DEPLOY_ENV: 'ci',
});

// Construct synthetic database URLs at runtime from parts (never commit credential-shaped literals).
const syntheticUser = ['post', 'gres'].join('');
const syntheticPass = ['synthetic', 'password'].join('-');
const syntheticDbUrl = (host, port, query = '') =>
  ['postgresql', '://', syntheticUser, ':', syntheticPass, '@', host, ':', String(port), '/postgres', query].join('');
const syntheticImageId = `sha256:${'a'.repeat(64)}`;

test('CI-only guard accepts Linux GitHub-hosted CI loopback targets and rejects non-CI environments', async () => {
  assert.equal(isDisposableHostedCi(hostedEnv, 'linux'), true);
  assert.equal(isDisposableHostedCi({ GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' }, 'linux'), true);
  assert.equal(isDisposableHostedCi(hostedEnv, 'darwin'), false);
  assert.equal(isDisposableHostedCi({}, 'linux'), false);
  assert.equal(isDisposableHostedCi({ GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted' }, 'linux'), false);

  assert.doesNotThrow(() => assertDisposableCiEnvironment(hostedEnv, 'linux'));
  assert.doesNotThrow(() => assertDisposableCiEnvironment({ GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' }, 'linux'));
  assert.doesNotThrow(() => assertDisposableLoopbackTarget(syntheticDbUrl('127.0.0.1', 15422), 15422, 'Test'));
  assert.doesNotThrow(() => assertDisposableCiDatabaseTarget(syntheticDbUrl('127.0.0.1', 15422), 15422, hostedEnv, 'linux'));

  for (const platform of ['darwin', 'win32']) {
    assert.throws(() => assertDisposableCiEnvironment(hostedEnv, platform), /requires Linux/);
  }
  for (const env of [
    {},
    { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted' },
    { GITHUB_ACTIONS: 'false', RUNNER_ENVIRONMENT: 'github-hosted' },
  ]) {
    assert.throws(() => assertDisposableCiEnvironment(env, 'linux'), /restricted to GitHub-hosted CI runners/);
  }
  for (const deployEnv of ['dev', 'stg', 'staging', 'prod', 'production', 'PROD']) {
    assert.throws(() => assertDisposableCiEnvironment({ ...hostedEnv, DEPLOY_ENV: deployEnv }, 'linux'), /Refusing ephemeral database tuning/);
  }
  for (const [url, port] of [
    [syntheticDbUrl('db.example.invalid', 15422), 15422],
    [syntheticDbUrl('127.0.0.1', 5432), 5432],
    [syntheticDbUrl('127.0.0.1', 15422), 15423],
    [syntheticDbUrl('127.0.0.1', 15422, '?host=/var/run/postgresql'), 15422],
    [syntheticDbUrl('127.0.0.1', 15422, '?hostaddr=192.0.2.1'), 15422],
    [syntheticDbUrl('127.0.0.1', 15422, '?service=prod'), 15422],
  ]) {
    assert.throws(() => assertDisposableCiDatabaseTarget(url, port, hostedEnv, 'linux'), /disposable CI loopback database/);
    await assert.rejects(
      disableHostedAutovacuum(url, port, async () => 't', { async query() { return { rows: [] }; } }),
      /Autovacuum setup requires the disposable CI loopback database/,
    );
  }
});

test('configureHostedEphemeralTuning applies and verifies non-durable settings strictly on CI loopback DBs', async () => {
  const issued = [];
  const admin = async (...commands) => {
    issued.push(...commands);
    return 't\n';
  };
  let polls = 0;
  const db = {
    async query(sql) {
      assert.match(sql, /current_setting\('fsync'\)/);
      assert.match(sql, /current_setting\('synchronous_commit'\)/);
      assert.match(sql, /current_setting\('full_page_writes'\)/);
      assert.match(sql, /current_setting\('checkpoint_timeout'\)/);
      assert.match(sql, /current_setting\('wal_init_zero'\)/);
      polls++;
      return { rows: [{ settings: polls < 2 ? { ...EPHEMERAL_TUNING, fsync: 'on' } : { ...EPHEMERAL_TUNING } }] };
    },
  };
  const loopbackUrl = syntheticDbUrl('127.0.0.1', 15422);
  const result = await configureHostedEphemeralTuning(
    loopbackUrl,
    15422,
    admin,
    db,
    { env: hostedEnv, platform: 'linux', wait: async () => {} },
  );
  assert.deepEqual(result, EPHEMERAL_TUNING);
  assert.deepEqual(issued, [
    "ALTER SYSTEM SET fsync = 'off'",
    "ALTER SYSTEM SET synchronous_commit = 'off'",
    "ALTER SYSTEM SET full_page_writes = 'off'",
    "ALTER SYSTEM SET checkpoint_timeout = '30min'",
    "ALTER SYSTEM SET wal_init_zero = 'off'",
    'SELECT pg_reload_conf()',
  ]);

  await assert.rejects(
    configureHostedEphemeralTuning(
      loopbackUrl,
      15422,
      async () => 'f\n',
      db,
      { env: hostedEnv, platform: 'linux', wait: async () => {} },
    ),
    /Could not reload ephemeral tuning/,
  );

  await assert.rejects(
    configureHostedEphemeralTuning(
      loopbackUrl,
      15422,
      admin,
      { async query() { return { rows: [{ settings: { ...EPHEMERAL_TUNING, fsync: 'on' } }] }; } },
      { env: hostedEnv, platform: 'linux', wait: async () => {} },
    ),
    /did not report expected ephemeral tuning/,
  );
});

test('supabase/config.toml and deploy workflows never enable non-durable Postgres tuning or tmpfs', () => {
  const forbidden = /\b(?:fsync|synchronous_commit|full_page_writes)\s*=\s*['"]?off['"]?|\bcheckpoint_timeout\s*=\s*['"]?30min['"]?/i;
  for (const file of [
    'supabase/config.toml',
    '.github/workflows/deploy.yml',
    '.github/workflows/deploy-stg.yml',
    '.github/workflows/production-preflight.yml',
    '.github/workflows/stg-backup.yml',
  ]) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(forbidden.test(content), false, `Non-durable Postgres setting must never appear in ${file}`);
  }
});

test('prepareHostedTmpfsVolume creates a /dev/shm bind-backed volume and enforces replay-only volume guards', async () => {
  const tempShm = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-shm-test-'));
  try {
    const project = `hosted-${'a'.repeat(16)}`;
    const volume = `supabase_db_${project}`;
    const calls = [];
    const checked = async (command, args) => {
      calls.push({ command, args });
      return '';
    };
    const result = await prepareHostedTmpfsVolume({
      checked,
      env: hostedEnv,
      volume,
      project,
      image: syntheticImageId,
      shmBase: tempShm,
      minFreeBytes: 1,
      platform: 'linux',
    });
    assert.equal(result.enabled, true);
    assert.equal(result.volume, volume);
    assert.ok(result.shmDir.startsWith(`${tempShm}${path.sep}`));
    assert.equal(fs.existsSync(result.shmDir), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, 'docker');
    assert.deepEqual(calls[0].args, tmpfsVolumeCreateArgs({ volume, project, shmDir: result.shmDir, shmBase: tempShm }));
    assert.ok(calls[0].args.includes('--opt') && calls[0].args.includes('o=bind'));
    assert.ok(calls[0].args.includes(`com.supabase.cli.project=${project}`));
    assert.ok(calls[0].args.includes('com.masarx.ci.tmpfs=true'));
    const cleaned = await result.cleanup();
    assert.deepEqual(cleaned, { removed: true, method: 'direct' });
    assert.equal(fs.existsSync(result.shmDir), false);

    // Cleans up shmDir if docker volume create fails.
    let failedDir;
    await assert.rejects(
      prepareHostedTmpfsVolume({
        checked: async (_cmd, args) => {
          failedDir = args.find(arg => arg.startsWith('device=')).slice('device='.length);
          throw new Error('synthetic docker failure');
        },
        env: hostedEnv,
        volume,
        project,
        shmBase: tempShm,
        minFreeBytes: 1,
        platform: 'linux',
      }),
      /synthetic docker failure/,
    );
    assert.ok(failedDir && !fs.existsSync(failedDir), 'Failed volume creation must remove shmDir');

    // Skips cleanly on non-hosted runner or low shm memory.
    const nonHosted = await prepareHostedTmpfsVolume({
      checked, env: {}, volume, project, shmBase: tempShm, minFreeBytes: 1, platform: 'linux',
    });
    assert.equal(nonHosted.enabled, false);
    assert.equal(nonHosted.reason, 'non-hosted-linux');

    const lowMem = await prepareHostedTmpfsVolume({
      checked, env: hostedEnv, volume, project, shmBase: tempShm, minFreeBytes: Number.MAX_SAFE_INTEGER, platform: 'linux',
    });
    assert.equal(lowMem.enabled, false);
    assert.match(lowMem.reason, /^shm-low-memory:/);

    // Rejects non-CI DEPLOY_ENV, cold-only volumes (console-auth, renderer), and non-disposable volume names.
    await assert.rejects(
      prepareHostedTmpfsVolume({
        checked, env: { ...hostedEnv, DEPLOY_ENV: 'prod' }, volume, project, shmBase: tempShm, minFreeBytes: 1, platform: 'linux',
      }),
      /Refusing tmpfs database volume/,
    );
    for (const [badVol, badProj] of [
      ['supabase_db_production', 'production'],
      ['supabase_db_console-auth-123', 'console-auth-123'],
      ['supabase_db_renderer-123', 'renderer-123'],
    ]) {
      await assert.rejects(
        prepareHostedTmpfsVolume({
          checked, env: hostedEnv, volume: badVol, project: badProj, shmBase: tempShm, minFreeBytes: 1, platform: 'linux',
        }),
        /requires a disposable CI database volume name/,
      );
    }
    assert.throws(
      () => tmpfsVolumeCreateArgs({ volume, project, shmDir: '/var/lib/postgresql/data', shmBase: '/dev/shm' }),
      /must live under \/dev\/shm/,
    );
  } finally {
    fs.rmSync(tempShm, { recursive: true, force: true });
  }
});

test('cleanupHostedTmpfsDir falls back to pinned container removal on EACCES and warns instead of swallowing errors', async () => {
  const tempShm = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-shm-cleanup-'));
  const targetDir = path.join(tempShm, 'masarx-pgdata-hosted-0000000000000000-abc');
  try {
    // 1. EACCES on direct rmSync -> falls back to verified bare sha256 runtime image ID -> succeeds on retry.
    let rmCalls = 0;
    const dockerCalls = [];
    const warnings = [];
    const containerRes = await cleanupHostedTmpfsDir({
      shmDir: targetDir,
      image: syntheticImageId,
      checked: async (cmd, args) => {
        dockerCalls.push({ cmd, args });
        return '';
      },
      shmBase: tempShm,
      fsImpl: {
        rmSync() {
          rmCalls++;
          if (rmCalls === 1) {
            const err = new Error('EACCES: permission denied');
            err.code = 'EACCES';
            throw err;
          }
        },
      },
      warn: msg => warnings.push(msg),
    });
    assert.deepEqual(containerRes, { removed: true, method: 'container' });
    assert.equal(rmCalls, 2);
    assert.equal(dockerCalls.length, 1);
    assert.equal(dockerCalls[0].cmd, 'docker');
    assert.ok(dockerCalls[0].args.includes('--user=0'));
    assert.ok(dockerCalls[0].args.includes('--network=none'));
    assert.ok(dockerCalls[0].args.includes('--pull=never'));
    assert.ok(dockerCalls[0].args.includes(syntheticImageId));
    assert.equal(warnings.length, 0);

    // 2. Rejects unpinned/floating tags and non-runtimeId refs (never invokes docker fallback).
    for (const badImage of [
      'postgres:latest',
      'supabase/postgres:17',
      'sha256:1234',
      `registry.example.invalid/supabase/postgres@sha256:${'a'.repeat(64)}`,
    ]) {
      const badDockerCalls = [];
      const badWarnings = [];
      const badRes = await cleanupHostedTmpfsDir({
        shmDir: targetDir,
        image: badImage,
        checked: async (cmd, args) => {
          badDockerCalls.push({ cmd, args });
          return '';
        },
        shmBase: tempShm,
        fsImpl: {
          rmSync() { throw new Error('EACCES: root-owned file'); },
        },
        warn: msg => badWarnings.push(msg),
      });
      assert.equal(badRes.removed, false);
      assert.equal(badRes.method, 'direct');
      assert.equal(badDockerCalls.length, 0, `Unpinned or invalid image ${badImage} must not invoke container fallback`);
      assert.equal(badWarnings.length, 1);
      assert.match(badWarnings[0], /Hosted tmpfs cleanup could not remove/);
    }

    // 3. Non-silent warning when cleanup cannot remove directory (no image or container fails).
    const failWarnings = [];
    const failRes = await cleanupHostedTmpfsDir({
      shmDir: targetDir,
      shmBase: tempShm,
      fsImpl: {
        rmSync() { throw new Error('EACCES: root-owned file'); },
      },
      warn: msg => failWarnings.push(msg),
    });
    assert.equal(failRes.removed, false);
    assert.equal(failWarnings.length, 1);
    assert.match(failWarnings[0], /Hosted tmpfs cleanup could not remove/);

    // 4. Refuses to delete anything outside shmBase.
    await assert.rejects(
      cleanupHostedTmpfsDir({ shmDir: '/var/lib/postgresql/data', shmBase: tempShm }),
      /must live under/,
    );
  } finally {
    fs.rmSync(tempShm, { recursive: true, force: true });
  }
});

test('cold-start entry points never pre-create tmpfs volumes and all callers guard ephemeral tuning with isDisposableHostedCi', () => {
  for (const file of [
    'scripts/ci-hosted/console-v2-auth-qualification.cjs',
    'scripts/ci-hosted/renderer-upgrade-rehearsal.cjs',
  ]) {
    const src = fs.readFileSync(file, 'utf8');
    assert.equal(src.includes('prepareHostedTmpfsVolume'), false, `${file} must not pre-create tmpfs volumes on cold start`);
    assert.match(src, /if \(isDisposableHostedCi\(/, `${file} must guard ephemeral tuning with isDisposableHostedCi`);
  }
  for (const file of ['scripts/ci-hosted/backend.cjs', 'scripts/ci-hosted/disposable-backend.cjs']) {
    const src = fs.readFileSync(file, 'utf8');
    assert.match(src, /if \(isDisposableHostedCi\(/, `${file} must guard ephemeral tuning with isDisposableHostedCi`);
    if (src.includes('if (restoreReplay)')) {
      const replayBlockStart = src.indexOf('if (restoreReplay)');
      const verifyIdx = src.indexOf('verifyReplayArtifact(', replayBlockStart);
      const tmpfsIdx = src.indexOf('prepareHostedTmpfsVolume(', replayBlockStart);
      const restoreIdx = src.indexOf('restoreReplayVolume(', replayBlockStart);
      assert.ok(verifyIdx > replayBlockStart, `${file} must verify replay artifact inside restoreReplay`);
      assert.ok(tmpfsIdx > verifyIdx, `${file} must prepare tmpfs volume after verifyReplayArtifact`);
      assert.ok(restoreIdx > tmpfsIdx, `${file} must restore replay volume after prepareHostedTmpfsVolume`);
    } else {
      assert.equal(src.includes('prepareHostedTmpfsVolume('), false, `${file} without restoreReplay must not call prepareHostedTmpfsVolume`);
    }
  }
});

test('cloneHostedDatabases uses TEMPLATE postgres STRATEGY WAL_LOG and always reopens connections', async () => {
  const issued = [];
  const created = [];
  await cloneHostedDatabases(async (...commands) => {
    issued.push(...commands);
    if (commands[0].includes('json_build_object')) return JSON.stringify({ owner: 'postgres', limit: -1, explicitAcl: false });
    if (commands[0].includes('pg_terminate_backend')) return '0';
    return '[]';
  }, ['pgtap_worker_1', 'pgtap_worker_2'], created);
  assert.deepEqual(created, ['pgtap_worker_1', 'pgtap_worker_2']);
  assert.equal(issued[1], 'ALTER DATABASE postgres ALLOW_CONNECTIONS false');
  assert.match(issued[4], /^CREATE DATABASE pgtap_worker_1 TEMPLATE postgres STRATEGY WAL_LOG OWNER postgres CONNECTION LIMIT -1$/);
  assert.match(issued[6], /^CREATE DATABASE pgtap_worker_2 TEMPLATE postgres STRATEGY WAL_LOG OWNER postgres CONNECTION LIMIT -1$/);
  assert.equal(issued.at(-1), 'ALTER DATABASE postgres ALLOW_CONNECTIONS true');
});

test('verifyShardPartition proves 100% coverage with zero gaps and zero overlaps for live pgTAP and integration shards', () => {
  const tapEntries = fs.readdirSync('supabase/tests/pgtap');
  const tapInventory = tapEntries.filter(file => file.toLowerCase().endsWith('.sql')).sort();
  const shardNumbers = Array.from({ length: PGTAP_SHARD_COUNT }, (_, i) => i + 1);

  for (const hosted of [false, true]) {
    const partitions = shardNumbers.map(n => shardFiles(tapEntries, `${n}/${PGTAP_SHARD_COUNT}`, { hosted }));
    const proof = verifyShardPartition(tapInventory, partitions, { label: `pgTAP (hosted=${hosted})`, minShards: PGTAP_SHARD_COUNT });
    assert.equal(proof.total, tapInventory.length);
    assert.equal(proof.shards, PGTAP_SHARD_COUNT);
    assert.equal(proof.counts.reduce((sum, n) => sum + n, 0), tapInventory.length);
  }

  const intInventory = integrationInventory();
  const intPartitions = [
    ...shardNumbers.map(n => integrationShardFiles(`${n}/${PGTAP_SHARD_COUNT}`, intInventory)),
    integrationShardFiles('build', intInventory),
  ];
  const intProof = verifyShardPartition(intInventory, intPartitions, { label: 'integration', minShards: PGTAP_SHARD_COUNT + 1 });
  assert.equal(intProof.total, intInventory.length);
  assert.equal(intProof.counts.reduce((sum, n) => sum + n, 0), intInventory.length);

  // Negative cases: gap, overlap, unexpected, empty shard, duplicate inventory.
  assert.throws(() => verifyShardPartition(['a.sql', 'b.sql', 'c.sql'], [['a.sql'], ['b.sql']], { label: 'test' }), /missing: c\.sql/);
  assert.throws(() => verifyShardPartition(['a.sql', 'b.sql'], [['a.sql', 'b.sql'], ['b.sql']], { label: 'test' }), /overlapping: b\.sql \(shards 1 & 2\)/);
  assert.throws(() => verifyShardPartition(['a.sql', 'b.sql'], [['a.sql'], ['b.sql', 'rogue.sql']], { label: 'test' }), /unexpected: rogue\.sql \(shard 2\)/);
  assert.throws(() => verifyShardPartition(['a.sql', 'b.sql'], [['a.sql', 'b.sql'], []], { label: 'test' }), /Empty test shard 2\/2/);
  assert.throws(() => verifyShardPartition(['a.sql', 'a.sql'], [['a.sql']], { label: 'test' }), /Duplicate entries/);
});
