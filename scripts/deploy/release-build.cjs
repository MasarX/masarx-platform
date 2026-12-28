#!/usr/bin/env node
/* Verify and materialize the immutable application outputs from the main train. */
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} = require('node:fs');
const { resolve, join } = require('node:path');
const { validatePublicBuildConfig, isHostedRelease } = require('../ops/vercel/validate-build');
const {
  buildFieldopsSecurityHeaders,
  buildStaticSecurityHeaders,
} = require('../../apps/shared/security-headers.js');

const shaPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const surfaces = new Set(['console', 'portal', 'console-v2', 'landing', 'edge']);

function fail(message) {
  throw new Error(`Immutable release build ${message}.`);
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    fail(`could not read ${file}`);
  }
}

function digest(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function replaceInTree(root, replacements) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = join(root, entry.name);
    if (entry.isDirectory()) {
      replaceInTree(file, replacements);
    } else if (entry.isFile()) {
      let contents = readFileSync(file, 'utf8');
      let changed = false;
      for (const [from, to] of replacements) {
        if (contents.includes(from)) {
          contents = contents.split(from).join(to);
          changed = true;
        }
      }
      if (changed) {
        if (entry.name === '_headers') {
          contents = contents.split('\n').map(line => line.replace(/^(\s*[^:]+:\s*)(.*)$/,
            (_, prefix, value) => `${prefix}${value.replace(/\s+/g, ' ').replace(/\s+;/g, ';').trim()}`)).join('\n');
        }
        writeFileSync(file, contents);
      }
    }
  }
}

function injectPublicConfig(root, surface) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const replacements = [];
  const hosted = isHostedRelease(process.env);
  if (['console', 'portal', 'console-v2', 'landing'].includes(surface)) {
    if (!/^https:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(supabaseUrl ?? '')) fail('is missing the target Supabase URL');
    const target = supabaseUrl.replace(/\/$/, '');
    replacements.push(['https://abcdefghijklmnopqrst.supabase.co', target]);
    replacements.push(['https://aaaaaaaaaaaaaaaaaaaa.supabase.co', target]);
    replacements.push(['wss://aaaaaaaaaaaaaaaaaaaa.supabase.co', target.replace(/^https:/, 'wss:')]);
  }
  if (['console', 'portal', 'console-v2', 'landing'].includes(surface)) {
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
    try { validatePublicBuildConfig(process.env, { hosted, required: hosted, keyRequired: true }); }
    catch (error) { fail(error.message); }
    if (!anonKey) fail('is missing the target public Supabase key');
    replacements.push(['sb_publishable_runtime_placeholder', anonKey]);
  }
  if (surface === 'console-v2') {
    const origin = process.env.CONSOLE_V2_TARGET_ORIGIN?.trim();
    if (!/^https:\/\/[^\s/]+$/.test(origin ?? '')) fail('is missing the target Console V2 origin');
    replacements.push(['https://console-v2-runtime.invalid', origin.replace(/\/$/, '')]);
    const mapTileOrigins = process.env.NEXT_PUBLIC_UI_MAP_TILE_ORIGINS?.trim() ?? '';
    const trustedExternalDataOrigins = process.env.NEXT_PUBLIC_UI_TRUSTED_EXTERNAL_DATA_ORIGINS?.trim() ?? '';
    const cspOrigins = value => value.split(',').map(item => item.trim()).filter(Boolean).join(' ');
    replacements.push(['https://map-tile-runtime.invalid', cspOrigins(mapTileOrigins)]);
    replacements.push(['https://trusted-data-runtime.invalid', cspOrigins(trustedExternalDataOrigins)]);
    replacements.push(['wss://abcdefghijklmnopqrst.supabase.co', supabaseUrl.replace(/\/$/, '').replace(/^https:/, 'wss:')]);
  }
  if (surface === 'landing') {
    const site = process.env.LANDING_SITE_URL?.trim();
    if (!/^https:\/\/[^\s/]+$/.test(site ?? '')) fail('is missing the target Landing URL');
    if (hosted && /(?:localhost|\.invalid$|\.example$|127\.0\.0\.1)/i.test(site)) fail('has an invalid hosted Landing URL');
    replacements.push(['https://landing-runtime.invalid', site.replace(/\/$/, '')]);
    const turnstile = process.env.LANDING_TURNSTILE_SITE_KEY?.trim();
    if (hosted && (!turnstile || /^[123]x0{10,}[A-F]{2}$/.test(turnstile))) fail('requires a real hosted Turnstile site key');
    if (turnstile) replacements.push(['0x4AAAAAAAruntime', turnstile]);
    else if (surface === 'landing') fail('is missing the Landing Turnstile site key');
  }
  if (replacements.length) replaceInTree(root, replacements);
}

function materializeConsoleV2Headers(output, fieldops) {
  const staticHeaders = buildStaticSecurityHeaders().map(({ key, value }) => `  ${key}: ${value}`);
  const rules = ['/*', ...staticHeaders];
  if (fieldops) {
    const options = {
      supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL?.trim(),
      trustedExternalDataOrigins: process.env.NEXT_PUBLIC_UI_TRUSTED_EXTERNAL_DATA_ORIGINS ?? '',
      mapTileOrigins: process.env.NEXT_PUBLIC_UI_MAP_TILE_ORIGINS ?? '',
    };
    const headers = buildFieldopsSecurityHeaders(options)
      .filter(({ key, value }) => !staticHeaders.includes(`  ${key}: ${value}`));
    rules.push('', '/fieldops/*', '  ! Permissions-Policy', '  ! Cache-Control',
      ...headers.map(({ key, value }) => `  ${key}: ${value}`));
  }
  writeFileSync(join(output, '_headers'), `${rules.join('\n')}\n`);
}

function verify(root, expectedCommit, expectedSourceDigest, surface) {
  if (!shaPattern.test(expectedCommit)) fail('has an invalid expected commit');
  if (!digestPattern.test(expectedSourceDigest)) fail('has an invalid source digest');
  if (!surfaces.has(surface)) fail(`does not support surface ${surface}`);
  const release = readJson(join(root, 'release-manifest.json'));
  const builds = readJson(join(root, 'build-manifest.json'));
  if (release.schema !== 1 || release.commit !== expectedCommit || release.artifact !== 'source.tar.gz' ||
      !Number.isSafeInteger(release.build_run_id) || release.build_run_id < 1 ||
      !Number.isSafeInteger(release.build_run_attempt) || release.build_run_attempt < 1) {
    fail('manifest commit does not match the admitted commit');
  }
  const source = join(root, 'source.tar.gz');
  if (!existsSync(source) || digest(source) !== expectedSourceDigest || release.artifact_sha256 !== expectedSourceDigest) {
    fail('source artifact digest does not match the admitted digest');
  }
  if (builds.schema !== 1 || builds.commit !== expectedCommit || !builds.builds?.[surface]) {
    fail(`has no immutable ${surface} build`);
  }
  const entry = builds.builds[surface];
  if (!/^builds\/[a-z0-9-]+\.tar\.gz$/.test(entry.archive) || !digestPattern.test(entry.sha256)) {
    fail(`has an invalid ${surface} build entry`);
  }
  const archive = join(root, entry.archive);
  if (!existsSync(archive) || digest(archive) !== entry.sha256) {
    fail(`${surface} build digest does not match its manifest`);
  }
  const sums = join(root, 'SHA256SUMS');
  if (!existsSync(sums)) fail('is missing SHA256SUMS');
  try {
    execFileSync('sha256sum', ['--check', '--strict', '--status', sums], { cwd: root, stdio: 'ignore' });
  } catch {
    fail('SHA256SUMS verification failed');
  }
  return { archive, entry, release };
}

function materialize(root, expectedCommit, expectedSourceDigest, surface) {
  const { archive, release } = verify(root, expectedCommit, expectedSourceDigest, surface);
  if (surface === 'console' || surface === 'portal') {
    const output = resolve('.vercel/output');
    mkdirSync(output, { recursive: true });
    execFileSync('tar', ['-xzf', archive, '-C', output]);
    injectPublicConfig(output, surface);
  } else if (surface === 'landing') {
    const output = resolve('dist/landing');
    mkdirSync(output, { recursive: true });
    execFileSync('tar', ['-xzf', archive, '-C', output]);
    injectPublicConfig(output, surface);
  } else if (surface === 'edge') {
    const deployEnv = process.env.DEPLOY_ENV || 'dev';
    if (!['dev', 'stg'].includes(deployEnv)) fail(`does not support Edge deploy environment ${deployEnv}`);
    const staging = resolve(process.env.RUNNER_TEMP || '/tmp', 'edge-release');
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    execFileSync('tar', ['-xzf', archive, '-C', staging]);
    const frozenSource = join(staging, 'frozen');
    const deployList = join(staging, `edge-deploy-${deployEnv}.tsv`);
    if (!existsSync(join(frozenSource, 'SHA256SUMS')) || !existsSync(deployList)) {
      fail('edge build is missing frozen bundles or deploy inventory');
    }
    const workdir = resolve(process.env.EDGE_FROZEN_WORKDIR || '.edge-frozen');
    rmSync(workdir, { recursive: true, force: true });
    mkdirSync(workdir, { recursive: true });
    execFileSync('cp', ['-a', `${frozenSource}/.`, `${workdir}/`]);
    writeFileSync(resolve('edge-deploy.tsv'), readFileSync(deployList));
  } else {
    const staging = resolve(process.env.RUNNER_TEMP || '/tmp', 'console-v2-release');
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    execFileSync('tar', ['-xzf', archive, '-C', staging]);
    const output = resolve('apps/console-v2/dist');
    mkdirSync(output, { recursive: true });
    execFileSync('cp', ['-a', `${join(staging, 'dist')}/.`, `${output}/`]);
    const config = readJson(join(staging, 'console-v2-wrangler.json'));
    const origin = process.env.CONSOLE_V2_TARGET_ORIGIN;
    if (typeof origin !== 'string' || !origin) fail('is missing the target Console V2 origin');
    const workerName = process.env.CLOUDFLARE_WORKER_CONSOLE_V2?.trim();
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(workerName ?? '')) fail('is missing the target Console V2 Worker name');
    const sourceRun = `${release.build_run_id}-${release.build_run_attempt}`;
    const targetRun = `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
    if (!/^\d+-\d+$/.test(sourceRun) || !/^\d+-\d+$/.test(targetRun)) fail('has an invalid deployment run identity');
    const buildMarker = `/__deploy/build-build-${sourceRun}.txt`;
    const targetMarker = `/__deploy/${process.env.DEPLOY_ENV || 'dev'}-build-${targetRun}.txt`;
    const buildMarkerFile = join(output, buildMarker.slice(1));
    const targetMarkerFile = join(output, targetMarker.slice(1));
    if (!existsSync(buildMarkerFile)) fail('is missing the environment-neutral Console V2 build marker');
    renameSync(buildMarkerFile, targetMarkerFile);
    config.name = workerName;
    config.main = resolve('tooling/apps/console-v2-worker/index.mjs');
    config.assets = { ...config.assets, directory: output };
    config.vars = {
      ...config.vars,
      DEV_ORIGIN: origin,
      TRUSTED_EXTERNAL_DATA_ORIGINS: process.env.NEXT_PUBLIC_UI_TRUSTED_EXTERNAL_DATA_ORIGINS?.trim() ?? '',
      MAP_TILE_ORIGINS: process.env.NEXT_PUBLIC_UI_MAP_TILE_ORIGINS?.trim() ?? '',
    };
    if (process.env.NEXT_PUBLIC_SUPABASE_URL) config.vars.SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL.replace(/\/$/, '');
    if (process.env.DEPLOY_ENV === 'stg') {
      // The immutable build contains the DEV FieldOps export so it can be promoted once.
      // Staging materialization must remove that DEV-only surface and its routing rules.
      rmSync(join(output, 'fieldops'), { recursive: true, force: true });
      delete config.vars.FIELDOPS_BASE_PATH;
      if (Array.isArray(config.assets.run_worker_first)) {
        config.assets.run_worker_first = config.assets.run_worker_first.filter(rule => !String(rule).startsWith('!/fieldops/'));
      }
      const headersFile = join(output, '_headers');
      if (existsSync(headersFile)) {
        const headers = readFileSync(headersFile, 'utf8');
        writeFileSync(headersFile, headers.replace(/\n\n\/fieldops\/\*\n[\s\S]*$/, '\n'));
      }
    }
    injectPublicConfig(output, surface);
    materializeConsoleV2Headers(output, process.env.DEPLOY_ENV !== 'stg' && existsSync(join(output, 'fieldops')));
    writeFileSync(join(process.env.RUNNER_TEMP || '/tmp', 'console-v2-wrangler.json'), JSON.stringify(config));
  }
}

if (require.main === module) {
  const [command, root = process.env.RUNNER_TEMP ? join(process.env.RUNNER_TEMP, 'release-artifact') : '', commit, sourceDigest, surface] = process.argv.slice(2);
  try {
    if (!['verify', 'materialize'].includes(command) || !root || !commit || !sourceDigest || !surfaces.has(surface)) {
      throw new Error('usage: release-build.cjs <verify|materialize> <root> <commit> <source-digest> <surface>');
    }
    if (command === 'verify') verify(root, commit, sourceDigest, surface);
    else materialize(root, commit, sourceDigest, surface);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { materialize, materializeConsoleV2Headers, surfaces, verify };
