'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { loadRegistry, planDeploy } = require('./functions-registry');
const { FROZEN_CONFIG } = require('./verify-frozen-lock.cjs');

const PROJECT_REF_FLAG = '--project-ref';
const PROJECT_REF_OPTION = PROJECT_REF_FLAG.slice(2);

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function verifyArtifact(workdir, manifestDigest) {
  const manifest = path.join(workdir, 'SHA256SUMS');
  if (!lstatSync(manifest).isFile()) throw new Error('Expected a regular SHA256SUMS file');
  const bytes = readFileSync(manifest);
  if (sha256(bytes) !== manifestDigest) throw new Error('SHA256SUMS digest mismatch');

  const verify = spawnSync('bash', [path.join(__dirname, 'verify-frozen-manifest.sh'), workdir], {
    shell: false,
    stdio: 'ignore',
  });
  if (verify.status !== 0) throw new Error('Frozen Edge manifest verification failed');
  if (!bytes.equals(readFileSync(manifest))) throw new Error('SHA256SUMS changed during verification');

  const digests = new Map();
  for (const line of bytes.toString('utf8').trimEnd().split('\n')) {
    const entry = /^([a-f0-9]{64})  (\S+)$/.exec(line);
    if (!entry || digests.has(entry[2])) throw new Error('Invalid frozen Edge manifest entry');
    digests.set(entry[2], entry[1]);
  }
  const releaseLock = readFileSync(path.join(__dirname, '../../deno.lock'));
  if (digests.get('deno.lock') !== sha256(releaseLock)) {
    throw new Error('Frozen deno.lock digest does not match the release deno.lock');
  }
  if (digests.get('supabase/config.toml') !== sha256(FROZEN_CONFIG)) {
    throw new Error('Frozen Edge config must use the standard function entrypoints');
  }
  return digests;
}

function main() {
  const { values } = parseArgs({
    options: {
      env: { type: 'string' },
      workdir: { type: 'string' },
      'manifest-digest': { type: 'string' },
      'dry-run': { type: 'boolean' },
      [PROJECT_REF_OPTION]: { type: 'string' },
      'supabase-cli': { type: 'string' },
    },
  });
  const { env, 'manifest-digest': manifestDigest, 'dry-run': dryRun, [PROJECT_REF_OPTION]: projectRef } = values;
  if (env !== 'stg' && env !== 'prod') throw new Error('--env must be stg or prod');
  if (!/^[a-f0-9]{64}$/.test(manifestDigest ?? '')) throw new Error('Expected a SHA-256 --manifest-digest');
  if ((!dryRun || projectRef !== undefined) && !/^[a-z]{20}$/.test(projectRef ?? '')) {
    throw new Error('Expected a valid --project-ref');
  }
  if (!values.workdir) throw new Error('--workdir is required');
  const workdir = realpathSync(values.workdir);

  const digests = verifyArtifact(workdir, manifestDigest);
  const { withJwt, noVerifyJwt } = planDeploy(loadRegistry(undefined, { strict: true }), env);
  const functions = [
    ...withJwt.map(entry => ({ ...entry, flags: [] })),
    ...noVerifyJwt.map(entry => ({ ...entry, flags: ['--no-verify-jwt'] })),
  ].map(({ name, authMode, flags }) => {
    const entry = `supabase/functions/${name}/index.ts`;
    const digest = digests.get(entry);
    if (!digest) throw new Error(`Missing frozen Edge entry for ${name}`);
    return {
      name, authMode, entry, digest,
      args: ['functions', 'deploy', name, ...(projectRef ? [PROJECT_REF_FLAG, projectRef] : []),
        '--use-api', '--workdir', workdir, ...flags],
    };
  });
  if (!functions.length) throw new Error('The frozen Edge deployment list is empty');
  if (dryRun) {
    console.log(JSON.stringify({ env, manifestDigest, functions }, null, 2));
    return;
  }

  if (!values['supabase-cli']) throw new Error('--supabase-cli is required for live deployment');
  const cli = path.resolve(values['supabase-cli']);
  if (!statSync(cli).isFile()) throw new Error('--supabase-cli must point to an executable file');
  accessSync(cli, constants.X_OK);
  for (const { name, args } of functions) {
    const result = spawnSync(cli, args, { shell: false, stdio: 'inherit' });
    if (result.status !== 0) throw new Error(`Supabase CLI failed deploying ${name}`);
  }
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
