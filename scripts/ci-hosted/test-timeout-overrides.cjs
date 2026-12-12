'use strict';

const ts = require('typescript');
const { readFileSync } = require('node:fs');
const { posix: paths } = require('node:path');
const caps = require('../../config/ci/test-runner-timeouts.json');
const bootstrap = 'config/tooling/jest.bootstrap.js';
const detox = file => file.startsWith('tests/e2e/fieldops-e2e-detox/');

const playwrightModules = new Set(['@playwright/test', 'playwright/test']);
const vitestModules = new Set(['vitest', '@vitest/runner']);
const sourceFile = file => /\.[cm]?[jt]sx?$/.test(file) && !/\.d\.[cm]?ts$/.test(file);

function testKind(file, source) {
  if (!sourceFile(file)) return null;
  if (file === bootstrap || file.startsWith('tests/integration/')) return 'integration';
  if (file === 'config/tooling/jest.runtime-env-isolation.js' || /^tests\/(?:unit|quality)\//.test(file)) return 'unit';
  if (/^(?:tests\/(?:e2e|landing-e2e|fieldops-e2e|preview-sweep|speed-e2e)|apps\/console-v2\/tests)\//.test(file)) return 'browser';
  if (file.startsWith('tests/ui/') || (/^apps\/console-v2\/(?:src|scripts)\//.test(file) &&
      /(?:\/(?:test|__tests__)\/|\.(?:test|spec|e2e)\.)/.test(file))) return 'component';

  return runtimeKind(file, source);
}

// Shared definitions can live outside the test roots. Only a runtime
// dependency identifies a runner here. Comments, strings and type imports
// must never switch a browser registration to component semantics.
function runtimeKind(file, source) {
  if (!/import|require|export/.test(source)) return null;
  const { parsed, moduleName } = bindings(file, source);
  const modules = new Set();
  function collect(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const clause = node.importClause || node.exportClause;
      const names = clause?.namedBindings || clause;
      if (node.isTypeOnly || clause?.isTypeOnly || (!clause?.name && names?.elements?.length &&
          names.elements.every(item => item.isTypeOnly))) return;
      if (node.moduleSpecifier) modules.add(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
      modules.add(node.moduleReference.expression.text);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      modules.add(moduleName(node.arguments[0]));
    }
    ts.forEachChild(node, collect);
  }
  collect(parsed);
  if ([...modules].some(name => playwrightModules.has(name))) return 'browser';
  if ([...modules].some(name => vitestModules.has(name))) return 'component';
  return null;
}

// Bind one file at a time. Do not execute test modules or load their dependency trees.
function bindings(file, source) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const fail = (node, message) => {
    const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
    throw new Error(`${file}:${line} ${message}`);
  };
  let checker;
  function declaration(id) {
    checker ??= ts.createProgram([file], { noLib: true, noResolve: true, allowJs: true }, {
      ...ts.createCompilerHost({}), getSourceFile: name => name === file ? parsed : undefined,
    }).getTypeChecker();
    const symbol = ts.isShorthandPropertyAssignment(id.parent)
      ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
    return symbol?.declarations?.length === 1 ? symbol.declarations[0] : undefined;
  }
  function resolve(node, depth = 0, onReference) {
    if (!node || depth > 16) return node;
    node = ts.skipOuterExpressions(node);
    if (ts.isIdentifier(node)) {
      const def = declaration(node);
      if (def && ts.isVariableDeclaration(def) && (def.parent.flags & ts.NodeFlags.Const) && def.initializer) {
        onReference?.(node, def);
        return resolve(def.initializer, depth + 1, onReference);
      }
    }
    return node;
  }
  function moduleName(input, depth = 0) {
    if (!input || depth > 16) return;
    const node = resolve(input);
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) {
      let name = node.head.text;
      for (const span of node.templateSpans) {
        const part = moduleName(span.expression, depth + 1);
        if (part === undefined) return;
        name += part + span.literal.text;
      }
      return name;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = moduleName(node.left, depth + 1), right = moduleName(node.right, depth + 1);
      if (left !== undefined && right !== undefined) return left + right;
    }
  }
  return { parsed, fail, declaration, resolve, moduleName };
}

function analysis(file, source, config = false) {
  const { parsed, fail, declaration, resolve, moduleName } = bindings(file, source);
  if (parsed.parseDiagnostics.length) fail(parsed, 'runner options must parse');
  function policyPath(node) {
    const name = moduleName(node);
    return name && paths.join(paths.dirname(file), name).replace(/\.json$/, '') === 'config/ci/test-runner-timeouts';
  }
  // Only scalar reads from the imported object are safe. Even a const alias
  // could be passed to an arbitrary mutator or written through another require.
  const policies = new Set();
  const scalars = new Map();
  function policyBindings(node) {
    if (ts.isImportDeclaration(node) && policyPath(node.moduleSpecifier)) {
      if (!node.importClause?.name || node.importClause.namedBindings) fail(node, 'use a default timeout policy import');
      policies.add(node.importClause);
    }
    if (ts.isCallExpression(node) && (node.expression.getText() === 'require' ||
        node.expression.kind === ts.SyntaxKind.ImportKeyword) && policyPath(node.arguments[0])) {
      let value = node;
      while (ts.isOuterExpression(value.parent)) value = value.parent;
      const def = value.parent;
      if (node.expression.getText() !== 'require' || declaration(node.expression) ||
          !ts.isVariableDeclaration(def) || !(def.parent.flags & ts.NodeFlags.Const)) {
        fail(node, 'use an immutable timeout policy binding');
      }
      if (ts.isIdentifier(def.name)) policies.add(def);
      else if (ts.isObjectBindingPattern(def.name)) {
        for (const binding of def.name.elements) {
          if (binding.dotDotDotToken || binding.initializer || !ts.isIdentifier(binding.name) ||
              (binding.propertyName && !ts.isIdentifier(binding.propertyName))) fail(binding, 'unproven timeout binding');
          scalars.set(binding, (binding.propertyName || binding.name).text);
        }
      } else fail(def, 'unproven timeout binding');
    }
    ts.forEachChild(node, policyBindings);
  }
  function checkPolicyUse(node) {
    // A second load may return the same mutable object from the module cache.
    if (ts.isPropertyAccessExpression(node) && ['require', 'cache'].includes(node.name.text) &&
        ['module', 'require'].includes(node.expression.getText())) fail(node, 'unproven timeout policy loader');
    if (ts.isIdentifier(node) && node.text === 'require' && ts.isExpressionNode(node) &&
        !(ts.isCallExpression(node.parent) && node.parent.expression === node) &&
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === 'resolve')) {
      fail(node, 'unproven timeout policy loader');
    }
    if (ts.isCallExpression(node) && (node.expression.getText() === 'require' ||
        node.expression.kind === ts.SyntaxKind.ImportKeyword) && moduleName(node.arguments[0]) === undefined) {
      fail(node, 'unproven timeout policy path');
    }
    if (ts.isIdentifier(node) && policies.has(declaration(node)) && declaration(node).name !== node) {
      const read = node.parent;
      if (ts.isSpreadAssignment(read)) return;
      let target = read;
      while (ts.isOuterExpression(target.parent)) target = target.parent;
      if (!ts.isPropertyAccessExpression(read) || read.expression !== node ||
          !Object.hasOwn(caps, read.name.text) || ts.isAssignmentTarget(read) ||
          ts.isDeleteExpression(target.parent)) fail(node, 'timeout policy must be read-only');
    }
    ts.forEachChild(node, checkPolicyUse);
  }
  policyBindings(parsed);
  if (config || policies.size || scalars.size) checkPolicyUse(parsed);
  function policyKey(value) {
    const node = resolve(value);
    if (ts.isIdentifier(node)) return scalars.get(declaration(node));
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) &&
        policies.has(declaration(node.expression))) return node.name.text;
  }
  // Infinity represents a proven positive value without a known ceiling. It
  // becomes safe only inside a clamp with a finite, positive upper bound.
  function positiveGuard(condition, value) {
    if (!ts.isIdentifier(value) || !ts.isBinaryExpression(condition) ||
        condition.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) return false;
    const { left, right } = condition;
    return ts.isCallExpression(left) && left.expression.getText() === 'Number.isFinite' &&
      left.arguments[0]?.getText() === value.text && ts.isBinaryExpression(right) &&
      right.left.getText() === value.text && right.operatorToken.kind === ts.SyntaxKind.GreaterThanToken &&
      right.right.getText() === '0';
  }
  function bound(value, depth = 0) {
    if (!value || depth > 16) return NaN;
    const node = resolve(value);
    const next = child => bound(child, depth + 1);
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isConditionalExpression(node)) {
      const a = next(node.whenTrue), b = next(node.whenFalse);
      return a > 0 && b > 0 ? Math.max(a, b) : NaN;
    }
    const key = policyKey(node);
    if (key) return caps[key];
    if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind === ts.SyntaxKind.BarBarToken && node.left.getText() === 'testInfo.timeout' &&
          next(node.right) > 0) return Infinity;
      const left = next(node.left), right = next(node.right);
      // Only combine positive operands. In particular subtracting an upper
      // bound (or dividing by it) does not produce an upper bound.
      if (!(left > 0 && right > 0)) return NaN;
      if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return left + right;
      if (node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) return left * right;
    }
    if (ts.isCallExpression(node) && node.expression.getText() === 'Math.min' &&
        !declaration(node.expression.expression)) {
      const limits = node.arguments.map(arg => {
        if (ts.isConditionalExpression(node.parent) && node.parent.whenTrue === node &&
            positiveGuard(node.parent.condition, arg)) return Infinity;
        // A local parser can return either a positive finite input or the
        // positive fallback passed by the caller. Verify both return paths.
        if (ts.isCallExpression(arg) && ts.isIdentifier(arg.expression)) {
          const fn = declaration(arg.expression);
          if (fn && ts.isFunctionDeclaration(fn) && fn.body?.statements.length === 2 &&
              ts.isVariableStatement(fn.body.statements[0]) && ts.isReturnStatement(fn.body.statements[1])) {
            const result = fn.body.statements[1].expression;
            if (result && ts.isConditionalExpression(result) && positiveGuard(result.condition, result.whenTrue) &&
                ts.isIdentifier(result.whenFalse) && declaration(result.whenFalse) === fn.parameters[1] &&
                next(arg.arguments[1]) > 0) return Infinity;
          }
        }
        return next(arg);
      });
      return Math.min(...limits);
    }
    return NaN;
  }
  return { parsed, fail, declaration, resolve, bound, policyKey, moduleName };
}

const attempts = new Map([['retry', 0], ['retries', 0], ['repeats', 0], ['repeatEach', 1]]);
function checkAttempt(name, value, fail) {
  if (attempts.has(name) && (!ts.isNumericLiteral(value) || Number(value.text) !== attempts.get(name))) {
    fail(value, `${name} must be the numeric literal ${attempts.get(name)}`);
  }
}

function readerPath(file, from) {
  if (!from.startsWith('.')) return;
  const path = paths.join(paths.dirname(file), from + '.ts');
  if (/^(tests|apps)\/[\w./-]+\.ts$/.test(path)) return path;
}

function inventory(file, source, identify = row => row, read = path => readFileSync(path, 'utf8')) {
  const kind = testKind(file, source);
  if (!kind) return [];
  const context = analysis(file, source);
  const { parsed, fail, declaration, resolve, bound, moduleName } = context;
  const playwright = kind === 'browser' && !detox(file);
  const capMs = caps[`${kind}Ms`];
  const entries = [];
  const occurrences = new Map();
  const scopes = [];
  const info = new Set();
  const contexts = new Set();
  const callbacks = new Set();
  const active = new Set();
  const callbackReads = new Set();
  const withOverrides = new Set();
  let dynamicScope = 0;
  const modifiers = new Set(['each', 'for', 'skipIf', 'runIf']);
  const completion = new Set(['onTestFinished', 'onTestFailed']);
  const hooks = new Set(['beforeAll', 'beforeEach', 'afterEach', 'afterAll', 'aroundEach', 'aroundAll', ...completion]);
  const runners = new Set(['test', 'it', 'describe', 'suite', ...hooks, 'jest', 'vi', 'testInfo', 'testContext', 'testTask', 'mergeTests']);
  const runnerModules = new Set([...vitestModules, ...playwrightModules, '@jest/globals', 'node:test']);
  const globals = new Set(['global', 'globalThis', 'window', 'self']);
  const infoMethods = new Set(['slow', 'setTimeout']);

  // Finish/failure hooks can come from a test context, including the
  // context on a task and destructuring inside a named helper.
  function contextHook(key, receiver) {
    if (kind !== 'component' || !completion.has(key)) return false;
    const obj = resolve(receiver);
    // A locally defined method with the same name is not a runner hook.
    return !obj || !ts.isObjectLiteralExpression(obj) || !obj.properties.some(prop =>
      prop.name?.text === key && (ts.isMethodDeclaration(prop) ||
        (ts.isPropertyAssignment(prop) && callback(prop.initializer))));
  }

  // A snapshot over a private literal key list can only read those keys.
  // Prove that the list has no other uses, including writes through aliases.
  function dataKeys(key) {
    if (!ts.isIdentifier(key) || !ts.isArrayLiteralExpression(key.parent.parent)) return false;
    const param = declaration(key);
    if (!param || !ts.isParameter(param) || !ts.isArrowFunction(param.parent) ||
        param.parent.parameters.length !== 1 || ts.isBlock(param.parent.body)) return false;
    const call = param.parent.parent;
    if (!ts.isCallExpression(call) || call.arguments[0] !== param.parent ||
        !ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'map') return false;
    const receiver = call.expression.expression;
    const list = resolve(receiver);
    if (!ts.isArrayLiteralExpression(list) || !list.elements.every(item =>
      ts.isStringLiteralLike(item) && !runners.has(item.text))) return false;
    const def = ts.isIdentifier(receiver) && declaration(receiver);
    if (!def?.initializer || ts.skipOuterExpressions(def.initializer) !== list) return false;
    function escape(node) {
      if (ts.isIdentifier(node) && node !== receiver && node !== def.name && declaration(node) === def) return true;
      if (ts.isIdentifier(node) && declaration(node) === param && ts.isAssignmentTarget(node)) return true;
      return ts.forEachChild(node, escape);
    }
    return !escape(parsed);
  }

  function contextKey(base, key) {
    if (base[0] === 'testTask' || base[0] === 'testContext') {
      const name = moduleName(key);
      if (name !== undefined) return name;
    }
    fail(key, 'computed runner method');
  }

  function imported(name, key) {
    if (playwrightModules.has(name) && key === 'default') return ['test'];
    return runners.has(key) ? [key] : [];
  }
  function member(base, key) {
    if (base[0] === 'module') {
      if (playwrightModules.has(base[1]) && ['extend', 'describe', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll',
        'only', 'skip', 'fixme', 'fail', 'slow', 'use', 'info', 'setTimeout', 'step'].includes(key)) return ['test', key];
      return imported(base[1], key);
    }
    if (base[0] === 'namespace' && playwright && key === 'default') return ['test'];
    if (base[0] === 'global' || base[0] === 'namespace') {
      return globals.has(key) ? base : imported(undefined, key);
    }
    if (base[0] === 'testTask') return key === 'context' ? ['testContext'] : [];
    if (base[0] === 'testContext') {
      if (key === 'task') return ['testTask'];
      return completion.has(key) ? [key] : [];
    }
    if (base[0] === 'testInfo' && !infoMethods.has(key)) return [];
    return [...base, key];
  }
  // Mock objects, query results and loaded exports are values. Preserve the
  // runner receiver for fluent operations, including timer and module resets.
  const values = new Set(['fn', 'spyOn', 'mocked', 'hoisted', 'requireActual', 'requireMock', 'replaceProperty',
    'getTimerCount', 'getRealSystemTime', 'now', 'waitFor', 'waitUntil', 'importActual', 'importMock']);

  function factoryResult(fn) {
    if (fn && ts.isFunctionDeclaration(fn) && fn.body?.statements.length === 1 &&
        ts.isReturnStatement(fn.body.statements[0])) return fn.body.statements[0].expression;
  }

  function runner(node, depth = 0) {
    if (!node) return [];
    if (depth > 64) fail(node, 'unresolved runner alias chain');
    const next = expr => runner(expr, depth + 1);
    node = ts.skipOuterExpressions(node);
    if (ts.isIdentifier(node)) {
      const def = declaration(node);
      if (info.has(def) || (def && ts.isParameter(def) && def.type?.getText() === 'TestInfo')) return ['testInfo'];
      if (contexts.has(def)) return ['testContext'];
      if (def && ts.isImportClause(def)) return imported(def.parent.moduleSpecifier.text, 'default');
      if (def && ts.isImportSpecifier(def)) {
        return imported(def.parent.parent.parent.moduleSpecifier.text, (def.propertyName || def.name).text);
      }
      if (def && (ts.isNamespaceImport(def) ||
          (ts.isImportEqualsDeclaration(def) && ts.isExternalModuleReference(def.moduleReference)))) {
        const name = ts.isNamespaceImport(def) ? def.parent.parent.moduleSpecifier.text : def.moduleReference.expression.text;
        if (runnerModules.has(name)) return ['module', name];
      }
      if (def && ts.isBindingElement(def)) {
        const chain = [def];
        let owner = def.parent.parent;
        while (ts.isBindingElement(owner)) {
          chain.unshift(owner);
          owner = owner.parent.parent;
        }
        let base = info.has(owner) ? ['testInfo'] : contexts.has(owner) ? ['testContext'] : next(owner.initializer);
        for (const binding of chain) {
          if (binding.dotDotDotToken) continue;
          const name = binding.propertyName || binding.name;
          const key = base.length && ts.isComputedPropertyName(name) ? contextKey(base, name.expression) : name.text;
          if (base.length) base = member(base, key);
          else if (playwright && key === 'setTimeout') base = ['testInfo', key];
          else if (contextHook(key, owner.initializer) || (runners.has(key) && owner.initializer?.expression?.getText() === 'require')) base = [key];
        }
        return base;
      }
      if (def && ts.isVariableDeclaration(def)) return next(def.initializer);
      if (!def && runners.has(node.text)) return [node.text];
      if (!def && globals.has(node.text)) return ['global'];
    }
    if (ts.isAwaitExpression(node)) return next(node.expression);
    if (ts.isConditionalExpression(node) || (ts.isBinaryExpression(node) &&
        [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind))) {
      const canonical = value => next(value).filter(part => !['skip', 'only'].includes(part));
      const a = canonical(node.whenTrue || node.left), b = canonical(node.whenFalse || node.right);
      if (a.join('.') !== b.join('.')) fail(node, 'ambiguous conditional runner');
      return a;
    }
    if (ts.isTaggedTemplateExpression(node)) return next(node.tag);
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || resolve(node.expression).getText() === 'require') {
        const name = moduleName(node.arguments[0]);
        if (runnerModules.has(name)) return ['module', name];
        // Dynamic app imports are common. Recognize runner members on an
        // unresolved namespace without treating every app export as a test.
        if (name === undefined) return ['namespace'];
      }
      if (ts.isIdentifier(node.expression)) {
        const result = factoryResult(declaration(node.expression));
        if (result && ts.isConditionalExpression(result)) return next(result);
      }
      const base = next(node.expression);
      if (base[0] === 'mergeTests') return ['test'];
      if (base.at(-1) === 'info') return ['testInfo'];
      if (base.includes('step')) return []; // The step result is the callback's data.
      if (['jest', 'vi'].includes(base[0])) return values.has(base.at(-1)) ? [] : [base[0]];
      // Calling extend creates another test entry point.
      return base.at(-1) === 'extend' ? base.slice(0, -1) : base;
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const base = next(node.expression);
      const key = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
      if (!base.length) {
        // Named callbacks may be declared before registration or passed through
        // another helper, so their TestInfo parameter can have any name.
        if (contextHook(key.text, node.expression)) return [key.text];
        if (playwright && key.text === 'setTimeout' &&
            !['window', 'globalThis', 'global'].includes(node.expression.getText())) return ['testInfo', key.text];
        return [];
      }
      if (base[0] === 'global' && (ts.isDeleteExpression(node.parent) || ts.isAssignmentTarget(node))) {
        if (runners.has(key.text)) fail(node, 'mutable global runner');
        return [];
      }
      if (ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(key)) {
        if (base[0] === 'global' && dataKeys(key)) return [];
        return member(base, contextKey(base, key));
      }
      if (base[0] === 'module' && key.text === 'then') fail(node, 'await runner imports before use');
      if (['bind', 'apply', 'call'].includes(key.text)) fail(node, 'indirect runner invocation');
      return member(base, key.text);
    }
    return [];
  }

  // The CommonJS export is both the namespace and the callable test.
  function callPath(node) {
    const path = runner(node.expression);
    if (path[0] === 'module' && playwrightModules.has(path[1])) return ['test'];
    return path;
  }

  function callback(arg) {
    const value = resolve(arg);
    if (!value) return;
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return value;
    if (ts.isIdentifier(value)) {
      const def = declaration(value);
      if (def && ts.isFunctionDeclaration(def)) return def;
    }
  }

  function registration(node, path) {
    const member = path.at(-1);
    return runners.has(path[0]) && !['jest', 'vi', 'testInfo', 'testContext', 'testTask', 'mergeTests'].includes(path[0]) &&
      !['extend', 'use', 'info', 'step', 'configure', 'setConfig',
        'scoped', 'setTimeout', 'slow', 'retryTimes'].includes(member) &&
      !(modifiers.has(member) && !producedRunner(resolve(node.expression)));
  }

  function producedRunner(node) {
    if (ts.isConditionalExpression(node)) return producedRunner(node.whenTrue) && producedRunner(node.whenFalse);
    return ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node);
  }

  // A fixture receives TestInfo in slot three. Keep the option tuple and
  // callback together, including when a named fixture is registered twice.
  const fixtures = new Map();
  const fixtureBindings = new Set();
  const fixtureReads = new Set();
  function primitive(input, depth = 0) {
    if (depth > 16) return false;
    const value = resolve(input);
    const scalar = child => primitive(child, depth + 1);
    if (ts.isConditionalExpression(value)) return scalar(value.whenTrue) && scalar(value.whenFalse);
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken) return true;
    if (ts.isBinaryExpression(value) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]
      .includes(value.operatorToken.kind)) return scalar(value.left) && scalar(value.right);
    if (ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) {
      const env = value.expression;
      return ts.isPropertyAccessExpression(env) && env.name.text === 'env' && ts.isIdentifier(env.expression) &&
        env.expression.text === 'process' && !declaration(env.expression);
    }
    return ts.isLiteralExpression(value) || ts.isTemplateExpression(value) ||
      [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(value.kind) ||
      (ts.isIdentifier(value) && value.text === 'undefined' && !declaration(value));
  }

  function fixtureValue(input) {
    const refs = [];
    const value = resolve(input, 0, (id, def) => refs.push([id, def]));
    if (!primitive(value)) {
      for (const [id, def] of refs) {
        fixtureBindings.add(def);
        fixtureReads.add(id);
      }
    }
    return value;
  }

  function indexFixtures(node) {
    if (node.arguments.length !== 1) fail(node, 'use one fixture object');
    const bag = fixtureValue(node.arguments[0]);
    if (!ts.isObjectLiteralExpression(bag)) fail(bag, 'unproven fixture object');
    const items = [];
    for (const prop of bag.properties) {
      if (!(ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) ||
          ts.isComputedPropertyName(prop.name) || prop.name.text === '__proto__') fail(prop, 'unproven fixture key');
      let input = ts.isMethodDeclaration(prop) ? prop : prop.initializer || prop.name;
      let value = fixtureValue(input);
      let opts;
      if (ts.isArrayLiteralExpression(value)) {
        if (value.elements.some(ts.isSpreadElement)) fail(value, 'unproven fixture tuple');
        if (value.elements.length === 2) {
          const second = fixtureValue(value.elements[1]);
          if (!primitive(second)) {
            opts = second;
            input = value.elements[0];
            value = fixtureValue(input);
          }
        }
      }
      const fn = ts.isMethodDeclaration(value) ? value : callback(value);
      if (fn) {
        callbacks.add(fn);
        callbackReads.add(ts.skipOuterExpressions(input));
        if (fn.parameters[2]) info.add(fn.parameters[2]);
      } else if (!primitive(value) && !ts.isObjectLiteralExpression(value) && !ts.isArrayLiteralExpression(value)) {
        fail(value, 'unproven fixture value');
      }
      items.push({ name: prop.name.text, fn, opts });
    }
    fixtures.set(node, items);
  }

  // Index callback arguments before visiting any bodies. Named declarations
  // can precede or follow their registrations and can be registered repeatedly.
  function index(node) {
    if (ts.isCallExpression(node)) {
      const path = callPath(node);
      if (playwright && ['extend', 'use'].includes(path.at(-1))) indexFixtures(node);
      if (!registration(node, path)) return ts.forEachChild(node, index);
      if (playwright && ['test', 'describe', 'only', 'parallel', 'serial', 'beforeAll', 'beforeEach', 'afterAll', 'afterEach']
        .includes(path.at(-1)) && !callback(node.arguments.at(-1))) fail(node, 'unproven runner callback');
      for (const arg of node.arguments) {
        const fn = callback(arg);
        if (!fn) continue;
        callbacks.add(fn);
        callbackReads.add(ts.skipOuterExpressions(arg));
        if (playwright && fn.parameters[1]) info.add(fn.parameters[1]);
        if (kind === 'component' && !path.includes('each') && !['suite', 'describe'].includes(path[0])) {
          const param = fn.parameters[path.includes('for') || path.at(-1) === 'aroundEach' ? 1 : 0];
          if (param) contexts.add(param);
        }
      }
    }
    ts.forEachChild(node, index);
  }

  // Existing helpers consume project data for diagnostics. Only pass
  // TestInfo to a statically bound reader, never through another forwarder.
  // Check direct relative TS exports in the same revision as the caller.
  const readers = new Set();
  function verifyInfoReader(call, position) {
    const callee = resolve(call.expression);
    const def = ts.isIdentifier(callee) && declaration(callee);
    let fn = callback(callee), scope = context;
    if (def && ts.isImportSpecifier(def)) {
      const from = def.parent.parent.parent.moduleSpecifier.text;
      const path = readerPath(file, from);
      if (!path) fail(call, 'unproven TestInfo import');
      scope = analysis(path, read(path));
      fn = scope.parsed.statements.find(item => ts.isFunctionDeclaration(item) &&
        item.name?.text === (def.propertyName || def.name).text &&
        item.modifiers?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword));
    }
    const param = fn?.parameters[position];
    if (!fn?.body || !param || !ts.isIdentifier(param.name) || param.dotDotDotToken ||
        call.arguments.some(ts.isSpreadElement)) fail(call, 'unproven TestInfo forwarder');
    if (readers.has(param)) return;
    function inspect(node) {
      if (ts.isIdentifier(node) && node.text === 'arguments') scope.fail(node, 'unproven TestInfo arguments');
      if (ts.isIdentifier(node) && scope.declaration(node) === param && node !== param.name) {
        const parent = node.parent;
        if (!ts.isPropertyAccessExpression(parent) || parent.expression !== node ||
            !['project', 'config', 'title', 'timeout'].includes(parent.name.text) || ts.isAssignmentTarget(parent)) {
          scope.fail(node, 'only forward TestInfo for data reads');
        }
      }
      ts.forEachChild(node, inspect);
    }
    if (ts.isFunctionDeclaration(fn)) {
      function checkWrites(node) {
        if (ts.isIdentifier(node) && ts.isAssignmentTarget(node) && scope.declaration(node) === fn) {
          scope.fail(node, 'mutable TestInfo reader');
        }
        ts.forEachChild(node, checkWrites);
      }
      checkWrites(scope.parsed);
    }
    inspect(fn);
    readers.add(param);
  }

  // A runner can be invoked, qualified or given another immutable name.
  // Reject other uses at the reference itself, even when a later call has
  // no statically identifiable callee (assignment, object storage, wrapper).
  function checkReference(node) {
    if (ts.isIdentifier(node)) {
      if (!(ts.isExpressionNode(node) || ts.isShorthandPropertyAssignment(node.parent)) ||
          ts.isQualifiedName(node.parent) || ts.isTypeQueryNode(node.parent) ||
          (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) return;
      if (node.text === 'arguments' && (playwright || kind === 'component')) {
        let owner = node.parent;
        while (owner && (!ts.isFunctionLike(owner) || ts.isArrowFunction(owner))) owner = owner.parent;
        if (active.has(owner)) fail(node, 'use explicit runner callback parameters');
      }
      if (fixtureBindings.size && fixtureBindings.has(declaration(node)) && !fixtureReads.has(node)) {
        fail(node, 'fixture settings escape their registration');
      }
      if (ts.isAssignmentTarget(node) && callbacks.has(declaration(node))) fail(node, 'mutable runner callback');
    } else if (ts.isCallExpression(node)) {
      const callee = runner(node.expression);
      if (callee.at(-1) === 'extend' && ts.isExpressionStatement(node.parent)) return;
      if (['jest', 'vi'].includes(callee[0])) {
        if (values.has(callee.at(-1)) || callee.at(-1).endsWith('Async')) return;
        let result = node;
        while (ts.isAwaitExpression(result.parent) || ts.isOuterExpression(result.parent)) result = result.parent;
        if (ts.isExpressionStatement(result.parent) || (ts.isArrowFunction(result.parent) &&
            ts.isCallExpression(result.parent.parent) && result.parent.parent.arguments.includes(result.parent))) return;
      } else if (callee.length && callee[0] !== 'mergeTests' && callee.at(-1) !== 'extend' && callee.at(-1) !== 'info' &&
          !(modifiers.has(callee.at(-1)) && !registration(node, callee))) return;
    } else if (!(ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) ||
        !['global', 'namespace'].includes(runner(node.expression)[0])) return;
    const path = runner(node);
    if (path[0] === 'global' || path[0] === 'namespace') {
      let value = node;
      while (ts.isOuterExpression(value.parent) || ts.isAwaitExpression(value.parent)) value = value.parent;
      const parent = value.parent;
      if (path[0] === 'global' && ts.isVariableDeclaration(parent) && !(parent.parent.flags & ts.NodeFlags.Const)) {
        fail(node, 'mutable global alias');
      }
      if (ts.isBinaryExpression(parent) && ts.isAssignmentOperator(parent.operatorToken.kind) && parent.right === value) {
        const target = parent.left;
        if ((path[0] === 'global' && ts.isIdentifier(target)) || (ts.isObjectLiteralExpression(target) &&
            target.properties.some(prop => runners.has(prop.name?.text) || ts.isSpreadAssignment(prop)))) {
          fail(node, 'mutable runner assignment');
        }
      }
      return;
    }
    if (!runners.has(path[0]) && path[0] !== 'module') return;
    let value = node;
    for (;;) {
      const parent = value.parent;
      if (ts.isOuterExpression(parent) || ts.isAwaitExpression(parent) ||
          (ts.isBinaryExpression(parent) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(parent.operatorToken.kind)) ||
          (ts.isConditionalExpression(parent) && parent.condition !== value)) {
        value = parent;
      } else if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === value) {
        const parts = runner(parent);
        if (!parts.length || (parts.at(-1) === 'info' && !playwright)) return;
        if (['jest', 'vi', 'testInfo'].includes(parts[0]) &&
            !['slow', 'setTimeout', 'retryTimes', 'setConfig', 'scoped'].includes(parts.at(-1))) return;
        value = parent;
      } else break;
    }
    const parent = value.parent;
    if ((ts.isCallExpression(parent) && parent.expression === value) ||
        (ts.isTaggedTemplateExpression(parent) && parent.tag === value)) return;
    if (ts.isVariableDeclaration(parent) && parent.initializer === value && (parent.parent.flags & ts.NodeFlags.Const)) {
      runner(value);
      return;
    }
    // Jest suite selectors do not take a deadline. A harness can return
    // describe or describe.skip, but must not export a case or hook this way.
    if (kind === 'integration' && ts.isPropertyAssignment(parent) &&
        ts.isReturnStatement(parent.parent.parent) && ts.isConditionalExpression(value) &&
        runner(value).join('.') === 'describe') return;
    if (ts.isReturnStatement(parent) && ts.isConditionalExpression(value) &&
        factoryResult(parent.parent.parent) === value && runner(value).length) return;
    if (ts.isCallExpression(parent) && runner(parent.expression)[0] === 'mergeTests' &&
        runner(value)[0] === 'test') return;
    if (path[0] === 'testInfo' && path.length === 1 && value === node && ts.isCallExpression(parent)) {
      return verifyInfoReader(parent, parent.arguments.indexOf(node));
    }
    fail(node, 'runner reference requires a direct call or immutable alias');
  }

  function identity(node, path, hook) {
    // Playwright hooks optionally take a title before the callback. The
    // second argument of a Jest hook is its deadline, never a title.
    const titled = !hook || (playwright && node.arguments.length > 1);
    const title = titled ? resolve(node.arguments[0]) : undefined;
    if (titled && (!title || !ts.isStringLiteralLike(title))) return;
    if (!path.some(part => modifiers.has(part))) return [path, title?.text];
    // Preserve the ordered rows including duplicates. Referenced tables may
    // be mutable, so only inline literal data has a stable local identity.
    const factory = resolve(node.expression);
    if (ts.isCallExpression(factory) && factory.arguments.length === 1) {
      const table = factory.arguments[0];
      if (ts.isArrayLiteralExpression(table) && table.elements.every(item =>
        ts.isNumericLiteral(item) || ts.isStringLiteralLike(item))) return [path, title?.text, table.getText()];
    }
  }

  function occurrence(key) {
    const id = JSON.stringify([scopes, key]);
    const index = occurrences.get(id) || 0;
    occurrences.set(id, index + 1);
    return [key, index];
  }
  function record(node, deadline, label) {
    if (file === bootstrap) fail(node, 'the bootstrap cannot override Jest timeouts');
    const position = occurrence(label);
    const ms = bound(deadline);
    if (Number.isFinite(ms) && ms > 0 && ms <= capMs) return;
    for (const fn of active) withOverrides.add(fn);
    const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
    entries.push(identify({
      test: `${file}:${line} :: ${label}`,
      kind, metric: 'timeout',
      ...(Number.isFinite(ms) && ms > 0
        ? { configured_s: ms / 1000 }
        : { expression: deadline?.getText(parsed).replace(/\s+/g, ' ') || label }),
      cap_s: capMs / 1000,
    }, JSON.stringify([scopes, position, dynamicScope ? source : null])));
  }

  function options(node, arg, label) {
    // Only inline option bags are immutable at the call site. A const binding
    // to an object does not prevent subsequent changes through another alias.
    const object = ts.skipOuterExpressions(arg);
    if (!ts.isObjectLiteralExpression(object)) fail(arg, 'unproven runner options');
    for (const property of object.properties) {
      if (!ts.isPropertyAssignment(property) || ts.isComputedPropertyName(property.name)) {
        fail(property, 'use explicit runner options without spreads or computed keys');
      }
      const name = property.name.text;
      if (name === '__proto__') fail(property, 'inherited runner options');
      checkAttempt(name, property.initializer, fail);
      if (['timeout', 'testTimeout', 'hookTimeout'].includes(name)) record(node, property.initializer, label);
    }
  }

  function visitCallback(node, fn) {
    if (!fn) return;
    if (active.has(fn)) fail(node, 'recursive runner callback');
    active.add(fn);
    ts.forEachChild(fn, visit);
    active.delete(fn);
  }

  function visit(node) {
    if (callbacks.has(node)) return;
    checkReference(node);
    // Registration counts inside arbitrary helpers or loops can depend on
    // distant inputs. Fail closed on edits to files with such exceptions.
    if (ts.isFunctionLike(node) || ts.isIterationStatement(node, false)) {
      dynamicScope++;
      ts.forEachChild(node, visit);
      dynamicScope--;
      return;
    }
    if (!ts.isCallExpression(node)) return ts.forEachChild(node, visit);
    const path = callPath(node);
    const root = path[0], member = path.at(-1);
    if (!runners.has(root)) return ts.forEachChild(node, visit);
    const args = node.arguments;
    const label = node.expression.getText(parsed);
    if (args.some(ts.isSpreadElement) && !['jest', 'vi'].includes(root)) fail(node, 'unproven runner arguments');
    if (member === 'retryTimes') fail(node, 'runner retries are disabled');
    if (fixtures.has(node)) {
      scopes.push(occurrence(path));
      for (const { name, fn, opts } of fixtures.get(node)) {
        scopes.push(occurrence(name));
        if (opts) options(node, opts, name + ' fixture timeout');
        visitCallback(node, fn);
        scopes.pop();
      }
      scopes.pop();
    } else if (member === 'setTimeout') record(node, args[0], label);
    else if (member === 'slow') record(node, null, 'test.slow() triples the active test timeout');
    else if (['configure', 'setConfig', 'scoped'].includes(member) && args.length) {
      options(node, args[0], label + ' timeout');
    } else if (registration(node, path)) {
      const hook = hooks.has(member);
      const id = identity(node, path, hook);
      if (!id) dynamicScope++;
      scopes.push(occurrence(id));
      if (playwright) {
        if (!hook && args.length === 3) options(node, args[1], label + ' timeout');
      } else if (hook) {
        if (args.length > 1) {
          if (ts.isObjectLiteralExpression(resolve(args[1]))) fail(args[1], 'expected a positional hook timeout');
          record(node, args[1], member + ' timeout');
        }
      } else {
        for (const arg of args.slice(1)) {
          if (callback(arg)) continue;
          const value = resolve(arg);
          if (ts.isObjectLiteralExpression(value) || (arg === args[1] && args.length === 3 && callback(args[2]))) {
            options(node, arg, root + ' timeout');
          } else if (arg !== args[1]) record(node, arg, root + ' timeout');
        }
      }
      for (const arg of args) visitCallback(node, callback(arg));
      ts.forEachChild(node, visit);
      scopes.pop();
      if (!id) dynamicScope--;
      return;
    }
    ts.forEachChild(node, visit);
  }
  // An extra use of a named body outside registration (for example inside
  // another callback) could run its deadline again without adding a row.
  function checkCallbackUse(node) {
    if (ts.isIdentifier(node) && (ts.isExpressionNode(node) || ts.isShorthandPropertyAssignment(node.parent)) &&
        !callbackReads.has(node) && withOverrides.has(callback(node))) {
      const parent = node.parent;
      if (!ts.isVariableDeclaration(parent) || parent.initializer !== node || !(parent.parent.flags & ts.NodeFlags.Const)) {
        fail(node, 'register timeout callbacks directly');
      }
    }
    ts.forEachChild(node, checkCallbackUse);
  }
  index(parsed);
  visit(parsed);
  if (withOverrides.size) checkCallbackUse(parsed);
  return entries;
}

module.exports = { inventory, testKind, runtimeKind, sourceFile, analysis, checkAttempt, bootstrap, readerPath };
