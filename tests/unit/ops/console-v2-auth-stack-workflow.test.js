const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const { parse } = require('yaml');

const root = path.resolve(__dirname, '../../..');
const driver = path.join(root, 'scripts/ci-hosted/console-v2-auth-qualification.cjs');
const workflow = '.github/workflows/scheduled-security-health.yml';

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
  walk(path.join(root, workflow));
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

test('the stack proof pins the same source as the full qualification and checks its own workflow commit', () => {
  const { jobs } = parse(fs.readFileSync(path.join(root, workflow), 'utf8'));
  const { env, steps } = jobs['console-v2-auth-stack'];
  const { CANDIDATE_SHA: sha, CANDIDATE_TREE: tree } = jobs['console-v2-auth-qualification'].env;
  const pin = steps.find(step => step.id === 'pin');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-pin-'));
  const git = (...args) => execFileSync('git', ['-C', path.join(directory, 'workflow'), '-c', 'user.name=Fixture',
    '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  try {
    fs.mkdirSync(path.join(directory, 'workflow'));
    git('init', '--quiet', '--template=');
    git('commit', '--quiet', '--allow-empty', '-m', 'fixture');
    const output = path.join(directory, 'output');
    const run = overrides => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', pin.run], {
      cwd: directory, encoding: 'utf8',
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, GITHUB_WORKFLOW_SHA: git('rev-parse', 'HEAD'), ...env, ...overrides },
    }).status;
    expect(run({})).toBe(0);
    expect(fs.readFileSync(output, 'utf8')).toBe(`sha=${sha}\ntree=${tree}\n`);
    for (const overrides of [{ GITHUB_WORKFLOW_SHA: 'b'.repeat(40) }, { QUALIFIED_SHA: '' }, { QUALIFIED_TREE: 'main' }]) {
      expect(run(overrides)).not.toBe(0);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  expect(steps.find(step => step.with?.path === 'candidate').with.ref).toBe('${{ steps.pin.outputs.sha }}');
});

test('the Auth stack runs daily and on demand, never on a pull request', () => {
  const { on, jobs } = parse(fs.readFileSync(path.join(root, workflow), 'utf8'));
  expect(on?.pull_request).toBeUndefined();
  expect(on.workflow_dispatch.inputs.operation.options).toContain('console-v2-auth-stack');
  expect(jobs['console-v2-auth-stack'].if).toContain("needs.admit.outputs.lane == 'security-health'");
});

test.each([
  'scripts/ci-hosted/diagnostics.cjs',
  'scripts/ci-hosted/console-v2-auth-qa-browser.cjs',
  'config/ci/hosted-database-command-limits.json',
])('the path filter check rejects omission of %s', dependency => {
  expect(required).toContain(dependency);
  expect(() => expectPathFilter(required.filter(file => file !== dependency), required)).toThrow(dependency);
});
