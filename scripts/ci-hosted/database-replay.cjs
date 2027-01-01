'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const http = require('node:http');
const { ClassifiedFailure } = require('./diagnostics.cjs');

const archiveName = 'postgres.tar.gz';
const manifestName = 'manifest.json';
const digestPattern = /^[a-f0-9]{64}$/;
const commitPattern = /^[a-f0-9]{40}$/;
const runIdPattern = /^[1-9]\d*$/;
const imagePattern = /^sha256:[a-f0-9]{64}$/;
// The Vault migration seals this public placeholder from 202510200025_label_provider_settings_update.sql.
const rendererPlaceholder = 'EXAMPLE_PASSWORD';

function isReplayRequested(env = process.env) {
  return env?.GITHUB_EVENT_NAME === 'workflow_dispatch' && env?.DATABASE_REPLAY_REQUESTED === 'true';
}

// Hash each basename and the digest of its exact bytes in replay order.
function migrationDigest(source, files) {
  if (!Array.isArray(files) || !files.length) throw new Error('Database replay requires a nonempty migration list');
  const hash = createHash('sha256');
  for (const name of files) {
    const file = path.join(source, name);
    if (!fs.lstatSync(file).isFile()) throw new Error('Database replay inputs must be regular migration files');
    hash.update(name + '\0');
    hash.update(createHash('sha256').update(fs.readFileSync(file)).digest());
  }
  return hash.digest('hex');
}

// Hash canonical Supabase config and any ordered seed inputs affecting database replay.
function configDigest(configPath = 'supabase/config.toml', seedFiles = []) {
  if (!fs.lstatSync(configPath).isFile()) throw new Error('Database replay config must be a regular file');
  const hash = createHash('sha256');
  hash.update('config:' + path.basename(configPath) + '\0');
  hash.update(createHash('sha256').update(fs.readFileSync(configPath)).digest());
  for (const seed of [...seedFiles].sort()) {
    if (!fs.lstatSync(seed).isFile()) throw new Error('Database replay seed inputs must be regular files');
    hash.update('seed:' + path.basename(seed) + '\0');
    hash.update(createHash('sha256').update(fs.readFileSync(seed)).digest());
  }
  return hash.digest('hex');
}

function validateBinding(binding) {
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
    throw new Error('Database replay binding must be an object');
  }
  const checks = [
    ['commit', commitPattern],
    ['runId', runIdPattern],
    ['migrations', digestPattern],
    ['config', digestPattern],
    ['image', imagePattern],
  ];
  for (const [key, pattern] of checks) {
    if (typeof binding[key] !== 'string' || !pattern.test(binding[key])) {
      throw new Error(`Invalid database replay binding ${key}`);
    }
  }
  return binding;
}

function buildReplayBinding({ commit, runId, migrationSource, migrationFiles, image,
  configPath = 'supabase/config.toml', seedFiles = [] }) {
  return validateBinding({
    commit,
    runId,
    migrations: migrationDigest(migrationSource, migrationFiles),
    config: configDigest(configPath, seedFiles),
    image,
  });
}

async function archiveDigest(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error('Database replay archive must be a nonempty regular file');
  }
  const hash = createHash('sha256');
  for await (const bytes of fs.createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

async function writeManifest(directory, binding) {
  validateBinding(binding);
  const artifactSha256 = await archiveDigest(path.join(directory, archiveName));
  fs.writeFileSync(path.join(directory, manifestName), JSON.stringify({ ...binding, artifactSha256 }) + '\n',
    { mode: 0o600, flag: 'wx' });
  return artifactSha256;
}

async function verifyReplayArtifact(directory, binding, expectedSha256) {
  validateBinding(binding);
  const file = path.join(directory, manifestName);
  if (!fs.lstatSync(file).isFile()) throw new Error('Database replay manifest must be a regular file');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Database replay manifest must be a JSON object');
  }
  const expectedKeys = new Set([...Object.keys(binding), 'artifactSha256']);
  for (const key of Object.keys(manifest)) {
    if (!expectedKeys.has(key)) throw new Error(`Unexpected database replay manifest field: ${key}`);
  }
  for (const [key, expected] of Object.entries(binding)) {
    if (manifest[key] !== expected) throw new Error(`Database replay artifact ${key} mismatch`);
  }
  if (!digestPattern.test(expectedSha256 || '') || manifest.artifactSha256 !== expectedSha256
    || await archiveDigest(path.join(directory, archiveName)) !== expectedSha256) {
    throw new Error('Database replay archive SHA-256 mismatch');
  }
}

const dataMount = '/var/lib/postgresql/data';

function replayVolumeCommand({ volume, image, directory }, exportData, script, args = []) {
  if (!/^supabase_db_(?:hosted|journey)-[a-f0-9]{16}$/.test(volume) || !imagePattern.test(image)) {
    throw new Error('Database replay requires a disposable volume and verified image');
  }
  return ['run', '--rm', '--network=none', '--pull=never', '--user=0', '--entrypoint=/bin/sh',
    '--mount', `type=volume,src=${volume},dst=/database,volume-nocopy${exportData ? ',readonly' : ''}`,
    '--mount', `type=bind,src=${directory},dst=/artifact${exportData ? '' : ',readonly'}`,
    image, '-ec', script, 'database-replay', ...args];
}

async function requireSafeReplayInventory(admin) {
  // Compare only referenced renderer entries inside Postgres and return presence flags only.
  const inventory = JSON.parse(await admin(`WITH renderer_settings(value) AS (
      SELECT value FROM public.settings_versions WHERE category = 'label_provider'
      UNION ALL
      SELECT cached_value FROM public.settings WHERE category = 'label_provider'
    ), renderer_refs AS (
      SELECT ref->>'id' AS id FROM renderer_settings
      CROSS JOIN LATERAL jsonb_path_query(value, '$.providers[*].invoke_secret_ref') AS refs(ref)
      WHERE ref->>'type' = 'SecretRef'
    )
    SELECT json_build_object(
      'auth.users', EXISTS (SELECT FROM auth.users),
      'storage.objects', EXISTS (SELECT FROM storage.objects),
      'vault.secrets', EXISTS (
        SELECT FROM vault.secrets s
        WHERE CASE WHEN starts_with(s.name, 'label_provider/')
          AND EXISTS (SELECT FROM renderer_refs r WHERE r.id = s.id::text)
        THEN (SELECT d.decrypted_secret COLLATE "C" = '${rendererPlaceholder}'
              FROM vault.decrypted_secrets d WHERE d.id = s.id) IS DISTINCT FROM TRUE
        ELSE TRUE END
      ))`));
  const unsafe = ['auth.users', 'storage.objects', 'vault.secrets'].filter(table => inventory?.[table] !== false);
  if (unsafe.length) {
    const tables = unsafe.join(', ');
    throw new ClassifiedFailure(`Replay artifact has unsafe inventory: ${tables}`, `unsafe ${tables}`);
  }
}

async function verifyReplayInventoryGuard(admin) {
  await requireSafeReplayInventory(admin);
  const rejectsFixture = (table, fixture) => assert.rejects(
    requireSafeReplayInventory(query => admin('BEGIN', fixture, query, 'ROLLBACK')),
    { message: `Replay artifact has unsafe inventory: ${table}` });

  await rejectsFixture('auth.users', `INSERT INTO auth.users (id, email, aud, role)
    VALUES (gen_random_uuid(), gen_random_uuid() || '@example.test', 'authenticated', 'authenticated')`);
  await rejectsFixture('vault.secrets', `DO $$ BEGIN
    PERFORM vault.create_secret(gen_random_uuid()::text);
  END $$`);
  await rejectsFixture('vault.secrets', `DO $$ BEGIN
    PERFORM vault.create_secret('${rendererPlaceholder}', 'label_provider/' || gen_random_uuid());
  END $$`);
  await rejectsFixture('vault.secrets', `DO $$ BEGIN
    PERFORM vault.update_secret(id, gen_random_uuid()::text)
    FROM vault.secrets WHERE starts_with(name, 'label_provider/') LIMIT 1;
  END $$`);
  await requireSafeReplayInventory(admin);
}

async function checkedReplayData(admin) {
  const dataDirectory = (await admin('SHOW data_directory')).trim();
  if (dataDirectory !== dataMount && !dataDirectory.startsWith(dataMount + '/')) {
    throw new ClassifiedFailure('PostgreSQL data directory is outside the disposable volume', 'outside disposable volume');
  }
  const relativeData = dataDirectory.slice(dataMount.length);
  if (!/^(\/[a-zA-Z0-9_-]+)*$/.test(relativeData)) {
    throw new ClassifiedFailure('Unexpected PostgreSQL data directory', 'invalid relative directory');
  }
  await requireSafeReplayInventory(admin);
  return relativeData;
}

const stoppedClusterCheck = `
    export LC_ALL=C
    data="/database$1"
    state=$(pg_controldata "$data")
    printf '%s\\n' "$state" | grep -Eq '^Database cluster state:[[:space:]]+shut down$'
    test -d "$data/pg_wal"
    test ! -L "$data/pg_wal"
    test -z "$(ls -A "$data/pg_tblspc")"
`;

async function exportReplayVolume({ checked, env, volume, image, directory, admin }) {
  const mount = (await checked('docker', ['inspect', '--format',
    `{{range .Mounts}}{{if eq .Destination "${dataMount}"}}{{.Type}}:{{.Name}}{{end}}{{end}}`, volume],
  env, 15000, { quiet: true })).trim();
  if (mount !== `volume:${volume}`) throw new Error('Unexpected disposable PostgreSQL data volume');
  const relativeData = await checkedReplayData(admin);

  await checked('docker', ['stop', '--signal=SIGINT', '--timeout=60', volume], env, 70000, { quiet: true });
  const script = `${stoppedClusterCheck}
    tar --numeric-owner --sparse -I 'gzip -1' -cf /artifact/${archiveName} -C /database .
  `;
  await checked('docker', replayVolumeCommand({ volume, image, directory }, true, script, [relativeData]),
    env, 120000, { quiet: true });
}

async function restoreReplayVolume({ checked, env, volume, image, directory }) {
  const script = `
    test -z "$(ls -A /database)"
    tar --numeric-owner -xzf "/artifact/${archiveName}" -C /database
  `;
  await checked('docker', replayVolumeCommand({ volume, image, directory }, false, script),
    env, 120000, { quiet: true });
}

async function verifyReplayServiceBootstrap(apiUrl, serviceRoleKey) {
  // The pinned Realtime entrypoint reseeds its tenant from the shard's runtime configuration.
  await new Promise((resolve, reject) => {
    const request = http.get(new URL('/realtime/v1/websocket', apiUrl), {
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'), 'x-api-key': serviceRoleKey },
      signal: AbortSignal.timeout(10000),
    });
    request.once('upgrade', (_response, socket) => {
      socket.destroy();
      resolve();
    });
    request.once('response', response => {
      response.resume();
      reject(new Error(`Replay shard Realtime rejected its service-role JWT (HTTP ${response.statusCode})`));
    });
    request.once('error', () => reject(new Error('Replay shard Realtime handshake failed')));
  });

  const auth = await fetch(new URL('/auth/v1/admin/users?page=1&per_page=1', apiUrl), {
    headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!auth.ok) throw new Error('Replay shard Auth rejected its service-role JWT');
  const { users } = await auth.json();
  if (!Array.isArray(users) || users.length !== 0) throw new Error('Replay shard Auth inventory is not empty');
}

module.exports = { imagePattern, isReplayRequested, migrationDigest, configDigest, buildReplayBinding, writeManifest, verifyReplayArtifact,
  checkedReplayData, stoppedClusterCheck, replayVolumeCommand, exportReplayVolume, restoreReplayVolume, verifyReplayInventoryGuard, verifyReplayServiceBootstrap };
