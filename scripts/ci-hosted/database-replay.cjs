'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const http = require('node:http');

const archiveName = 'postgres.tar.gz';
const manifestName = 'manifest.json';
const digestPattern = /^[a-f0-9]{64}$/;

// Hash each basename and the digest of its exact bytes in replay order.
function migrationDigest(source, files) {
  const hash = createHash('sha256');
  for (const name of files) {
    const file = path.join(source, name);
    if (!fs.lstatSync(file).isFile()) throw new Error('Database replay inputs must be regular migration files');
    hash.update(name + '\0');
    hash.update(createHash('sha256').update(fs.readFileSync(file)).digest());
  }
  return hash.digest('hex');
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
  const artifactSha256 = await archiveDigest(path.join(directory, archiveName));
  fs.writeFileSync(path.join(directory, manifestName), JSON.stringify({ ...binding, artifactSha256 }) + '\n',
    { mode: 0o600, flag: 'wx' });
  return artifactSha256;
}

async function verifyReplayArtifact(directory, binding, expectedSha256) {
  const file = path.join(directory, manifestName);
  if (!fs.lstatSync(file).isFile()) throw new Error('Database replay manifest must be a regular file');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const [key, expected] of Object.entries(binding)) {
    if (manifest?.[key] !== expected) throw new Error(`Database replay artifact ${key} mismatch`);
  }
  if (!digestPattern.test(expectedSha256 || '') || manifest.artifactSha256 !== expectedSha256
    || await archiveDigest(path.join(directory, archiveName)) !== expectedSha256) {
    throw new Error('Database replay archive SHA-256 mismatch');
  }
}

const dataMount = '/var/lib/postgresql/data';

function replayVolumeCommand({ volume, image, directory }, exportData, script, args = []) {
  if (!/^supabase_db_hosted-[a-f0-9]{16}$/.test(volume) || !/^sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error('Database replay requires a disposable volume and verified image');
  }
  return ['run', '--rm', '--network=none', '--pull=never', '--user=0', '--entrypoint=/bin/sh',
    '--mount', `type=volume,src=${volume},dst=/database,volume-nocopy${exportData ? ',readonly' : ''}`,
    '--mount', `type=bind,src=${directory},dst=/artifact${exportData ? '' : ',readonly'}`,
    image, '-ec', script, 'database-replay', ...args];
}

async function exportReplayVolume({ checked, env, volume, image, directory, admin }) {
  const mount = (await checked('docker', ['inspect', '--format',
    `{{range .Mounts}}{{if eq .Destination "${dataMount}"}}{{.Type}}:{{.Name}}{{end}}{{end}}`, volume],
  env, 15000, { quiet: true })).trim();
  if (mount !== `volume:${volume}`) throw new Error('Unexpected disposable PostgreSQL data volume');
  const dataDirectory = (await admin('SHOW data_directory')).trim();
  if (dataDirectory !== dataMount && !dataDirectory.startsWith(dataMount + '/')) {
    throw new Error('PostgreSQL data directory is outside the disposable volume');
  }
  const relativeData = dataDirectory.slice(dataMount.length);
  if (!/^(\/[a-zA-Z0-9_-]+)*$/.test(relativeData)) throw new Error('Unexpected PostgreSQL data directory');
  const synthetic = await admin(`SELECT NOT EXISTS (SELECT FROM auth.users)
    AND NOT EXISTS (SELECT FROM storage.objects) AND NOT EXISTS (SELECT FROM vault.secrets)`);
  if (synthetic.trim() !== 't') throw new Error('Replay artifact requires an empty user and Vault inventory');

  await checked('docker', ['stop', '--signal=SIGINT', '--timeout=60', volume], env, 70000, { quiet: true });
  const script = `
    export LC_ALL=C
    data="/database$1"
    state=$(pg_controldata "$data")
    printf '%s\\n' "$state" | grep -Eq '^Database cluster state:[[:space:]]+shut down$'
    test -d "$data/pg_wal"
    test ! -L "$data/pg_wal"
    test -z "$(ls -A "$data/pg_tblspc")"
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

module.exports = { migrationDigest, writeManifest, verifyReplayArtifact, exportReplayVolume, restoreReplayVolume,
  verifyReplayServiceBootstrap };
