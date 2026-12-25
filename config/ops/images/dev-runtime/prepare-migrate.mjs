import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import registry from '../../../../scripts/edge/functions-registry.js';
import cli from '../../../../scripts/ops/ci/supabase-cli-asset.js';
import runtime from '../../../../scripts/edge/runtime-image-contract.cjs';
import contract from '../../../../config/ci/deploy-cli-contract.json' with { type: 'json' };
import { COMMIT, sha256 } from './profile.mjs';

const commit = process.argv[2];
if (!COMMIT.test(commit ?? '')) throw new Error('Migration image source commit required');
const profile = contract.tools.find(tool => tool.tool_id === 'supabase');
const [version, ...otherVersions] = Object.keys(profile.local_intake_bootstrap_by_version);
if (!version || otherVersions.length) throw new Error('Expected one reviewed Supabase CLI bootstrap version');
runtime.resolveEdgeRuntimeCacheImage(process.cwd(), { SUPABASE_CLI_VERSION: version }, { readFileSync });
const asset = cli.buildSupabaseCliAsset({ version, platform: 'linux', arch: 'amd64' });
const response = await fetch(asset.download_url, { signal: AbortSignal.timeout(120_000) });
if (!response.ok) throw new Error('Pinned Supabase CLI download failed');
const archive = Buffer.from(await response.arrayBuffer());
if (sha256(archive) !== 'sha256:' + asset.sha256) throw new Error('Supabase CLI checksum mismatch');
mkdirSync('/out/bin', { recursive: true });
execFileSync('tar', ['-xzf', '-', '-C', '/out/bin', 'supabase'], { input: archive });
if (execFileSync('/out/bin/supabase', ['--version'], { encoding: 'utf8' }).trim() !== version) {
  throw new Error('Supabase CLI version mismatch');
}

execFileSync('npm', ['run', 'edge:sync-shared'], { stdio: 'inherit' });
for (const script of ['verify-npm-import-lock.js', 'verify-frozen-lock.cjs']) {
  execFileSync(process.execPath, [`scripts/edge/${script}`], {
    env: { ...process.env, EDGE_FROZEN_WORKDIR: '/tmp/edge-frozen' }, stdio: 'inherit',
  });
}

const bundle = '/out/edge-bundle';
const source = 'config/ops/images/dev-runtime';
const raw = readFileSync('config/edge/functions.json');
mkdirSync(join(bundle, 'main'), { recursive: true });
writeFileSync(join(bundle, 'functions.json'), raw);
writeFileSync(join(bundle, 'main/release.json'), JSON.stringify({ commit, inventory: sha256(raw) }) + '\n');
copyFileSync(join(source, 'edge-main.ts'), join(bundle, 'main/index.ts'));
copyFileSync(join(source, 'edge-dispatcher.mjs'), join(bundle, 'main/edge-dispatcher.mjs'));
const entries = registry.functionsForDeploy(registry.loadRegistry(undefined, { strict: true }), 'dev');
for (const { name } of entries) {
  mkdirSync(join(bundle, 'functions', name), { recursive: true });
  copyFileSync(`/tmp/edge-frozen/supabase/functions/${name}/index.ts`, join(bundle, 'functions', name, 'index.ts'));
}
// With no package.json, Edge Runtime downloads @types/node when a worker with a node: import starts,
// which fails on a network without internet access.
writeFileSync(join(bundle, 'functions/package.json'), '{}\n');
const files = ['functions.json', 'main/release.json', 'main/index.ts', 'main/edge-dispatcher.mjs', 'functions/package.json',
  ...entries.map(({ name }) => `functions/${name}/index.ts`)];
const checksums = files.map(file => `${sha256(readFileSync(join(bundle, file))).slice(7)}  ${file}`);
writeFileSync(join(bundle, 'SHA256SUMS'), checksums.join('\n') + '\n');

await build({
  entryPoints: [join(source, 'migrate.mjs')],
  outfile: '/out/migrate.cjs',
  bundle: true,
  platform: 'node',
  target: 'node24',
  external: ['pg-native'],
});
