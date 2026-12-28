import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { COMMIT, DIGEST, PRODUCTS, REGISTRY, REPOSITORY, readProfile, sha256 } from './profile.mjs';

const upstream = JSON.parse(readFileSync(new URL('./edge-images.json', import.meta.url)));

export function makeManifest({ env, digests, profile, edgeInventory }) {
  const commit = env.EXPECTED_SHA || env.GITHUB_SHA;
  const run = [env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT];
  const isNightly = env.GITHUB_WORKFLOW_REF === `${REPOSITORY}/.github/workflows/nightly.yml@${env.GITHUB_REF}`
    && ['schedule', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME);
  const isMainTrain = env.GITHUB_WORKFLOW_REF === `${REPOSITORY}/.github/workflows/main.yml@${env.GITHUB_REF}`
    && ['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME);
  if (env.GITHUB_REPOSITORY !== REPOSITORY || env.GITHUB_REF !== 'refs/heads/main'
    || env.GITHUB_REF_PROTECTED !== 'true'
    || env.GITHUB_WORKFLOW_REF !== `${REPOSITORY}/.github/workflows/main.yml@${env.GITHUB_REF}`
    || !['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME) || !COMMIT.test(commit ?? '')
    || run.some(value => !/^[1-9][0-9]*$/.test(value ?? '') || !Number.isSafeInteger(Number(value)))) {
    throw new Error('Invalid protected main publication identity');
  }
  const images = {};
  if (Object.keys(digests).length !== PRODUCTS.length) throw new Error('Unexpected product image inventory');
  for (const name of PRODUCTS) {
    const digest = digests[name];
    if (!DIGEST.test(digest ?? '')) throw new Error(`Invalid or missing ${name} image digest`);
    images[name] = { digest, reference: `${REGISTRY}/masarx-platform-${name}@${digest}` };
  }
  for (const [name, reference] of Object.entries(upstream)) {
    const digest = reference.split('@')[1];
    if (!DIGEST.test(digest ?? '')) throw new Error(`Invalid ${name} image pin`);
    images[name] = { digest, reference };
  }
  return {
    schema_version: 1,
    kind: 'dev-runtime',
    repository: REPOSITORY,
    ref: env.GITHUB_REF,
    platform: 'linux/amd64',
    commit,
    run_id: Number(run[0]),
    run_attempt: Number(run[1]),
    public_config_sha256: sha256(readProfile(profile).bytes),
    edge_inventory_sha256: sha256(edgeInventory),
    images,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir] = process.argv.slice(2);
  const manifest = makeManifest({
    env: process.env,
    digests: JSON.parse(readFileSync(join(dir, 'digests.json'))),
    profile: readFileSync(join(dir, 'profile.json'), 'utf8'),
    edgeInventory: readFileSync('config/edge/functions.json'),
  });
  writeFileSync(join(dir, 'images-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(dir, 'image-checksums.txt'), PRODUCTS.map(name => {
    const { digest, reference } = manifest.images[name];
    return `${digest.slice(7)}  ${reference.split('@')[0]}`;
  }).join('\n') + '\n');
}
