'use strict';

const ts = require('typescript');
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

function callRoot(node) {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isTaggedTemplateExpression(node)) return callRoot(node.tag);
  if (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    return callRoot(node.expression);
  }
  return '';
}

function timeoutOptions(node) {
  return node && ts.isObjectLiteralExpression(node) ? node.properties
    .filter(property => ts.isPropertyAssignment(property) && property.name.text === 'timeout')
    .map(property => property.initializer) : [];
}

function inventory(file, source) {
  const kind = testKind(file, source);
  if (!kind) return [];
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const capMs = caps[`${kind}Ms`];
  const constants = new Map(parsed.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations])
    .filter(declaration => ts.isIdentifier(declaration.name) && declaration.initializer)
    .map(declaration => [declaration.name.text, declaration.initializer]));
  const entries = [];

  function upperBound(node, depth = 0) {
    if (!node || depth > 10) return NaN;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isParenthesizedExpression(node)) return upperBound(node.expression, depth + 1);
    if (ts.isIdentifier(node)) return upperBound(constants.get(node.text), depth + 1);
    if (ts.isBinaryExpression(node)) {
      const left = upperBound(node.left, depth + 1);
      const right = upperBound(node.right, depth + 1);
      switch (node.operatorToken.kind) {
        case ts.SyntaxKind.PlusToken: return left + right;
        case ts.SyntaxKind.MinusToken: return left - right;
        case ts.SyntaxKind.AsteriskToken: return left * right;
        case ts.SyntaxKind.SlashToken: return left / right;
      }
    }
    if (ts.isCallExpression(node) && node.expression.getText(parsed) === 'Math.min') {
      const limits = node.arguments.map(argument => upperBound(argument, depth + 1)).filter(Number.isFinite);
      return limits.length ? Math.min(...limits) : NaN;
    }
    return NaN;
  }

  function record(node, deadline, label) {
    const ms = upperBound(deadline);
    if (Number.isFinite(ms) && ms > 0 && ms <= capMs) return;
    const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
    entries.push({
      test: `${file}:${line} :: ${label}`,
      kind, metric: 'timeout',
      ...(Number.isFinite(ms) && ms > 0
        ? { configured_s: ms / 1000 }
        : { expression: deadline?.getText(parsed).replace(/\s+/g, ' ') || label }),
      cap_s: capMs / 1000,
    });
  }

  function recordCall(node) {
    const callee = node.expression;
    const runner = callRoot(callee);
    const member = ts.isPropertyAccessExpression(callee) ? callee.name.text
      : ts.isElementAccessExpression(callee) && ts.isStringLiteral(callee.argumentExpression)
        ? callee.argumentExpression.text : '';
    if (['test', 'jest', 'testInfo', 'it'].includes(runner) && member === 'setTimeout' && node.arguments[0]) {
      record(node, node.arguments[0], callee.getText(parsed));
    }
    if (kind === 'browser') {
      if (runner === 'test' && member === 'slow') record(node, null, 'test.slow() triples the active test timeout');
      if (runner === 'test' && member === 'configure') {
        for (const deadline of timeoutOptions(node.arguments[0])) record(node, deadline, 'test.describe.configure timeout');
      }
      return;
    }
    if (!['test', 'it', 'beforeAll', 'afterAll', 'beforeEach', 'afterEach'].includes(runner) ||
        ['todo', 'skip', 'setTimeout'].includes(member)) return;
    const testCall = runner === 'test' || runner === 'it';
    const deadline = node.arguments[testCall ? 2 : 1];
    if (deadline && !ts.isObjectLiteralExpression(deadline) && !ts.isArrowFunction(deadline) &&
        !ts.isFunctionExpression(deadline)) record(node, deadline, `${runner} timeout`);
    if (kind === 'component') {
      for (const argument of node.arguments.slice(testCall ? 1 : 0)) {
        for (const limit of timeoutOptions(argument)) record(node, limit, `${runner} timeout`);
      }
    }
  }

  function visit(node) {
    if (ts.isCallExpression(node)) recordCall(node);
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return entries;
}

module.exports = { inventory, testKind };
