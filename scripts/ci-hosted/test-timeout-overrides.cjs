'use strict';

const ts = require('typescript');
const { readFileSync } = require('node:fs');
const { posix: paths } = require('node:path');
const caps = require('../../config/ci/test-runner-timeouts.json');
const bootstrap = 'config/tooling/jest.bootstrap.js';
const detox = file => file.startsWith('tests/e2e/fieldops-e2e-detox/');

function testKind(file, source) {
  if (file === bootstrap) return 'integration';
  if (!/\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/.test(file)) return null;
  if (detox(file)) return 'browser';
  if (file.startsWith('tests/integration/')) return 'integration';
  if (/^tests\/(?:unit|quality)\//.test(file)) return 'unit';
  if (/^(?:tests\/ui|apps\/console-v2\/(?:src|scripts))\//.test(file) ||
      /from ['"]vitest['"]/.test(source)) return 'component';
  if (/['"]@playwright\/test['"]/.test(source) ||
      /^(?:tests\/(?:e2e|landing-e2e|fieldops-e2e|preview-sweep|speed-e2e)|apps\/console-v2\/tests)\//.test(file)) return 'browser';
  return null;
}

// Bind one file at a time. Do not execute test modules or load their dependency trees.
function analysis(file, source) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const fail = (node, message) => {
    const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
    throw new Error(`${file}:${line} ${message}`);
  };
  if (parsed.parseDiagnostics.length) fail(parsed, 'runner options must parse');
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
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = moduleName(node.left, depth + 1), right = moduleName(node.right, depth + 1);
      if (left !== undefined && right !== undefined) return left + right;
    }
  }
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
  if (policies.size || scalars.size) checkPolicyUse(parsed);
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
  const callbacks = new Set();
  const active = new Set();
  const callbackReads = new Set();
  const withOverrides = new Set();
  let dynamicScope = 0;
  const modifiers = new Set(['each', 'for', 'skipIf', 'runIf']);
  const runners = new Set(['test', 'it', 'describe', 'suite', 'beforeAll', 'beforeEach', 'afterEach', 'afterAll', 'jest', 'vi', 'testInfo']);

  const runnerModules = new Set(['vitest', '@playwright/test', '@jest/globals', 'node:test']);
  const globals = new Set(['global', 'globalThis', 'window', 'self']);
  const infoMethods = new Set(['slow', 'setTimeout']);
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
      if (def && ts.isImportSpecifier(def)) {
        const name = (def.propertyName || def.name).text;
        if (runners.has(name)) return [name];
      }
      if (def && ts.isNamespaceImport(def) && runnerModules.has(def.parent.parent.moduleSpecifier.text)) return ['module'];
      if (def && ts.isBindingElement(def)) {
        if (def.propertyName && ts.isComputedPropertyName(def.propertyName) &&
            (info.has(def.parent.parent) || next(def.parent.parent.initializer).length)) {
          fail(def, 'computed runner binding');
        }
        const key = (def.propertyName || def.name).text;
        if (playwright && (key === 'setTimeout' || (info.has(def.parent.parent) && infoMethods.has(key)))) return ['testInfo', key];
        const base = next(def.parent.parent.initializer);
        if (['global', 'namespace', 'module'].includes(base[0])) return runners.has(key) ? [key] : [];
        if (base.length) return [...base, key];
        if (runners.has(key) && def.parent.parent.initializer?.expression?.getText() === 'require') return [key];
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
        if (runnerModules.has(name)) return ['module'];
        // Dynamic app imports are common. Recognize runner members on an
        // unresolved namespace without treating every app export as a test.
        if (name === undefined) return ['namespace'];
      }
      if (ts.isIdentifier(node.expression)) {
        const result = factoryResult(declaration(node.expression));
        if (result && ts.isConditionalExpression(result)) return next(result);
      }
      const base = next(node.expression);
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
        if (playwright && key.text === 'setTimeout' &&
            !['window', 'globalThis', 'global'].includes(node.expression.getText())) return ['testInfo', key.text];
        return [];
      }
      if (base[0] === 'global' && (ts.isDeleteExpression(node.parent) || ts.isAssignmentTarget(node))) {
        if (runners.has(key.text)) fail(node, 'mutable global runner');
        return [];
      }
      if (ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(key)) fail(node, 'computed runner method');
      if (base[0] === 'global' || base[0] === 'namespace') {
        return globals.has(key.text) ? base : runners.has(key.text) ? [key.text] : [];
      }
      if (base[0] === 'module' && key.text === 'then') fail(node, 'await runner imports before use');
      if (['bind', 'apply', 'call'].includes(key.text)) fail(node, 'indirect runner invocation');
      if (base[0] === 'testInfo' && !infoMethods.has(key.text)) return [];
      return base[0] === 'module' ? [key.text] : [...base, key.text];
    }
    return [];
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
    return runners.has(path[0]) && !['jest', 'vi', 'testInfo'].includes(path[0]) &&
      !['extend', 'use', 'info', 'step', 'onTestFinished', 'onTestFailed', 'configure', 'setConfig',
        'scoped', 'setTimeout', 'slow', 'retryTimes'].includes(member) &&
      !(modifiers.has(member) && !producedRunner(resolve(node.expression)));
  }

  function producedRunner(node) {
    if (ts.isConditionalExpression(node)) return producedRunner(node.whenTrue) && producedRunner(node.whenFalse);
    return ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node);
  }

  // Index callback arguments before visiting any bodies. Named declarations
  // can precede or follow their registrations and can be registered repeatedly.
  function index(node) {
    if (ts.isCallExpression(node)) {
      const path = runner(node.expression);
      if (!registration(node, path)) return ts.forEachChild(node, index);
      if (playwright && ['test', 'describe', 'only', 'parallel', 'serial', 'beforeAll', 'beforeEach', 'afterAll', 'afterEach']
        .includes(path.at(-1)) && !callback(node.arguments.at(-1))) fail(node, 'unproven runner callback');
      for (const arg of node.arguments) {
        const fn = callback(arg);
        if (!fn) continue;
        callbacks.add(fn);
        callbackReads.add(ts.skipOuterExpressions(arg));
        if (playwright && fn.parameters[1]) info.add(fn.parameters[1]);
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
      if (ts.isAssignmentTarget(node) && callbacks.has(declaration(node))) fail(node, 'mutable runner callback');
    } else if (ts.isCallExpression(node)) {
      const callee = runner(node.expression);
      if (['jest', 'vi'].includes(callee[0])) {
        if (values.has(callee.at(-1)) || callee.at(-1).endsWith('Async')) return;
        let result = node;
        while (ts.isAwaitExpression(result.parent) || ts.isOuterExpression(result.parent)) result = result.parent;
        if (ts.isExpressionStatement(result.parent) || (ts.isArrowFunction(result.parent) &&
            ts.isCallExpression(result.parent.parent) && result.parent.parent.arguments.includes(result.parent))) return;
      } else if (callee.length && callee.at(-1) !== 'extend' && callee.at(-1) !== 'info' &&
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
    if (ts.isReturnStatement(parent) && ts.isConditionalExpression(value) &&
        factoryResult(parent.parent.parent) === value && runner(value).length) return;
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
    const path = runner(node.expression);
    const root = path[0], member = path.at(-1);
    if (!runners.has(root)) return ts.forEachChild(node, visit);
    const args = node.arguments;
    const label = node.expression.getText(parsed);
    if (args.some(ts.isSpreadElement) && !['jest', 'vi'].includes(root)) fail(node, 'unproven runner arguments');
    if (member === 'retryTimes') fail(node, 'runner retries are disabled');
    if (member === 'setTimeout') record(node, args[0], label);
    else if (member === 'slow') record(node, null, 'test.slow() triples the active test timeout');
    else if (['configure', 'setConfig', 'scoped'].includes(member) && args.length) {
      options(node, args[0], label + ' timeout');
    } else if (registration(node, path)) {
      const hook = /^(before|after)(Each|All)$/.test(member);
      const id = identity(node, path, hook);
      if (!id) dynamicScope++;
      scopes.push(occurrence(id));
      const start = hook ? 0 : 1;
      if (playwright) {
        if (!hook && args.length === 3) options(node, args[1], label + ' timeout');
      } else {
        for (const arg of args.slice(start)) {
          if (callback(arg)) continue;
          const value = resolve(arg);
          if (ts.isObjectLiteralExpression(value) || (!hook && arg === args[start] && args.length === 3 &&
              callback(args[start + 1]))) {
            options(node, arg, root + ' timeout');
          } else if (arg !== args[start]) record(node, arg, root + ' timeout');
        }
      }
      for (const arg of args) {
        const fn = callback(arg);
        if (!fn) continue;
        if (active.has(fn)) fail(node, 'recursive runner callback');
        active.add(fn);
        ts.forEachChild(fn, visit);
        active.delete(fn);
      }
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

module.exports = { inventory, testKind, analysis, checkAttempt, bootstrap, readerPath };
