'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const { git, targetBase } = require('./target-policy.cjs');
const timeouts = require('../../config/ci/test-runner-timeouts.json');

const tracked = git(['ls-files', '-z']).split('\0').filter(Boolean);
const browserConfigs = tracked.filter(file => /\.config\.[cm]?[jt]s$/.test(file))
  .map(file => ({ file, source: readFileSync(file, 'utf8') }))
  .filter(({ source }) => /['"]@playwright\/test['"]/.test(source));
const settings = (source, name) => Array.from(
  source.matchAll(new RegExp(`(?:\\b${name}|['"]${name}['"])\\s*:\\s*([^,}\\r\\n]+)`, 'g')),
  match => match[1].trim(),
);

test('Jest and Vitest use the v5 runner timeouts', () => {
  assert.deepEqual(timeouts, { unitMs: 10_000, componentMs: 15_000, integrationMs: 60_000, browserMs: 120_000 });
  for (const [config, key] of [
    ['jest.config.unit.js', 'unitMs'],
    ['jest.config.ui.js', 'componentMs'],
    ['jest.config.js', 'integrationMs'],
  ]) {
    const source = readFileSync(`config/tooling/${config}`, 'utf8');
    assert.deepEqual(settings(source, 'testTimeout'), [`testTimeouts.${key}`]);
  }
  const bootstrap = readFileSync('config/tooling/jest.bootstrap.js', 'utf8');
  assert.doesNotMatch(bootstrap, /jest\s*\.\s*(?:setTimeout|retryTimes)\s*\(/);
  const vitest = readFileSync('apps/console-v2/vitest.config.ts', 'utf8');
  assert.deepEqual(settings(vitest, 'retry'), ['0']);
  assert.deepEqual(settings(vitest, 'testTimeout'), ['testTimeouts.componentMs']);
});

test('Playwright configs explicitly disable retries and cannot add replicas', () => {
  const compareWithTarget = ['pull_request', 'merge_group'].includes(process.env.GITHUB_EVENT_NAME);
  const base = compareWithTarget ? targetBase() : null;
  assert.ok(browserConfigs.length, 'Playwright configs were not discovered');

  for (const { file, source } of browserConfigs) {
    const retries = settings(source, 'retries');
    assert.ok(retries.length && retries.every(value => value === '0'), `${file} must set retries to zero`);

    const repeats = settings(source, 'repeatEach').filter(value => value !== '1');
    if (!repeats.length) continue;

    // PR 1 removes the existing replica independently. After it lands, the
    // target contains no replica to grandfather in a proposed change.
    const previous = base && git(['ls-tree', '--name-only', base, '--', file])
      ? settings(git(['show', `${base}:${file}`]), 'repeatEach')
      : [];
    for (const value of repeats) {
      const index = previous.indexOf(value);
      assert.notEqual(index, -1, `${file} adds a Playwright replica (${value})`);
      previous.splice(index, 1);
    }
  }
});
