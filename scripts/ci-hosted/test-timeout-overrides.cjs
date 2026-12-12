'use strict';

const ts = require('typescript');
const { posix: paths } = require('node:path');
const caps = require('../../config/ci/test-runner-timeouts.json');

function testKind(file, source) {
  if (!/\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/.test(file)) return null;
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
  function resolve(node, depth = 0) {
    if (!node || depth > 16) return node;
    node = ts.skipOuterExpressions(node);
    if (ts.isIdentifier(node)) {
      const def = declaration(node);
      if (def && ts.isVariableDeclaration(def) && (def.parent.flags & ts.NodeFlags.Const) && def.initializer) {
        return resolve(def.initializer, depth + 1);
      }
    }
    return node;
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
    if (ts.isPropertyAccessExpression(node) && node.expression.getText() === 'testTimeouts') {
      const def = declaration(node.expression);
      const module = def && ts.isImportClause(def) ? def.parent.moduleSpecifier : undefined;
      const loader = resolve(node.expression);
      const modulePath = module || (ts.isCallExpression(loader) && loader.expression.getText() === 'require' && loader.arguments[0]);
      if (modulePath && ts.isStringLiteral(modulePath) &&
          paths.join(paths.dirname(file), modulePath.text) === 'config/ci/test-runner-timeouts.json') {
        return caps[node.name.text];
      }
    }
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
  return { parsed, fail, declaration, resolve, bound };
}

const attempts = new Map([['retry', 0], ['retries', 0], ['repeats', 0], ['repeatEach', 1]]);
function checkAttempt(name, value, fail) {
  if (attempts.has(name) && (!ts.isNumericLiteral(value) || Number(value.text) !== attempts.get(name))) {
    fail(value, `${name} must be the numeric literal ${attempts.get(name)}`);
  }
}

function inventory(file, source, identify = row => row) {
  const kind = testKind(file, source);
  if (!kind) return [];
  const { parsed, fail, declaration, resolve, bound } = analysis(file, source);
  const capMs = caps[`${kind}Ms`];
  const entries = [];
  const occurrences = new Map();
  const scopes = [];
  const info = new Set();
  const runners = new Set(['test', 'it', 'describe', 'suite', 'beforeAll', 'beforeEach', 'afterEach', 'afterAll', 'jest', 'vi', 'testInfo']);

  function runner(node, depth = 0) {
    if (!node || depth > 12) return [];
    const next = expr => runner(expr, depth + 1);
    node = ts.skipOuterExpressions(node);
    if (ts.isIdentifier(node)) {
      const def = declaration(node);
      if (info.has(def) || (def && ts.isParameter(def) && def.type?.getText() === 'TestInfo')) return ['testInfo'];
      if (def && ts.isImportSpecifier(def)) {
        const name = (def.propertyName || def.name).text;
        if (runners.has(name)) return [name];
      }
      if (def && ts.isNamespaceImport(def) && /^(vitest|@playwright\/test|@jest\/globals)$/.test(def.parent.parent.moduleSpecifier.text)) return ['module'];
      if (def && ts.isBindingElement(def)) {
        if (def.propertyName && ts.isComputedPropertyName(def.propertyName) && next(def.parent.parent.initializer).length) {
          fail(def, 'computed runner binding');
        }
        const key = (def.propertyName || def.name).text;
        if (kind === 'browser' && key === 'setTimeout') return ['testInfo', key];
        const base = next(def.parent.parent.initializer);
        if (base.length && base[0] !== 'module') return [...base, key];
        if (runners.has(key)) return [key];
      }
      if (runners.has(node.text)) return [node.text];
      if (def && ts.isVariableDeclaration(def) && def.initializer) return next(def.initializer);
    }
    if (ts.isTaggedTemplateExpression(node)) return next(node.tag);
    if (ts.isCallExpression(node)) {
      if (node.expression.getText() === 'require' && /^(vitest|@playwright\/test|@jest\/globals)$/.test(node.arguments[0]?.text)) return ['module'];
      const base = next(node.expression);
      if (['jest', 'vi'].includes(base[0]) && !['mock', 'unmock'].includes(base.at(-1))) return [];
      // Calling extend creates another test entry point.
      return base.at(-1) === 'extend' ? base.slice(0, -1) : base;
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const base = next(node.expression);
      const key = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
      if (!base.length) {
        // Named callbacks may be declared before registration or passed through
        // another helper, so their TestInfo parameter can have any name.
        if (kind === 'browser' && key.text === 'setTimeout' &&
            !['window', 'globalThis', 'global'].includes(node.expression.getText())) return ['testInfo', key.text];
        return [];
      }
      if (ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(key)) fail(node, 'computed runner method');
      return base[0] === 'module' ? [key.text] : [...base, key.text];
    }
    return [];
  }

  function occurrence(key) {
    const id = JSON.stringify([scopes, key]);
    const index = occurrences.get(id) || 0;
    occurrences.set(id, index + 1);
    return [key, index];
  }
  function record(node, deadline, label) {
    const position = occurrence(label);
    const ms = bound(deadline);
    if (Number.isFinite(ms) && ms > 0 && ms <= capMs) return;
    const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
    entries.push(identify({
      test: `${file}:${line} :: ${label}`,
      kind, metric: 'timeout',
      ...(Number.isFinite(ms) && ms > 0
        ? { configured_s: ms / 1000 }
        : { expression: deadline?.getText(parsed).replace(/\s+/g, ' ') || label }),
      cap_s: capMs / 1000,
    }, JSON.stringify([scopes, position])));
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
    if (ts.isFunctionDeclaration(node) || (ts.isVariableDeclaration(node) && node.initializer &&
        ts.isFunctionLike(node.initializer))) {
      scopes.push(occurrence(['function', node.name?.getText()]));
      ts.forEachChild(node, visit);
      scopes.pop();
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
    } else if (!['jest', 'vi', 'testInfo'].includes(root) &&
        !['extend', 'use', 'info', 'step', 'onTestFinished', 'onTestFailed'].includes(member) &&
        !(ts.isPropertyAccessExpression(node.expression) && ['each', 'for', 'skipIf', 'runIf'].includes(member))) {
      const hook = /^(before|after)(Each|All)$/.test(member);
      const title = hook ? '' : resolve(args[0])?.getText(parsed);
      scopes.push(occurrence([path, title]));
      const start = hook ? 0 : 1;
      if (kind === 'browser') {
        if (!hook && args.length === 3 && ['test', 'describe', 'only'].includes(member)) {
          options(node, args[1], label + ' timeout');
        }
        for (const arg of args) {
          const fn = resolve(arg);
          if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
            if (fn.parameters[1]) info.add(fn.parameters[1]);
          }
        }
      } else {
        for (const arg of args.slice(start)) {
          const value = resolve(arg);
          if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) continue;
          if (ts.isObjectLiteralExpression(value) || (!hook && arg === args[start] && args.length === 3 &&
              ts.isFunctionLike(resolve(args[start + 1])))) {
            options(node, arg, root + ' timeout');
          } else if (arg !== args[start]) record(node, arg, root + ' timeout');
        }
      }
      ts.forEachChild(node, visit);
      scopes.pop();
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return entries;
}

module.exports = { inventory, testKind, analysis, checkAttempt };
