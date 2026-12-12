'use strict';

const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const { test } = require('node:test');
const ts = require('typescript');
const { git, targetBase } = require('./target-policy.cjs');
const { inventory, analysis, checkAttempt } = require('./test-timeout-overrides.cjs');
const timeouts = require('../../config/ci/test-runner-timeouts.json');

const tracked = git(['ls-files', '-z']).split('\0').filter(Boolean);
const browserConfigs = tracked.filter(file => /\.config\.[cm]?[jt]s$/.test(file))
  .map(file => ({ file, source: readFileSync(file, 'utf8') }))
  .filter(({ source, file }) => /(?:^|\/)playwright[.]/.test(file) || /['"]@playwright\/test['"]/.test(source));
const settings = (source, name) => Array.from(
  source.matchAll(new RegExp(`(?:\\b${name}|['"]${name}['"])\\s*:\\s*([^,}\\r\\n]+)`, 'g')),
  match => match[1].trim(),
);

// Inspect the exported runner options, not unrelated literals in the same file.
// Follow local factories, conditional configs and generated project arrays without
// executing application code or reading environment-specific settings.
function verifyConfig(file, source, vitest = false, inherited = false) {
  const { parsed, fail, resolve, declaration, bound } = analysis(file, source);
  const roots = [];
  function scan(node) {
    if (ts.isExportAssignment(node)) roots.push(node.expression);
    if (ts.isComputedPropertyName(node)) fail(node, 'computed property in runner config');
    if (ts.isBinaryExpression(node) && ts.isAssignmentOperator(node.operatorToken.kind)) {
      const target = node.left;
      if (target.getText() === 'module.exports') roots.push(node.right);
      else if ((ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) &&
          target.expression.getText() !== 'process.env') fail(target, 'declare runner options in the config object');
    }
    if ((ts.isPostfixUnaryExpression(node) || ts.isPrefixUnaryExpression(node)) &&
        [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator) &&
        !ts.isIdentifier(node.operand)) fail(node, 'mutated runner option');
    if (ts.isDeleteExpression(node)) fail(node, 'deleted runner option');
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ['push', 'unshift', 'splice', 'fill'].includes(node.expression.name.text) &&
        node.expression.expression.getText() !== 'webServer') fail(node, 'mutated runner projects');
    if (ts.isCallExpression(node) && /^(Object\.(assign|definePropert(y|ies))|Reflect\.(set|defineProperty))$/.test(node.expression.getText())) {
      fail(node, 'declare runner options in the config object');
    }
    ts.forEachChild(node, scan);
  }
  scan(parsed);
  assert.equal(roots.length, 1, `${file} requires one runner config export`);

  function returns(fn, callback) {
    if (!fn?.body) fail(fn || parsed, 'unproven config factory');
    if (!ts.isBlock(fn.body)) return callback(fn.body);
    let count = 0;
    function visit(node) {
      if (ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node) && node.expression) {
        count++;
        callback(node.expression);
      } else ts.forEachChild(node, visit);
    }
    visit(fn.body);
    if (!count) fail(fn, 'missing config factory result');
  }

  function inspect(input, mode, depth = 0) {
    if (depth > 24) fail(input, 'recursive runner options');
    const node = resolve(input);
    const next = (value, child = mode) => inspect(value, child, depth + 1);
    if (ts.isConditionalExpression(node)) {
      next(node.whenTrue);
      next(node.whenFalse);
      return;
    }
    if (mode === 'spread' && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      next(node.right);
      return;
    }
    if (mode === 'project' && ts.isIdentifier(node)) {
      const def = declaration(node);
      if (def && ts.isBindingElement(def) && (def.propertyName || def.name).text === 'projects' &&
          def.parent.parent.initializer?.getText() === "require('./signed-in-journeys.cjs')" &&
          file.startsWith('scripts/ci-hosted/') && !inherited) {
        const shared = 'scripts/ci-hosted/signed-in-journeys.cjs';
        return verifyConfig(shared, readFileSync(shared, 'utf8'), false, true);
      }
    }
    if (ts.isArrayLiteralExpression(node) && mode === 'project') {
      for (const item of node.elements) next(ts.isSpreadElement(item) ? item.expression : item);
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.getText() === 'defineConfig' && node.arguments.length === 1) return next(node.arguments[0]);
      if (mode === 'project' && ts.isPropertyAccessExpression(callee) && ['map', 'flatMap'].includes(callee.name.text)) {
        return returns(node.arguments[0], value => next(value));
      }
      const fn = ts.isIdentifier(callee) && declaration(callee);
      if (fn && ts.isFunctionDeclaration(fn)) return returns(fn, value => next(value));
      // The hosted base contains shared use and webServer settings. Inspect its
      // exports as well so a new inherited timeout cannot escape this check.
      if (mode === 'spread' && callee.getText() === 'require' &&
          node.arguments[0]?.text === './playwright.console-hosted.cjs' && file.startsWith('scripts/ci-hosted/') && !inherited) {
        const base = 'scripts/ci-hosted/playwright.console-hosted.cjs';
        return verifyConfig(base, readFileSync(base, 'utf8'), false, true);
      }
    }
    if (mode === 'spread' && ts.isIdentifier(node)) {
      const def = declaration(node);
      if (def && ts.isImportClause(def) && def.parent.moduleSpecifier.text === './playwright.config' &&
          file === 'playwright.dev-report.config.ts') return; // separately verified root config
    }
    if (mode === 'spread' && file === 'playwright.dev-report.config.ts' &&
        ts.isCallExpression(node) && node.expression.getText() === 'base.projects?.find') return;
    if (!ts.isObjectLiteralExpression(node)) fail(node, 'unproven runner options');
    const keys = new Set();
    for (const prop of node.properties) {
      if (ts.isSpreadAssignment(prop)) {
        if (vitest) fail(prop, 'use explicit Vitest options');
        const inheritedKeys = next(prop.expression, 'spread');
        if (inheritedKeys?.has('retries')) keys.add('retries');
        continue;
      }
      const name = prop.name.text;
      if (keys.has(name) || name === '__proto__') fail(prop, 'ambiguous runner option');
      keys.add(name);
      const value = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
      checkAttempt(name, value, fail);
      if (vitest && name === 'test') next(value, 'vitest');
      if (name === 'projects') {
        if (vitest) fail(prop, 'unverified Vitest projects');
        next(value, 'project');
      }
      if (vitest && ['testTimeout', 'hookTimeout'].includes(name)) {
        if (bound(value) !== timeouts.componentMs || value.getText() !== 'testTimeouts.componentMs') {
          fail(value, 'Vitest timeout must use the shared component limit');
        }
      }
      if (!vitest && name === 'timeout') {
        const ms = bound(value);
        if (!(ms > 0 && ms <= timeouts.browserMs)) fail(value, 'unproven or over-cap browser timeout');
      }
    }
    if (mode === 'vitest' && (!keys.has('retry') || !keys.has('testTimeout'))) fail(node, 'missing Vitest runner options');
    if (mode === 'root' && vitest && !keys.has('test')) fail(node, 'missing Vitest test options');
    if (mode === 'root' && !vitest && !keys.has('retries')) fail(node, 'missing explicit runner retries');
    return keys;
  }
  inspect(roots[0], inherited ? 'spread' : 'root');
}

function verifyVitestPolicy(file, source) {
  verifyConfig(file, source, true);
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
  const identify = (row, scope) => ({ ...row, scope });
  // Scope includes the suite, case title and occurrence among siblings of
  // the same name. Consume each prior occurrence once, independent of lines.
  const before = inventory(file, previousSource, identify);
  for (const row of inventory(file, source, identify)) {
    const index = before.findIndex(old => old.scope === row.scope && (row.configured_s
      ? old.configured_s >= row.configured_s
      : old.expression === row.expression && source === previousSource));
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
  verifyVitestPolicy('apps/console-v2/vitest.config.ts', vitest);
  assert.equal(require('../../tests/e2e/fieldops-e2e-detox/jest.detox.config.js').testTimeout, timeouts.browserMs);
});

test('Playwright configs explicitly disable retries and cannot add replicas', () => {
  assert.ok(browserConfigs.length, 'Playwright configs were not discovered');

  for (const { file, source } of browserConfigs) {
    verifyConfig(file, source);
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

test('replicas fail in either project, including a relocated replica', () => {
  for (const projects of [
    '[{name:"one"}, {name:"two", repeatEach:10}]',
    '[{name:"one", repeatEach:10}, {name:"two"}]',
  ]) assert.throws(() => verifyConfig('example.config.ts', `export default { retries:0, projects:${projects} }`), /repeatEach/);
});

test('computed property names and retry values fail even when retries is also set to zero', () => {
  for (const source of [
    'module.exports = { retries: 0, ["retr" + "ies"]: 2 };',
    'module.exports = { retries: 0, projects: [{ retries: Number(process.env.TEST_RETRIES) }] };',
  ]) {
    assert.throws(() => verifyConfig('example.config.cjs', source), /computed property|numeric literal/);
  }
  assert.throws(() => verifyConfig('example.config.cjs',
    'const config = { retries: 0 }; config["retr" + "ies"] = 2;'), /declare runner options/);
});

test('the timeout guard preserves existing settings and rejects widened, indirect and per-case overrides', () => {
  const old = 'jest.setTimeout(150_000);';
  assert.doesNotThrow(() => verifyTimeoutOverrides('tests/integration/example.test.js', old, old));
  assert.throws(() => verifyTimeoutOverrides('tests/integration/example.test.js', 'jest.setTimeout(151_000);', old), /enlarged/);
  assert.throws(() => verifyTimeoutOverrides('tests/unit/example.test.js', 'test("case", () => {}, 11_000);', ''), /unit timeout/);
  assert.throws(() => verifyTimeoutOverrides('tests/e2e/example.spec.ts', 'test.setTimeout(config.timeout);', ''), /browser timeout/);
  assert.throws(() => verifyTimeoutOverrides('tests/e2e/example.spec.ts',
    'test.setTimeout(Math.min(config.timeout, 120_000));', ''), /browser timeout/);
  assert.doesNotThrow(() => verifyTimeoutOverrides('tests/e2e/example.spec.ts',
    'test.setTimeout(Math.min(testInfo.timeout || 90_000, 120_000));', ''));
});

test('Vitest checks the exported test object and rejects shadowed policy values', () => {
  const check = body => verifyVitestPolicy('apps/console-v2/vitest.config.ts',
    "import testTimeouts from '../../config/ci/test-runner-timeouts.json';\n" + body);
  const options = 'retry: 0, testTimeout: testTimeouts.componentMs';
  const config = more => 'export default defineConfig({ test: { ' + options + more + ' } });';
  assert.doesNotThrow(() => check(config('')));
  for (const source of [
    config(', ["re" + "try"]: 1'), config(', ...overrides'), config(', testTimeout: 20000'),
    config(', repeats: 2'), config(', projects: [{test:{retry: 1}}]'),
    'const decoy = {' + options + '}; export default defineConfig({test: {}});',
    'const test = {' + options + '}; test.retry = 2; export default defineConfig({test});',
    'testTimeouts.componentMs = 90000; ' + config(''),
    'const test = {' + options + '}; test.retry++; export default defineConfig({test});',
    'const test = {' + options + '}; Object.assign(test, {retry: 1}); export default defineConfig({test});',
  ]) assert.throws(() => check(source), /runner|retry|repeats|timeout|computed|option|project/i);
});

test('browser project and suite overrides obey the same limits as the root', () => {
  const check = body => verifyConfig('example.config.ts',
    'export default defineConfig({ retries: 0, ' + body + ' });');
  assert.doesNotThrow(() => check('timeout: 120000, webServer: {timeout: 180000}, projects: [{timeout: 90000}]'));
  for (const body of ['timeout: 120001', 'timeout: 0', 'timeout: process.env.MS', '...unknown',
    'projects: [{timeout: 120001}]', 'projects: [{...external}]', 'projects: [{retries: 1}]',
    'projects: [{["time" + "out"]: 130000}]', 'projects: [{repeatEach: 2}]']) assert.throws(() => check(body));
  const verify = source => verifyTimeoutOverrides('tests/e2e/x.spec.ts', source, '');
  assert.doesNotThrow(() => verify('test.describe.configure({ retries: 0, timeout: 120000 });'));
  assert.doesNotThrow(() => verify('const ms = 60000; test("x", async ({}, ctx) => ctx.setTimeout(ms));'));
  assert.throws(() => verifyConfig('example.config.ts',
    'const projects = []; projects.push({timeout: 150000}); export default { retries: 0, projects };'));
  for (const source of [
    'test.describe.configure({ ["re" + "tries"]: 1 });',
    'const suite = test.describe; suite.configure({ timeout: 130000 });',
    'const opts = { retries: 2 }; test.describe.configure(opts);',
    'test.describe.configure(getOptions());', 'test.describe.configure({ ...opts });',
    'test("x", {retries: 1}, async () => {});',
    'test.describe.configure({repeatEach: 2});',
    'test("x", async ({}, context) => context.setTimeout(200000));',
    'test.beforeEach(async ({}, ctx) => { const other = ctx; other.setTimeout(200000); });',
    'import {test as scenario} from "@playwright/test"; scenario.info().setTimeout(200000);',
    'let ms = 1000; ms = 200000; test.setTimeout(ms);',
    'const ms = 1000; function changed(ms) { test.setTimeout(ms); }',
    'const { setTimeout: set } = test; set(200000);',
    'const body = async ({}, ctx) => ctx.setTimeout(200000); test("x", body);',
    'test("x", async ({}, {setTimeout: set}) => set(200000));',
    'test.setTimeout(Math.min(0, 120000));',
    'test.setTimeout(Math.min(1, runtime) * 999999);',
    'test["set"+"Timeout"](200000);',
  ]) assert.throws(() => verify(source), undefined, source);
});

test('suite and case retry and repeat options cannot add attempts', () => {
  const verify = source => verifyTimeoutOverrides('apps/console-v2/src/x.test.ts', source, '');
  assert.doesNotThrow(() => verify('describe("suite", {retry:0}, () => it("ok", {repeats:0, timeout:15000}, () => {}));'));
  for (const source of [
    'describe("suite", {retry:1}, () => it("ok", () => {}));',
    'suite("suite", {repeats:1}, () => {});', 'it("x", { retry: 1, repeats: 2 }, () => {});',
    'test("x", () => {}, { ["re" + "try"]: 2 });',
    'import {it as check} from "vitest"; check("x", { repeats: 1 }, () => {});',
    'const check = it; check.each([1])("x", { retry: 1 }, () => {});',
    'const check = test.extend({}); check("x", {retry:1}, () => {});',
    'const args = ["x", {repeats:2}, () => {}]; it(...args);',
    'const opts = {timeout: 16000}; it("x", opts, () => {});',
    'const opts = {retry:0}; opts.retry = 2; test("x", opts, () => {});',
    'test("x", opts, () => {});', 'it("x", { ...opts }, () => {});',
    'describe("suite", options(), () => {});', 'vi.setConfig({retry: 1});',
    'const v = require("vitest"); v.it("x", {retry: 1}, () => {});',
    'import * as v from "vitest"; v.test("x", { repeats: 1 }, () => {});',
    'it("x", { __proto__: { retry: 1 } }, () => {});',
  ]) assert.throws(() => verify(source), undefined, source);
});

test('overrides stay with the same suite, title and occurrence', () => {
  const check = (now, old) => verifyTimeoutOverrides('apps/console-v2/src/x.test.ts', now, old);
  const a = 'it("A", () => {}, 20000);';
  const b = 'it("A", () => {});';
  assert.doesNotThrow(() => check('\n' + a, a));
  assert.throws(() => check(a.replace('"A"', '"B"'), a));
  assert.throws(() => check(b + a, a + b));
  assert.throws(() => check(a + a, a));
  assert.doesNotThrow(() => check(a.replace('20000', '18000'), a));
  assert.throws(() => check('const title = "B"; it(title, () => {}, 20000);',
    'const title = "A"; it(title, () => {}, 20000);'));
  assert.throws(() => check('describe("new", () => {' + a + '});', 'describe("old", () => {' + a + '});'));
  assert.throws(() => verifyTimeoutOverrides('tests/e2e/x.spec.ts',
    'test.describe("B", () => test.describe.configure({timeout:150000}));',
    'test.describe("A", () => test.describe.configure({timeout:150000}));'));
  assert.throws(() => verifyTimeoutOverrides('tests/e2e/x.spec.ts',
    'test("B", () => test.setTimeout(150000));', 'test("A", () => test.setTimeout(150000));'));
});
