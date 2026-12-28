#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

function fail(message) {
  throw new Error(`[self-hosted-dev] ${message}`);
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function parseArgs(argv = process.argv.slice(2)) {
  const out = { archive: '', sha: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--archive') out.archive = String(argv[++i] || '');
    else if (arg === '--sha') out.sha = String(argv[++i] || '');
  }
  return out;
}

function readConfig(env = process.env) {
  const config = {
    target: String(env.DEV_DEPLOY_TARGET || '').trim(),
    host: String(env.DEV_SELF_HOSTED_SSH_HOST || '').trim(),
    port: String(env.DEV_SELF_HOSTED_SSH_PORT || '').trim(),
    user: String(env.DEV_SELF_HOSTED_SSH_USER || '').trim(),
    remoteRoot: String(env.DEV_SELF_HOSTED_REMOTE_ROOT || '').trim(),
    deployCommand: String(env.DEV_SELF_HOSTED_DEPLOY_COMMAND || '').trim(),
    privateKey: String(env.DEV_SELF_HOSTED_SSH_PRIVATE_KEY || ''),
    knownHosts: String(env.DEV_SELF_HOSTED_SSH_KNOWN_HOSTS || ''),
  };
  if (config.target !== 'self-hosted') fail('DEV_DEPLOY_TARGET must equal self-hosted.');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(config.host)) {
    fail('DEV_SELF_HOSTED_SSH_HOST must be a hostname, address or SSH alias.');
  }
  if (!/^[1-9][0-9]{0,4}$/.test(config.port) || Number(config.port) > 65535) {
    fail('DEV_SELF_HOSTED_SSH_PORT must be between 1 and 65535.');
  }
  if (!/^[A-Za-z0-9._-]+$/.test(config.user)) fail('DEV_SELF_HOSTED_SSH_USER must be a safe account name.');
  if (!config.remoteRoot.startsWith('/') || /[\r\n]/.test(config.remoteRoot)) {
    fail('DEV_SELF_HOSTED_REMOTE_ROOT must be an absolute path.');
  }
  if (!/^\/[A-Za-z0-9._/-]+$/.test(config.deployCommand)) {
    fail('DEV_SELF_HOSTED_DEPLOY_COMMAND must be an absolute executable path.');
  }
  if (!config.privateKey.trim()) fail('DEV_SELF_HOSTED_SSH_PRIVATE_KEY is required.');
  if (!config.knownHosts.trim()) fail('DEV_SELF_HOSTED_SSH_KNOWN_HOSTS is required.');
  return config;
}

function validateInputs({ archive, sha }) {
  if (!archive || !fs.statSync(archive).isFile()) fail('Release archive is missing.');
  if (!/^[a-f0-9]{40}$/.test(String(sha || ''))) fail('Release SHA must be a full commit SHA.');
}

function run({ env = process.env, archive, sha, run = spawnSync } = {}) {
  const config = readConfig(env);
  validateInputs({ archive, sha });
  const remoteArchive = `${config.remoteRoot}/masarx-release-${sha}.tar.gz`;
  const keyFile = String(env.DEV_SELF_HOSTED_KEY_FILE || '').trim();
  const knownHostsFile = String(env.DEV_SELF_HOSTED_KNOWN_HOSTS_FILE || '').trim();
  if (!keyFile || !knownHostsFile) fail('SSH key and known-host files are required.');
  const sshOptions = ['-i', keyFile, '-p', config.port, '-o', `UserKnownHostsFile=${knownHostsFile}`, '-o', 'StrictHostKeyChecking=yes'];
  const destination = `${config.user}@${config.host}:${remoteArchive}`;
  const copy = run('scp', [...sshOptions, archive, destination], { stdio: 'inherit' });
  if (copy.status !== 0) fail(`scp failed with exit ${copy.status}.`);
  const remoteCommand = [shellQuote(config.deployCommand), shellQuote(remoteArchive), shellQuote(sha)].join(' ');
  const deploy = run('ssh', [...sshOptions, `${remoteCommand}`], { stdio: 'inherit' });
  if (deploy.status !== 0) fail(`remote deploy command failed with exit ${deploy.status}.`);
  return { remoteArchive, host: config.host };
}

if (require.main === module) {
  try {
    const args = parseArgs();
    run({ archive: args.archive, sha: args.sha });
    console.log('[self-hosted-dev] deploy completed');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { parseArgs, readConfig, shellQuote, validateInputs, run };
