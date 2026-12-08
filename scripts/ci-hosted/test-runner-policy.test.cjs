'use strict';

const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const { test } = require('node:test');
const ts = require('typescript');
const { git, targetBase } = require('./target-policy.cjs');
const { inventory } = require('./test-timeout-overrides.cjs');
const timeouts = require('../../config/ci/test-runner-timeouts.json');

const tracked = git(['ls-files', '-z']).split('\0').filter(Boolean);
const browserConfigs = tracked.filter(file => /\.config\.[cm]?[jt]s$/.test(file))
  .map(file => ({ file, source: readFileSync(file, 'utf8') }))
  .filter(({ source }) => /['"]@playwright\/test['"]/.test(source));
const settings = (source, name) => Array.from(
  source.matchAll(new RegExp(`(?:\\b${name}|['"]${name}['"])\\s*:\\s*([^,}\\r\\n]+)`, 'g')),
  match => match[1].trim(),
);

function browserPolicy(file, source) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  assert.equal(parsed.parseDiagnostics.length, 0, `${file} must parse before its runner options can be verified`);
  let retrySettings = 0;
  const replicas = [];
  function visit(node) {
    if (ts.isComputedPropertyName(node)) {
      assert.fail(`${file} has a computed property name that can hide a runner option`);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const target = node.left;
      if ((ts.isPropertyAccessExpression(target) && ['retries', 'repeatEach'].includes(target.name.text)) ||
          (ts.isElementAccessExpression(target) && target.expression.getText() !== 'process.env')) {
        assert.fail(`${file} must declare runner options in its config object`);
      }
    }
    if (node.name && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
      const option = node.name.text;
      if (option === 'retries' || option === 'repeatEach') {
        const literal = ts.isPropertyAssignment(node) && ts.isNumericLiteral(node.initializer)
          ? Number(node.initializer.text) : NaN;
        if (option === 'retries') {
          assert.equal(literal, 0, `${file} must set retries to zero as a numeric literal`);
          retrySettings++;
        } else if (literal !== 1) {
          let scope = node;
          while (scope.parent && !ts.isFunctionDeclaration(scope)) scope = scope.parent;
          // Include the containing declaration and the property's offset within
          // it so an existing repeat cannot be moved to a different project.
          replicas.push(JSON.stringify([scope.getText(), node.getStart() - scope.getStart()]));
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  assert.ok(retrySettings, `${file} must explicitly disable retries`);
  return replicas;
}

function verifyBrowserPolicy(file, source, readTarget) {
  const current = browserPolicy(file, source);
  if (!current.length) return;
  const prior = readTarget();
  const previous = prior === null ? [] : browserPolicy(file, prior);
  for (const replica of current) {
    const index = previous.indexOf(replica);
    assert.notEqual(index, -1, `${file} has a new or relocated Playwright replica`);
    previous.splice(index, 1);
  }
}

function policyBase() {
  return process.env.GITHUB_EVENT_NAME ? targetBase()
    : git(['merge-base', 'HEAD', 'origin/main']).trim();
}

function targetSource(file, base) {
  return git(['ls-tree', '--name-only', base, '--', file])
    ? git(['show', `${base}:${file}`]) : '';
}

function verifyTimeoutOverrides(file, source, previousSource) {
  const identity = ({ test, configured_s, expression }) =>
    JSON.stringify([test.split(' :: ')[1], configured_s ?? expression]);
  const before = inventory(file, previousSource).map(identity);
  for (const row of inventory(file, source)) {
    const index = before.indexOf(identity(row));
    assert.notEqual(index, -1, `New or enlarged ${row.kind} timeout: ${row.test}`);
    before.splice(index, 1);
  }
}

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
  assert.equal(require('../../tests/e2e/fieldops-e2e-detox/jest.detox.config.js').testTimeout, timeouts.browserMs);
});

test('Playwright configs explicitly disable retries and cannot add replicas', () => {
  const base = policyBase();
  assert.ok(browserConfigs.length, 'Playwright configs were not discovered');

  for (const { file, source } of browserConfigs) {
    verifyBrowserPolicy(file, source, () => targetSource(file, base) || null);
  }
});

test('changed test files cannot add or enlarge timeouts above the runner caps', () => {
  const base = policyBase();
  const changed = git(['diff', '--name-only', '--no-renames', '-z', base]).split('\0')
    .filter(file => /\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/.test(file) && existsSync(file));
  for (const file of changed) {
    verifyTimeoutOverrides(file, readFileSync(file, 'utf8'), targetSource(file, base));
  }
});

test('the same replica is allowed only at its unchanged target location', () => {
  const config = 'function config() { return { retries: 0, projects: [{ name: "one" }, { name: "two", repeatEach: 10 }] }; }';
  const verify = source => verifyBrowserPolicy('example.config.ts', source, () => config);
  assert.doesNotThrow(() => verify(`const unrelated = 1;\n${config}`));
  assert.throws(() => verify(config.replace('name: "one"', 'name: "one", repeatEach: 10')
    .replace('name: "two", repeatEach: 10', 'name: "two"')), /relocated Playwright replica/);
  assert.throws(() => verifyBrowserPolicy('example.config.ts', config, () => null), /new or relocated/);
});

test('computed property names and retry values fail even when retries is also set to zero', () => {
  for (const source of [
    'module.exports = { retries: 0, ["retr" + "ies"]: 2 };',
    'module.exports = { retries: 0, projects: [{ retries: Number(process.env.TEST_RETRIES) }] };',
  ]) {
    assert.throws(() => verifyBrowserPolicy('example.config.cjs', source, () => null), /computed property|numeric literal/);
  }
  assert.throws(() => verifyBrowserPolicy('example.config.cjs',
    'const config = { retries: 0 }; config["retr" + "ies"] = 2;', () => null), /declare runner options/);
});

test('the timeout guard preserves existing settings and rejects widened, indirect and per-case overrides', () => {
  const old = 'jest.setTimeout(150_000);';
  assert.doesNotThrow(() => verifyTimeoutOverrides('tests/integration/example.test.js', old, old));
  assert.throws(() => verifyTimeoutOverrides('tests/integration/example.test.js', 'jest.setTimeout(151_000);', old), /enlarged/);
  assert.throws(() => verifyTimeoutOverrides('tests/unit/example.test.js', 'test("case", () => {}, 11_000);', ''), /unit timeout/);
  assert.throws(() => verifyTimeoutOverrides('tests/e2e/example.spec.ts', 'test.setTimeout(config.timeout);', ''), /browser timeout/);
  assert.doesNotThrow(() => verifyTimeoutOverrides('tests/e2e/example.spec.ts', 'test.setTimeout(Math.min(config.timeout, 120_000));', ''));
});
