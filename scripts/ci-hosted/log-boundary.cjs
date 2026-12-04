'use strict';

const { execFileSync } = require('node:child_process');
const ts = require('typescript');

const runtimePath = /^(?:supabase\/functions\/|scripts\/workers\/|tooling\/apps\/[^/]+-worker\/|apps\/(?:console|portal)\/app\/|apps\/shared\/|packages\/auth\/src\/)/;
const excludedPath = /(?:^|\/)(?:__tests__|_vendor)\/|^supabase\/functions\/[^/]+\/_shared\/|\.(?:test|spec|stories)\.[^.]+$/;
const privateField = /^(?:.*(?:name|email|phone|address|contact|payload|headers|body|path|url|token|secret|password)|authorization|cookie|api[_-]?key|result|message|details?|stack|query[_-]?(?:string|params)|content[_-]?type|rpc[_-]?error|error[_-]?(?:message|stack))$/i;

function violations(path, source) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const findings = [];
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const receiver = ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
        ? callee.expression.getText(file) : '';
      const logMethod = ts.isPropertyAccessExpression(callee) ? callee.name.text
        : ts.isElementAccessExpression(callee) && ts.isStringLiteral(callee.argumentExpression)
          ? callee.argumentExpression.text : '';
      const logger = ts.isIdentifier(callee) ? callee.text : '';
      const context = logger === 'logStructured' || logger === 'emitTraceWithContext' ? node.arguments[2] : null;
      const rawField = context && ts.isObjectLiteralExpression(context) && context.properties.some(({ name }) =>
        name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) &&
        (privateField.test(name.text) || (logger === 'emitTraceWithContext' && name.text === 'error')));
      const rawConsoleLog = /^(?:globalThis\.)?console$/.test(receiver) && /^(?:log|info|warn|error|debug|trace|dir|table)$/.test(logMethod);
      if (rawConsoleLog || rawField) {
        const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
        findings.push({ line, call: node.getText(file), rule: rawConsoleLog ? 'direct console log' : 'private structured log field' });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return findings;
}

function newViolations(path, before, after) {
  const existing = new Map();
  for (const { call } of violations(path, before)) existing.set(call, (existing.get(call) ?? 0) + 1);
  return violations(path, after).filter(({ call }) => {
    const count = existing.get(call) ?? 0;
    if (count === 0) return true;
    existing.set(call, count - 1);
    return false;
  });
}

function check(base) {
  if (!/^[a-f0-9]{40}$/.test(base ?? '')) throw new Error('A verified log-boundary base commit is required.');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const changes = git('diff', '--name-status', '-z', '--no-renames', '--diff-filter=AMT', base, 'HEAD', '--').split('\0');
  changes.pop();
  if (changes.length % 2 !== 0) throw new Error('Malformed log-boundary diff.');
  for (let i = 0; i < changes.length; i += 2) {
    const [status, path] = changes.slice(i, i + 2);
    if (!runtimePath.test(path) || excludedPath.test(path) || !/\.[cm]?[jt]sx?$/.test(path)) continue;
    const before = status === 'A' ? '' : git('show', `${base}:${path}`);
    const after = git('show', `HEAD:${path}`);
    for (const { line, rule } of newViolations(path, before, after)) {
      console.error(`${path}:${line} ${rule}. Use the shared logger with controlled fields and opaque IDs.`);
      process.exitCode = 1;
    }
  }
}

if (require.main === module) check(process.argv[2]);
module.exports = { newViolations };
