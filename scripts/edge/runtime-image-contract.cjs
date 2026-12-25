'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const runtimePlatform = 'linux/amd64';
const sha256 = /^sha256:[a-f0-9]{64}$/;

const EDGE_RUNTIME_IMAGE_PATTERN = /^public\.ecr\.aws\/supabase\/edge-runtime:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/;
const registryEndpoint = (pin, registry) => `https://${registry}/v2/${pin.image}/manifests/${pin.tag}`;

function readHostedIntegrationPins(repoRoot = path.resolve(__dirname, '../..'), fsImpl = fs) {
  const pins = JSON.parse(fsImpl.readFileSync(path.join(repoRoot, 'config', 'ci', 'hosted-integration-images.json'), 'utf8'));
  if (!Array.isArray(pins)) throw new Error('Expected an array of hosted integration image pins.');
  // The Edge Runtime release already identifies its mirror manifest by image and tag.
  return pins.map(pin => pin?.role === 'edge-runtime'
    ? { registry_endpoint: registryEndpoint(pin, pin.mirror), ...pin }
    : pin);
}

function verifiedManifest(bytes, digest) {
  if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw new Error('Runtime image manifest digest mismatch');
  }
  return JSON.parse(bytes);
}

function runtimePlatformDigest(bytes, digest) {
  const manifest = verifiedManifest(bytes, digest);
  if (!Array.isArray(manifest.manifests)) return digest;
  const matching = manifest.manifests.filter(({ platform }) =>
    platform?.os + '/' + platform?.architecture === runtimePlatform);
  if (matching.length !== 1 || !sha256.test(matching[0].digest)) {
    throw new Error('Expected one runtime manifest for ' + runtimePlatform);
  }
  return matching[0].digest;
}

function readSupabaseContract(repoRoot, fsImpl, options = {}) {
  const contractPath = path.resolve(
    options.cliContractPath || path.join(repoRoot, 'config', 'ci', 'deploy-cli-contract.json'),
  );
  let contract;
  try {
    contract = JSON.parse(fsImpl.readFileSync(contractPath, 'utf8'));
  } catch (error) {
    throw new Error(`Edge runtime cache CLI contract is unreadable: ${error.message}`);
  }
  return Array.isArray(contract?.tools)
    ? contract.tools.find((tool) => tool?.tool_id === 'supabase')
    : null;
}

function resolvePreviewRuntimeImage(repoRoot, fsImpl) {
  const supabase = readSupabaseContract(repoRoot, fsImpl);
  const versions = Object.keys(supabase?.local_intake_bootstrap_by_version ?? {});
  if (versions.length !== 1) throw new Error('Expected one reviewed Supabase CLI bootstrap version');
  return resolveRuntimeImage(repoRoot, fsImpl, supabase.local_edge_runtime, versions[0]);
}

function resolveEdgeRuntimeCacheImage(repoRoot, runtimeEnv, fsImpl, options = {}) {
  const cliVersion = String(runtimeEnv.SUPABASE_CLI_VERSION || '').trim();
  const supabase = readSupabaseContract(repoRoot, fsImpl, options);
  return resolveRuntimeImage(repoRoot, fsImpl, supabase?.local_edge_runtime, cliVersion);
}

function resolveRuntimeImage(repoRoot, fsImpl, runtime, cliVersion) {
  if (!/^\d+\.\d+\.\d+$/.test(cliVersion)) {
    throw new Error('Edge runtime cache requires an exact SUPABASE_CLI_VERSION.');
  }
  if (!Array.isArray(runtime?.cli_versions) || !runtime.cli_versions.includes(cliVersion)) {
    throw new Error(`Edge runtime cache has no exact image contract for Supabase CLI ${cliVersion}.`);
  }

  let pins;
  try {
    pins = readHostedIntegrationPins(repoRoot, fsImpl);
  } catch (error) {
    throw new Error(`Edge runtime release record is unreadable: ${error.message}`);
  }
  const releases = pins.filter((pin) => pin?.role === 'edge-runtime');
  const { image, tag, digest } = releases[0] ?? {};
  const reference = `${runtime.registry}/${image}:${tag}@${digest}`;
  if (releases.length !== 1 || ![runtime.registry, image, tag, digest].every((value) => typeof value === 'string')
    || !EDGE_RUNTIME_IMAGE_PATTERN.test(reference)) {
    throw new Error('Expected exactly one valid Edge Runtime release in hosted-integration-images.json.');
  }
  return reference;
}

module.exports = {
  EDGE_RUNTIME_IMAGE_PATTERN, readHostedIntegrationPins, registryEndpoint, resolveEdgeRuntimeCacheImage,
  resolvePreviewRuntimeImage, runtimePlatform, runtimePlatformDigest, verifiedManifest,
};
