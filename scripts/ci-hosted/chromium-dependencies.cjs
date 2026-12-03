'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync, execFileSync } = require('node:child_process');
const { run } = require('./process.cjs');

const playwright = () => require.resolve('@playwright/test/cli');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const cacheLimit = 64 * 1024 * 1024;
const packagePattern = /^[a-z0-9][a-z0-9+.-]*(?::[a-z0-9-]+)?$/;
const planName = 'chromium-debs-plan.json';
const cacheName = 'chromium-debs';

function aptArgs(directory, packages) {
  return ['-y', '--no-install-recommends', '-o', 'Dir::Cache::archives=' + directory, 'install', ...packages];
}

function resolvePlan(emptyDirectory, env = process.env) {
  const image = [env.ImageOS, env.ImageVersion, env.RUNNER_ARCH];
  if (!image.every(field => /^[A-Za-z0-9._-]+$/.test(field ?? ''))) throw new Error('Runner image identity unavailable');
  const childEnv = { ...env, LC_ALL: 'C' };
  const probe = spawnSync(process.execPath, [playwright(), 'install-deps', '--dry-run', 'chromium'],
    { encoding: 'utf8', env: childEnv });
  const output = probe.stdout?.trim() ?? '';
  if (probe.status === 0 && output === 'All system dependencies are installed.') {
    return { key: '', packages: [], files: [] };
  }

  const [heading, ...packages] = output.split('\n').map(line => line.trim());
  const reported = /^Missing system dependencies \((\d+)\):$/.exec(heading);
  if (probe.status !== 1 || !reported || Number(reported[1]) !== packages.length
      || !packages.every(name => packagePattern.test(name))) {
    throw new Error('Playwright did not report a usable Ubuntu dependency list');
  }

  // APT's local package indexes supply both the exact versioned archive names and SHA-256 hashes.
  const aptPlan = execFileSync('apt-get', [
    '--print-uris', '--download-only', '-o', 'Debug::NoLocking=true', '-o', 'Acquire::ForceHash=SHA256',
    ...aptArgs(emptyDirectory, packages),
  ], { encoding: 'utf8', env: childEnv });
  const files = aptPlan.split('\n').filter(line => line.startsWith("'")).map(line => {
    const item = /^'[^']+' ([a-z0-9][A-Za-z0-9.+_%~:-]*\.deb) ([1-9][0-9]*) SHA256:([a-f0-9]{64})$/.exec(line);
    if (!item) throw new Error('APT did not report a versioned archive with a SHA-256 hash');
    return { name: item[1], size: Number(item[2]), hash: item[3] };
  }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
  const size = files.reduce((total, file) => total + file.size, 0);
  if (files.length < packages.length || new Set(files.map(file => file.name)).size !== files.length || size > cacheLimit) {
    throw new Error('APT archive set is incomplete or exceeds the cache size limit');
  }
  const key = ['chromium-debs-v1', ...image, sha256(JSON.stringify(files))].join('-');
  console.log('Chromium system package cache: ' + files.length + ' archives, ' + size + ' bytes');
  return { key, packages, files };
}

function verifyFiles(directory, files, destination) {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return false;
  return files.every(({ name, size, hash }) => {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size !== size) return false;
    const bytes = fs.readFileSync(file);
    if (sha256(bytes) !== hash) return false;
    if (destination) fs.writeFileSync(path.join(destination, name), bytes, { flag: 'wx' });
    return true;
  });
}

async function install(plan, cache, directory, {
  warm = false, hit = false, command = run, browserCli = playwright,
} = {}) {
  if (warm) {
    if (!plan?.key || hit) return;
    await command('apt-get', ['--download-only', '-o', 'Debug::NoLocking=true', ...aptArgs(directory, plan.packages)]);
    if (!verifyFiles(directory, plan.files, cache)) throw new Error('Downloaded Chromium dependency archive failed SHA-256 verification');
    return;
  }

  if (plan?.key && !verifyFiles(cache, plan.files, directory)) {
    console.log('Chromium dependency cache missing or rejected. Running the live Playwright installer.');
    plan = null;
  }
  if (!plan) return command(process.execPath, ['scripts/ci-hosted/tasks.cjs', 'browser-install']);
  if (plan.key) {
    await command('sudo', ['apt-get', '--no-download', ...aptArgs(directory, plan.packages)]);
    console.log('Installed Chromium dependencies from verified cached archives.');
  }
  return command(process.execPath, [browserCli(), 'install', 'chromium']);
}

async function main(mode, env) {
  const directory = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 'chromium-apt-'));
  const planFile = path.join(env.RUNNER_TEMP, planName);
  let failed = false;
  try {
    if (mode === 'plan') {
      let plan;
      try {
        plan = resolvePlan(directory, env);
      } catch (error) {
        console.log('::warning::Chromium dependency cache unavailable. ' + error.message.split('\n')[0]);
      }
      if (plan) fs.writeFileSync(planFile, JSON.stringify(plan), { flag: 'wx' });
      fs.appendFileSync(env.GITHUB_OUTPUT, 'key=' + (plan?.key ?? '') + '\n');
      return;
    }

    const plan = fs.existsSync(planFile) ? JSON.parse(fs.readFileSync(planFile, 'utf8')) : null;
    const cache = path.join(env.RUNNER_TEMP, cacheName);
    const warm = env.VERIFIED_CACHE_WARM === 'true';
    const hit = env.VERIFIED_CACHE_HIT === 'true';
    if (warm && plan?.key && !hit) fs.mkdirSync(cache);
    await install(plan, cache, directory, { warm, hit });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      // Privileged APT can leave a 0700 archive subdirectory owned by its sandbox user.
      const partial = path.join(directory, 'partial');
      const owner = fs.lstatSync(partial, { throwIfNoEntry: false });
      if (owner?.isDirectory() && owner.uid !== process.getuid()) {
        await run('sudo', ['rm', '-rf', '--', partial]);
      }
      fs.rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      if (!failed) throw error;
      console.warn('Chromium dependency scratch cleanup failed: ' + error.message);
    }
  }
}

if (require.main === module) {
  main(process.argv[2], process.env).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
module.exports = { install };
