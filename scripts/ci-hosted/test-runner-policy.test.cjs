'use strict';

const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const { test } = require('node:test');
const ts = require('typescript');
const { git, targetBase } = require('./target-policy.cjs');
const { inventory, analysis, checkAttempt, bootstrap: bootstrapPath, readerPath, testKind } = require('./test-timeout-overrides.cjs');
const timeouts = require('../../config/ci/test-runner-timeouts.json');

const tracked = git(['ls-files', '-z']).split('\0').filter(Boolean);
const browserConfigs = tracked.filter(file => /\.config\.[cm]?[jt]s$/.test(file))
  .map(file => ({ file, source: readFileSync(file, 'utf8') }))
  .filter(({ source, file }) => /(?:^|\/)playwright[.]/.test(file) || /['"]@playwright\/test['"]/.test(source));

// Inspect the exported runner options, not unrelated literals in the same file.
// Follow local factories, conditional configs and generated project arrays without
// executing application code or reading environment-specific settings.
function verifyConfig(file, source, vitest = false, inherited = false, jestKey) {
  const { parsed, fail, resolve, declaration, bound, policyKey } = analysis(file, source);
  // Each reference to a reachable option object, factory or project list must
  // be part of the inspected export. This also catches indirect mutator calls.
  const protectedBindings = new Set();
  const reads = new Set();
  const generatorInputs = new Set();
  function allowRead(id, def) {
    reads.add(id);
    protectedBindings.add(def);
  }
  function checkReferences(node) {
    if (ts.isIdentifier(node) && !reads.has(node)) {
      const def = declaration(node);
      if (protectedBindings.has(def) && def.name !== node) {
        const parent = node.parent;
        const member = ts.isPropertyAccessExpression(parent) && parent.expression === node && parent.name.text;
        // Only unrelated nested settings are read outside the export. The
        // generated journeys also project project names for the report.
        const map = member === 'map' && ts.isCallExpression(parent.parent) && parent.parent;
        const fn = map && map.arguments[0];
        const names = fn && ts.isArrowFunction(fn) && fn.parameters.length === 1 &&
          ts.isPropertyAccessExpression(fn.body) && fn.body.name.text === 'name' &&
          ts.isIdentifier(fn.body.expression) && declaration(fn.body.expression) === fn.parameters[0];
        // A shared input can also generate web servers. A unary arrow
        // destructuring row data has no access to the array argument.
        const dataRead = generatorInputs.has(def) && fn && ts.isArrowFunction(fn) &&
          fn.parameters.length === 1 && ts.isObjectBindingPattern(fn.parameters[0].name);
        if (!dataRead && !names && !['webServer', 'moduleNameMapper', 'transform', 'use'].includes(member)) {
          fail(node, 'runner options escape the verified export');
        }
      }
    }
    ts.forEachChild(node, checkReferences);
  }
  const roots = [];
  function scan(node) {
    if (ts.isExportAssignment(node)) roots.push(node.expression);
    if (ts.isIdentifier(node) && node.text === 'module' && ts.isExpressionNode(node) &&
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.getText() === 'module.exports' &&
          ts.isBinaryExpression(node.parent.parent) && node.parent.parent.left === node.parent &&
          node.parent.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)) fail(node, 'runner config export escaped');
    if (ts.isComputedPropertyName(node)) fail(node, 'computed property in runner config');
    if (ts.isIdentifier(node) && ['Object', 'Array', 'Math', 'Number'].includes(node.text) &&
        ts.isExpressionNode(node)) {
      const direct = ts.isCallExpression(node.parent) && node.parent.expression === node;
      const member = ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node &&
        node.parent.name.text !== 'prototype';
      if (declaration(node) || (!direct && !member)) fail(node, 'unproven runner built-in');
    }
    if (ts.isIdentifier(node) && node.text === 'defineConfig' && ts.isAssignmentTarget(node)) {
      fail(node, 'mutable runner factory');
    }
    if (ts.isBinaryExpression(node) && ts.isAssignmentOperator(node.operatorToken.kind)) {
      const target = node.left;
      if (target.getText() === 'module.exports') {
        if (!ts.isExpressionStatement(node.parent) || node.parent.parent !== parsed) fail(node, 'runner export must stand alone');
        roots.push(node.right);
      } else if ((ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) &&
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
    const node = resolve(input, 0, allowRead);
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
    if (mode === 'spread' && jestKey && ts.isIdentifier(node)) {
      const def = declaration(node);
      if (def && ts.isBindingElement(def) && def.name.text === 'JEST_SCRIPT_WORKERS' && !def.propertyName &&
          def.parent.parent.initializer?.arguments?.[0]?.text === './jest.shared' &&
          def.parent.parent.initializer.expression.getText() === 'require' && file.startsWith('config/tooling/')) {
        allowRead(node, def);
        const shared = 'config/tooling/jest.shared.js';
        return verifyConfig(shared, readFileSync(shared, 'utf8'), false, true, jestKey);
      }
    }
    if (mode === 'project' && ts.isIdentifier(node)) {
      const def = declaration(node);
      if (def && ts.isBindingElement(def) && (def.propertyName || def.name).text === 'projects' &&
          def.parent.parent.initializer?.getText() === "require('./signed-in-journeys.cjs')" &&
          file.startsWith('scripts/ci-hosted/') && !inherited) {
        allowRead(node, def);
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
      if (callee.getText() === 'defineConfig' && node.arguments.length === 1 && !jestKey) {
        const def = declaration(callee);
        const module = vitest ? 'vitest/config' : '@playwright/test';
        if (def && !((ts.isImportSpecifier(def) && !def.propertyName && def.parent.parent.parent.moduleSpecifier.text === module) ||
            (ts.isBindingElement(def) && !def.propertyName && def.parent.parent.initializer?.arguments?.[0]?.text === module &&
             def.parent.parent.initializer.expression.getText() === 'require'))) fail(callee, 'unproven runner factory');
        if (def) allowRead(callee, def);
        return next(node.arguments[0]);
      }
      if (jestKey && mode === 'spread' && file === 'config/tooling/jest.config.ui.fieldops.js' &&
          callee.getText() === 'require' && node.arguments[0]?.text === './jest.config.ui.js') {
        const base = 'config/tooling/jest.config.ui.js';
        verifyJestPolicy(base, readFileSync(base, 'utf8'), jestKey);
        return new Set(['testTimeout']);
      }
      if (mode === 'project' && ts.isPropertyAccessExpression(callee) && ['map', 'flatMap'].includes(callee.name.text)) {
        const input = resolve(callee.expression, 0, (id, def) => {
          allowRead(id, def);
          generatorInputs.add(def);
        });
        if (!ts.isArrayLiteralExpression(input) && !(ts.isCallExpression(input) &&
            input.expression.getText() === 'Object.entries' && !declaration(input.expression.expression))) {
          fail(input, 'unproven runner project generator');
        }
        const mapper = node.arguments[0];
        if (!mapper || !ts.isArrowFunction(mapper) || mapper.parameters.length > 1 ||
            mapper.parameters[0]?.dotDotDotToken) fail(node, 'unproven runner project mapper');
        return returns(mapper, value => next(value));
      }
      const fn = ts.isIdentifier(callee) && declaration(callee);
      if (fn && ts.isFunctionDeclaration(fn)) {
        allowRead(callee, fn);
        return returns(fn, value => next(value));
      }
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
          file === 'playwright.dev-report.config.ts') {
        allowRead(node, def);
        return; // separately verified root config
      }
    }
    if (mode === 'spread' && file === 'playwright.dev-report.config.ts' &&
        ts.isCallExpression(node) && node.expression.getText() === 'base.projects?.find' &&
        node.arguments[0]?.getText() === 'project => project.name === name') {
      const base = node.expression.expression.expression;
      const def = declaration(base);
      if (!def || !ts.isImportClause(def) || def.parent.moduleSpecifier.text !== './playwright.config') {
        fail(base, 'unproven runner project source');
      }
      allowRead(base, def);
      return;
    }
    if (!ts.isObjectLiteralExpression(node)) fail(node, 'unproven runner options');
    const keys = new Set();
    for (const prop of node.properties) {
      if (ts.isSpreadAssignment(prop)) {
        if (vitest) fail(prop, 'use explicit Vitest options');
        const inheritedKeys = next(prop.expression, 'spread');
        if (inheritedKeys?.has('retries')) keys.add('retries');
        if (jestKey && inheritedKeys?.has('testTimeout')) keys.add('testTimeout');
        continue;
      }
      const name = prop.name.text;
      if (keys.has(name) || name === '__proto__') fail(prop, 'ambiguous runner option');
      keys.add(name);
      const value = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
      checkAttempt(name, value, fail);
      if (jestKey && name === 'JEST_SCRIPT_WORKERS') next(value, 'spread');
      if (jestKey && name === 'testTimeout' && (mode !== 'root' || policyKey(value) !== jestKey)) {
        fail(value, 'Jest timeout must use the shared runner limit');
      }
      if (vitest && name === 'test') next(value, 'vitest');
      if (name === 'projects') {
        if (vitest || jestKey) fail(prop, 'unverified runner projects');
        next(value, 'project');
      }
      if (vitest && ['testTimeout', 'hookTimeout'].includes(name)) {
        if (bound(value) !== timeouts.componentMs || value.getText() !== 'testTimeouts.componentMs') {
          fail(value, 'Vitest timeout must use the shared component limit');
        }
      }
      if (!vitest && !jestKey && name === 'timeout') {
        const ms = bound(value);
        if (!(ms > 0 && ms <= timeouts.browserMs)) fail(value, 'unproven or over-cap browser timeout');
      }
    }
    if (mode === 'vitest' && (!keys.has('retry') || !keys.has('testTimeout'))) fail(node, 'missing Vitest runner options');
    if (mode === 'root' && vitest && !keys.has('test')) fail(node, 'missing Vitest test options');
    if (mode === 'root' && jestKey && !keys.has('testTimeout')) fail(node, 'missing Jest timeout');
    if (mode === 'root' && !vitest && !jestKey && !keys.has('retries')) fail(node, 'missing explicit runner retries');
    return keys;
  }
  inspect(roots[0], inherited ? 'spread' : 'root');
  checkReferences(parsed);
}

function verifyJestPolicy(file, source, key) {
  verifyConfig(file, source, false, false, key);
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

function verifyTimeoutOverrides(file, source, previousSource, previousReader) {
  const identify = (row, scope) => ({ ...row, scope });
  // Scope includes the suite, case title and occurrence among siblings of
  // the same name. Consume each prior occurrence once, independent of lines.
  const before = inventory(file, previousSource, identify, previousReader);
  for (const row of inventory(file, source, identify)) {
    const index = before.findIndex(old => old.scope === row.scope && (row.configured_s
      ? old.configured_s >= row.configured_s
      : old.expression === row.expression && source === previousSource));
    assert.notEqual(index, -1, `New or enlarged ${row.kind} timeout: ${row.test}`);
    before.splice(index, 1);
  }
}

test('Jest and Vitest use the v5 runner timeouts', () => {
  assert.deepEqual({ ...timeouts }, { unitMs: 10_000, componentMs: 15_000, integrationMs: 60_000, browserMs: 120_000 });
  for (const [config, key] of [
    ['jest.config.unit.js', 'unitMs'],
    ['jest.config.ui.js', 'componentMs'],
    ['jest.config.ui.fieldops.js', 'componentMs'],
    ['jest.config.js', 'integrationMs'],
  ]) {
    const source = readFileSync(`config/tooling/${config}`, 'utf8');
    verifyJestPolicy(`config/tooling/${config}`, source, key);
  }
  const bootstrap = readFileSync(bootstrapPath, 'utf8');
  assert.deepEqual(inventory(bootstrapPath, bootstrap), []);
  assert.doesNotMatch(bootstrap, /jest\s*\.\s*(?:setTimeout|retryTimes)\s*\(/);
  const vitest = readFileSync('apps/console-v2/vitest.config.ts', 'utf8');
  verifyVitestPolicy('apps/console-v2/vitest.config.ts', vitest);
  const detox = 'tests/e2e/fieldops-e2e-detox/jest.detox.config.js';
  verifyJestPolicy(detox, readFileSync(detox, 'utf8'), 'browserMs');
  assert.equal(require('../../tests/e2e/fieldops-e2e-detox/jest.detox.config.js').testTimeout, timeouts.browserMs);
});

test('Playwright configs explicitly disable retries and cannot add replicas', () => {
  assert.ok(browserConfigs.length, 'Playwright configs were not discovered');

  for (const { file, source } of browserConfigs) {
    verifyConfig(file, source);
  }
});

// Editing a reader alone must recheck the otherwise unchanged caller.
function importsReader(file, source, changed) {
  return ts.preProcessFile(source).importedFiles.some(({ fileName }) => changed.has(readerPath(file, fileName)));
}

test('changed test files cannot add or enlarge timeouts above the runner caps', () => {
  const base = policyBase();
  const changed = new Set(git(['diff', '--name-only', '--no-renames', '-z', base]).split('\0'));
  const readers = [...changed].some(file => /\.ts$/.test(file) && !testKind(file, ''));
  for (const file of tracked) {
    if (!/\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/.test(file) || !existsSync(file)) continue;
    if (!changed.has(file) && !readers) continue;
    const source = readFileSync(file, 'utf8');
    if (changed.has(file)) {
      verifyTimeoutOverrides(file, source, targetSource(file, base), path => targetSource(path, base));
    } else if (testKind(file, source) === 'browser' && importsReader(file, source, changed)) {
      inventory(file, source);
    }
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

test('runner references retain their contract across aliases, conditions and declaration order', () => {
  const check = source => verifyTimeoutOverrides('apps/console-v2/src/x.test.ts', source, '');
  const browser = source => verifyTimeoutOverrides('tests/e2e/x.spec.ts', source, '');
  const alias = 'const run = flag ? it : it.skip; const invoke = run; ';
  assert.doesNotThrow(() => check(alias + 'invoke("x", {retry:0,timeout:15000}, () => {});'));
  for (const source of [
    alias + 'invoke("x", {retry:1,repeats:2}, () => {});',
    alias + 'invoke("x", () => {}, 20000);',
    'let run; run=it; run("x", {retry:1}, () => {});',
    'let run; run=require("vitest").it; run("x", {repeats:2}, () => {});',
    'let run; run=test.extend({}); run("x", {repeats:2}, () => {});',
    'const run=flag ? it.each([1]) : it.each([2]); run("x", {retry:1}, () => {});',
    'let run=it; run("x", () => {}, 20000);',
    'const run = flag ? it : other; run("x", {retry:1}, () => {});',
    'const box = {run: it}; box.run("x", {retry:1}, () => {});',
    'const run=it.bind(null); run("x", {retry:1}, () => {});',
    'const run=it; wrap(run)("x", {retry:1}, () => {});',
    'const run=it; run.call(null, "x", {retry:1}, () => {});',
    'const a0=it;' + Array.from({length:20}, (_, i) => `const a${i + 1}=a${i};`).join('') +
      'a20("x", {retry:1}, () => {});',
    'const run=it; const opts={retry:1}; function body() {} run("x",opts,body);',
  ]) assert.throws(() => check(source), undefined, source);
  assert.doesNotThrow(() => browser('function body({},ctx){ctx.setTimeout(120000)} test("ok",body);'));
  for (const source of [
    'let configure; configure=test.describe.configure; configure({retries:1, timeout:150000});',
    'const body=async ({},ctx)=>ctx["set"+"Timeout"](200000); test("x",body);',
    'test("x",body); function body({},ctx){const ref=ctx; ref[key](200000)}',
    'function body({},ctx){ctx[key](200000)} const callback=body; test("x",callback);',
    'let body=async ({},ctx)=>ctx[key](200000); test("x",body);',
    'test("x",async ({},{["set"+"Timeout"]:set})=>set(200000));',
    'test("x",async ({},ctx)=>ctx.setTimeout.bind(ctx)(200000));',
    'const configure=flag ? test.describe.configure : other; configure({retries:1});',
  ]) assert.throws(() => browser(source), undefined, source);
});

test('exported config, factories and shared bounds cannot be patched indirectly', () => {
  const vitest = body => verifyVitestPolicy('apps/console-v2/vitest.config.ts',
    "import testTimeouts from '../../config/ci/test-runner-timeouts.json'; " + body);
  const options = 'const opt={retry:0,testTimeout:testTimeouts.componentMs}; ';
  const config = 'export default {test:opt};';
  assert.doesNotThrow(() => vitest(options + 'const alias=opt; export default {test:alias};'));
  for (const patch of [
    'const patch=Object.assign; patch(opt,{retry:2});', 'mutate(opt);',
    'const alias=opt; const change=Reflect.set; change(alias,"retry",2);',
    'const box={opt}; mutate(box);', 'const patch=Object.assign; patch(testTimeouts,{componentMs:200000});',
    'const t=testTimeouts; t.componentMs=200000;',
  ]) assert.throws(() => vitest(options + patch + config), undefined, patch);
  const browser = source => verifyConfig('example.config.ts', source);
  assert.doesNotThrow(() => browser('function make(){return {retries:0}} export default make();'));
  for (const source of [
    'const p={retries:0}; const merge=Object.assign; merge(p,{repeatEach:2}); export default {retries:0,projects:[p]};',
    'function make(){return {retries:0}} make=()=>({retries:1}); export default make();',
    'const p=[{retries:0}]; const alias=p; mutate(alias); export default {retries:0,projects:p};',
    'const items={map:()=>[{retries:2}]}; export default {retries:0,projects:items.map(()=>({retries:0}))};',
    'const defineConfig=x=>({...x,retries:2}); export default defineConfig({retries:0});',
    'module.exports={retries:0}; const c=module.exports; mutate(c);',
  ]) assert.throws(() => browser(source), undefined, source);
  const check = patch => verifyTimeoutOverrides('tests/e2e/x.spec.ts',
    'import testTimeouts from "../../config/ci/test-runner-timeouts.json"; ' + patch +
    'test.setTimeout(testTimeouts.browserMs);', '');
  assert.doesNotThrow(() => check(''));
  for (const patch of ['testTimeouts.browserMs=200000;', 'const a=testTimeouts; mutate(a);',
    'const box={testTimeouts}; mutate(box);', 'delete (testTimeouts.browserMs);',
    'const merge=Object.assign; merge(testTimeouts,{browserMs:200000});',
    'require("../../config/ci/test-runner-timeouts.json").browserMs=200000;']) assert.throws(() => check(patch));
  const jestConfig = extra => verifyJestPolicy('config/tooling/jest.config.js',
    'const testTimeouts=require("../ci/test-runner-timeouts.json"); module.exports={testTimeout:testTimeouts.integrationMs,' +
    extra + '};', 'integrationMs');
  assert.doesNotThrow(() => jestConfig(''));
  for (const extra of ['["test"+"Timeout"]:180000', 'testTimeout:180000', '...overrides',
    'get testTimeout(){return 180000}', 'projects:[{testTimeout:180000}]']) assert.throws(() => jestConfig(extra));
});

test('named callback deadlines belong to each registration and parameter table', () => {
  const check = (now, old) => verifyTimeoutOverrides('tests/e2e/x.spec.ts', now, old);
  const body = 'const body=async ({},ctx)=>ctx.setTimeout(200000); ';
  const a = 'test("A",body);';
  const b = 'test("A",async()=>{});';
  assert.doesNotThrow(() => check(body + a, body + a));
  assert.doesNotThrow(() => check(body.replace('200000', '180000') + a, body + a));
  assert.throws(() => check(body + 'test("B",body);', body + a));
  assert.throws(() => check(body + a + a, body + a));
  assert.throws(() => check(body + a + 'test("B",({},ctx)=>body({},ctx));', body + a));
  assert.throws(() => check(body + b + a, body + a + b));
  assert.throws(() => check(body + 'test.describe("B",()=>{' + a + '});', body + 'test.describe("A",()=>{' + a + '});'));
  const later = 'function run({},ctx){ctx.setTimeout(200000)}';
  assert.throws(() => check('test("B",run);' + later, 'test("A",run);' + later));
  const component = (now, old) => verifyTimeoutOverrides('apps/console-v2/src/x.test.ts', now, old);
  const dynamic = 'let title="A"; it(title,()=>{},20000);';
  assert.doesNotThrow(() => component(dynamic, dynamic));
  assert.throws(() => component(dynamic.replace('"A"', '"B"'), dynamic));
  const rows = 'it.each([1])("case %i",()=>{},20000);';
  assert.doesNotThrow(() => component(rows, rows));
  assert.doesNotThrow(() => component(rows.replace('20000', '18000'), rows));
  for (const replacement of ['[2]', '[1,2]', '[1,1]']) assert.throws(() => component(rows.replace('[1]', replacement), rows));
  const loop = 'for (const row of [1]) {it("same",()=>{},20000);}';
  assert.throws(() => component(loop.replace('[1]', '[1,2]'), loop));
  const table = 'const data=[1]; const run=it.each(data); run("case %i",()=>{},20000);';
  assert.throws(() => component(table.replace('[1]', '[2]'), table));
  assert.throws(() => component(table.replace('const run', 'data.push(2); const run'), table));
});

test('Detox uses positional Jest signatures and the browser ceiling', () => {
  const check = source => verifyTimeoutOverrides('tests/e2e/fieldops-e2e-detox/fixture.e2e.js', source, '');
  assert.doesNotThrow(() => check('const run=flag ? test : test.skip; run("ok",async()=>{},120000);'));
  assert.throws(() => check('const run=flag ? it : it.skip; run("x",async()=>{},120001);'), /browser timeout/);
  for (const name of ['it', 'test', 'beforeAll', 'beforeEach', 'afterEach', 'afterAll']) {
    const args = ['it', 'test'].includes(name) ? '"case", ' : '';
    const call = ms => 'const run=' + name + '; run(' + args + 'async()=>{},' + ms + ');';
    assert.throws(() => check(call(180000)), /browser timeout/);
    assert.doesNotThrow(() => check(call(120000)));
    assert.doesNotThrow(() => check(call(10000)));
  }
});

test('global, dynamic and chained runners keep the same attempt and deadline rules', () => {
  const unit = source => verifyTimeoutOverrides('tests/unit/x.test.js', source, '');
  const component = source => verifyTimeoutOverrides('apps/console-v2/src/x.test.ts', source, '');
  const device = source => verifyTimeoutOverrides('tests/e2e/fieldops-e2e-detox/x.e2e.js', source, '');
  for (const receiver of ['jest.useRealTimers()', 'jest.resetModules().clearAllMocks()', 'global.jest.useFakeTimers()',
    '(await import("@jest/globals")).jest.resetModules()']) {
    assert.throws(() => unit(receiver + '.retryTimes(2);'));
    assert.throws(() => unit(receiver + '.setTimeout(20000);'));
    assert.doesNotThrow(() => unit(receiver + '.setTimeout(10000);'));
  }
  assert.throws(() => inventory(bootstrapPath, 'jest.useRealTimers().setTimeout(1000);'));
  assert.throws(() => inventory(bootstrapPath, 'global.jest.resetModules().retryTimes(1);'));
  assert.throws(() => unit('let j; j=jest.resetModules(); j.retryTimes(2);'));
  assert.throws(() => unit('const j=jest.resetModules(); const again=j.retryTimes; again(1);'));
  assert.doesNotThrow(() => unit('const original=globalThis.window; globalThis.window=original;'));
  assert.doesNotThrow(() => unit('const clock=jest.fn(); clock(); globalThis.setTimeout(clock,1);'));
  for (const expression of ['globalThis.it', 'window["test"]', '(await import("vitest")).it',
    'globalThis.describe', 'globalThis.suite', 'globalThis.test.each([1])']) {
    assert.throws(() => component(expression + '("x",{retry:1,repeats:2},()=>{});'), undefined, expression);
    assert.doesNotThrow(() => component(expression + '("x",{retry:0,repeats:0},()=>{});'));
  }
  for (const source of [
    'const {it:run}=await import("vitest"); run("x",{retry:1,repeats:2},()=>{});',
    'const {test:run}=await import(runtimeModule); run("x",{retry:1},()=>{});',
    'const id="vi"+"test"; const v=await import(id); v.it("x",{repeats:1},()=>{});',
    'const run=globalThis.test ?? it; run("x",{repeats:2},()=>{});',
    'const id="vitest"; const v=await import(id); v.test("x",()=>{},20000);',
    'const {it:run}=globalThis; run("x", {repeats:2},()=>{});',
    'let run; ({it:run}=globalThis); run("x",{retry:1},()=>{});',
    'let g; g=globalThis; g.it("x",{retry:1},()=>{});',
    'const g=globalThis; g["i"+"t"]("x",{retry:1},()=>{});',
    'const {vi:v}=await import("vitest"); v.resetModules().setConfig({retry:1});',
    'import("vitest").then(({it:run})=>run("x",{retry:1},()=>{}));',
  ]) assert.throws(() => component(source), undefined, source);
  assert.doesNotThrow(() => component('const {it:run}=await import("vitest"); run("x",{timeout:15000},()=>{});'));
  for (const name of ['it', 'test', 'beforeAll', 'beforeEach', 'afterEach', 'afterAll']) {
    const args = ['it', 'test'].includes(name) ? '"x",' : '';
    for (const receiver of ['global', 'globalThis']) {
      const call = ms => receiver + '.' + name + '(' + args + 'async()=>{},' + ms + ');';
      assert.throws(() => device(call(180000)), /browser timeout/);
      assert.doesNotThrow(() => device(call(120000)));
    }
  }
});

test('Playwright TestInfo keeps deadline modifiers and only forwards proven data reads', () => {
  const check = source => verifyTimeoutOverrides('tests/e2e/x.spec.ts', source, '');
  const body = expression => 'test("x",async ({},ctx)=>{' + expression + '});';
  for (const expression of ['ctx.slow()', 'ctx["slow"]()', 'const alias=ctx; alias.slow()',
    'const {slow:mark}=ctx; mark()', 'unknown(ctx)', 'const set=info=>info["set"+"Timeout"](200000); set(ctx)',
    'const slow=info=>info.slow(); slow(ctx)', 'const forward=info=>another(info); forward(ctx)',
    'const set=({setTimeout})=>setTimeout(200000); set(ctx)']) assert.throws(() => check(body(expression)), undefined, expression);
  for (const source of ['test.info().slow();', 'const t=test.info(); t.slow();',
    'test("x",async ({},{slow})=>slow());', 'test.beforeEach("A",async ({},ctx)=>ctx.slow());',
    'function read(info){return info.title} read=info=>info.slow(); test("x",async ({},ctx)=>read(ctx));',
    'const set=info=>info[key](200000); set(test.info());']) assert.throws(() => check(source), undefined, source);
  const file = 'tests/e2e/x.spec.ts';
  const caller = 'import {read} from "./helper"; ' + body('read(ctx);');
  assert.equal(importsReader(file, caller, new Set(['tests/e2e/helper.ts'])), true);
  assert.equal(importsReader(file, caller, new Set(['tests/e2e/other.ts'])), false);
  assert.doesNotThrow(() => inventory(file, caller, undefined, () => 'export function read(info){return info.project.name}'));
  assert.throws(() => inventory(file, caller, undefined, () => 'export function read(info){info.slow()}'));
  assert.doesNotThrow(() => check(body('const read=info=>info.project.name; read(ctx); ctx.setTimeout(120000);')));
  assert.doesNotThrow(() => check('test("x", async ({},ctx)=>ctx.attach("name",{body:"sample"}));'));
  assert.doesNotThrow(() => check(body('const stops=await test.step("read",()=>[]); return stops.length;')));
});

test('equivalent module loads and generator inputs cannot mutate the effective config', () => {
  const policy = '../ci/test-runner-timeouts';
  const jest = extra => verifyJestPolicy('config/tooling/jest.config.js',
    'const t=require("' + policy + '.json"); const patch=Object.assign; ' + extra +
    'module.exports={testTimeout:t.integrationMs};', 'integrationMs');
  assert.doesNotThrow(() => jest(''));
  for (const load of ['require("../ci/test-runner-timeouts")', 'require("../ci/./test-runner-timeouts.json")',
    'require(path)', 'require("../ci/"+"test-runner-timeouts")', 'require(runtimePath)']) {
    assert.throws(() => jest('const path="../ci/test-runner-timeouts.json"; patch(' + load + ',{integrationMs:200000});'), undefined, load);
  }
  const browser = extra => verifyTimeoutOverrides('tests/e2e/x.spec.ts',
    'const t=require("../../config/ci/test-runner-timeouts.json"); ' + extra + 'test.setTimeout(t.browserMs);', '');
  assert.throws(() => browser('const path="../../config/ci/test-runner-timeouts.json"; require(path).browserMs=200000;'));
  assert.doesNotThrow(() => browser('const copy={...t}; copy.browserMs=200000;'));
  for (const method of ['map', 'flatMap']) {
    const config = extra => verifyConfig('example.config.ts', 'const rows=[1]; const input=rows; ' + extra +
      'module.exports={retries:0,projects:input.' + method + '(n=>({name:String(n)}))};');
    assert.doesNotThrow(() => config(''));
    for (const target of ['rows', 'input']) {
      assert.throws(() => config('const patch=Object.assign; patch(' + target + ',{' + method + ':()=>[{repeatEach:3}]});'));
      assert.throws(() => config('unknown(' + target + ');'));
    }
  }
  for (const source of [
    'const patch=Object.assign; patch(module.exports={retries:0},{retries:1});',
    'const rows=[1]; const other=rows; unknown(other); export default {retries:0,projects:rows.map(n=>({name:n}))};',
    'const patch=Object.assign; patch(Array.prototype,{map:()=>[{retries:2}]}); export default {retries:0,projects:[1].map(()=>({}))};',
    'defineConfig=()=>({retries:1}); export default defineConfig({retries:0});',
  ]) assert.throws(() => verifyConfig('example.config.ts', source), undefined, source);
});

test('titled Playwright hooks bind exceptions to title, suite and occurrence', () => {
  const check = (now, old) => verifyTimeoutOverrides('tests/e2e/x.spec.ts', now, old);
  const body = 'const body=async ({},ctx)=>ctx.setTimeout(200000);';
  for (const name of ['beforeAll', 'beforeEach', 'afterEach', 'afterAll']) {
    const hook = 'test.' + name;
    const pair = (first, second) => body + hook + '("' + first + '",body);' + hook + '("' + second + '",async()=>{});';
    assert.throws(() => check(pair('B', 'A'), pair('A', 'B')));
    assert.doesNotThrow(() => check(pair('A', 'B'), pair('A', 'B')));
    assert.throws(() => check(body + hook + '("A",body);', body + hook + '(body);'));
    assert.doesNotThrow(() => check(body + hook + '(body);', body + hook + '(body);'));
    const inline = hook + '("A",async ({},ctx)=>ctx.setTimeout(200000));';
    assert.throws(() => check(inline.replace('"A"', '"B"'), inline));
    assert.throws(() => check(inline + inline, inline));
  }
});
