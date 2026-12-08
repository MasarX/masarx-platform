const { spawnSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { devNull, tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const { defaultConfigIgnore, hostedSpecs, specGlobs } = require('../../../scripts/ci-hosted/signed-in-journeys.cjs');
const { origin, ports } = require('../../../scripts/ci-hosted/preview-sweep-fixture.cjs');

const root = resolve(__dirname, '../../..');
const ownedSpecs = Object.values(hostedSpecs).flat();
const workflows = ['public-ci.yml', 'signed-in-browser.yml'].map(name =>
  parse(readFileSync(join(root, '.github/workflows', name), 'utf8')));

jest.mock('@playwright/test', () => ({ defineConfig: config => config }));

function loadSweepConfig(mode) {
  const env = jest.replaceProperty(process, 'env', {
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'merge_group',
    RUNNER_ENVIRONMENT: 'github-hosted',
    RUNNER_TEMP: tmpdir(),
    SWEEP_LOCALE: 'en',
    SUPABASE_URL: origin(ports.fixture),
    SUPABASE_ANON_KEY: 'listing-only',
    [mode]: '1',
  });
  try {
    let config;
    jest.isolateModules(() => {
      config = require('../../../scripts/ci-hosted/preview-sweep.config.cjs');
    });
    return config;
  } finally {
    env.restore();
  }
}

function sweepStepsFor(mode) {
  return workflows.flatMap(workflow => Object.values(workflow.jobs ?? {}))
    .flatMap(job => job.steps ?? [])
    .filter(step => String(step.env?.[mode]) === '1' &&
      String(step.run ?? '').includes('-c scripts/ci-hosted/preview-sweep.config.cjs'));
}

test('the default Playwright config ignores exactly the fieldops-mobile directory and the hosted list', () => {
  const source = readFileSync(join(root, 'playwright.config.ts'), 'utf8');
  expect(source).toContain('require("./scripts/ci-hosted/signed-in-journeys.cjs")');
  expect(source.split(/\r?\n/).filter(line => line.trimStart().startsWith('testIgnore:'))).toEqual([
    '  testIgnore: [/[\\\\\\/]fieldops-mobile[\\\\\\/]/, ...defaultConfigIgnore],',
  ]);
  expect(defaultConfigIgnore).toEqual(specGlobs(ownedSpecs));
  expect(new Set(ownedSpecs).size).toBe(ownedSpecs.length);
});

test.each(Object.keys(hostedSpecs))('a hosted workflow step runs every spec that %s owns', mode => {
  for (const spec of hostedSpecs[mode]) expect(existsSync(join(root, 'tests/e2e', spec))).toBe(true);
  expect(loadSweepConfig(mode).testMatch).toEqual(specGlobs(hostedSpecs[mode]));
  expect(sweepStepsFor(mode).length).toBeGreaterThan(0);
});

test('the default Playwright run lists no hosted signed-in spec', () => {
  const result = spawnSync(process.execPath, [
    join(root, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', '--config=playwright.config.ts', '--list',
  ], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60000,
    env: { PATH: process.env.PATH, ENV_FILE: devNull },
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  // A spec the default run still owns proves the listing covered the portal project.
  expect(result.stdout).toContain('portal-resource-import-smoke.spec.ts');
  for (const spec of ownedSpecs) expect(result.stdout).not.toContain(spec);
}, 70000);
