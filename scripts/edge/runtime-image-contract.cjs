'use strict';

const path = require('node:path');

const EDGE_RUNTIME_IMAGE_PATTERN = /^public\.ecr\.aws\/supabase\/edge-runtime:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/;

function resolveEdgeRuntimeCacheImage(repoRoot, runtimeEnv, fsImpl, options = {}) {
  const cliVersion = String(runtimeEnv.SUPABASE_CLI_VERSION || '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(cliVersion)) {
    throw new Error('Edge runtime cache requires an exact SUPABASE_CLI_VERSION.');
  }
  const contractPath = path.resolve(
    options.cliContractPath || path.join(repoRoot, 'config', 'ci', 'deploy-cli-contract.json'),
  );
  let contract;
  try {
    contract = JSON.parse(fsImpl.readFileSync(contractPath, 'utf8'));
  } catch (error) {
    throw new Error(`Edge runtime cache CLI contract is unreadable: ${error.message}`);
  }
  const supabase = Array.isArray(contract?.tools)
    ? contract.tools.find((tool) => tool?.tool_id === 'supabase')
    : null;
  const image = String(
    supabase?.local_runtime_images_by_version?.[cliVersion]?.edge_runtime || '',
  ).trim();
  if (!EDGE_RUNTIME_IMAGE_PATTERN.test(image)) {
    throw new Error(`Edge runtime cache has no exact image contract for Supabase CLI ${cliVersion}.`);
  }
  return image;
}

module.exports = { EDGE_RUNTIME_IMAGE_PATTERN, resolveEdgeRuntimeCacheImage };
