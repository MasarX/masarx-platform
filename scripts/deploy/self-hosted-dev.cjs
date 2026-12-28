#!/usr/bin/env node
'use strict';

const fs = require('node:fs');

function fail(message) {
  throw new Error(`[self-hosted-dev] ${message}`);
}

function parseArgs(argv = process.argv.slice(2)) {
  const out = { output: '', sha: '', digest: '', runId: '', artifact: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--output') out.output = String(argv[++i] || '');
    else if (arg === '--sha') out.sha = String(argv[++i] || '');
    else if (arg === '--digest') out.digest = String(argv[++i] || '');
    else if (arg === '--run-id') out.runId = String(argv[++i] || '');
    else if (arg === '--artifact') out.artifact = String(argv[++i] || '');
  }
  return out;
}

function createRequest({ sha, digest, runId, artifact }) {
  if (!/^[a-f0-9]{40}$/.test(String(sha || ''))) fail('Release SHA must be a full commit SHA.');
  if (!/^[a-f0-9]{64}$/.test(String(digest || ''))) fail('Release digest must be a SHA-256 digest.');
  if (!/^[1-9][0-9]*$/.test(String(runId || ''))) fail('Run ID must be a positive integer.');
  if (!/^release-bundle-[a-f0-9]{40}$/.test(String(artifact || ''))) fail('Release artifact name is invalid.');
  return {
    schema: 1,
    commit: sha,
    bundle_sha256: digest,
    run_id: Number(runId),
    artifact_name: artifact,
    target: 'self-hosted-dev',
  };
}

function writeRequest({ output, ...input }) {
  if (!output) fail('Request output path is required.');
  const request = createRequest(input);
  fs.writeFileSync(output, `${JSON.stringify(request)}\n`, { encoding: 'utf8', mode: 0o600 });
  return request;
}

if (require.main === module) {
  try {
    const request = writeRequest({ output: parseArgs().output, ...parseArgs() });
    console.log(`[self-hosted-dev] published pull request for ${request.commit}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { createRequest, parseArgs, writeRequest };
