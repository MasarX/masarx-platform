const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const ts = require('typescript');
const { parse } = require('yaml');

const root = path.resolve(__dirname, '../../..');
const driver = path.join(root, 'scripts/ci-hosted/console-v2-auth-qualification.cjs');
const workflow = '.github/workflows/console-v2-auth-stack.yml';

function checkoutDependencies(file) {
  const resolve = createRequire(file).resolve;
  const program = ts.createProgram([file], { allowJs: true, noResolve: true, noLib: true, types: [] });
  const source = program.getSourceFile(file);
  const checker = program.getTypeChecker();
  const calls = [];
  const imports = [];
  function visit(node) {
    if (ts.isCallExpression(node)) calls.push(node);
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      imports.push(node.moduleSpecifier.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);

  function declaration(node) {
    return ts.isIdentifier(node) ? checker.getSymbolAtLocation(node)?.valueDeclaration : undefined;
  }

  function strings(node) {
    if (!node) return [];
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isParenthesizedExpression(node)) return strings(node.expression);
    if (ts.isConditionalExpression(node)) {
      const yes = strings(node.whenTrue);
      const no = strings(node.whenFalse);
      return yes.length && no.length ? [...yes, ...no] : [];
    }
    if (ts.isTemplateExpression(node)) {
      return node.templateSpans.reduce((prefixes, span) => prefixes.flatMap(prefix =>
        strings(span.expression).map(value => prefix + value + span.literal.text)), [node.head.text]);
    }
    const binding = declaration(node);
    if (binding && ts.isVariableDeclaration(binding) && binding.initializer
        && (binding.parent.flags & ts.NodeFlags.Const)) {
      return strings(binding.initializer);
    }
    // The qualification driver selects its checkout-local QA script through qa('fixture', ...)
    // and qa('browser', ...). Read the script names from those calls.
    if (file === driver && binding && ts.isParameter(binding)
        && ts.isVariableDeclaration(binding.parent.parent) && binding.parent.parent.name.getText() === 'qa') {
      const index = binding.parent.parameters.indexOf(binding);
      const names = calls.filter(call => call.expression.getText() === 'qa').map(call => strings(call.arguments[index]));
      return names.every(values => values.length) ? names.flat() : [];
    }
    return [];
  }

  function checkoutPaths(node) {
    if (!node) return [];
    if (ts.isIdentifier(node) && node.text === '__dirname') return [path.dirname(file)];
    const binding = declaration(node);
    if (binding?.initializer) return checkoutPaths(binding.initializer);
    if (!ts.isCallExpression(node)) return [];
    const method = /^(?:path\.)?(join|resolve)$/.exec(node.expression.getText())?.[1];
    if (!method) return [];
    const [base, ...segments] = node.arguments;
    const bases = checkoutPaths(base);
    if (!bases.length) return [];
    const parts = segments.map(strings);
    if (parts.some(values => values.length === 0) && base.getText() === '__dirname') {
      throw new Error(`Cannot resolve checkout path in ${file}: ${node.getText()}`);
    }
    return parts.reduce((prefixes, values) => prefixes.flatMap(prefix =>
      values.map(value => path[method](prefix, value))), bases);
  }

  const files = calls.flatMap(checkoutPaths)
    .filter(target => !fs.statSync(target, { throwIfNoEntry: false })?.isDirectory())
    .map(target => resolve(target));
  for (const call of calls) {
    const callee = call.expression.getText();
    const [input] = call.arguments;
    if (!['require', 'require.resolve', 'import'].includes(callee)) continue;
    // Scan require.resolve at its own call site. Vite comes from the pinned candidate's loader.
    if (ts.isCallExpression(input) && input.expression.getText() === 'require.resolve') continue;
    if (file === driver && callee === 'import' && input.getText().startsWith('pathToFileURL(appRequire.resolve(')) continue;
    const specifiers = [...strings(input), ...checkoutPaths(input)];
    if (!specifiers.length) throw new Error(`Cannot resolve module in ${file}: ${call.getText()}`);
    imports.push(...specifiers);
  }

  return [...files, ...imports.filter(specifier => /^\.\.?\//.test(specifier) || path.isAbsolute(specifier))
    .map(specifier => resolve(specifier))];
}

function requiredPaths() {
  const visited = new Set();
  function walk(file) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (relative.startsWith('../') || path.isAbsolute(relative)) throw new Error(`Dependency outside workflow checkout: ${file}`);
    if (visited.has(relative)) return;
    visited.add(relative);
    if (/\.[cm]?js$/.test(file)) checkoutDependencies(file).forEach(walk);
  }
  walk(driver);
  for (const name of fs.readdirSync(path.join(root, '.github/workflows'))) {
    if (/^console-v2-auth.*\.yml$/.test(name)) walk(path.join(root, '.github/workflows', name));
  }
  return [...visited].sort();
}

function expectPathFilter(paths, required) {
  // Exact paths also reject catch-all patterns, exclusions, duplicates and stale entries.
  expect(paths).toEqual(required);
}

let required;
beforeAll(() => {
  required = requiredPaths();
});

test('the Auth stack is reusable and is no longer a direct pull request trigger', () => {
  const { on } = parse(fs.readFileSync(path.join(root, workflow), 'utf8'));
  expect(on?.pull_request).toBeUndefined();
  expect(on?.workflow_call).toBeNull();
  expect(on?.workflow_dispatch).toBeNull();
});

test.each([
  'scripts/ci-hosted/diagnostics.cjs',
  'scripts/ci-hosted/console-v2-auth-qa-browser.cjs',
  'config/ci/hosted-database-command-limits.json',
])('the path filter check rejects omission of %s', dependency => {
  expect(required).toContain(dependency);
  expect(() => expectPathFilter(required.filter(file => file !== dependency), required)).toThrow(dependency);
});
