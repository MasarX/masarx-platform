'use strict';
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { mock, test } = require('node:test');
const { setImmediate: flush } = require('node:timers/promises');

let fixture;
mock.method(childProcess, 'spawn', (...args) => fixture.spawn(...args));
mock.method(childProcess, 'execFile', (...args) => fixture.execFile(...args));
const { run, stage } = require('./process.cjs');
const { imageCacheKey, prepareImages, warmImageArchive } = require('./images.cjs');

const PIN = { role: 'database', mirror: 'ghcr.io', registry_endpoint: 'https://public.ecr.aws/v2/example/database/manifests/fixture',
  image: 'example/database', tag: 'fixture', digest: 'sha256:fixture', image_id: 'sha256:image', cli_tag: 'fixture' };
const TOKEN = 'synthetic-test-credential';

function setup(t, { statfsFails = false, dfError = null, dfHasTotal = true } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pull-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'backend.log');
  const env = { FIXTURE_TOKEN: TOKEN };
  const pulls = []; const kills = []; const diagnostics = []; const messages = []; const commands = [];
  const children = new Map();
  const reference = `${PIN.mirror}/${PIN.image}@${PIN.digest}`;
  const fallback = `public.ecr.aws/${PIN.image}@${PIN.digest}`;
  const summary = { stages: [] };
  let samples = 0;
  let growth = 0;
  let diagnosticError = null;
  t.mock.method(fs.promises, 'statfs', async directory => {
    assert.equal(directory, '/fixture/docker');
    samples++;
    if (statfsFails) throw new Error('synthetic access denied');
    return { blocks: 400, bfree: 300 - samples * growth, bsize: 4096 };
  });
  for (const level of ['log', 'error', 'warn']) t.mock.method(console, level, text => messages.push(text));
  t.mock.method(process, 'kill', (group, signal) => children.get(-group).kill(signal));
  fixture = {
    spawn(command, args) {
      commands.push([command, ...args]);
      assert.equal(command, 'docker');
      const child = new EventEmitter();
      child.pid = children.size + 1;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.finish = (status = 0, signal = null) => queueMicrotask(() => child.emit('close', status, signal));
      child.kill = signal => { kills.push({ at: Date.now(), signal }); child.finish(null, signal); };
      children.set(child.pid, child);
      if (args[0] === 'pull') {
        assert.deepEqual(args.slice(0, -1), ['pull', '--platform', 'linux/amd64']);
        assert.match(args.at(-1), /^(ghcr\.io|public\.ecr\.aws)\/example\//);
        child.reference = args.at(-1);
        pulls.push(child);
      } else {
        queueMicrotask(() => {
          if (args[0] === 'image') child.stdout.write(`${PIN.image_id}\n`);
          child.finish();
        });
      }
      return child;
    },
    execFile(command, args, options, done) {
      commands.push([command, ...args]);
      assert.equal(options.timeout, 5000);
      if (command === 'df') {
        assert.deepEqual(args, ['-B1', '--output=used', '--', '/fixture/docker']);
        const stdout = dfHasTotal ? `       Used\n${(100 + samples * growth) * 4096}\n` : '';
        queueMicrotask(() => done(dfError, stdout, ''));
        return;
      }
      diagnostics.push([command, ...args]);
      const text = command === 'sudo' ? `daemon: ${TOKEN}` : 'daemon info';
      queueMicrotask(() => done(command === 'sudo' ? null : diagnosticError, `${text}\n`, ''));
    },
  };
  return {
    start(pins = [PIN]) {
      return prepareImages(pins.map(pin => ({ ...pin })), { env, logFile, dockerRoot: '/fixture/docker',
        timed: (label, action) => stage(summary, label, action), summary, checked: (command, args, env, timeout, options) =>
          run(command, args, { env, timeout, logFile, ...options }),
      });
    },
    async tick(ms) { t.mock.timers.tick(ms); await flush(); },
    pulls, kills, diagnostics, messages, commands, logFile, reference, fallback, summary, samples: () => samples,
    growDisk: () => { growth = 10; }, failInfo: () => { diagnosticError = { code: 1 }; },
  };
}

for (const [stream, status] of [
  ['stdout', 'abcd1234: Downloading'],
  ['stderr', 'abcd1234: Verifying Checksum'],
  ['stdout', 'abcd1234: Download complete'],
  ['stderr', 'abcd1234: Extracting'],
  ['stdout', 'abcd1234: Pull complete'],
  ['stderr', 'abcd1234: Already exists'],
  ['stdout', 'Digest: sha256:fixture'],
  ['stderr', 'Status: Downloaded newer image'],
]) {
  test(`Docker progress on ${stream} resets the idle timer: ${status}`, async t => {
    const f = setup(t);
    const result = f.start();
    const [pull] = f.pulls;
    await f.tick(60000);
    pull[stream].write(`${status}\r\n`);
    await f.tick(64000);
    assert.deepEqual(f.kills, []);

    const partial = 'Status: Image is up to date';
    const partialLog = `[image-pull:${PIN.role}:${PIN.mirror}] ${partial}`;
    pull.stdout.write(partial);
    assert.ok(!f.messages.includes(partialLog));
    pull.finish();
    await result;
    assert.ok(f.messages.includes(partialLog));
    await f.tick(120000);
    assert.equal(f.pulls.length, 1);
    assert.deepEqual(f.kills, []);
    assert.deepEqual(f.diagnostics, []);
  });
}

test('120s of silence and no disk growth kills, captures diagnostics and falls back', async t => {
  const f = setup(t);
  f.failInfo();
  const result = f.start();
  await f.tick(1000);
  f.pulls[0].stdout.write('abcd1234: Download complete\n');
  await f.tick(119999);
  f.pulls[0].stderr.write('synthetic message unrelated to pull progress\n');
  assert.deepEqual(f.kills, []);
  await f.tick(1);
  assert.deepEqual(f.kills, [{ at: 121000, signal: 'SIGTERM' }]);
  assert.deepEqual(f.diagnostics, [
    ['sudo', '-n', 'journalctl', '-u', 'docker', '-u', 'containerd', '--since', '-10min', '--no-pager', '-n', '300'],
    ['docker', 'info'],
  ]);
  const report = fs.readFileSync(f.logFile, 'utf8');
  assert.match(report, /example\/database stalled after 120s without progress/);
  assert.match(report, /daemon: \[REDACTED\]/);
  assert.match(report, /Docker info \(capture failed: 1\)/);
  assert.ok(f.messages.some(message => message.includes('daemon: [REDACTED]')));
  assert.ok(!report.includes(TOKEN) && !f.messages.join('\n').includes(TOKEN));
  assert.deepEqual(f.pulls.map(child => child.reference), [f.reference, f.fallback]);
  f.pulls[1].finish();
  await result;
});

test('shared Docker filesystem growth keeps silent pulls alive', async t => {
  const f = setup(t);
  f.growDisk();
  const result = f.start([PIN, { ...PIN, role: 'auth', image: 'example/auth',
    registry_endpoint: 'https://public.ecr.aws/v2/example/auth/manifests/fixture' }]);
  await flush();
  for (let i = 0; i < 10; i++) await f.tick(12000);
  assert.deepEqual(f.kills, []);
  assert.equal(f.samples(), 11);
  for (const child of f.pulls) child.finish();
  await result;
  await f.tick(120000);
  assert.equal(f.samples(), 11);
});

test('statfs samples the Docker filesystem without a subprocess', async t => {
  const f = setup(t);
  const result = f.start();
  await flush();
  await f.tick(12000);
  assert.equal(f.samples(), 2);
  assert.deepEqual(f.commands, [['docker', 'pull', '--platform', 'linux/amd64', f.reference]]);
  f.pulls[0].finish();
  await result;
});

test('failed disk samples leave a silent pull idle for 120s and trigger fallback', async t => {
  const f = setup(t, { statfsFails: true, dfError: { code: 1 }, dfHasTotal: false });
  const result = f.start();
  await flush();
  for (let i = 0; i < 9; i++) await f.tick(12000);
  await f.tick(11999);
  assert.deepEqual(f.kills, []);
  await f.tick(1);
  assert.deepEqual(f.kills, [{ at: 120000, signal: 'SIGTERM' }]);
  assert.deepEqual(f.pulls.map(child => child.reference), [f.reference, f.fallback]);
  f.pulls[1].finish();
  await result;
  const warnings = f.messages.filter(message => message.includes('Docker data-root sampling unavailable'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /statfs: synthetic access denied.*df: 1/);
});

test('df fallback accepts growing used-byte totals even on exit 1', async t => {
  const f = setup(t, { statfsFails: true, dfError: { code: 1 } });
  f.growDisk();
  const result = f.start();
  await flush();
  for (let i = 0; i < 10; i++) await f.tick(12000);
  assert.deepEqual(f.kills, []);
  assert.equal(f.commands.filter(([command]) => command === 'df').length, 11);
  f.pulls[0].finish();
  await result;
});

test('a progressing mirror hits its deadline and the same digest arrives from the origin', async t => {
  const f = setup(t);
  const result = f.start();
  await f.tick(60000);
  f.pulls[0].stdout.write('abcd1234: Extracting\n');
  await f.tick(64999);
  assert.deepEqual(f.kills, []);
  await f.tick(1);
  assert.deepEqual(f.kills, [{ at: 125000, signal: 'SIGTERM' }]);
  assert.deepEqual(f.pulls.map(child => child.reference), [f.reference, f.fallback]);
  assert.equal(f.diagnostics.length, 2);
  await f.tick(10000);
  f.pulls[1].finish();
  await result;
  assert.deepEqual(f.summary.images, [{ image: PIN.image, digest: PIN.digest, id: PIN.image_id, served: 'public.ecr.aws' }]);
  assert.deepEqual(f.commands.at(-2), ['docker', 'image', 'inspect', '--format', '{{.Id}}', f.fallback]);
  assert.ok(f.messages.some(message => message.includes('END image-pull:database:ghcr.io: failed, 125.000s')));
  assert.ok(f.messages.some(message => message.includes('END image-pull:database:public.ecr.aws: passed, 10.000s')));
});

test('both sources time out at their hard deadlines even when each keeps reporting progress', async t => {
  const f = setup(t);
  const rejected = assert.rejects(f.start(), /Process exceeded 125000ms/);
  for (const index of [0, 1]) {
    await f.tick(60000);
    f.pulls[index].stdout.write('abcd1234: Extracting\n');
    await f.tick(65000);
  }
  await rejected;
  assert.deepEqual(f.kills.map(kill => kill.at), [125000, 250000]);
  assert.deepEqual(f.pulls.map(child => child.reference), [f.reference, f.fallback]);
  assert.equal(f.diagnostics.length, 4);
  assert.match(fs.readFileSync(f.logFile, 'utf8'), /Process exceeded 125000ms/);
  assert.deepEqual(f.summary.images, []);
});

test('a GHCR-only pin can retry within its one source deadline', async t => {
  const f = setup(t);
  const result = f.start([{ ...PIN, registry_endpoint: 'https://ghcr.io/v2/example/database/manifests/fixture' }]);
  const rejected = assert.rejects(result, /Process exceeded 60000ms/);
  await f.tick(60000);
  f.pulls[0].stderr.write('TLS handshake timeout\n');
  f.pulls[0].finish(1);
  await f.tick(0);
  assert.deepEqual(f.pulls.map(child => child.reference), [f.reference]);
  await f.tick(5000);
  assert.deepEqual(f.pulls.map(child => child.reference), [f.reference, f.reference]);
  await f.tick(59999);
  assert.deepEqual(f.kills, []);
  await f.tick(1);
  await rejected;
  assert.deepEqual(f.kills, [{ at: 125000, signal: 'SIGTERM' }]);
});

const hash = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.stringify({ config: { digest: PIN.image_id } });
const changedId = hash('new image config');
const changedManifest = JSON.stringify({ config: { digest: changedId } });
const indexFor = (amd64, arm64) => JSON.stringify({
  manifests: [
    { digest: hash(arm64), platform: { os: 'linux', architecture: 'arm64' } },
    { digest: hash(amd64), platform: { os: 'linux', architecture: 'amd64' } },
  ],
});
const index = indexFor(manifest, changedManifest);
const changedIndex = indexFor(changedManifest, manifest);
const cachedPin = { ...PIN, digest: hash(index), amd64_manifest: hash(manifest) };
const stalePin = { ...cachedPin, digest: hash(changedIndex) };

for (const { name, archive, archivedIndex = index, pin: fixturePin = cachedPin, loadedId, loadError, expected } of [
  { name: 'a verified hit succeeds even when the registry would time out awaiting headers',
    archive: manifest, loadedId: PIN.image_id, expected: ['copy', 'image', 'tag'] },
  { name: 'an archive with the wrong index digest is rejected before loading and pulls the pin',
    archive: manifest, archivedIndex: changedIndex, expected: ['pull', 'image', 'tag'] },
  { name: 'a valid index with stale amd64 metadata is rejected before loading and pulls the new index',
    archive: manifest, archivedIndex: changedIndex, pin: stalePin, loadedId: PIN.image_id, expected: ['pull', 'image'] },
  { name: 'a wrong archive digest is rejected before loading and pulls the pin',
    archive: '{}', expected: ['pull', 'image', 'tag'] },
  { name: 'a loaded image with the wrong ID is rejected and pulls the pin',
    archive: manifest, loadedId: 'sha256:unexpected', expected: ['copy', 'image', 'pull', 'image', 'tag'] },
  { name: 'a failed archive load falls back to pulling the pin',
    archive: manifest, loadError: true, expected: ['copy', 'pull', 'image', 'tag'] },
  { name: 'a miss pulls the pin', expected: ['pull', 'image', 'tag'] },
]) {
  test(name, async t => {
    const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pgtap-image-cache-'));
    t.after(() => fs.rmSync(cacheRoot, { recursive: true, force: true }));
    const pin = { ...fixturePin };
    const key = imageCacheKey(pin);
    const directory = path.join(cacheRoot, key);
    if (archive) {
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, 'manifest.json'), archive);
      fs.writeFileSync(path.join(directory, 'pinned-manifest.json'), archivedIndex);
    }
    const commands = [];
    const summary = {};
    const reference = pin.mirror + '/' + pin.image + '@' + pin.digest;
    const preparing = prepareImages([pin], {
      cacheRoot, env: {}, summary, quiet: true, timed: (_label, action) => action(),
      checked: async (command, args) => {
        commands.push(args[0]);
        if (command === 'skopeo') {
          assert.deepEqual(args, [
            'copy', 'dir:' + directory, 'docker-daemon:' + key + ':local',
          ]);
          if (loadError) throw new Error('Invalid image archive');
        }
        if (args[0] === 'pull') {
          if (expected[0] === 'copy' && loadedId === PIN.image_id) {
            throw new Error('Client.Timeout exceeded while awaiting headers');
          }
          assert.deepEqual(args, ['pull', '--platform', 'linux/amd64', reference]);
        }
        if (args[0] === 'image') {
          if (args.at(-1) === reference) return fixturePin === stalePin ? changedId : PIN.image_id;
          assert.equal(args.at(-1), key + ':local');
          return loadedId;
        }
        if (args[0] === 'tag') assert.equal(args[1], PIN.image_id);
      },
    });
    if (fixturePin === stalePin) {
      await assert.rejects(preparing, /Reviewed image ID mismatch/);
      assert.equal(pin.runtimeId, undefined);
      assert.deepEqual(summary.images, []);
    } else {
      await preparing;
      assert.equal(pin.runtimeId, PIN.image_id);
      assert.equal(summary.images[0].served, expected.includes('pull') ? PIN.mirror : 'cache');
    }
    assert.deepEqual(commands, expected);
    assert.equal(fs.existsSync(directory), false);
  });
}

test('cache warming verifies the downloaded manifest before returning an archive to save', async t => {
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warm-pgtap-cache-'));
  t.after(() => fs.rmSync(cacheRoot, { recursive: true, force: true }));
  const directory = path.join(cacheRoot, imageCacheKey(cachedPin));
  let downloaded = '{}';
  const repository = 'docker://' + PIN.mirror + '/' + PIN.image + '@';
  const checked = async (command, args) => {
    assert.equal(command, 'skopeo');
    if (args[0] === 'inspect') {
      assert.deepEqual(args, ['inspect', '--raw', repository + cachedPin.digest]);
      return index;
    }
    assert.deepEqual(args, ['copy', '--preserve-digests', repository + cachedPin.amd64_manifest, 'dir:' + directory]);
    fs.writeFileSync(path.join(directory, 'manifest.json'), downloaded);
  };
  await assert.rejects(warmImageArchive(cachedPin, cacheRoot, checked), /manifest digest mismatch/);
  downloaded = manifest;
  await warmImageArchive(cachedPin, cacheRoot, checked);
  assert.equal(fs.readFileSync(path.join(directory, 'pinned-manifest.json'), 'utf8'), index);
});

test('cache warming rejects stale platform metadata before copying image layers', async t => {
  const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warm-pgtap-cache-'));
  t.after(() => fs.rmSync(cacheRoot, { recursive: true, force: true }));
  const checked = async (command, args) => {
    assert.equal(command, 'skopeo');
    assert.deepEqual(args, ['inspect', '--raw', 'docker://' + PIN.mirror + '/' + PIN.image + '@' + stalePin.digest]);
    return changedIndex;
  };
  await assert.rejects(warmImageArchive(stalePin, cacheRoot, checked), /Reviewed index platform pin mismatch/);
  assert.deepEqual(fs.readdirSync(cacheRoot), []);
});
