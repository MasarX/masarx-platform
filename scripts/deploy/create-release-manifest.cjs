'use strict';

const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');

const [manifestPath, bundlePath] = process.argv.slice(2);
if (!manifestPath || !bundlePath) throw new Error('Usage: create-release-manifest.cjs <manifest> <bundle>');
const { GITHUB_SHA: sha, GITHUB_REPOSITORY: repository, GITHUB_REF: ref,
  GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: runAttempt, GITHUB_REF_PROTECTED: refProtected } = process.env;
if (!/^[a-f0-9]{40}$/.test(sha ?? '') || !/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') ||
    ref !== 'refs/heads/main' || refProtected !== 'true' || !/^[1-9][0-9]*$/.test(runId ?? '') ||
    !/^[1-9][0-9]*$/.test(runAttempt ?? '')) {
  throw new Error('Release manifests may only be created by a protected main run');
}
const bundleDigest = createHash('sha256').update(readFileSync(bundlePath)).digest('hex');
const manifest = {
  schema_version: 1,
  kind: 'masarx-release-bundle',
  repository,
  ref,
  commit: sha,
  run_id: Number(runId),
  run_attempt: Number(runAttempt),
  bundle: { file: bundlePath.split('/').pop(), sha256: bundleDigest },
};
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
