'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { retry, run } = require('./process.cjs');
const { registryEndpoint, runtimePlatform, runtimePlatformDigest, verifiedManifest } = require('../edge/runtime-image-contract.cjs');
const { environmentSecrets, outputTail, sanitize, ClassifiedFailure } = require('./diagnostics.cjs');
const { TRANSIENT_PULL_ERROR, FINAL_PULL_ERROR } = require('../ops/ci/cloud-pool-db-local.js');

const PULL_IDLE_MS = 120000;
// The mirror's observed p95 was 90s, and the source deadline leaves 5s past the idle limit.
const PULL_SOURCE_MS = 125000;
const PULL_STATUS = /^(?:[a-f0-9]+:\s+(?:Downloading|Download complete|Extracting|Pull complete|Verifying Checksum|Already exists)\b|(?:Digest|Status):)/i;
const ecrOrigin = 'public.ecr.aws';
const alias = pin => `${ecrOrigin}/${pin.image}:${pin.cli_tag}`;

function transientPullFailure(error) {
  const output = `${error.message}\n${error.failure?.output || ''}`;
  return !FINAL_PULL_ERROR.test(output) && (error.failure?.timeout || TRANSIENT_PULL_ERROR.test(output));
}

const imageCachePrefix = 'hosted-pgtap-image-';
const imageCacheKey = pin => imageCachePrefix + 'v2-linux-amd64-' + pin.role + '-' + pin.digest.replace(':', '-');

function reviewedPlatformDigest(index, pin) {
  const digest = runtimePlatformDigest(index, pin.digest);
  if (digest !== pin.amd64_manifest) throw new Error('Reviewed index platform pin mismatch: ' + pin.image);
  return digest;
}

function verifyImageArchive(directory, pin) {
  const digest = reviewedPlatformDigest(fs.readFileSync(path.join(directory, 'pinned-manifest.json')), pin);
  const manifest = verifiedManifest(fs.readFileSync(path.join(directory, 'manifest.json')), digest);
  if (manifest.config?.digest !== pin.image_id) throw new Error('Reviewed archive image ID mismatch: ' + pin.image);
}

async function warmImageArchive(pin, cacheRoot, checked = run) {
  const deadline = performance.now() + PULL_IDLE_MS;
  const repository = 'docker://' + pin.mirror + '/' + pin.image + '@';
  const index = await checked('skopeo', ['inspect', '--raw', repository + pin.digest], { timeout: PULL_IDLE_MS, quiet: true });
  const digest = reviewedPlatformDigest(index, pin);
  const directory = path.join(cacheRoot, imageCacheKey(pin));
  fs.mkdirSync(directory, { recursive: true });
  const timeout = Math.floor(deadline - performance.now());
  if (timeout <= 0) throw new Error('Image cache warming exceeded its time budget: ' + pin.image);
  await checked('skopeo', ['copy', '--preserve-digests', repository + digest, 'dir:' + directory], { timeout, logPrefix: '[image-cache] ' });
  fs.writeFileSync(path.join(directory, 'pinned-manifest.json'), index);
  verifyImageArchive(directory, pin);
}

function readCommand(command, args, env) {
  return new Promise(resolve => execFile(command, args, { env, timeout: 5000, maxBuffer: 128 * 1024, windowsHide: true },
    (error, stdout, stderr) => resolve({ error, stdout, stderr })));
}

async function filesystemUsed(dockerRoot, env) {
  try {
    const { blocks, bfree, bsize } = await fs.promises.statfs(dockerRoot);
    return (blocks - bfree) * bsize;
  } catch (statError) {
    const { error, stdout } = await readCommand('df', ['-B1', '--output=used', '--', dockerRoot], env);
    const total = stdout.trim().split('\n').at(-1).trim();
    if (/^\d+$/.test(total)) return Number(total);
    throw new Error(`statfs: ${statError.message}; df: ${error?.code ?? error?.signal ?? 'no numeric used-byte total'}`);
  }
}

function watchDiskGrowth(dockerRoot, env, quiet) {
  const pulls = new Set();
  let timer; let sampling; let previousBytes; let warned = false;
  const sample = async () => {
    if (sampling) return;
    sampling = true;
    try {
      const bytes = await filesystemUsed(dockerRoot, env);
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('invalid used-byte total');
      // Growth from other writers on this filesystem can also reset the idle timer.
      if (bytes > previousBytes) for (const progress of pulls) progress();
      previousBytes = bytes;
    } catch (error) {
      if (!quiet && !warned) {
        const cause = sanitize(error.message, environmentSecrets(env)).replace(/[\r\n]+/g, ' ');
        console.warn(`Docker data-root sampling unavailable; treating missing samples as no growth: ${cause}`);
        warned = true;
      }
      previousBytes = undefined;
    } finally { sampling = false; }
  };
  // One filesystem sample serves all concurrent pulls.
  return progress => {
    pulls.add(progress);
    if (!timer) { timer = setInterval(sample, 12000); void sample(); }
    return () => {
      pulls.delete(progress);
      if (!pulls.size) { clearInterval(timer); timer = undefined; previousBytes = undefined; }
    };
  };
}

async function capturePullDiagnostics(env, logFile, label, reason) {
  const secrets = environmentSecrets(env);
  const commands = [
    ['sudo', ['-n', 'journalctl', '-u', 'docker', '-u', 'containerd', '--since', '-10min', '--no-pager', '-n', '300'], 'Docker/containerd journal'],
    ['docker', ['info'], 'Docker info'],
  ];
  try {
    const entries = await Promise.all(commands.map(async ([command, args, title]) => {
      const { error, stdout, stderr } = await readCommand(command, args, env);
      const status = error ? ` (capture failed: ${error.code ?? error.signal ?? 'unknown'})` : '';
      return `${title}${status}\n${outputTail(`${stdout}\n${stderr}`.trimEnd(), secrets, 300, 32768)}`;
    }));
    const report = [reason, ...entries].join('\n').split('\n').map(line => `[${label}] ${sanitize(line, secrets)}`).join('\n');
    console.log(report);
    fs.appendFileSync(logFile, `${report}\n`);
  } catch (error) {
    console.warn(`Image pull diagnostics unavailable: ${sanitize(error.message, secrets)}`);
  }
}

async function prepareImages(pins, { env, checked, timed, summary, wait, dockerRoot, logFile, checkDisk = () => {}, quiet = false, cacheRoot, onImageFailure }) {
  const subscribeProgress = dockerRoot ? watchDiskGrowth(dockerRoot, env, quiet) : undefined;
  const inspect = async (reference, pin) => {
    const id = (await checked('docker', ['image', 'inspect', '--format', '{{.Id}}', reference], env, 30000, { quiet: true })).trim();
    if (id !== pin.image_id) {
      throw new ClassifiedFailure(`Reviewed image ID mismatch: ${pin.image}`, 'image ID mismatch');
    }
    return id;
  };
  const accept = async (pin, id, served) => {
    pin.runtimeId = id;
    await checked('docker', ['tag', id, alias(pin)], env, 30000);
    if (!quiet) console.log(`Reviewed image ${pin.image}@${pin.digest} served by ${served}; verified ${id}`);
    return { image: pin.image, digest: pin.digest, id, served };
  };
  // Concurrent imports into the same daemon can exhaust every copy's process budget.
  let lastCopy = Promise.resolve();
  const results = await Promise.allSettled(pins.map(async pin => {
    checkDisk();
    const cacheKey = cacheRoot && imageCacheKey(pin);
    const archive = cacheKey && path.join(cacheRoot, cacheKey);
    if (archive && fs.existsSync(archive)) {
      let id;
      try {
        verifyImageArchive(archive, pin);
        const tag = `${cacheKey}:local`;
        const copy = () => checked('skopeo', ['copy', `dir:${archive}`, `docker-daemon:${tag}`], env, PULL_IDLE_MS, {
          logPrefix: `[image-cache:${pin.role}] `,
        });
        // Advance on either outcome. Each pin still handles its own copy failure.
        lastCopy = lastCopy.then(copy, copy);
        await lastCopy;
        id = await inspect(tag, pin);
      } catch (error) {
        if (!quiet) console.warn(`Image cache rejected for ${pin.role}; pulling the reviewed digest: ${sanitize(error.message, environmentSecrets(env))}`);
      } finally {
        try { fs.rmSync(archive, { recursive: true, force: true }); }
        catch (error) {
          if (!quiet) console.warn(`Image cache cleanup failed for ${pin.role}: ${sanitize(error.message, environmentSecrets(env))}`);
        }
      }
      if (id) return accept(pin, id, 'cache');
    }
    const hasFallback = pin.mirror !== ecrOrigin && pin.registry_endpoint === registryEndpoint(pin, ecrOrigin);
    const pullFrom = async (source, retrySource = false) => {
      const reference = `${source}/${pin.image}@${pin.digest}`;
      const label = `image-pull:${pin.role}:${source}`;
      await timed(label, async () => {
        const deadline = Date.now() + PULL_SOURCE_MS;
        const pull = async () => {
          const timeout = deadline - Date.now();
          if (timeout <= 0) throw new ClassifiedFailure(`Image pull ${pin.image} exceeded its ${PULL_SOURCE_MS / 1000}s source budget`, 'timeout');
          try {
            await checked('docker', ['pull', '--platform', runtimePlatform, reference], env, timeout, {
              logPrefix: `[${label}] `, idleMs: PULL_IDLE_MS, subscribeProgress, onLine: line => PULL_STATUS.test(line),
              idleMessage: elapsed => `Image pull ${pin.image} stalled after ${Math.floor(elapsed / 1000)}s without progress`,
            });
          } catch (error) {
            if (error.failure?.timeout && !quiet && logFile) await capturePullDiagnostics(env, logFile, label, error.message);
            throw error;
          }
        };
        if (retrySource) {
          await retry(label, pull, wait, {
            attempts: 2, quiet, retryable: error => !error.failure?.timeout && Date.now() < deadline && transientPullFailure(error) && 'transient registry failure',
          });
        } else {
          await pull();
        }
      });
      return reference;
    };
    let served = pin.mirror;
    let reference;
    try {
      reference = await pullFrom(served, !hasFallback);
    } catch (error) {
      if (!hasFallback || !transientPullFailure(error)) throw error;
      if (!quiet) console.warn(`[image-pull:${pin.role}:${served}] ${sanitize(error.message, environmentSecrets(env))}; falling back to ${ecrOrigin}`);
      served = ecrOrigin;
      reference = await pullFrom(served);
    }
    return accept(pin, await inspect(reference, pin), served);
  }));
  summary.images = results.filter(result => result.status === 'fulfilled').map(result => result.value);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) {
    results.forEach((result, index) => {
      if (result.status === 'rejected') onImageFailure?.(pins[index], result.reason);
    });
    throw failed.reason;
  }
}
module.exports = { ecrOrigin, registryEndpoint, imageCachePrefix, imageCacheKey, prepareImages, warmImageArchive };
