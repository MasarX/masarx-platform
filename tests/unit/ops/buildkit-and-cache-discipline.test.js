'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('yaml');

const root = path.resolve(__dirname, '../../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';

test('every actions/cache/save across workflows and composite actions is gated to main', () => {
  const unguarded = [];

  for (const name of fs.readdirSync(path.join(root, '.github/actions'))) {
    const file = `.github/actions/${name}/action.yml`;
    if (!fs.existsSync(path.join(root, file))) continue;
    const action = yaml.parse(read(file));
    const steps = action.runs?.steps || [];
    for (const step of steps) {
      if (!/^actions\/cache\/save@/.test(step.uses || '')) continue;
      const cond = String(step.if || '');
      const hasMainGuard = cond.includes("github.ref == 'refs/heads/main'")
        || cond.includes("steps.policy.outputs.warm == 'true'")
        || cond.includes("steps.checksum.outcome == 'success'");
      if (!hasMainGuard) unguarded.push(`${file}: ${step.name || step.uses}`);
    }
  }

  for (const name of fs.readdirSync(path.join(root, '.github/workflows')).filter(f => /\.ya?ml$/.test(f))) {
    const file = `.github/workflows/${name}`;
    const workflow = yaml.parse(read(file));
    for (const [jobId, job] of Object.entries(workflow.jobs || {})) {
      const keepSdkMain = String(job.env?.KEEP_SDK_ARCHIVES || '').includes("github.ref == 'refs/heads/main'");
      // Admission accepts the warming lane only on main (nightly-workflow.test.js).
      const jobMain = /github\.ref == 'refs\/heads\/main'|^needs\.admit\.outputs\.lane == 'warm-caches'$/.test(job.if || '');
      for (const step of job.steps || []) {
        if (/^actions\/setup-node@/.test(step.uses || '') && step.with?.cache) {
          if (!jobMain) unguarded.push(`${file} ${jobId}: setup-node cache without main guard`);
        }
        if (!/^actions\/cache\/save@/.test(step.uses || '')) continue;
        const cond = String(step.if || '');
        const hasMainGuard = jobMain
          || cond.includes("github.ref == 'refs/heads/main'")
          || (keepSdkMain && cond.includes("env.KEEP_SDK_ARCHIVES == 'true'"));
        if (!hasMainGuard) unguarded.push(`${file} ${jobId}: ${step.name || step.uses}`);
      }
    }
  }

  expect(unguarded).toEqual([]);
});

test('the cache warming lane serializes overlapping warmer runs without cancelling in-flight writes', () => {
  const workflow = yaml.parse(read('.github/workflows/scheduled-security-health.yml'));
  expect(workflow.concurrency).toEqual({
    group: 'scheduled-${{ inputs.operation || github.event.schedule }}-${{ github.ref }}',
    'cancel-in-progress': false,
  });
  const gradleSteps = workflow.jobs['warm-fieldops-gradle'].steps;
  const restoreIdx = gradleSteps.findIndex(s => s.uses === './.github/actions/ci-workspace-dependencies');
  const installIdx = gradleSteps.findIndex(s => s.name === 'Install locked dependencies and Android toolchain');
  expect(restoreIdx).toBeGreaterThan(-1);
  expect(restoreIdx).toBeLessThan(installIdx);
  expect(gradleSteps[restoreIdx].id).toBe('workspace_deps');
  expect(gradleSteps[restoreIdx].with).toEqual({ 'restore-only': 'true' });
  expect(gradleSteps[installIdx].env).toEqual({
    WORKSPACE_DEPENDENCIES_CACHE_HIT: '${{ steps.workspace_deps.outputs.workspace-cache-hit }}',
  });
});

test('provider certification uses ci-workspace-dependencies without raw npm install --global', () => {
  const text = read('.github/workflows/scheduled-security-health.yml');
  const workflow = yaml.parse(text);
  const steps = workflow.jobs['provider-certification'].steps;
  const wsStep = steps.find(s => s.uses === './.github/actions/ci-workspace-dependencies');
  expect(wsStep).toBeDefined();
  expect(wsStep.with).toBeUndefined();
  expect(text).not.toContain('npm install --global');
});

test('the FieldOps Android lane restores workspace cache before install and skips sdkmanager on sign hit', () => {
  const workflow = yaml.parse(read('.github/workflows/main.yml'));
  const buildSteps = workflow.jobs['android-build'].steps;
  const wsIdx = buildSteps.findIndex(s => s.uses === './.github/actions/ci-workspace-dependencies');
  const installIdx = buildSteps.findIndex(s => s.name === 'Install locked dependencies and Android toolchain');
  expect(wsIdx).toBeGreaterThan(-1);
  expect(wsIdx).toBeLessThan(installIdx);
  expect(buildSteps[wsIdx].id).toBe('workspace_deps');
  expect(buildSteps[wsIdx].with).toEqual({ 'restore-only': 'true' });
  expect(buildSteps[installIdx].env).toEqual({
    WORKSPACE_DEPENDENCIES_CACHE_HIT: '${{ steps.workspace_deps.outputs.workspace-cache-hit }}',
  });

  const signInstall = workflow.jobs['android-sign'].steps.find(s => s.name === 'Install APK signing tools');
  expect(signInstall.run).toContain('build-tools/$ANDROID_BUILD_TOOLS/apksigner');
});

test.each([
  ['both cached with verified cache-hit (skips npm ci and sdkmanager)', { npmLockPresent: true, cacheHit: 'true', sdkCached: true, npmExit: 0, sdkExit: 0 }, { status: 0, npmRan: false, sdkRan: false }],
  ['workspace cached with verified cache-hit, SDK missing', { npmLockPresent: true, cacheHit: 'true', sdkCached: false, npmExit: 0, sdkExit: 0 }, { status: 0, npmRan: false, sdkRan: true }],
  ['partial node_modules/.package-lock.json WITHOUT cache-hit does NOT skip npm ci (fail-closed)', { npmLockPresent: true, cacheHit: 'false', sdkCached: true, npmExit: 0, sdkExit: 0 }, { status: 0, npmRan: true, sdkRan: false }],
  ['node_modules/.package-lock.json with unset cache-hit does NOT skip npm ci (fail-closed)', { npmLockPresent: true, cacheHit: '', sdkCached: true, npmExit: 0, sdkExit: 0 }, { status: 0, npmRan: true, sdkRan: false }],
  ['cache-hit true without node_modules/.package-lock.json does NOT skip npm ci (fail-closed)', { npmLockPresent: false, cacheHit: 'true', sdkCached: true, npmExit: 0, sdkExit: 0 }, { status: 0, npmRan: true, sdkRan: false }],
  ['workspace missing, SDK cached', { npmLockPresent: false, cacheHit: 'false', sdkCached: true, npmExit: 0, sdkExit: 0 }, { status: 0, npmRan: true, sdkRan: false }],
  ['both missing (overlapped success)', { npmLockPresent: false, cacheHit: 'false', sdkCached: false, npmExit: 0, sdkExit: 0 }, { status: 0, npmRan: true, sdkRan: true }],
  ['both missing (overlapped npm failure propagates)', { npmLockPresent: false, cacheHit: 'false', sdkCached: false, npmExit: 17, sdkExit: 0 }, { status: 17, npmRan: true, sdkRan: true }],
  ['both missing (overlapped sdkmanager failure propagates)', { npmLockPresent: false, cacheHit: 'false', sdkCached: false, npmExit: 0, sdkExit: 23 }, { status: 23, npmRan: true, sdkRan: true }],
])('fieldops-android-ci.sh install handles %s', (_label, fixture, expected) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldops-android-ci-test-'));
  try {
    const sdk = path.join(dir, 'sdk');
    const bin = path.join(dir, 'bin');
    const log = path.join(dir, 'calls.log');
    fs.mkdirSync(path.join(sdk, 'cmdline-tools/latest/bin'), { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(log, '');

    if (fixture.npmLockPresent) {
      fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules/.package-lock.json'), '{"lockfileVersion":3}\n');
    }
    if (fixture.sdkCached) {
      for (const rel of ['platforms/android-36', 'build-tools/36.0.0', 'ndk/27.1.12297006', 'cmake/3.22.1']) {
        fs.mkdirSync(path.join(sdk, rel), { recursive: true });
        fs.writeFileSync(path.join(sdk, rel, 'source.properties'), 'Pkg.Revision=1.0.0\n');
      }
    }

    fs.writeFileSync(path.join(bin, 'npm'), `#!/usr/bin/env bash\nprintf 'npm %s\\n' "$*" >> "$CALL_LOG"\nexit "${fixture.npmExit}"\n`, { mode: 0o700 });
    fs.writeFileSync(path.join(sdk, 'cmdline-tools/latest/bin/sdkmanager'), `#!/usr/bin/env bash\nprintf 'sdkmanager %s\\n' "$*" >> "$CALL_LOG"\nexit "${fixture.sdkExit}"\n`, { mode: 0o700 });

    const env = {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      ANDROID_HOME: sdk,
      ANDROID_BUILD_TOOLS: '36.0.0',
      CALL_LOG: log,
    };
    if (fixture.cacheHit) {
      env.WORKSPACE_DEPENDENCIES_CACHE_HIT = fixture.cacheHit;
    } else {
      delete env.WORKSPACE_DEPENDENCIES_CACHE_HIT;
    }

    const result = spawnSync(bash, [path.join(root, 'scripts/ops/mobile/fieldops-android-ci.sh'), 'install'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 5000,
      env,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(expected.status);
    const calls = fs.readFileSync(log, 'utf8');
    expect(calls.includes('npm ci --ignore-scripts --no-audit --no-fund')).toBe(expected.npmRan);
    expect(calls.includes('sdkmanager platforms;android-36 build-tools;36.0.0 ndk;27.1.12297006 cmake;3.22.1')).toBe(expected.sdkRan);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ci-gate requires the cache proof fixtures and restored-hit verification', () => {
  const { jobs } = yaml.parse(read('.github/workflows/main.yml'));
  expect(jobs['ci-gate'].needs).toEqual(expect.arrayContaining(['append-only', 'unit']));
  const checks = jobs['append-only'].steps.find(step => step.id === 'helper_checks');
  expect(checks.run).toMatch(/^\s*node --test .*scripts\/ci-hosted\/test-cache\.test\.cjs$/m);
  expect(checks.run).toContain('npm run test:cached -- --verify-hits');
});
