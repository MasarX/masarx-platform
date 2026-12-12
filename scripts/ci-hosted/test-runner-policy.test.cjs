'use strict';

const assert = require('node:assert/strict');
const { existsSync, readFileSync } = require('node:fs');
const { test } = require('node:test');
const { posix: paths } = require('node:path');
const ts = require('typescript');
const { git, targetBase } = require('./target-policy.cjs');
const {
  inventory, runnerGraph, analysis, checkAttempt, bootstrap: bootstrapPath, readerPath, testKind, runtimeKind, sourceFile, workspaceManifest,
} = require('./test-timeout-overrides.cjs');
const timeouts = require('../../config/ci/test-runner-timeouts.json');

const tracked = git(['ls-files', '-z']).split('\0').filter(Boolean);
const browserConfigs = tracked.filter(file => /\.config\.[cm]?[jt]s$/.test(file))
  .map(file => ({ file, source: readFileSync(file, 'utf8') }))
  .filter(({ source, file }) => /(?:^|\/)playwright[.]/.test(file) || runtimeKind(file, source) === 'browser');

// Inspect the exported runner options, not unrelated literals in the same file.
// Follow local factories, conditional configs and generated project arrays without
// executing application code or reading environment-specific settings.
function verifyConfig(file, source, vitest = false, inherited = false, jestKey) {
  const { parsed, fail, resolve, declaration, bound, policyKey, moduleName } = analysis(file, source, true);
  // CommonJS caches by resolved file. Every reference to an inherited
  // object must reach the inspected export, even through a second loader.
  const ui = 'config/tooling/jest.config.ui.js';
  const workers = 'config/tooling/jest.shared.js';
  const journeys = 'scripts/ci-hosted/signed-in-journeys.cjs';
  const hosted = 'scripts/ci-hosted/playwright.console-hosted.cjs';
  const browser = 'playwright.config.ts';
  const inheritedFiles = new Map([[ui], [workers, 'JEST_SCRIPT_WORKERS'], [journeys, 'projects'], [hosted], [browser]]);
  const loads = new Map();
  const protectedBindings = new Set();
  const reads = new Set();
  const generatorInputs = new Set();

  function inheritedLoad(node, expected) {
    if (!node || loads.get(node) !== expected) return false;
    if (ts.isCallExpression(node) && node.expression.getText() !== 'require') return false;
    reads.add(node);
    return true;
  }

  function readsTimeout(value) {
    const read = value.parent;
    if (!jestKey) return false;
    if (ts.isVariableDeclaration(read) && read.initializer === value && ts.isObjectBindingPattern(read.name)) {
      return read.name.elements.every(item => !item.dotDotDotToken && !item.initializer && ts.isIdentifier(item.name) &&
        (item.propertyName || item.name).text === 'testTimeout');
    }
    if (read.expression !== value || ts.isAssignmentTarget(read) || ts.isDeleteExpression(read.parent)) return false;
    return (ts.isPropertyAccessExpression(read) && read.name.text === 'testTimeout') ||
      (ts.isElementAccessExpression(read) && moduleName(read.argumentExpression) === 'testTimeout');
  }

  function indexLoad(node, specifier) {
    const name = moduleName(specifier);
    if (!name || paths.isAbsolute(name) || name.startsWith('file:') || /[\\?#%]/.test(name) ||
        ['module', 'node:module'].includes(name)) {
      fail(node, 'use a static runner config import');
    }
    if (!name.startsWith('.')) return;
    const path = paths.join(paths.dirname(file), name);
    const target = [path, path + '.js', path + '.ts'].find(candidate => inheritedFiles.has(candidate));
    if (!target) return;
    // Other named exports (e.g. spec globs) don't expose the project list.
    const key = inheritedFiles.get(target);
    let expr = node;
    while (ts.isOuterExpression(expr.parent)) expr = expr.parent;
    const def = expr.parent;
    if (target === ui && readsTimeout(expr)) return;
    if (key && ts.isVariableDeclaration(def) && ts.isObjectBindingPattern(def.name)) {
      if (!(def.parent.flags & ts.NodeFlags.Const) || def.name.elements.some(item =>
          item.dotDotDotToken || item.initializer || !ts.isIdentifier(item.name))) fail(node, 'unproven inherited binding');
      const bindings = def.name.elements.filter(item => (item.propertyName || item.name).text === key);
      if (!bindings.length) return;
      for (const binding of bindings) protectedBindings.add(binding);
    }
    if (ts.isVariableDeclaration(def) && ts.isIdentifier(def.name) && (def.parent.flags & ts.NodeFlags.Const)) {
      // A config can read only hosted.use and hosted.webServer. Check every
      // use of the binding even when the object itself isn't spread.
      protectedBindings.add(def);
      reads.add(node);
    }
    loads.set(node, target);
  }
  // Each reference to a reachable option object, factory or project list must
  // be part of the inspected export. This also catches indirect mutator calls.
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
        if (!readsTimeout(node) && !dataRead && !names && !['webServer', 'moduleNameMapper', 'transform', 'use'].includes(member)) {
          fail(node, 'runner options escape the verified export');
        }
      }
    }
    ts.forEachChild(node, checkReferences);
  }
  const roots = [];
  function scan(node) {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) indexLoad(node, node.moduleSpecifier);
    if (ts.isImportEqualsDeclaration(node)) fail(node, 'use a static runner config import');
    if (ts.isCallExpression(node) && (node.expression.getText() === 'require' ||
        node.expression.kind === ts.SyntaxKind.ImportKeyword)) {
      if (ts.isIdentifier(node.expression) && declaration(node.expression)) fail(node, 'shadowed runner config loader');
      indexLoad(node, node.arguments[0]);
    }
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
    // Vitest merges defaults from every inherited and explicit tag before
    // applying case options. Bound every possible definition independently.
    if (mode === 'tags') {
      if (!ts.isArrayLiteralExpression(node)) fail(node, 'unproven Vitest tags');
      for (const tag of node.elements) {
        if (ts.isSpreadElement(tag)) next(tag.expression);
        else next(tag, 'tag');
      }
      return;
    }
    if (mode === 'tag' && !ts.isObjectLiteralExpression(node)) fail(node, 'unproven Vitest tag');
    if (mode === 'spread' && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      next(node.right);
      return;
    }
    if (mode === 'spread' && jestKey && ts.isIdentifier(node)) {
      const def = declaration(node);
      if (def && ts.isBindingElement(def) && (def.propertyName || def.name).text === inheritedFiles.get(workers) &&
          inheritedLoad(def.parent.parent.initializer, workers)) {
        allowRead(node, def);
        return verifyConfig(workers, readFileSync(workers, 'utf8'), false, true, jestKey);
      }
    }
    if (mode === 'project' && ts.isIdentifier(node)) {
      const def = declaration(node);
      if (!inherited && def && ts.isBindingElement(def) && (def.propertyName || def.name).text === inheritedFiles.get(journeys) &&
          inheritedLoad(def.parent.parent.initializer, journeys)) {
        allowRead(node, def);
        return verifyConfig(journeys, readFileSync(journeys, 'utf8'), false, true);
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
          inheritedLoad(node, ui)) {
        verifyJestPolicy(ui, readFileSync(ui, 'utf8'), jestKey);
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
      if (mode === 'spread' && !inherited && inheritedLoad(node, hosted)) {
        return verifyConfig(hosted, readFileSync(hosted, 'utf8'), false, true);
      }
    }
    if (mode === 'spread' && ts.isIdentifier(node)) {
      const def = declaration(node);
      if (def && ts.isImportClause(def) && !def.namedBindings && inheritedLoad(def.parent, browser) &&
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
      if (!def || !ts.isImportClause(def) || !inheritedLoad(def.parent, browser)) {
        fail(base, 'unproven runner project source');
      }
      allowRead(base, def);
      return;
    }
    if (!ts.isObjectLiteralExpression(node)) fail(node, 'unproven runner options');
    const keys = new Set();
    for (const prop of node.properties) {
      if (ts.isSpreadAssignment(prop)) {
        if (mode === 'tag') {
          next(prop.expression);
          continue;
        }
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
      if (mode === 'vitest' && name === 'tags') next(value, 'tags');
      if (mode === 'tag' && name === 'timeout') {
        const ms = bound(value);
        if (!(ms > 0 && ms <= timeouts.componentMs)) fail(value, 'unproven or over-cap Vitest tag timeout');
      }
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
  for (const node of loads.keys()) {
    if (!reads.has(node)) fail(node, 'unverified load of an inherited runner config');
  }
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

function verifyTimeoutOverrides(file, source, previousSource, previousReader, read, kind, current, prior) {
  const identify = (row, scope) => ({ ...row, scope });
  // Scope includes the suite, case title and occurrence among siblings of
  // the same name. Consume each prior occurrence once, independent of lines.
  const before = inventory(file, previousSource, identify, previousReader, kind, prior);
  for (const row of inventory(file, source, identify, read, kind, current)) {
    const index = before.findIndex(old => old.kind === row.kind && old.scope === row.scope && (row.configured_s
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

function verifyChanges(files, changed, read, previous) {
  if (![...changed].some(file => sourceFile(file) || workspaceManifest(file))) return;
  const listed = new Set(files);
  const current = runnerGraph(listed, read);
  const originals = new Map();
  function before(file) {
    if (!changed.has(file)) return read(file);
    if (!originals.has(file)) originals.set(file, previous(file));
    return originals.get(file);
  }
  const prior = runnerGraph(new Set([...listed, ...changed]), before, current, changed, false);
  // A helper may gain a stricter consumer without changing a single byte.
  // Conversely, changing a fixture export can turn an ordinary method call
  // in an unchanged consumer into a registration.
  // A new importer can also make an otherwise private fixture array mutable.
  const edited = new Set(changed);
  for (const file of current.inputs.keys()) {
    if (current.redirected(file, prior) || current.changedImporters(file, prior)) edited.add(file);
  }
  const affected = current.callers(edited);
  for (const file of prior.callers(edited)) affected.add(file);
  for (const file of current.inputs.keys()) {
    if (file === bootstrapPath) {
      if (changed.has(file)) inventory(file, read(file));
      continue;
    }
    for (const project of current.projects.get(file) || current.kinds(file)) {
      const added = current.projects.get(file)?.has(project) && !prior.projects.get(file)?.has(project);
      if (!added && !affected.has(file)) continue;
      const original = !added && (prior.projects.get(file) || prior.kinds(file)).has(project) ? before(file) : '';
      verifyTimeoutOverrides(file, read(file), original, before, read, project, current, prior);
    }
  }
}

test('changed test files cannot add or enlarge timeouts above the runner caps', () => {
  const base = policyBase();
  const changed = new Set(git(['diff', '--name-only', '--no-renames', '-z', base]).split('\0'));
  verifyChanges(tracked.filter(existsSync), changed, file => readFileSync(file, 'utf8'), file => targetSource(file, base));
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

test('Playwright imports expose the same test runner and TestInfo', () => {
  for (const load of [
    'import run from "@playwright/test";',
    'import {default as run} from "playwright/test";',
    'import * as pw from "@playwright/test"; const run=pw.default;',
    'import pw = require("@playwright/test"); const run=pw.default;',
    'const {...pw}=await import("@playwright/test"); const run=pw.default;',
    'const {default:run}=await import("@playwright/test");',
    'const id="@playwright"; const run=(await import(`${id}/test`)).default;',
    'const pkg="@playwright/"+ "test"; const run=(await import(pkg)).default;',
    'const pw=require("@playwright/test"); const run=pw["test"];',
    'const run=require("@playwright/test");',
    'import {test as base,mergeTests as merge} from "@playwright/test"; const run=merge(base.extend({}));',
  ]) {
    const check = body => verifyTimeoutOverrides('tests/e2e/x.spec.ts', load + body, '');
    assert.doesNotThrow(() => check('run.describe.configure({timeout:120000,retries:0}); run("x",async ({},ctx)=>ctx.setTimeout(120000));'));
    assert.throws(() => check('run.describe.configure({timeout:200000});'), /browser timeout/, load);
    assert.throws(() => check('run.describe.configure({retries:1});'), /numeric literal/, load);
    assert.throws(() => check('run("x",async ({},ctx)=>ctx.slow());'), /browser timeout/, load);
  }
  assert.throws(() => verifyTimeoutOverrides('other/x.spec.ts',
    'import run from "playwright/test"; run.describe.configure({timeout:120001});', ''));
  assert.throws(() => verifyTimeoutOverrides('tests/e2e/x.spec.ts',
    'const {default:{describe:group}}=await import("@playwright/test"); group.configure({timeout:200000});', ''));
  assert.doesNotThrow(() => inventory('tests/e2e/x.spec.ts', 'import load from "./data"; const result=load();'));
});

test('Playwright fixture deadlines and callbacks belong to their fixture registration', () => {
  const load = 'import {test as base} from "@playwright/test";';
  const check = (source, old = '') => verifyTimeoutOverrides('tests/e2e/x.spec.ts', load + source, load + old);
  const make = value => 'const run=base.extend<{x:string}>({x:' + value + '}); run("x",async ({x})=>{});';
  const body = 'async ({},use,ctx)=>{ctx.setTimeout(120000);await use("x")}';
  assert.doesNotThrow(() => check(make(body)));
  assert.throws(() => check(make(body.replace('setTimeout(120000)', 'slow()'))), /browser timeout/);
  for (const method of ['use', 'extend']) {
    const call = bag => 'base.' + method + '(' + bag + ');';
    const tuple = ms => call('{x:[' + body + ',{scope:"test",auto:true,box:true,timeout:' + ms + '}]}');
    assert.doesNotThrow(() => check(tuple(120000)));
    for (const value of [0, 120001, 200000, 'runtime']) assert.throws(() => check(tuple(value)), /browser timeout/);
    assert.doesNotThrow(() => check(call('{permissions:["one","two"],x:["value",{scope:"worker",timeout:5000}]}')));
    assert.throws(() => check(call('{x:["value",{scope:"worker",timeout:200000}]}')));
    assert.throws(() => check(call('{async x({},use,ctx){ctx.slow()}}')));
    assert.throws(() => check(call('{x:function({},use){arguments[2].slow()}}')));
    assert.throws(() => check(call('{x:async ({},use,{...ctx})=>ctx.slow()}')));
    assert.throws(() => check(call('{x:async ({},use,{slow:mark})=>mark()}')));
    assert.throws(() => check(call('{x:async ({},use,ctx)=>unknown(ctx)}')));
    const aliases = 'function fixture({},use,ctx){ctx.setTimeout(120000)} const cb=fixture; ' +
      'const opts={timeout:120000}; const pair=[cb,opts]; const fixtures={x:pair};';
    assert.doesNotThrow(() => check(aliases + call('fixtures')));
    for (const target of ['opts', 'pair', 'fixtures']) assert.throws(() => check(aliases + 'mutate(' + target + ');' + call('fixtures')));
    assert.throws(() => check(aliases.replace('setTimeout(120000)', 'slow()') + call('fixtures')));
    assert.throws(() => check(aliases.replace('timeout:120000', 'timeout:200000') + call('fixtures')));
    assert.throws(() => check(call('{x:[1,{...opts}]}')));
    assert.throws(() => check(call('{x:[1,{timeout:120000,retries:1}]}')));
    assert.throws(() => check(call('{x:[1,{timeout:120000,repeatEach:2}]}')));
    assert.throws(() => check(call('{x:[1,{["timeout"]:200000}]}')));
    assert.throws(() => check(call('{...fixtures}')));
    const old = tuple(200000);
    assert.doesNotThrow(() => check(tuple(180000), old));
    assert.throws(() => check(old.replace('x:', 'y:'), old));
    assert.throws(() => check(old + old, old));
  }
});

test('Vitest wrapper and completion hooks use positional hook deadlines', () => {
  const check = (now, old = '') => verifyTimeoutOverrides('apps/console-v2/src/x.test.ts', now, old);
  for (const name of ['aroundEach', 'aroundAll', 'onTestFinished', 'onTestFailed']) {
    const around = name.startsWith('around');
    const body = around ? 'async run=>await run()' : '()=>{}';
    const register = (prefix, method, timeout) => prefix + method + '(' + body + timeout + ');';
    const examples = [
      timeout => register('import {' + name + ' as hook} from "vitest";', 'hook', timeout),
      timeout => register('const v=await import("vitest");', 'v.' + name, timeout),
      timeout => register('const {...v}=await import("@vitest/runner");', 'v.' + name, timeout),
      timeout => register('const {' + name + ':hook}=require("vitest");', 'hook', timeout),
      ...(around ? [timeout => register('const run=test.extend({});', 'run.' + name, timeout)] : [
        timeout => 'it("A",ctx=>{' + register('const alias=ctx;', 'alias.' + name, timeout) + '});',
        timeout => 'it("A",({...ctx})=>{' + register('', 'ctx.' + name, timeout) + '});',
        timeout => 'it("A",ctx=>{' + register('', 'ctx.task.context.' + name, timeout) + '});',
        timeout => 'it("A",({' + name + ':hook})=>{' + register('', 'hook', timeout) + '});',
        timeout => 'it.for([1])("A",(row,ctx)=>{' + register('const hook=ctx.' + name + ';', 'hook', timeout) + '});',
        timeout => 'aroundEach((run,ctx)=>{' + register('', 'ctx.' + name, timeout) + 'return run()});',
      ]),
    ];
    for (const example of examples) {
      assert.doesNotThrow(() => check(example('')));
      assert.doesNotThrow(() => check(example(',15000')));
      for (const timeout of [90000, 15001, 0, 'limit']) {
        const source = example(',' + timeout);
        assert.throws(() => check(source), /component timeout/, source);
      }
      assert.doesNotThrow(() => check(example(',18000'), example(',20000')));
    }
    if (!around) {
      const source = 'it("A",ctx=>ctx.' + name + '(()=>{},20000));';
      const direct = 'import {' + name + '} from "vitest"; it("A",()=>{' + name + '(()=>{},90000)});';
      assert.throws(() => check(direct), /component timeout/);
      assert.doesNotThrow(() => check(direct.replace('90000', '15000')));
      assert.throws(() => check(source + source, source));
      assert.throws(() => check(source.replace('"A"', '"B"'), source));
      assert.throws(() => check('it("A",ctx=>ctx[key](()=>{},90000));'));
    }
  }
});

test('the verified inherited config is protected across module cache aliases', () => {
  const file = 'config/tooling/jest.config.ui.fieldops.js';
  const source = readFileSync(file, 'utf8');
  const check = (patch, text = source) => verifyJestPolicy(file,
    text.replace('module.exports', patch + '\nmodule.exports'), 'componentMs');
  for (const path of ['"./jest.config.ui.js"', '"./jest.config.ui"', '"././jest.config.ui.js"',
    '"../tooling/jest.config.ui.js"', '"./jest."+"config.ui"', 'path', 'runtime']) {
    const load = 'const path="./jest.config.ui.js"; const patch=Object.assign; ';
    assert.throws(() => check(load + 'patch(require(' + path + '),{testTimeout:200000});'), undefined, path);
  }
  assert.doesNotThrow(() => check('', source.replace('./jest.config.ui.js', '../tooling/./jest.config.ui')));
  for (const extra of [
    'const alias=require("./jest.config.ui"); const write=Reflect.set; write(alias,"testTimeout",200000);',
    'const load=require; mutate(load("./jest.config.ui"));',
    'const {createRequire}=require("node:module"); mutate(createRequire(__filename)("./jest.config.ui"));',
    'const {JEST_SCRIPT_WORKERS:second}=require("./jest.shared"); mutate(second);',
    'mutate(require.cache[require.resolve("./jest.config.ui")].exports);',
    'const id="ui"; mutate(require(`./jest.config.${id}.js`));',
    'import("./jest.config.ui.js").then(mod=>mutate(mod.default));',
    'mutate(require("./jest.shared").JEST_SCRIPT_WORKERS);',
    'mutate(require("../ci/test-runner-timeouts.json"));',
  ]) assert.throws(() => check(extra), undefined, extra);
  for (const [file, target] of [
    ['config/tooling/jest.config.unit.js', './jest.shared.js'],
    ['scripts/ci-hosted/dev-journeys.config.cjs', '././signed-in-journeys.cjs'],
    ['scripts/ci-hosted/playwright.console-live.config.cjs', './playwright.console-hosted.cjs'],
    ['playwright.dev-report.config.ts', './playwright.config.ts'],
  ]) {
    const text = readFileSync(file, 'utf8');
    const verify = extra => verifyConfig(file, extra + text, false, false, file.includes('jest') ? 'unitMs' : undefined);
    assert.doesNotThrow(() => verify(''));
    assert.throws(() => verify('const second=require("' + target + '"); mutate(second);'), undefined, target);
  }
});

test('Vitest tag defaults cannot enlarge deadlines or introduce extra attempts', () => {
  const file = 'apps/console-v2/vitest.config.ts';
  const config = readFileSync(file, 'utf8');
  const check = (tags, prefix = '') => verifyVitestPolicy(file,
    prefix + config.replace('retry: 0,', 'retry: 0, tags:' + tags + ','));
  const build = options => '[{name:"fast"}, {name:"group", ' + options + '}]';
  assert.doesNotThrow(() => check(build('timeout:15000,retry:0,repeats:0')));
  for (const value of ['timeout:15001', 'timeout:0', 'timeout:limit', 'retry:1', 'repeats:2',
    'timeout:90000,retry:1,repeats:2', 'retry:attempts', 'repeats:count']) {
    assert.throws(() => check(build(value)), undefined, value);
    assert.throws(() => check('alias', 'const entry={name:"slow",' + value + '}; const list=[entry]; const alias=list;'));
  }
  const definition = 'const slow={name:"slow",timeout:15000,retry:0,repeats:0};';
  const prefix = definition + 'const list=[slow]; const alias=list;';
  assert.doesNotThrow(() => check('alias', prefix));
  assert.doesNotThrow(() => check('[...alias,{name:"fast",timeout:1}]', prefix));
  assert.doesNotThrow(() => check('[{...slow,name:"copy"}]', definition));
  assert.throws(() => check('[{...slow,name:"copy"}]', definition.replace('timeout:15000', 'timeout:15001')));
  assert.throws(() => check('flag ? alias : [{name:"extra",retry:1}]', prefix));
  for (const input of ['list', 'slow', 'alias']) assert.throws(() => check('alias', prefix + 'mutate(' + input + ');'));
  for (const tags of ['runtime', '[...runtime]', '[getTag()]', '[{...unknown}]', '[{get timeout(){return 90000}}]',
    '[{name:"tag",__proto__:{retry:1}}]', '[{name:"slow",["timeout"]:90000}]']) assert.throws(() => check(tags));
  const inherited = 'describe("suite",{tags:["slow"]},()=>it("demo",()=>{}));';
  assert.doesNotThrow(() => verifyTimeoutOverrides('apps/console-v2/src/example.test.ts', inherited, ''));
});

test('shared registrations, fixtures and setup modules keep the same caps as cases', () => {
  const performance = 'tests/e2e/utils/page-load-performance.ts';
  const source = readFileSync(performance, 'utf8');
  const setup = 'apps/console-v2/src/test/setup.ts';
  const initial = readFileSync(setup, 'utf8');
  const fixture = 'tests/e2e/fixtures.ts';
  const build = ms => 'import {test as base} from "@playwright/test"; export const test=base.extend({x:[1,{timeout:' + ms + '}]});';
  const shared = ms => source.replace('test.setTimeout(120_000)', 'test.setTimeout(' + ms + ')');
  const hook = ms => initial + '\nimport {aroundEach} from "vitest"; aroundEach(async go=>go(),' + ms + ');';
  for (const [file, make, prior, cap] of [
    [performance, shared, source, 120000], [fixture, build, build(120000), 120000],
    [setup, hook, initial, 15000], ['apps/console-v2/src/test/catalogs.global-setup.ts', hook, '', 15000],
    ['tests/ui/setup.ts', ms => 'beforeAll(()=>{},' + ms + ');', '', 15000],
    ['config/tooling/jest.runtime-env-isolation.js', ms => 'jest.setTimeout(' + ms + ');', '', 10000],
    ['tests/integration/helpers/common.js', ms => 'afterEach(()=>{},' + ms + ');', '', 60000],
  ]) {
    const check = ms => verifyTimeoutOverrides(file, make(ms), prior);
    assert.doesNotThrow(() => check(cap));
    for (const ms of [cap + 1, 200000, 'input']) assert.throws(() => check(ms), /timeout/, file);
  }
  assert.throws(() => verifyTimeoutOverrides(fixture, build(120000).replace('timeout:120000', 'retries:1'), ''));
  assert.throws(() => verifyTimeoutOverrides(setup, initial + '\nvi.setConfig({retry:1});', initial));
});

test('runtime imports and runner paths determine the policy independently of comments and types', () => {
  const run = 'import test from "@playwright/test";';
  for (const file of ['tests/e2e/example.spec.ts', 'other/example.spec.ts', 'other/helper.ts']) {
    for (const prefix of ['// ported from "vitest"\n', 'import type {Mock} from "vitest";',
      'import {type Mock} from "vitest";', 'const text=\'from "vitest"\';', 'type Mock=import("vitest").Mock;']) {
      const check = extra => verifyTimeoutOverrides(file, prefix + run + extra, '');
      assert.equal(testKind(file, prefix + run), 'browser');
      assert.throws(() => check('test("x",async ({},ctx)=>ctx.slow());'), /browser timeout/);
      assert.throws(() => check('test.extend({x:[1,{timeout:120001}]});'), /browser timeout/);
      assert.doesNotThrow(() => check('test.extend({x:[1,{timeout:120000}]});'));
    }
  }
  assert.equal(testKind('other/helper.ts', 'import type {TestInfo} from "@playwright/test";'), null);
  assert.equal(runtimeKind('other.config.ts', '// from "@playwright/test"'), null);
  assert.equal(testKind('other/helper.ts', 'import { type Mock, it } from "vitest";'), 'component');
  assert.equal(testKind('other/helper.ts', 'const pkg="vitest"; const v=await import(pkg);'), 'component');
  assert.equal(testKind('other/helper.ts', 'const v=require("playwright/test");'), 'browser');
  assert.equal(testKind('tests/e2e/demo.spec.ts', 'import {vi} from "vitest";' + run), 'browser');
});

test('Vitest completion methods keep their receiver through task and context aliases', () => {
  const check = source => verifyTimeoutOverrides('apps/console-v2/src/x.test.ts', source, '');
  for (const hook of ['onTestFailed', 'onTestFinished']) {
    const start = 'it("demo",ctx=>{const key="' + hook + '";';
    for (const expr of ['ctx.task.context[key]', 'ctx[key]', 'const task=ctx.task; const ref=task.context; ref[key]',
      'const {task:{context:ref}}=ctx; ref[key]', 'const fn=ctx.task.context[key];fn',
      'const {[key]:fn}=ctx.task.context;fn', 'ctx["task"]["context"][key]']) {
      const call = ms => start + expr + '(()=>{},' + ms + ')});';
      for (const ms of [15001, 90000, 'limit', 0]) assert.throws(() => check(call(ms)), /component timeout/, expr);
      assert.doesNotThrow(() => check(call(15000)), expr);
    }
    assert.throws(() => check(start + 'ctx.task.context[unknown](()=>{},90000)});'));
    assert.throws(() => check(start + 'const alias=ctx.task.context; mutate(alias)});'));
    const local = 'const source={' + hook + ':(f,ms)=>f()}; const copy=source;';
    assert.doesNotThrow(() => check(local + 'copy.' + hook + '(()=>{},90000);'));
    assert.doesNotThrow(() => check(local + 'const {' + hook + ':done}=copy;done(()=>{},90000);'));
    assert.throws(() => check(start + 'const source={' + hook + ':ctx.' + hook + '};source.' + hook + '(()=>{},90000)});'));
  }
});

test('scalar fixture values and read-only Jest timeouts remain ordinary data', () => {
  const check = value => verifyTimeoutOverrides('tests/e2e/x.spec.ts', 'test.use({locale:' + value + '});', '');
  for (const value of ['`port-${process.env.PORT ?? 3000}`', 'process.env.LOCALE || "en-US"', 'process.env.LOCALE ?? "en"',
    'flag ? "ar" : "en"', '"en-" + region']) assert.doesNotThrow(() => check(value), value);
  for (const value of ['input || "en"', 'flag ? [1,{timeout:200000}] : "en"', 'process.env.LOCALE ?? unknown',
    'getValue()', 'flag ? "ar" : async ({},use,info)=>info.slow()']) assert.throws(() => check(value));
  const file = 'config/tooling/jest.config.ui.fieldops.js';
  const config = readFileSync(file, 'utf8');
  const jest = extra => verifyJestPolicy(file, 'const second=require("./jest.config.ui");' + extra + config, 'componentMs');
  assert.doesNotThrow(() => jest('const limit=second.testTimeout;'));
  assert.doesNotThrow(() => jest('const limit=require("./jest.config.ui").testTimeout;'));
  assert.throws(() => jest('require("./jest.config.ui").testTimeout=200000;'));
  assert.doesNotThrow(() => jest('const limit=second["testTimeout"];'));
  for (const extra of ['mutate(second);', 'second.testTimeout=200000;', 'delete second.testTimeout;',
    'const change=Reflect.set;change(second,"testTimeout",200000);', 'second.testTimeout++;']) assert.throws(() => jest(extra));
});

test('changing only a shared module compares the module with its own target source', () => {
  const shared = 'tests/e2e/utils/page-load-performance.ts';
  const fixture = 'tests/e2e/fixtures.ts';
  const setup = 'apps/console-v2/src/test/setup.ts';
  const files = new Map([shared, setup, 'tests/e2e/console.performance-page-load.spec.ts',
    'tests/e2e/portal.performance-page-load.spec.ts'].map(file => [file, readFileSync(file, 'utf8')]));
  files.set('tests/e2e/example.spec.ts', 'import {test} from "./fixtures";test("x",async({data})=>{});');
  files.set(fixture, 'import {test as base} from "@playwright/test";export const test=base.extend({data:[1,{timeout:120000}]});');
  const check = (file, text) => {
    const compared = [];
    verifyChanges(files.keys(), new Set([file]), path => path === file ? text : files.get(path),
      path => { compared.push(path); return files.get(path); });
    assert.ok(compared.includes(file));
  };
  for (const [file, call, cap] of [
    [shared, n => files.get(shared).replace('test.setTimeout(120_000)', 'test.setTimeout(' + n + ')'), 120000],
    [fixture, n => files.get(fixture).replace('120000', String(n)), 120000],
    [setup, n => files.get(setup) + '\naroundEach(async go=>go(),' + n + ');', 15000],
  ]) {
    assert.doesNotThrow(() => check(file, call(cap)));
    assert.throws(() => check(file, call(cap + 1)), /New or enlarged/);
    assert.throws(() => check(file, call('unknown')), /New or enlarged/);
  }
});

test('shared harnesses can select Jest suites and snapshot data without exposing runners', () => {
  const helper = 'tests/integration/helpers/suite.js';
  const make = name => 'function harness(){return {suite:flag?' + name + ':' + name + '.skip}}';
  assert.doesNotThrow(() => inventory(helper, make('describe')));
  for (const name of ['test', 'it', 'beforeEach']) assert.throws(() => inventory(helper, make(name)));
  const snapshot = keys => inventory('tests/unit/helper.ts',
    'const keys=' + keys + '; const saved=keys.map(key=>[key,globalThis[key]]);');
  assert.doesNotThrow(() => snapshot('["window","document"]'));
  for (const names of ['["test"]', '["jest"]', '[unknown]', '["window"];keys.push("it")']) {
    assert.throws(() => snapshot(names));
  }
});

function verifyModuleChange(before, changed) {
  const after = { ...before, ...changed };
  verifyChanges(Object.keys(after), new Set(Object.keys(changed)), file => after[file], file => before[file] || '');
}

test('runtime consumers propagate every runner cap through shared utilities and setup files', () => {
  const helper = 'tests/utils/shared.js';
  const barrel = 'tests/utils/index.ts';
  const unit = 'tests/unit/x.test.js';
  const integration = 'tests/integration/x.test.js';
  const ui = 'tests/ui/x.test.ts';
  const browser = 'tests/e2e/x.spec.ts';
  const imports = 'require("../utils");';
  const common = { [helper]: '', [barrel]: 'export * from "./shared.js";' };
  for (const [caller, cap] of [[unit, 10000], [ui, 15000], [integration, 60000]]) {
    const before = { ...common, [caller]: imports };
    const hook = ms => 'const {beforeEach:prepare}=require("@jest/globals"); prepare(()=>{},' + ms + ');';
    assert.doesNotThrow(() => verifyModuleChange(before, { [helper]: hook(cap) }));
    for (const value of [cap + 1, 'unknown', 0]) {
      assert.throws(() => verifyModuleChange(before, { [helper]: hook(value) }), /timeout/);
      assert.throws(() => verifyModuleChange({ ...common, [helper]: hook(value) }, { [caller]: imports }), /timeout/);
    }
    assert.throws(() => verifyModuleChange(before, { [helper]: 'jest.retryTimes(1);' }));
  }
  const before = { ...common, [browser]: 'import "../utils";', [integration]: imports, [ui]: imports };
  const deadline = ms => 'if(typeof jest!=="undefined")jest.setTimeout(' + ms + ');';
  assert.doesNotThrow(() => verifyModuleChange(before, { [helper]: deadline(15000) }));
  assert.throws(() => verifyModuleChange(before, { [helper]: deadline(15001) }), /component timeout/);
  const limited = { ...before, [helper]: deadline(15000) };
  assert.throws(() => verifyModuleChange(limited, { [unit]: imports }), /unit timeout/);
  assert.doesNotThrow(() => verifyModuleChange(limited, { [unit]: 'import type {X} from "../utils";' }));
  assert.throws(() => verifyModuleChange(limited, { [unit]: 'await import("../utils");' }));
  for (const [config, key, cap] of [['config/tooling/jest.config.unit.js', 'setupFilesAfterEnv', 10000],
    ['config/tooling/jest.config.ui.js', 'setupFiles', 15000], ['config/tooling/jest.config.js', 'globalSetup', 60000]]) {
    const setup = 'module.exports={' + key + ':["<rootDir>/tests/utils/index.ts"]};';
    const before = { ...common, [config]: setup };
    assert.doesNotThrow(() => verifyModuleChange(before, { [helper]: deadline(cap) }));
    assert.throws(() => verifyModuleChange(before, { [helper]: deadline(cap + 1) }), /timeout/);
    assert.throws(() => verifyModuleChange({ ...common, [helper]: deadline(cap + 1) }, { [config]: setup }), /timeout/);
  }
});

test('Vitest suite factories receive a test function, while each and for callbacks receive rows', () => {
  const check = source => verifyTimeoutOverrides('apps/console-v2/src/example.test.ts', source, '');
  for (const suite of ['describe', 'suite', 'describe.only', 'describe.skip', 'test.describe', 'test.suite']) {
    const make = body => suite + '("group",local=>{const run=local;' + body + '});';
    assert.doesNotThrow(() => check(make('run("x",{timeout:15000,retry:0,repeats:0},()=>{});')));
    for (const field of ['timeout:15001', 'timeout:limit', 'retry:1', 'repeats:1']) {
      assert.throws(() => check(make('run("x",{' + field + '},()=>{});')), undefined, suite);
    }
    assert.throws(() => check(make('run("x",ctx=>ctx.task.context["onTestFailed"](()=>{},15001));')));
  }
  const named = 'function group(local){local("case",ctx=>{const key="onTestFailed";ctx[key](()=>{},15001)})}';
  assert.throws(() => check(named + 'describe("group",group);'), /component timeout/);
  assert.throws(() => check('describe("group",test=>test("x",{retry:1},()=>{}));'));
  for (const method of ['each', 'for']) {
    const data = 'describe.' + method + '([1])("group",row=>{consume(row);it("x",()=>{},15000)});';
    assert.doesNotThrow(() => check(data));
    assert.throws(() => check(data.replace('15000', '15001')));
  }
});

test('fixture exports keep runner identity through named, namespace and transitive imports', () => {
  const fixture = 'tests/e2e/fixtures.ts', barrel = 'tests/e2e/reexport.ts', spec = 'tests/e2e/x.spec.ts';
  const definition = 'import {test as base} from "@playwright/test";export const custom=base.extend({x:1});';
  const reexport = 'export {custom as local} from "./fixtures";';
  const before = { [fixture]: definition, [barrel]: reexport };
  for (const load of [
    'import {custom as run} from "./fixtures";',
    'import * as mod from "./fixtures"; const run=mod.custom;',
    'import {local as run} from "./reexport";',
    'import * as mod from "./reexport"; const {local:run}=mod;',
    'const {custom:run}=await import("./fixtures.js");',
    'const run=require("./reexport").local;',
  ]) {
    const check = body => verifyModuleChange(before, { [spec]: load + body });
    assert.doesNotThrow(() => check('run.describe.configure({timeout:120000,retries:0});run("x",async({},ctx)=>ctx.setTimeout(120000));'));
    for (const option of ['timeout:120001', 'timeout:limit', 'retries:1', 'repeatEach:2']) {
      assert.throws(() => check('run.describe.configure({' + option + '});'), undefined, load);
    }
    assert.throws(() => check('run("x",async({},ctx)=>ctx.slow());'), /browser timeout/);
  }
  const caller = 'import {local as run} from "./reexport";run.describe.configure({timeout:120001});';
  const ordinary = 'export const custom={describe:{configure(options){return options}}};';
  assert.doesNotThrow(() => verifyModuleChange({ ...before, [fixture]: ordinary }, { [spec]: caller }));
  assert.throws(() => verifyModuleChange({ ...before, [fixture]: ordinary, [spec]: caller }, { [fixture]: definition }), /browser timeout/);
  const alt = 'import {test as base} from "@playwright/test";const api=base.extend({});export {api as custom};';
  assert.throws(() => verifyModuleChange({}, { ...before, [fixture]: alt, [spec]: caller }), /browser timeout/);
});

test('the Vitest current test accessor returns the same task and completion hooks', () => {
  const check = source => verifyTimeoutOverrides('apps/console-v2/src/demo.test.ts', source, '');
  for (const load of ['import {getCurrentTest as current} from "@vitest/runner";',
    'import * as runner from "@vitest/runner"; const current=runner.getCurrentTest;',
    'const {getCurrentTest:current}=await import("@vitest/runner");']) {
    for (const name of ['onTestFailed', 'onTestFinished']) {
      const call = ms => load + 'it("case",()=>{const key="' + name + '";const task=current();if(task) task.context[key](()=>{},' + ms + ')});';
      assert.doesNotThrow(() => check(call(15000)));
      for (const n of [15001, 'unknown', 0]) assert.throws(() => check(call(n)), /component timeout/);
      assert.throws(() => check(load + 'it("x",()=>current()?.context[unknown](()=>{},90000));'));
    }
  }
  assert.doesNotThrow(() => check('const getCurrentTest=()=>({context:{log(){}}});getCurrentTest().context["log"]();'));
});

test('typeof and scalar destructuring are reads, while object escapes and writes remain forbidden', () => {
  const unit = source => verifyTimeoutOverrides('tests/unit/a.test.js', source, '');
  assert.doesNotThrow(() => unit('if(typeof jest!=="undefined")jest.setTimeout(10000);'));
  assert.throws(() => unit('if(typeof jest!=="undefined")jest.setTimeout(10001);'), /unit timeout/);
  assert.throws(() => unit('if(typeof jest!=="undefined")jest.retryTimes(1);'));
  const file = 'config/tooling/jest.config.ui.fieldops.js';
  const config = readFileSync(file, 'utf8');
  const check = patch => verifyJestPolicy(file, 'const second=require("./jest.config.ui");' + patch + config, 'componentMs');
  for (const read of ['const {testTimeout}=second;', 'const {testTimeout:limit}=second;',
    'const {testTimeout:limit}=require("./jest.config.ui.js");']) assert.doesNotThrow(() => check(read));
  for (const patch of ['const {testTimeout,...rest}=second;', 'const {testTimeout}=second;mutate(second);',
    'const {testTimeout}=second;second.testTimeout=200000;']) assert.throws(() => check(patch));
});

test('shared Jest utilities apply the actual transitive unit ceiling as well as integration', () => {
  const helper = 'tests/utils/policies.js';
  const middle = 'tests/integration/helpers/geocodingWebhookIntake.js';
  const unit = 'tests/unit/integration/geocoding-webhook-intake-helper.test.js';
  const integration = 'tests/integration/ack/ack-mapping.test.js';
  const snapshot = files => Object.fromEntries(files.map(file => [file, readFileSync(file, 'utf8')]));
  const before = snapshot([helper, middle, integration]);
  const patch = ms => before[helper] + '\nif(typeof jest!=="undefined") jest.setTimeout(' + ms + ');';
  assert.doesNotThrow(() => verifyModuleChange(before, { [helper]: patch(60000) }));
  assert.throws(() => verifyModuleChange(before, { [helper]: patch(60001) }), /integration timeout/);
  const shared = { ...before, ...snapshot([unit]) };
  for (const ms of [10001, 60000]) {
    assert.throws(() => verifyModuleChange(shared, { [helper]: patch(ms) }), /unit timeout/);
    assert.throws(() => verifyModuleChange({ ...before, [helper]: patch(ms) }, snapshot([unit])), /unit timeout/);
  }
  assert.doesNotThrow(() => verifyModuleChange(shared, { [helper]: patch(10000) }));
  const mixed = 'tests/landing-e2e/conformance-report.ts';
  const consumers = snapshot([mixed, 'tests/unit/landing-conformance-report.test.ts',
    'tests/ui/conformance-wcag22.test.tsx', 'tests/landing-e2e/landing-conformance-wcag22.spec.ts']);
  const check = ms => verifyModuleChange(consumers, { [mixed]: consumers[mixed] + '\nif(typeof jest!=="undefined")jest.setTimeout(' + ms + ');' });
  assert.doesNotThrow(() => check(10000));
  assert.throws(() => check(10001), /unit timeout/);
  assert.throws(() => check(15001), /timeout/);
});

test('test contexts follow setup, re-exports and all applicable projects without treating timers as runners', () => {
  const util = 'tests/shared/register.ts';
  const file = 'tests/custom/sample.test.ts';
  const project = 'module.exports={testMatch:["**/tests/custom/**/*.test.ts"]};';
  const before = {
    'config/tooling/jest.config.ui.js': project,
    [file]: 'import "../shared/register";',
    [util]: 'beforeAll(()=>{},15000);',
  };
  assert.doesNotThrow(() => verifyModuleChange(before, { [util]: before[util] }));
  assert.throws(() => verifyModuleChange(before, { 'config/tooling/jest.config.unit.js': project }), /unit timeout/);
  const setup = 'export default {test:{setupFiles:["./shared/setup.ts"]}};';
  const app = { 'apps/console-v2/vitest.config.ts': setup, 'apps/console-v2/shared/setup.ts': 'import "../../../tests/shared/register";' };
  assert.throws(() => verifyModuleChange(app, { [util]: 'aroundEach(async go=>go(),15001);' }), /component timeout/);
  const browser = { 'tests/e2e/x.spec.ts': 'import "../shared/register";' };
  const timer = 'const {setTimeout:delay}=require("node:timers/promises");delay(value);';
  assert.doesNotThrow(() => verifyModuleChange(browser, { [util]: timer }));
  assert.throws(() => verifyModuleChange(browser, { [util]: timer + 'test.setTimeout(120001);' }));
  assert.throws(() => verifyModuleChange({}, { [util]: 'const {beforeAll:prepare}=require("@jest/globals");prepare(()=>{},runtime);' }));
});

test('a mixed module uses each runner signature and limit for its own registrations', () => {
  const helper = 'tests/utils/mixed.ts';
  const owners = { 'tests/unit/x.test.ts': 'import "../utils/mixed";', 'tests/e2e/x.spec.ts': 'import "../utils/mixed";' };
  const check = source => verifyModuleChange(owners, { [helper]: source });
  const browser = 'import {test as base} from "@playwright/test";base.describe.configure({timeout:120000});';
  for (const jest of [
    'if(typeof jest!=="undefined")beforeAll(()=>{},10000);',
    'if(typeof jest!=="undefined")it("x",()=>{},10000);',
    'const {beforeEach:prepare}=require("@jest/globals");prepare(()=>{},10000);',
  ]) {
    assert.doesNotThrow(() => check(browser + jest));
    for (const value of ['10001', 'limit']) assert.throws(() => check(browser + jest.replace('10000', value)), /unit timeout/);
    for (const value of ['120001', 'limit']) assert.throws(() => check(browser.replace('120000', value) + jest), /browser timeout/);
  }
});

test('fixture namespaces keep their defining path through nested barrels and cannot escape through assignment', () => {
  const before = {
    'tests/e2e/lib/fixtures.ts': 'import {test as base} from "@playwright/test";export const custom=base.extend({x:1});',
    'tests/e2e/lib/index.ts': 'export * as fixtures from "./fixtures";',
  };
  const check = code => verifyModuleChange(before, { 'tests/e2e/x.spec.ts': code });
  for (const prefix of ['import {fixtures} from "./lib";const run=fixtures.custom;',
    'import * as root from "./lib";const run=root.fixtures.custom;']) {
    assert.doesNotThrow(() => check(prefix + 'run.describe.configure({timeout:120000});'));
    assert.throws(() => check(prefix + 'run.describe.configure({timeout:120001});'), /browser timeout/);
    assert.throws(() => check(prefix + 'run("x",async({},ctx)=>ctx.slow());'), /browser timeout/);
  }
  assert.throws(() => check('import * as m from "./lib/fixtures";let alias;alias=m;alias.custom.describe.configure({timeout:120001});'),
    /immutable alias/);
});

test('imported Vitest factories bind the suite test in the defining module, including through barrels', () => {
  const spec = 'apps/console-v2/scripts/sample.test.mjs';
  const lib = 'apps/console-v2/scripts/register.mjs';
  const bridge = 'apps/console-v2/scripts/bridge.mjs';
  const before = { [bridge]: 'export {register as make} from "./register.mjs";' };
  for (const source of [
    'import {register as run} from "./register.mjs";describe("group",run);',
    'import * as mod from "./bridge.mjs";const run=mod.make;suite("group",{retry:0},run);',
    'const {make:run}=await import("./bridge.mjs");describe.only("group",run);',
  ]) {
    const body = opts => 'export function register(local){const run=local;run("x",{' + opts + '},()=>{});}';
    const safe = body('timeout:15000,retry:0,repeats:0');
    assert.doesNotThrow(() => verifyModuleChange(before, { [spec]: source, [lib]: safe }));
    for (const opts of ['timeout:15001', 'timeout:limit', 'retry:1', 'repeats:1']) {
      assert.throws(() => verifyModuleChange({ ...before, [lib]: body(opts) }, { [spec]: source }));
      assert.throws(() => verifyModuleChange({ ...before, [spec]: source, [lib]: safe }, { [lib]: body(opts) }));
    }
  }
  const use = 'import group from "./register.mjs";describe("x",group);';
  const factory = 'export default local=>local("x",ctx=>ctx.task.context["onTestFinished"](()=>{},15000));';
  assert.doesNotThrow(() => verifyModuleChange({}, { [spec]: use, [lib]: factory }));
  assert.throws(() => verifyModuleChange({}, { [spec]: use, [lib]: factory.replace('15000', '15001') }), /timeout/);
  assert.throws(() => verifyModuleChange({}, { [spec]: use }), /unproven suite factory/);
  for (const method of ['each', 'for']) {
    const caller = 'import group from "./register.mjs";describe.' + method + '([1])("row",group);';
    const data = 'export default function group(row){consume(row);it("case",()=>{},15000)}';
    assert.doesNotThrow(() => verifyModuleChange({}, { [spec]: caller, [lib]: data }));
    assert.throws(() => verifyModuleChange({}, { [spec]: caller, [lib]: data.replace('15000', '15001') }));
  }
});

test('runner re-exports preserve Jest hook and Vitest task identities through indirect consumers', () => {
  const util = 'tests/utils/hooks.ts', bridge = 'tests/utils/barrel.ts', caller = 'tests/unit/demo.test.ts';
  const spec = 'apps/console-v2/src/x.test.ts', lib = 'apps/console-v2/src/bridge.ts';
  const use = 'import * as api from "../utils/barrel";const prepare=api.start;prepare(()=>{},10000);';
  const files = { [bridge]: 'export {prepare as start} from "./hooks";', [caller]: use };
  const hook = 'export {beforeAll as prepare} from "@jest/globals";';
  const ordinary = 'export function prepare(fn,ms){fn()}';
  assert.doesNotThrow(() => verifyModuleChange(files, { [util]: hook }));
  for (const ms of ['10001', '60000', 'limit']) {
    const old = { ...files, [caller]: use.replace('10000', ms) };
    assert.doesNotThrow(() => verifyModuleChange({}, { ...old, [util]: ordinary }));
    assert.throws(() => verifyModuleChange({ ...old, [util]: ordinary }, { [util]: hook }), /unit timeout/);
    assert.throws(() => verifyModuleChange({ [util]: hook }, old), /unit timeout/);
  }
  const ns = 'import * as api from "../utils/hooks";api.jest.retryTimes(1);';
  assert.throws(() => verifyModuleChange({}, { [util]: 'export * from "@jest/globals";', [caller]: ns }), /retries/);
  for (const name of ['onTestFinished', 'onTestFailed']) {
    const before = { [lib]: 'export * from "@vitest/runner";export {describe as group} from "vitest";' };
    const src = 'import * as m from "./bridge";const active=m.getCurrentTest;m.group("x",local=>local("y",{retry:0},()=>{' +
      'const key="' + name + '";active().context[key](()=>{},15000);}));';
    assert.doesNotThrow(() => verifyModuleChange(before, { [spec]: src }));
    for (const ms of ['15001', 'unknown']) assert.throws(() => verifyModuleChange(before, { [spec]: src.replace('15000', ms) }), /timeout/);
    assert.throws(() => verifyModuleChange(before, { [spec]: src.replace('retry:0', 'retry:1') }), /retry/);
  }
});

test('destructured Playwright exports and static CommonJS bridges carry the extended test binding', () => {
  const fixture = 'tests/e2e/fixture.ts', lib = 'tests/e2e/bridge.ts', spec = 'tests/e2e/x.spec.ts';
  const base = { [fixture]: 'import {test} from "@playwright/test";export const custom=test.extend({x:1});' };
  for (const [source, load] of [
    ['import * as mod from "./fixture";export const {custom:run}=mod;', 'import {run} from "./bridge";'],
    ['export const {custom:run}=await import("./fixture");', 'import * as mod from "./bridge";const run=mod.run;'],
    ['module.exports=require("./fixture");', 'const {custom:run}=require("./bridge");'],
    ['exports.run=require("./fixture").custom;', 'const {run}=require("./bridge");'],
  ]) {
    const check = code => verifyModuleChange({ ...base, [lib]: source }, { [spec]: load + code });
    assert.doesNotThrow(() => check('run.describe.configure({timeout:120000});run("x",async({},ctx)=>ctx.setTimeout(120000));'));
    for (const opt of ['timeout:120001', 'timeout:limit', 'retries:1', 'repeatEach:2']) {
      const caller = load + 'run.describe.configure({' + opt + '});';
      assert.throws(() => verifyModuleChange({ ...base, [lib]: 'export const run=ordinary;', [spec]: caller }, { [lib]: source }));
    }
    assert.throws(() => check('run("example",async({},ctx)=>ctx.slow());'), /browser timeout/);
  }
  for (const tail of ['exports.run=other;', 'mutate(exports);']) {
    assert.throws(() => verifyModuleChange(base, { [lib]: 'exports.run=require("./fixture").custom;' + tail }), /immutable alias/);
  }
});

test('Console resolves its configured runtime aliases and preserves global hook caps when only a helper changes', () => {
  const root = 'apps/console-v2/', config = root + 'vitest.config.ts';
  const spec = root + 'src/components/CapabilityLock.arabic.test.tsx';
  const helper = root + 'src/lib/seed-raw/i18n/areas/ar/capabilities.ts';
  const inputs = Object.fromEntries([config, spec, helper].map(file => [file, readFileSync(file, 'utf8')]));
  for (const method of ['globalThis.beforeEach', 'beforeEach']) {
    const patch = n => ({ [helper]: inputs[helper] + '\n' + method + '(()=>{},' + n + ');' });
    assert.doesNotThrow(() => verifyModuleChange(inputs, patch(15000)));
    for (const ms of [15001, 'unknown']) assert.throws(() => verifyModuleChange(inputs, patch(ms)), /component timeout/);
  }
  for (const [from, file] of [
    ['@/util', root + 'src/util.ts'], ['@masarx/config', 'packages/config/src/index.ts'],
    ['@masarx/ui/widget', 'packages/ui/src/widget.ts'], ['@sentry/react', root + 'src/test/stubs/sentry-stub.ts'],
  ]) {
    const before = { [config]: inputs[config], [file]: 'globalThis.afterEach(()=>{},15001);' };
    assert.throws(() => verifyModuleChange(before, { [spec]: 'import "' + from + '";' }), /component timeout/);
  }
  const unowned = 'tests/utils/unowned.ts';
  assert.throws(() => verifyModuleChange({}, { [unowned]: 'globalThis.beforeAll(()=>{},10001);' }), /unit timeout/);
  assert.doesNotThrow(() => verifyModuleChange({}, { [unowned]: 'const local={beforeAll(){}};local.beforeAll(()=>{},90000);' }));
});

test('Detox keeps the Jest signature through imports, including helpers shared with Playwright and unit tests', () => {
  const detox = 'tests/e2e/fieldops-e2e-detox/demo.e2e.ts', lib = 'tests/utils/shared.ts';
  const before = { [detox]: 'import "../../utils/shared";', 'tests/e2e/demo.spec.ts': 'import "../utils/shared";' };
  const unit = { 'tests/unit/demo.test.ts': 'import "../utils/shared";' };
  for (const src of ['beforeAll(()=>{},120000);', 'test("case",()=>{},120000);', 'it("case",()=>{},120000);']) {
    assert.doesNotThrow(() => verifyModuleChange(before, { [lib]: src }));
    for (const value of ['120001', 'unknown']) {
      assert.throws(() => verifyModuleChange(before, { [lib]: src.replace('120000', value) }), /browser timeout/);
    }
    const guarded = 'if(typeof jest!=="undefined")' + src.replace('120000', '10000');
    assert.doesNotThrow(() => verifyModuleChange({ ...before, ...unit }, { [lib]: guarded }));
    assert.throws(() => verifyModuleChange({ ...before, [lib]: guarded.replace('10000', '10001') }, unit), /unit timeout/);
  }
  const configure = 'import {test as base} from "@playwright/test";base.describe.configure({timeout:120001});';
  assert.throws(() => verifyModuleChange(before, { [lib]: configure }), /browser timeout/);
});

test('imported factories must be stable and global exports retain registration identity', () => {
  const spec = 'apps/console-v2/src/example.test.ts', lib = 'apps/console-v2/src/lib.ts';
  const use = 'import {register} from "./lib";describe("x",register);';
  const stable = 'export function register(local){local("x",{retry:0},()=>{});}';
  const check = (source, caller = use) => verifyModuleChange({}, { [lib]: source, [spec]: caller });
  assert.doesNotThrow(() => check(stable));
  assert.throws(() => check(stable + 'register=local=>local("x",{retry:1},()=>{});'), /mutable suite/);
  assert.throws(() => check(stable, 'import {register} from "./lib";let run=register;describe("x",run);'), /mutable suite/);
  assert.throws(() => check('export function register(){return local=>local("x",{retry:1},()=>{});}',
    use.replace(',register)', ',register())')), /unproven suite/);
  for (const value of ['describe', 'globalThis.describe']) {
    const source = 'export const group=' + value + ';';
    const caller = 'import {group} from "./lib";group("x",local=>local("y",{retry:0},()=>{}));';
    assert.doesNotThrow(() => check(source, caller));
    assert.throws(() => check(source, caller.replace('retry:0', 'retry:1')), /retry/);
  }
  const helper = 'tests/utils/prepare.ts';
  assert.throws(() => verifyModuleChange({}, { [helper]: 'const {beforeEach:start}=globalThis;start(()=>{},10001);' }), /unit timeout/);
  const fixture = 'tests/e2e/fixture.ts';
  const forward = { [fixture]: 'module.exports=require("@playwright/test").test;' };
  const run = tail => verifyModuleChange(forward, { 'tests/e2e/demo.spec.ts': 'const run=require("./fixture");run("x",async({},ctx)=>ctx.' + tail + ');' });
  assert.doesNotThrow(() => run('setTimeout(120000)'));
  assert.throws(() => run('slow()'), /browser timeout/);
});

test('redirecting a Console alias rechecks unchanged consumers even when both targets already run', () => {
  const config = 'apps/console-v2/vitest.config.ts', spec = 'apps/console-v2/src/probe.test.ts';
  const original = readFileSync(config, 'utf8');
  const redirect = original.replace("find: '@', replacement: path.resolve(appRoot, './src')",
    "find: '@', replacement: path.resolve(appRoot, './src/alternate')");
  const before = {
    [config]: original,
    'apps/console-v2/src/hooks.ts': 'export function prepare(fn,ms){fn()}',
    'apps/console-v2/src/alternate/hooks.ts': 'export {beforeEach as prepare} from "vitest";',
    [spec]: 'import "./alternate/hooks";import {prepare} from "@/hooks";prepare(()=>{},15000);',
  };
  assert.doesNotThrow(() => verifyModuleChange(before, { [config]: redirect }));
  const exceeding = { ...before, [spec]: before[spec].replace('15000', '15001') };
  assert.throws(() => verifyModuleChange(exceeding, { [config]: redirect }), /component timeout/);
});

test('Vitest selects the suite handler independently of function titles, options and positional deadlines', () => {
  const spec = 'apps/console-v2/scripts/fresh.test.mjs', helper = 'apps/console-v2/scripts/registration.mjs';
  const load = 'import {describe as group} from "vitest";import {register as run} from "./registration.mjs";';
  const factory = options => 'export function register(local){local("one",{' + options + '},()=>{});}';
  const safe = factory('timeout:15000,retry:0,repeats:0');
  for (const call of [
    'function transform(){}group(transform,run);',
    'const title=()=>{};group.only(title,{timeout:15000},run);',
    'group(function name(){},run,15000);',
    'group("group",run,15000);', 'group("group",undefined,run);',
  ]) {
    const caller = { [spec]: load + call };
    assert.doesNotThrow(() => verifyModuleChange({}, { ...caller, [helper]: safe }));
    for (const option of ['retry:1', 'repeats:1', 'timeout:15001', 'timeout:unknown']) {
      const patch = { [helper]: factory(option) };
      assert.throws(() => verifyModuleChange({}, { ...caller, ...patch }));
      assert.throws(() => verifyModuleChange(patch, caller));
      assert.throws(() => verifyModuleChange({ ...caller, [helper]: safe }, patch));
    }
  }
  const check = args => verifyModuleChange({ [helper]: safe }, { [spec]: load + 'group(()=>{},' + args + ');' });
  for (const args of ['run,15001', 'run,unknown', '{timeout:15001},run', '{retry:1},run', '{repeats:1},run']) {
    assert.throws(() => check(args));
  }
  const dataTitle = 'function title(value){consume(value)}group(title,local=>local("one",()=>{}));';
  assert.doesNotThrow(() => verifyModuleChange({ [helper]: safe }, { [spec]: load + dataTitle }));
});

test('imported cases and per-test hooks receive the correct Vitest completion context', () => {
  const spec = 'apps/console-v2/src/callback.test.ts', handler = 'apps/console-v2/src/handler.ts';
  const bridge = 'apps/console-v2/src/exports.ts';
  const files = { [bridge]: 'export {default as invoke} from "./handler";' };
  const load = 'import * as handlers from "./exports";const run=handlers.invoke;';
  for (const [call, params] of [
    ['it("one",run)', 'ctx'], ['it("one",undefined,run)', 'ctx'], ['test.only(()=>{},{timeout:15000},run)', 'ctx'],
    ['it("one",run,15000)', 'ctx'], ['it.for([1])("one",run)', 'row,ctx'],
    ['beforeEach(run,15000)', 'ctx'], ['afterEach(run)', 'ctx'], ['aroundEach(run)', 'go,ctx'],
  ]) {
    const caller = { [spec]: load + call + ';' };
    for (const [name, receiver] of [['onTestFailed', 'ctx'], ['onTestFinished', 'ctx.task.context']]) {
      const body = ms => 'export default function handler(' + params + '){const k="' + name + '";' +
        receiver + '[k](()=>{},' + ms + ');}';
      const safe = { [handler]: body(15000) };
      assert.doesNotThrow(() => verifyModuleChange(files, { ...safe, ...caller }));
      for (const value of [15001, 'unverified']) {
        const change = { [handler]: body(value) };
        assert.throws(() => verifyModuleChange({ ...files, ...caller, ...safe }, change), /timeout/);
        assert.throws(() => verifyModuleChange({ ...files, ...change }, caller), /timeout/);
      }
      const unknown = body(15000).replace('[k]', '[unknown]');
      assert.throws(() => verifyModuleChange({ ...files, ...caller, ...safe }, { [handler]: unknown }), /computed/);
    }
  }
  const safe = { [handler]: 'export default function handle(ctx){}' };
  for (const call of ['it("x",{timeout:15001},run)', 'test("x",run,15001)', 'beforeEach(run,15001)', 'it("x",{retry:1},run)']) {
    assert.throws(() => verifyModuleChange({ ...files, ...safe }, { [spec]: load + call }));
  }
});

test('table data and test contexts remain distinct when registrations share an imported function', () => {
  const spec = 'apps/console-v2/scripts/table.test.mjs', helper = 'apps/console-v2/scripts/register.mjs';
  const load = 'import {register} from "./register.mjs";';
  const row = 'export function register(row){const key="onTestFinished";row[key](()=>{},15001);}';
  const check = calls => verifyModuleChange({ [helper]: row }, { [spec]: load + calls });
  const rows = 'describe.each([1])("a",register);describe.for([1])("b",register);it.each([1])("c",register);';
  assert.doesNotThrow(() => check(rows));
  assert.throws(() => check(rows + 'it("d",register);'), /timeout/);
  assert.throws(() => check('beforeEach(register);' + rows), /timeout/);
  assert.throws(() => verifyModuleChange({}, { [spec]: 'import {body} from "./missing";it("one",body);' }), /unproven/);
});

test('Console aliases resolve through the real UI package and back to changed config exports', () => {
  const config = 'apps/console-v2/vitest.config.ts';
  const spec = 'apps/console-v2/src/modules/platform/__tests__/labels-drafts-catalog.test.tsx';
  const ui = 'packages/ui/src/label-designer/utils.ts', lib = 'packages/config/src/index.ts';
  const base = Object.fromEntries([config, spec, ui, lib].map(file => [file, readFileSync(file, 'utf8')]));
  const graph = runnerGraph(Object.keys(base), file => base[file]);
  assert.equal(graph.target(spec, '@masarx/ui/label-designer/utils'), ui);
  assert.equal(graph.target(ui, '@masarx/config'), lib);
  assert.ok(graph.callers([lib]).has(ui));
  assert.ok(graph.callers([lib]).has(spec));
  const hook = base[lib] + '\nexport {beforeAll as prepare} from "vitest";';
  const ordinary = base[lib] + '\nexport function prepare(fn,ms){fn()}';
  for (const name of ['@masarx/config', '../../../config/src/index']) {
    const use = ms => base[ui] + '\nimport {prepare} from "' + name + '";prepare(()=>{},' + ms + ');';
    assert.doesNotThrow(() => verifyModuleChange({ ...base, [lib]: hook }, { [ui]: use(15000) }));
    for (const ms of [15001, 'limit']) {
      assert.throws(() => verifyModuleChange({ ...base, [lib]: hook }, { [ui]: use(ms) }), /component timeout/);
      assert.throws(() => verifyModuleChange({ ...base, [ui]: use(ms), [lib]: ordinary }, { [lib]: hook }), /component timeout/);
    }
  }
});

test('workspace aliases propagate only in the Console project, even with a shared Jest UI consumer', () => {
  const config = 'apps/console-v2/vitest.config.ts', spec = 'apps/console-v2/src/sample.test.ts';
  const ui = 'packages/ui/src/probe.ts', bridge = 'packages/ui/src/bridge.ts', lib = 'packages/config/src/probe.ts';
  const files = {
    [config]: readFileSync(config, 'utf8'),
    [ui]: 'import "./bridge";',
    [bridge]: 'import {prepare} from "@masarx/config/probe";prepare(()=>{},15000);',
    [lib]: 'export {beforeEach as prepare} from "vitest";',
    'tests/ui/consumer.test.ts': 'import "../../packages/ui/src/probe";',
    'tests/unit/consumer.test.ts': 'import "../../packages/ui/src/probe";',
  };
  const consoleRoot = { [spec]: 'import "@masarx/ui/probe";' };
  const graph = inputs => runnerGraph(Object.keys(inputs), file => inputs[file]);
  assert.equal(graph(files).target(bridge, '@masarx/config/probe'), undefined);
  const mixed = graph({ ...files, ...consoleRoot });
  assert.equal(mixed.target(bridge, '@masarx/config/probe'), lib);
  assert.equal(mixed.target(bridge, '@masarx/config/probe', 'unit'), undefined);
  assert.equal(mixed.target(bridge, '@masarx/config/probe', 'jest-ui'), undefined);
  assert.deepEqual([...mixed.projects.get(lib)], ['vitest']);
  assert.doesNotThrow(() => verifyModuleChange(files, consoleRoot));
  const over = { [bridge]: files[bridge].replace('15000', '15001') };
  assert.doesNotThrow(() => verifyModuleChange(files, over));
  assert.throws(() => verifyModuleChange({ ...files, ...over }, consoleRoot), /component timeout/);
  assert.throws(() => verifyModuleChange({ ...files, ...consoleRoot }, over), /component timeout/);
});

test('Jest resolves workspace exports from its own projects through real consumers', () => {
  const ui = 'tests/ui/address-autocomplete-arabic.test.tsx';
  const unit = 'tests/unit/fieldops/mobile-open-map-policy.test.ts';
  const helper = 'packages/ui/src/address-autocomplete.tsx';
  const lib = 'packages/config/src/index.ts';
  const subpath = 'packages/config/src/open-map-policy.ts';
  const root = 'package.json', manifest = 'packages/config/package.json';
  const base = Object.fromEntries([ui, unit, helper, lib, subpath, root, manifest]
    .map(file => [file, readFileSync(file, 'utf8')]));
  const hook = '\nexport {beforeAll as prepare} from "@jest/globals";';
  const ordinary = '\nexport function prepare(fn, ms){fn()}';
  const graph = runnerGraph(Object.keys(base), file => base[file]);
  assert.equal(graph.target(ui, '@masarx/config', 'jest-ui'), lib);
  assert.equal(graph.target(unit, '@masarx/config/open-map-policy', 'unit'), subpath);
  assert.equal(graph.target(unit, '@masarx/config/src/index', 'unit'), undefined);
  assert.equal(graph.target(unit, '@masarx/config', 'vitest'), undefined);
  for (const [file, target, name, cap] of [
    [ui, lib, '@masarx/config', 15000], [helper, lib, '@masarx/config', 15000],
    [unit, lib, '@masarx/config', 10000], [unit, subpath, '@masarx/config/open-map-policy', 10000],
  ]) {
    const withHook = { [target]: base[target] + hook };
    for (const specifier of [name, paths.relative(paths.dirname(file), target).replace(/\.ts$/, '')]) {
      const use = ms => ({ [file]: base[file] + '\nimport {prepare} from "' + specifier + '";prepare(()=>{},' + ms + ');' });
      assert.doesNotThrow(() => verifyModuleChange({ ...base, ...withHook }, use(cap)));
      assert.doesNotThrow(() => verifyModuleChange({ ...base, ...use(cap), [target]: base[target] + ordinary }, withHook));
      for (const ms of [cap + 1, 'unknown']) {
        assert.throws(() => verifyModuleChange({ ...base, ...withHook }, use(ms)), /timeout/);
        assert.throws(() => verifyModuleChange({ ...base, ...use(ms), [target]: base[target] + ordinary }, withHook), /timeout/);
      }
    }
  }
});

test('workspace declaration changes recheck unchanged Jest consumers', () => {
  const caller = 'tests/unit/workspace.test.js', manifest = 'packages/probe/package.json';
  const ordinary = 'packages/probe/src/plain.js', hook = 'packages/probe/src/runner.js';
  const base = {
    'package.json': '{"workspaces":["packages/*"]}',
    [manifest]: '{"name":"@probe/runtime","main":"src/plain.js"}',
    [ordinary]: 'exports.prepare=(fn,ms)=>fn();',
    [hook]: 'export {beforeAll as prepare} from "@jest/globals";',
  };
  for (const [next, specifier] of [
    ['{"name":"@probe/runtime","main":"src/runner.js"}', '@probe/runtime'],
    ['{"name":"@probe/runtime","main":"src/plain.js","exports":{".":"./src/runner.js"}}', '@probe/runtime'],
    ['{"name":"@probe/runtime","exports":{"./hooks/*":"./src/*.js"}}', '@probe/runtime/hooks/runner'],
  ]) {
    const source = ms => 'import {prepare} from "' + specifier + '";prepare(()=>{},' + ms + ');';
    const change = { [manifest]: next };
    assert.doesNotThrow(() => verifyModuleChange({ ...base, [caller]: source(10000) }, change));
    assert.throws(() => verifyModuleChange({ ...base, [caller]: source(10001) }, change), /unit timeout/);
  }
});

test('Vitest fixture registrations bind completion hooks in local and imported bodies', () => {
  const spec = 'apps/console-v2/src/fixture.test.ts';
  const helper = 'apps/console-v2/src/fixture-helper.ts';
  const barrel = 'apps/console-v2/src/fixture-exports.ts';
  const setup = { [barrel]: 'export {default as fixture} from "./fixture-helper";' };
  const load = 'import {test as base} from "vitest";';
  const withImport = 'import * as helpers from "./fixture-exports";const fixture=helpers.fixture;';
  const body = (key, ms) => 'async ({task: {context}}, use)=>{const key=' + key +
    ';context[key](()=>{},' + ms + ');await use(1)}';
  for (const register of [
    'base.extend({f: fixture})', 'base.extend({f: [fixture, {auto:true}]})',
    'base.extend("f", fixture)', 'base.extend("f", {scope:"test"}, fixture)',
    'base.override({f:fixture})',
  ]) {
    const local = value => ({ [spec]: load + 'const fixture=' + value + ';const run=' + register + ';run("x",({f})=>{});' });
    const caller = { [spec]: load + withImport + 'const run=' + register + ';run("x",({f})=>{});' };
    for (const hook of ['"onTestFinished"', '"onTestFailed"']) {
      const safe = body(hook, 15000);
      const module = value => ({ [helper]: 'export default ' + value + ';' });
      assert.doesNotThrow(() => verifyModuleChange({}, local(safe)));
      assert.doesNotThrow(() => verifyModuleChange({ ...setup, ...module(safe) }, caller));
      for (const bad of [body(hook, 15001), body(hook, 'unknown'), body('unknown', 15000)]) {
        assert.throws(() => verifyModuleChange({}, local(bad)), /timeout|computed/);
        assert.throws(() => verifyModuleChange({ ...setup, ...module(bad) }, caller), /timeout|computed/);
        assert.throws(() => verifyModuleChange({ ...setup, ...module(safe), ...caller }, module(bad)), /timeout|computed/);
      }
    }
  }
  const controls = load + 'const fixture=async ({task},use)=>{const local={go(){}};local.go(()=>{},15001);await use(task.id)};' +
    'const run=base.extend({fixture, scalar:4, array:[1,2], worker:[async ({value},use)=>{await use(value)},{scope:"worker"}]});' +
    'run("case",({fixture})=>{});';
  assert.doesNotThrow(() => verifyModuleChange({}, { [spec]: controls }));
});

test('Vitest accepts void options with an imported suite or test handler at its cap', () => {
  const spec = 'apps/console-v2/scripts/slot.test.mjs', helper = 'apps/console-v2/scripts/slot.mjs';
  for (const name of ['it', 'describe']) {
    const body = ms => name === 'it'
      ? 'ctx=>{const key="onTestFinished";ctx.task.context[key](()=>{},' + ms + ')}'
      : 'run=>run("child", {timeout:' + ms + '}, ()=>{})';
    for (const options of ['void 0', 'missing']) {
      const caller = { [spec]: 'import {handler} from "./slot.mjs";const missing=(void 0);' +
        name + '("x",' + options + ',handler);' };
      const source = ms => ({ [helper]: 'export const handler=' + body(ms) + ';' });
      assert.doesNotThrow(() => verifyModuleChange(source(15000), caller));
      assert.doesNotThrow(() => verifyModuleChange({ ...source(14999), ...caller }, source(15000)));
      for (const ms of [15001, 'unknown']) {
        assert.throws(() => verifyModuleChange(source(ms), caller), /timeout/);
        assert.throws(() => verifyModuleChange({ ...source(15000), ...caller }, source(ms)), /timeout/);
      }
    }
  }
});

test('Jest selects ordered workspace export conditions at the root and on subpaths', () => {
  const manifest = 'packages/probe/package.json';
  const root = '{"workspaces":["packages/*"]}';
  const before = 'export function prepare(fn, ms){fn()}';
  const hook = 'export {beforeAll as prepare} from "@jest/globals";';
  const active = 'packages/probe/src/runner.js', inactive = 'packages/probe/src/plain.js';
  const projects = [['tests/unit/condition.test.js', 10000, 'node'], ['tests/ui/condition.test.ts', 15000, 'browser']];
  for (const [file, cap, condition] of projects) {
    const selected = { types: './src/plain.js', import: './src/plain.js', [condition]: { require: './src/runner.js' }, default: './src/plain.js' };
    for (const [name, exports] of [
      ['@probe/fixture', selected],
      ['@probe/fixture', { '.': selected }],
      ['@probe/fixture/run', { './run': selected }],
      ['@probe/fixture/runner', { './*': { require: './src/*.js' } }],
    ]) {
      const json = exports => JSON.stringify({ name: '@probe/fixture', exports });
      const declaration = { [manifest]: json(exports) };
      const base = { 'package.json': root, ...declaration, [inactive]: before, [active]: hook };
      const source = ms => ({ [file]: 'import {prepare} from "' + name + '";prepare(()=>{},' + ms + ');' });
      const ordinary = { ...base, [active]: before };
      const oldManifest = json({ '.': './src/plain.js', './*': './src/plain.js' });
      assert.doesNotThrow(() => verifyModuleChange(base, source(cap)));
      assert.doesNotThrow(() => verifyModuleChange({ ...ordinary, ...source(cap) }, { [active]: hook }));
      assert.doesNotThrow(() => verifyModuleChange({ ...base, ...source(cap), [manifest]: oldManifest }, declaration));
      for (const ms of [cap + 1, 'unknown']) {
        assert.throws(() => verifyModuleChange(base, source(ms)), /timeout/);
        assert.throws(() => verifyModuleChange({ ...ordinary, ...source(ms) }, { [active]: hook }), /timeout/);
        assert.throws(() => verifyModuleChange({ ...base, ...source(ms), [manifest]: oldManifest }, declaration), /timeout/);
      }
      const first = { default: './src/plain.js', require: './src/runner.js' };
      const defaultFirst = name.endsWith('/run') ? { './run': first } :
        name.endsWith('/runner') ? { './*': first } : first;
      assert.doesNotThrow(() => verifyModuleChange({ ...base, [manifest]: json(defaultFirst) }, source(cap + 1)));
    }
  }
});

test('Jest reports unsupported export arrays for each selected workspace entry shape', () => {
  const file = 'tests/unit/export-array.test.js', manifest = 'packages/probe/package.json';
  const entry = ['invalid-target', './index.js'];
  const base = {
    'package.json': '{"workspaces":["packages/*"]}',
    [manifest]: '{"name":"@probe/tool","main":"index.js"}',
    'packages/probe/index.js': 'export {beforeAll as prepare} from "@jest/globals";',
  };
  for (const [name, exports] of [
    ['@probe/tool', entry], ['@probe/tool', { '.': entry }],
    ['@probe/tool/run', { './run': { require: entry } }],
    ['@probe/tool/run', { './*': { default: entry } }],
  ]) {
    const declaration = { [manifest]: JSON.stringify({ name: '@probe/tool', exports }) };
    for (const ms of [10000, 10001, 'unknown']) {
      const source = { [file]: 'const {prepare}=require("' + name + '");prepare(()=>{},' + ms + ');' };
      const refusal = /Unproven workspace export .* fallback arrays are unsupported/;
      assert.throws(() => verifyModuleChange(base, { ...declaration, ...source }), refusal);
      assert.throws(() => verifyModuleChange({ ...base, ...source }, declaration), refusal);
      assert.throws(() => verifyModuleChange({ ...base, ...declaration }, source), refusal);
    }
  }
  const unused = { [manifest]: JSON.stringify({ name: '@probe/tool', exports: { import: entry, require: './index.js' } }) };
  const source = { [file]: 'const {prepare}=require("@probe/tool");prepare(()=>{},10000);' };
  assert.doesNotThrow(() => verifyModuleChange(base, { ...unused, ...source }));
});

test('integration workspace consumers use their actual Jest configuration and 60 second limit', () => {
  const file = 'tests/integration/workspace.test.js', lib = 'packages/config/src/index.ts';
  const project = 'config/tooling/jest.config.js';
  const paths = ['package.json', 'packages/config/package.json', lib, project];
  const base = Object.fromEntries(paths.map(path => [path, readFileSync(path, 'utf8')]));
  const ordinary = base[lib] + '\nexport function prepare(fn, ms){fn()}';
  const hook = { [lib]: base[lib] + '\nexport {beforeAll as prepare} from "@jest/globals";' };
  const graph = runnerGraph([...paths, file], path => path === file ? 'require("@masarx/config")' : base[path]);
  assert.ok(graph.projects.get(file).has('integration'));
  assert.equal(graph.target(file, '@masarx/config', 'integration'), lib);
  for (const name of ['@masarx/config', '../../packages/config/src/index']) {
    const source = ms => ({ [file]: 'const {prepare}=require("' + name + '");prepare(()=>{},' + ms + ');' });
    assert.doesNotThrow(() => verifyModuleChange({ ...base, ...hook }, source(60000)));
    assert.doesNotThrow(() => verifyModuleChange({ ...base, ...source(60000), [lib]: ordinary }, hook));
    for (const ms of [60001, 'unknown']) {
      assert.throws(() => verifyModuleChange({ ...base, ...hook }, source(ms)), /integration timeout/);
      assert.throws(() => verifyModuleChange({ ...base, ...source(ms), [lib]: ordinary }, hook), /integration timeout/);
    }
  }
});

test('Vitest accepts static imported fixture data and refuses unproven tuples or escapes', () => {
  const spec = 'apps/console-v2/src/fixture-data.test.ts', lib = 'apps/console-v2/src/data.ts';
  const consumer = register => ({ [spec]: 'import {data} from "./data";import {test} from "vitest";const t=' +
    register + ';t("x",({data})=>{});' });
  for (const register of ['test.extend({data})', 'test.extend("data",data)']) {
    const caller = consumer(register);
    const source = initializer => ({ [lib]: 'export const data=' + initializer + ';' });
    for (const initializer of ['{a:1}', '[1,2]', 'Object.freeze({p:[null,true]})', 'Object.freeze([1,2])', '"data"']) {
      assert.doesNotThrow(() => verifyModuleChange(source(initializer), caller));
      assert.doesNotThrow(() => verifyModuleChange({ ...source('"base"'), ...caller }, source(initializer)));
    }
    for (const initializer of ['unknown()', '[unknown,{auto:true}]',
      '[async ({task},use)=>{task.context.onTestFinished(()=>{},15001);await use(1)},{auto:true}]']) {
      assert.throws(() => verifyModuleChange(source(initializer), caller), /unproven.*fixture|factory result|timeout/);
      assert.throws(() => verifyModuleChange({ ...source('[1,2]'), ...caller }, source(initializer)), /unproven.*fixture|factory result|timeout/);
    }
    const alias = { [lib]: 'const arr=[1,2];export const data=arr;arr[0]=unknown;' };
    assert.throws(() => verifyModuleChange(alias, caller), /fixture data escapes/);
    const mutation = { [spec]: caller[spec].replace('const t=', 'data[0]=unknown;const t=') };
    assert.throws(() => verifyModuleChange(source('[1,2]'), mutation), /fixture settings escape/);
    const other = { 'apps/console-v2/src/other.test.ts': 'import {data} from "./data";data[0]=unknown;' };
    assert.throws(() => verifyModuleChange({ ...source('[1,2]'), ...caller }, other), /shared fixture data arrays/);
    assert.doesNotThrow(() => verifyModuleChange({ ...source('Object.freeze([1,2])'), ...caller },
      { 'apps/console-v2/src/other.test.ts': 'import {data} from "./data";test("reads",()=>expect(data[0]).toBe(1));' }));
  }
  const fixture = 'async ({task},use)=>{const k="onTestFinished";task.context[k](()=>{},15001);await use(1)}';
  const source = { [spec]: 'import {test} from "vitest";const t=test.extend({f:[' + fixture +
    ',{auto:true}]});t("x",({f})=>{});' };
  assert.throws(() => verifyModuleChange({}, source), /component timeout/);
  assert.doesNotThrow(() => verifyModuleChange({}, { [spec]: source[spec].replace('15001', '15000') }));
  const importedTuple = { [lib]: 'export const data=[' + fixture.replace('15001', '15000') + ',{auto:true}];' };
  assert.throws(() => verifyModuleChange(importedTuple, consumer('test.extend({data})')), /unproven.*fixture/);
});

test('Vitest distinguishes omitted fixture options, null test options and invalid null suites', () => {
  const spec = 'apps/console-v2/src/options.test.ts', lib = 'apps/console-v2/src/callback.ts';
  const imports = 'import {test,it,describe} from "vitest";import {callback} from "./callback";';
  const fixture = ms => 'async ({task},use)=>{const k="onTestFinished";task.context[k](()=>{},' + ms + ');await use(1)}';
  const task = (ms, parameters = 'ctx') => parameters + '=>{const k="onTestFailed";ctx.task.context[k](()=>{},' + ms + ')}';
  for (const [code, body] of [
    ['const t=test.extend("f",void 0,callback);t("x",({f})=>{});', fixture],
    ['const t=test.extend("f",undefined,callback);t("x",({f})=>{});', fixture],
    ['it("x",null,callback);', task],
    ['describe("g",()=>{it("x",null,callback);});', task],
    ['it.for([1])("x",null,callback);', ms => task(ms, '(row,ctx)')],
  ]) {
    const caller = { [spec]: imports + code };
    const source = ms => ({ [lib]: 'export const callback=' + body(ms) + ';' });
    assert.doesNotThrow(() => verifyModuleChange(source(15000), caller));
    assert.doesNotThrow(() => verifyModuleChange({ ...source(14999), ...caller }, source(15000)));
    for (const ms of [15001, 'unknown']) {
      assert.throws(() => verifyModuleChange(source(ms), caller), /timeout/);
      assert.throws(() => verifyModuleChange({ ...source(15000), ...caller }, source(ms)), /timeout/);
    }
  }
  const helper = { [lib]: 'export function callback(local){local("x",()=>{});}' };
  assert.throws(() => verifyModuleChange(helper, { [spec]: imports + 'describe("g",null,callback);' }), /null Vitest suite/);
  assert.throws(() => verifyModuleChange({}, { [spec]: 'describe("g",null,()=>{});' }), /null Vitest suite/);
  assert.throws(() => verifyModuleChange({}, { [spec]: 'it("x",null,unknown);' }), /unproven Vitest handler/);
});

test('Vitest rejects mutations on a fixture array re-export path and accepts static forwarding', () => {
  const spec = 'apps/console-v2/src/forwarded.test.ts';
  const data = 'apps/console-v2/src/fixture-data.ts', mid = 'apps/console-v2/src/fixture-forward.ts';
  const caller = { [spec]: 'import {data} from "./fixture-forward";const t=test.extend({data});t("x",({data})=>{});' };
  const fixture = (ms) => 'data[0]=async ({task},use)=>{const k="onTestFinished";task.context[k](()=>{},' + ms +
    ');await use(1)};data[1]={auto:true};';
  for (const [load, forward] of [
    ['import {data} from "./fixture-data";', 'export {data};'],
    ['import {data} from "./fixture-data";', 'export * from "./fixture-data";'],
    ['import {data as src} from "./fixture-data";const data=src;', 'export {data};'],
  ]) {
    const original = { [data]: 'export const data=[1,2];', [mid]: load + forward };
    assert.doesNotThrow(() => verifyModuleChange(original, caller));
    for (const ms of [15000, 15001, 'unknown']) {
      const armed = { [mid]: load + fixture(ms) + forward };
      assert.throws(() => verifyModuleChange(original, { ...armed, ...caller }), /executable re-export|timeout/);
      assert.throws(() => verifyModuleChange({ ...original, ...caller }, armed), /executable re-export|timeout/);
      assert.throws(() => verifyModuleChange({ ...original, ...armed }, caller), /executable re-export|timeout/);
    }
    const frozen = { ...original, [data]: 'export const data=Object.freeze([1,2]);' };
    assert.doesNotThrow(() => verifyModuleChange(frozen, caller));
  }
});

test('Jest resolves native static and dynamic imports using the effective package type and loading mode', () => {
  const manifest = 'packages/probe/package.json', hook = 'packages/probe/hook.mjs', plain = 'packages/probe/plain.cjs';
  const ordinary = 'export function prepare(fn,ms){fn()}';
  const base = {
    'package.json': '{"workspaces":["packages/*"]}',
    [manifest]: '{"name":"@probe/load","exports":{"import":"./hook.mjs","require":"./plain.cjs"}}',
    [hook]: 'export {beforeAll as prepare} from "@jest/globals";',
    [plain]: ordinary,
  };
  for (const [root, cap] of [['tests/unit/esm/', 10000], ['tests/integration/esm/', 60000]]) {
    const scope = root + 'package.json';
    const type = { [scope]: '{"type":"module"}' };
    for (const [file, prefix] of [
      [root + 'esm.test.js', 'import {prepare} from "@probe/load";'],
      [root + 'esm.test.mjs', 'import {prepare} from "@probe/load";'],
      [root + 'dynamic.test.js', 'const {prepare}=await import("@probe/load");'],
    ]) {
      const source = ms => ({ [file]: prefix + 'prepare(()=>{},' + ms + ');' });
      const config = file.endsWith('esm.test.js') ? type : {};
      const manifestBefore = { [manifest]: '{"name":"@probe/load","exports":"./plain.cjs"}' };
      assert.doesNotThrow(() => verifyModuleChange({ ...base, ...config }, source(cap)));
      assert.doesNotThrow(() => verifyModuleChange({ ...base, ...config, ...source(cap), [hook]: ordinary }, { [hook]: base[hook] }));
      for (const ms of [cap + 1, 'unknown']) {
        assert.throws(() => verifyModuleChange({ ...base, ...config }, source(ms)), /timeout/);
        assert.throws(() => verifyModuleChange({ ...base, ...config, ...source(ms), [hook]: ordinary }, { [hook]: base[hook] }), /timeout/);
        assert.throws(() => verifyModuleChange({ ...base, ...config, ...source(ms), ...manifestBefore }, { [manifest]: base[manifest] }), /timeout/);
      }
      if (file.endsWith('esm.test.js')) {
        assert.doesNotThrow(() => verifyModuleChange(base, source(cap + 1)));
        assert.doesNotThrow(() => verifyModuleChange({ ...base, ...source(cap) }, type));
        assert.throws(() => verifyModuleChange({ ...base, ...source(cap + 1) }, type), /timeout/);
        const shadow = root + 'nested/package.json', nested = root + 'nested/deep.test.js';
        assert.doesNotThrow(() => verifyModuleChange({ ...base, ...type, [shadow]: '{"type":"commonjs"}' }, { [nested]: source(cap + 1)[file] }));
      }
    }
    const requireSource = 'const {prepare}=require("@probe/load");prepare(()=>{},' + (cap + 1) + ');';
    assert.doesNotThrow(() => verifyModuleChange({ ...base, ...type }, { [root + 'cjs.test.cjs']: requireSource }));
    assert.throws(() => verifyModuleChange(base, { [root + 'mixed.test.js']: requireSource + 'await import("@probe/load");' }),
      /import and require select different targets/);
  }
});

test('Jest workspace patterns follow the pinned resolver for longest keys, folders and dots', () => {
  const manifest = 'packages/probe/package.json', target = 'packages/probe/hooks/run/a.js';
  const plain = 'packages/probe/plain.js', hook = 'export {beforeAll as prepare} from "@jest/globals";';
  const ordinary = 'export function prepare(fn,ms){fn()}';
  const base = { 'package.json': '{"workspaces":["packages/*"]}', [target]: hook, [plain]: ordinary };
  const declaration = exports => ({ [manifest]: JSON.stringify({ name: '@probe/patterns', exports }) });
  for (const [subpath, exports] of [
    ['run/a.runner.js', { './run/*': './plain.js', './*.runner.js': './hooks/*.js' }],
    ['run/a.runner.js', { './*.runner.js': './hooks/*.js', './run/*': './plain.js' }],
    ['lib/run/a.js', { './lib/': './hooks/' }],
    ['aXb/run/a', { './a.b/*': './hooks/*.js' }],
    ['a.b/run/a', { './a.b/*': './hooks/*.js' }],
  ]) {
    const next = declaration(exports);
    const previous = declaration({ './*': './plain.js' });
    for (const [file, cap] of [['tests/unit/pattern.test.js', 10000],
      ['tests/ui/pattern.test.ts', 15000], ['tests/integration/pattern.test.js', 60000]]) {
      const caller = ms => ({ [file]: 'import {prepare} from "@probe/patterns/' + subpath + '";prepare(()=>{},' + ms + ');' });
      for (const ms of [cap, cap + 1, 'unknown']) {
        const check = ms === cap ? assert.doesNotThrow : assert.throws;
        check(() => verifyModuleChange(base, { ...next, ...caller(ms) }), /timeout/);
        check(() => verifyModuleChange({ ...base, ...next }, caller(ms)), /timeout/);
        check(() => verifyModuleChange({ ...base, ...previous, ...caller(ms) }, next), /timeout/);
      }
      const exact = declaration({ ...exports, ['./' + subpath]: './plain.js' });
      assert.doesNotThrow(() => verifyModuleChange({ ...base, ...exact }, caller(cap + 1)));
    }
  }
  const missing = { 'tests/unit/pattern.test.js': 'require("@probe/patterns/missing");' };
  assert.throws(() => verifyModuleChange({ ...base, ...declaration('./plain.js') }, missing), /subpath is not exported/);
  assert.throws(() => verifyModuleChange({ ...base, ...declaration({ './m[ia]ssing*': './plain.js' }) }, missing), /unsupported export pattern/);
  const nested = declaration({ node: { import: './hooks/run/a.js' }, require: './plain.js' });
  assert.throws(() => verifyModuleChange({ ...base, ...nested }, { 'tests/unit/pattern.test.js': 'require("@probe/patterns");' }),
    /no matching Jest require condition/);
});

test('Jest tracks createRequire aliases and checks the require arm of workspace exports', () => {
  const manifest = 'packages/probe/package.json', hook = 'packages/probe/hook.cjs', plain = 'packages/probe/plain.mjs';
  const hookSource = 'exports.prepare=require("@jest/globals").beforeAll;';
  const ordinary = 'exports.prepare=(fn,ms)=>fn();';
  const base = {
    'package.json': '{"workspaces":["packages/*"]}',
    [manifest]: '{"name":"@probe/load","exports":{"import":"./plain.mjs","require":"./hook.cjs"}}',
    [hook]: hookSource,
    [plain]: 'export function prepare(fn,ms){fn()}',
  };
  const plainRequire = { [manifest]: '{"name":"@probe/load","exports":{"import":"./plain.mjs","require":"./plain.cjs"}}',
    'packages/probe/plain.cjs': ordinary };
  for (const [folder, cap] of [['tests/unit/created/', 10000], ['tests/integration/created/', 60000]]) {
    const context = { [folder + 'package.json']: '{"type":"module"}' };
    const file = folder + 'load.test.js';
    for (const prefix of [
      'import {createRequire} from "node:module";const require=createRequire(import.meta.url);const {prepare}=require("@probe/load");',
      'import {createRequire as create} from "module";const factory=create;const here=import.meta.url;const load=factory(here);const alias=load;const {prepare}=alias("@probe/load");',
      'import * as api from "node:module";const load=api["createRequire"](import.meta.url);const {prepare}=load("@probe/load");',
      'import runtime from "node:module";const {createRequire:make}=runtime;const {prepare}=make(import.meta.url)("@probe/load");',
      'const {createRequire:make}=await import("node:module");const {prepare}=make(import.meta.url)("@probe/load");',
    ]) {
      const caller = ms => ({ [file]: prefix + 'prepare(()=>{},' + ms + ');' });
      assert.doesNotThrow(() => verifyModuleChange({ ...base, ...context }, caller(cap)));
      assert.doesNotThrow(() => verifyModuleChange({ ...base, ...context, ...caller(cap), [hook]: ordinary }, { [hook]: hookSource }));
      assert.doesNotThrow(() => verifyModuleChange({ ...base, ...context, ...plainRequire, ...caller(cap) }, { [manifest]: base[manifest] }));
      for (const ms of [cap + 1, 'unknown']) {
        assert.throws(() => verifyModuleChange({ ...base, ...context }, caller(ms)), /timeout/);
        assert.throws(() => verifyModuleChange({ ...base, ...context, ...caller(ms), [hook]: ordinary }, { [hook]: hookSource }), /timeout/);
        assert.throws(() => verifyModuleChange({ ...base, ...context, ...plainRequire, ...caller(ms) }, { [manifest]: base[manifest] }), /timeout/);
      }
    }
    const script = ms => ({ [folder + 'load.test.cjs']: 'const {createRequire:make}=require("node:module");' +
      'const load=make(__filename);load("@probe/load").prepare(()=>{},' + ms + ');' });
    assert.doesNotThrow(() => verifyModuleChange(base, script(cap)));
    assert.throws(() => verifyModuleChange(base, script(cap + 1)), /timeout/);
    assert.doesNotThrow(() => verifyModuleChange({ ...base, ...context }, {
      [file]: 'import {prepare} from "@probe/load";prepare(()=>{},' + (cap + 1) + ');',
    }));
  }
});

test('same-file createRequire resolves relative hooks without treating ordinary loaders as runners', () => {
  const file = 'tests/unit/load.test.js', lib = 'tests/unit/relative.cjs';
  const fixtures = { 'tests/unit/package.json': '{"type":"module"}', [lib]: 'exports.prepare=require("@jest/globals").beforeAll;' };
  const load = 'import {createRequire} from "node:module";const local=createRequire(import.meta.url);';
  const caller = ms => ({ [file]: load + 'const {prepare}=local("./relative.cjs");prepare(()=>{},' + ms + ');' });
  assert.doesNotThrow(() => verifyModuleChange(fixtures, caller(10000)));
  assert.throws(() => verifyModuleChange(fixtures, caller(10001)), /unit timeout/);
  for (const prefix of [
    'function createRequire(){return ()=>({prepare(fn){fn()}})}const local=createRequire(import.meta.url);',
    'import {createRequire} from "./ordinary.cjs";const local=createRequire(import.meta.url);',
    'const api={createRequire:()=>()=>({prepare(fn){fn()}})};const local=api.createRequire(import.meta.url);',
  ]) {
    const source = { [file]: prefix + 'const {prepare}=local("./relative.cjs");prepare(()=>{},10001);' };
    assert.doesNotThrow(() => verifyModuleChange({ ...fixtures, 'tests/unit/ordinary.cjs': 'exports.createRequire=()=>()=>({prepare(fn){fn()}});' }, source));
  }
  const legitimate = 'tests/unit/e2e/prebuilt-apps-config.test.js';
  assert.doesNotThrow(() => verifyModuleChange({}, { [legitimate]: readFileSync(legitimate, 'utf8') }));
});

test('named require declarations preserve Jest deadlines without obscuring proven aliases', () => {
  const manifest = 'packages/probe/package.json', hook = 'packages/probe/hook.cjs';
  const ordinary = 'exports.prepare=(fn,ms)=>fn();';
  const actual = 'exports.prepare=require("@jest/globals").beforeAll;';
  const revised = {
    [manifest]: '{"name":"@probe/load","exports":{"import":"./plain.mjs","require":"./hook.cjs"}}',
  };
  for (const [root, cap] of [['tests/unit/', 10000], ['tests/integration/', 60000]]) {
    const base = {
      'package.json': '{"workspaces":["packages/*"]}',
      [root + 'esm/package.json']: '{"type":"module"}',
      ...revised,
      [hook]: actual,
      'packages/probe/ordinary.cjs': ordinary,
      'packages/probe/plain.mjs': 'export function prepare(fn,ms){fn()}',
    };
    const priorManifest = { [manifest]: '{"name":"@probe/load","exports":"./ordinary.cjs"}' };
    const create = kind => 'import {createRequire} from "node:module";' + kind + ' require=createRequire(import.meta.url);';
    for (const [path, prefix, suffix] of [
      ['esm/load.test.js', create('let'), ''],
      ['esm/load.test.js', create('var'), ''],
      ['load.test.js', '(function(require){', '})(require);'],
      ['load.test.ts', 'declare const require:any;', ''],
      ['load.test.ts', 'declare var require:any;', ''],
      ['load.test.ts', 'declare function require(id:string):any;', ''],
    ]) {
      const source = ms => ({ [root + path]: prefix + 'const {prepare}=require("@probe/load");prepare(()=>{},' + ms + ');' + suffix });
      const edit = { [hook]: actual };
      assert.doesNotThrow(() => verifyModuleChange(base, source(cap)));
      assert.doesNotThrow(() => verifyModuleChange({ ...base, ...source(cap), [hook]: ordinary }, edit));
      assert.doesNotThrow(() => verifyModuleChange({ ...base, ...source(cap), ...priorManifest }, revised));
      for (const ms of [cap + 1, 'unknown']) {
        assert.throws(() => verifyModuleChange(base, source(ms)), /timeout/);
        assert.throws(() => verifyModuleChange({ ...base, ...source(ms), [hook]: ordinary }, edit), /timeout/);
        assert.throws(() => verifyModuleChange({ ...base, ...source(ms), ...priorManifest }, revised), /timeout/);
      }
    }
    const source = { [root + 'load.test.js']:
      'const require=()=>({prepare(fn){fn()}});const {prepare}=require("@probe/load");prepare(()=>{},' + (cap + 1) + ');' };
    assert.doesNotThrow(() => verifyModuleChange(base, source));
    assert.doesNotThrow(() => verifyModuleChange(base, {
      [root + 'esm/load.test.js']: 'import {prepare} from "@probe/load";prepare(()=>{},' + (cap + 1) + ');',
    }));
  }
});

test('erased require declarations still prove a same-file createRequire loader', () => {
  const manifest = 'packages/probe/package.json', hook = 'packages/probe/hook.cjs';
  const actual = 'exports.prepare=require("@jest/globals").beforeAll;';
  const ordinary = 'exports.prepare=(fn,ms)=>fn();';
  const next = { [manifest]: '{"name":"@probe/load","exports":{"import":"./plain.mjs","require":"./hook.cjs"}}' };
  const previous = { [manifest]: '{"name":"@probe/load","exports":"./ordinary.cjs"}' };
  const base = {
    'package.json': '{"workspaces":["packages/*"]}',
    ...next,
    [hook]: actual,
    'packages/probe/ordinary.cjs': ordinary,
    'packages/probe/plain.mjs': 'export function prepare(fn,ms){fn()}',
  };
  const prefix = 'const {createRequire}=require("node:module");const load=createRequire(__filename);';
  for (const [root, cap] of [['tests/unit/', 10000], ['tests/integration/', 60000]]) {
    const file = root + 'created.test.ts';
    const source = (ms, preamble) => ({
      [file]: preamble + 'const {prepare}=load("@probe/load");prepare(()=>{},' + ms + ');',
    });
    for (const declaration of ['', 'declare const require:any;', 'declare var require:any;',
      'export {};declare global { var require:NodeRequire }',
      'declare const __filename:string;',
      'export {};declare global { var require:NodeRequire; var __filename:string }',
      'declare function require(id:string):any;', 'declare const require:NodeRequire;']) {
      const caller = ms => source(ms, declaration + prefix);
      assert.doesNotThrow(() => verifyModuleChange(base, caller(cap)));
      assert.doesNotThrow(() => verifyModuleChange({ ...base, ...caller(cap), [hook]: ordinary }, { [hook]: actual }));
      assert.doesNotThrow(() => verifyModuleChange({ ...base, ...caller(cap), ...previous }, next));
      for (const ms of [cap + 1, 'unknown']) {
        assert.throws(() => verifyModuleChange(base, caller(ms)), /timeout/);
        assert.throws(() => verifyModuleChange({ ...base, ...caller(ms), [hook]: ordinary }, { [hook]: actual }), /timeout/);
        assert.throws(() => verifyModuleChange({ ...base, ...caller(ms), ...previous }, next), /timeout/);
      }
    }
    const alias = 'declare const require:any;const builtin=require;' + prefix.replace('require("node:module")', 'builtin("node:module")');
    assert.throws(() => verifyModuleChange(base, source(cap + 1, alias)), /timeout/);
    const plainBlock = ms => ({ [file]: '{' + source(ms, prefix)[file] + '}' });
    assert.doesNotThrow(() => verifyModuleChange(base, plainBlock(cap)));
    assert.throws(() => verifyModuleChange(base, plainBlock(cap + 1)), /timeout/);
    for (const shadow of [
      'const require=()=>({createRequire:()=>()=>({prepare(fn){fn()}})});',
      'function require(){return {createRequire:()=>()=>({prepare(fn){fn()}})}}',
    ]) {
      assert.doesNotThrow(() => verifyModuleChange(base, source(cap + 1, shadow + prefix)));
      // A block keeps these shims local inside Jest's CommonJS wrapper.
      const block = '{' + source(cap + 1, shadow + prefix)[file] + '}';
      assert.doesNotThrow(() => verifyModuleChange(base, { [file]: block }));
    }
  }
});
