const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { runInNewContext } = require('node:vm');
const { pathToFileURL } = require('node:url');
const yaml = require('yaml');
const ts = require('typescript');
const {
  countHostedJobs, matrixAxisValues, matrixAxisWidth, peakHostedJobs, workflowEvents,
} = require('../../../scripts/ci-hosted/hosted-workflow-budget.cjs');
const { PGTAP_SHARD_COUNT } = require('../../../scripts/ci-hosted/database-result.cjs');
const { select, selectConsoleV2Vitest } = require('../../../scripts/ci-hosted/changes.cjs');
const { matchesCriticalPath, readPolicy } = require('../../../scripts/ci-hosted/review-verdict.cjs');

const body = fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows/public-ci.yml'), 'utf8');
const workflow = yaml.parse(body);
const workflowDir = path.resolve(__dirname, '../../../.github/workflows');
const workflowSource = file => fs.readFileSync(path.join(workflowDir, file), 'utf8');
const readWorkflow = file => yaml.parse(workflowSource(file));
const readWorkflows = () => new Map(fs.readdirSync(workflowDir).filter(file => /\.ya?ml$/.test(file))
  .map(file => [file, readWorkflow(file)]));
const shellLines = source => source.replace(/[ \t]*\\\r?\n[ \t]*/g, ' ').split('\n').map(line => line.trim());
const checkout = /^actions\/checkout@/i;
const downloadArtifact = /^actions\/download-artifact@/i;
const sameRun = '${{ github.run_id }}';
const sameRepository = '${{ github.repository }}';

const sourceFile = /\.[cm]?[jt]sx?$/;
const pathExtensions = ['.js', '.cjs', '.mjs', '.ts', '.tsx', '.json'];
const pathWords = /(?:^|[^\w./@-])((?:[\w.@-]+\/)+[\w.@-]+|[\w.@-]+\.[\w-]+)(?![\w./@-]|:\d)/g;
const tsconfig = /(?:^|\/)tsconfig(?:\.[\w-]+)?\.json$/;

function isControlFile(file) {
  return /^(?:scripts|config)\/|^(?:apps|packages)\/[^/]+\/scripts\//.test(file) ||
    /^tests\/(?:.*\.sh$|e2e\/fieldops-e2e-detox\/[^/]+\.(?:cjs|gradle)$)/.test(file) ||
    /(?:^|\/)(?:\.prettierrc(?:\.[\w-]+)?|\.detoxrc\.js|[\w.-]+\.config\.[cm]?[jt]s)$/.test(file) ||
    tsconfig.test(file);
}

function npmScriptTargets(args, directory, workspaces) {
  const selectors = [];
  let run = false;
  let name;
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const [flag, value] = args[i].split('=');
    if (['--workspace', '-w', '--prefix'].includes(flag)) {
      const target = value ?? args[++i];
      if (!target) return [];
      selectors.push(flag === '--prefix' ? path.resolve(directory, target)
        : workspaces.get(target) ?? path.resolve(directory, target));
    } else if (!run) {
      run = flag === 'run' || flag === 'run-script';
      if (!run && !flag.startsWith('-')) return [];
    } else if (!name && /^[\w:-]+$/.test(flag)) {
      name = flag;
    }
  }
  return name ? (selectors.length ? selectors : [directory]).map(target => [target, name]) : [];
}

function hostedInputs(root, tracked, commands, gatePatterns) {
  const files = new Set();
  const pendingFiles = new Set();
  const manifests = new Set();
  const packages = new Map();
  const workspaces = new Map();
  const seenCommands = new Map();
  const read = file => fs.readFileSync(path.join(root, file), 'utf8');
  const relative = file => path.relative(root, file);
  const visit = (reference, directory = root, readConfig = false) => {
    const candidate = relative(path.resolve(directory, reference));
    const options = [candidate, ...pathExtensions.flatMap(extension =>
      [candidate + extension, candidate + '/index' + extension])];
    const file = options.find(name => tracked.has(name));
    if (file && (isControlFile(file) || gatePatterns.includes(file) ||
      (readConfig && /^packages\/[^/]+\/(?!package\.json$)[^/]+\.json$/.test(file)))) {
      files.add(file);
      pendingFiles.add(file);
    }
    return file;
  };

  for (const file of tracked) {
    if (file !== 'package.json' && !file.endsWith('/package.json')) continue;
    const manifest = JSON.parse(read(file));
    const directory = path.dirname(path.join(root, file));
    packages.set(directory, { file, scripts: manifest.scripts ?? {} });
    if (manifest.name) workspaces.set(manifest.name, directory);
  }

  function visitScript(directory, name) {
    const pkg = packages.get(directory);
    if (!pkg || !Object.hasOwn(pkg.scripts, name)) return;
    manifests.add(pkg.file);
    for (const script of ['pre' + name, name, 'post' + name]) {
      if (Object.hasOwn(pkg.scripts, script)) commands.push([pkg.scripts[script], directory]);
    }
  }

  function visitNpm(args, directory) {
    for (const [target, name] of npmScriptTargets(args, directory, workspaces)) visitScript(target, name);
  }

  function visitCommand(command, directory) {
    const seen = seenCommands.get(directory) ?? new Set();
    if (seen.has(command)) return;
    seen.add(command);
    seenCommands.set(directory, seen);

    // Match literal paths without expanding shell or GitHub expressions.
    for (const [, reference] of command.matchAll(pathWords)) {
      if (!visit(reference, directory)) visit(reference);
    }
    for (const [, args] of command.matchAll(/\bnpm[ \t]+([^|&;\r\n()]+)/g)) {
      visitNpm([...args.matchAll(/"([^"]*)"|'([^']*)'|([^\s"'<>]+)/g)]
        .map(([, double, single, word]) => double ?? single ?? word), directory);
    }
  }

  function visitShell(source, directory) {
    // Resolve only simple checkout-relative assignments, without interpreting shell code.
    const variables = new Map([['GITHUB_WORKSPACE', root]]);
    const expand = line => line.replace(/\$(?:\{(\w+)\}|(\w+))(?=\/)/g,
      (original, braced, name) => variables.get(braced ?? name) ?? original);
    for (const line of shellLines(source)) {
      const expanded = expand(line).replaceAll(root + '/', '');
      const assignment = /^(?:export\s+)?(\w+)=(["']?)([\w./-]+)\2$/.exec(expanded);
      if (assignment) variables.set(assignment[1], assignment[3]);
      visitCommand(expanded, directory);
    }
  }

  function visitSource(file, source, cwd = root) {
    const filename = path.join(root, file);
    const directory = path.dirname(filename);
    const tree = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest);
    const literal = node => node && ts.isStringLiteralLike(node) ? node.text : undefined;
    const callName = node => ts.isPropertyAccessExpression(node) ? node.name.text : node.getText(tree);
    const directories = new Set();
    const basenames = new Set();
    const constants = new Map();
    const resolving = new Set();
    for (const statement of tree.statements) {
      if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (ts.isIdentifier(name) && initializer) constants.set(name.text, initializer);
      }
    }

    function staticPath(node) {
      const text = literal(node);
      if (text !== undefined || !node) return text;
      if (ts.isIdentifier(node)) {
        if (node.text === '__dirname') return directory;
        if (!constants.has(node.text) || resolving.has(node.text)) return undefined;
        resolving.add(node.text);
        const value = staticPath(constants.get(node.text));
        resolving.delete(node.text);
        return value;
      }
      if (node.getText(tree) === 'import.meta.url') return filename;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const left = staticPath(node.left);
        const right = staticPath(node.right);
        return left === undefined || right === undefined ? undefined : left + right;
      }
      if (ts.isNewExpression(node) && callName(node.expression) === 'URL') {
        const [name, base] = (node.arguments ?? []).map(staticPath);
        if (name && base) return path.resolve(base.endsWith('/') ? base : path.dirname(base), name) +
          (name.endsWith('/') ? '/' : '');
      }
      if (!ts.isCallExpression(node)) return undefined;
      const name = callName(node.expression);
      const parts = node.arguments.map(staticPath);
      if (name === 'fileURLToPath') return parts[0];
      if (name === 'dirname' && parts[0]) return path.dirname(parts[0]);
      // A caller may pass the checkout directory into a helper.
      if (['join', 'resolve', 'fromRoot'].includes(name) && parts.length) {
        if (parts[0] === undefined && /^(?:root|repoRoot|workspaceRoot)$/.test(node.arguments[0].getText(tree))) {
          parts[0] = root;
        }
        if (parts.every(part => part !== undefined)) {
          return name === 'join' ? path.join(...parts) : path.resolve(cwd, ...parts);
        }
      }
      return undefined;
    }

    const unitTest = file.startsWith('tests/unit/');
    function scan(node, parent) {
      const value = literal(node);
      if (value) {
        // A test's temporary Git tree and negated workflow filters describe data in the fixture.
        // Only skip the literal argument itself, never nested calls such as readFileSync.
        if (unitTest && ts.isCallExpression(parent) && parent.arguments[0] === node &&
          (parent.expression.getText(tree) === 'commit' ||
            (callName(parent.expression) === 'indexOf' && value.startsWith('!')))) return;
        if (value.startsWith('.')) visit(value, directory);
        if (value.startsWith('<rootDir>/')) visit(value.slice('<rootDir>/'.length), directory);
        visitCommand(value, cwd);
        if (/^[\w.-]+\.[\w-]+$/.test(value)) basenames.add(value);
      }
      if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
        const reference = staticPath(node);
        if (reference) {
          visit(reference, cwd);
          if (reference.endsWith('/')) directories.add(reference);
        }
      }
      if (ts.isCallExpression(node)) {
        const [first, second] = node.arguments;
        if (['readFileSync', 'readFile'].includes(callName(node.expression))) {
          const reference = staticPath(first);
          if (reference) visit(reference, cwd, true);
        }
        const args = literal(first) === 'npm' ? second
          : callName(node.expression) === 'npm' ? first : undefined;
        if (args && ts.isArrayLiteralExpression(args)) {
          visitNpm(args.elements.map(element => literal(element) ?? ''), cwd);
        }
        if (callName(node.expression) === 'npmScript' && literal(first) && (!second || literal(second))) {
          visitScript(path.resolve(root, literal(second) ?? ''), literal(first));
        }
        if (['require', 'require.resolve', 'import'].includes(node.expression.getText(tree))) {
          visitModule(staticPath(first));
        }
      }
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) visitModule(literal(node.moduleSpecifier));
      ts.forEachChild(node, child => scan(child, node));
    }

    function visitModule(specifier) {
      if (!specifier?.startsWith('.') && !path.isAbsolute(specifier ?? '')) return;
      const target = visit(specifier, directory);
      // A local module can lead back to a gate input from outside the policy's scope.
      if (target && sourceFile.test(target)) pendingFiles.add(target);
    }

    scan(tree);
    // Some file readers combine a literal directory with names from a table.
    for (const base of directories) {
      for (const name of basenames) visit(name, base);
    }
  }

  function drainCommands() {
    while (commands.length) {
      const [command, cwd, javascript] = commands.pop();
      if (javascript) {
        visitCommand(command, cwd);
        visitSource(relative(path.join(cwd, 'inline.cjs')), command, cwd);
      } else {
        visitShell(command, cwd);
      }
    }
  }

  // Include the hosted dispatchers whose targets depend on workflow inputs at runtime.
  for (const file of tracked) {
    if (matchesCriticalPath({ patterns: gatePatterns }, file) &&
      (sourceFile.test(file) || /\.(?:sh|py)$/.test(file) || isControlFile(file))) {
      files.add(file);
      pendingFiles.add(file);
    }
  }
  // Source tools discover these configs at runtime.
  visit('apps/console-v2/.prettierrc.json');
  visit('eslint.config.mjs');
  drainCommands();
  for (const file of pendingFiles) {
    if (sourceFile.test(file)) visitSource(file, read(file));
    else if (file.endsWith('.sh')) visitShell(read(file), root);
    else if (file.endsWith('.py')) visitCommand(read(file), root);
    else if (tsconfig.test(file)) {
      const { extends: bases, references } = ts.parseConfigFileTextToJson(file, read(file)).config;
      const directory = path.dirname(path.join(root, file));
      for (const base of [bases].flat().filter(value => value?.startsWith('.'))) visit(base, directory);
      for (const { path: project } of references ?? []) {
        if (!visit(project, directory)) visit(path.join(project, 'tsconfig.json'), directory);
      }
    }
    drainCommands();
  }
  return { files, manifests };
}

test('literal hosted workflow inputs, npm targets and transitive runtime inputs are covered by the verdict policy', () => {
  const root = path.resolve(__dirname, '../../..');
  const criticalPaths = require('../../../config/ci/critical-paths.json');
  expect(Object.keys(criticalPaths.paths).sort()).toEqual([
    'hostNetworkFirewall',
    'production',
    'realData',
    'releaseGates',
    'safetyRules',
    'secrets',
  ]);
  expect(criticalPaths.paths.releaseGates).toContain('.github/workflows/**');
  expect(criticalPaths.paths.releaseGates).toEqual(expect.arrayContaining(['AGENTS.md', 'DELIVERY.md']));
  const policy = readPolicy(criticalPaths);
  const tracked = new Set(execFileSync('git', ['ls-files', '-z'], {
    cwd: root, encoding: 'utf8',
  }).split('\0').filter(Boolean));
  const directory = value => value && !value.includes('${{') ? path.resolve(root, value) : root;
  const workflowSteps = [...readWorkflows().values()].flatMap(workflow =>
    Object.values(workflow.jobs).flatMap(job => (job.steps ?? []).map(step =>
      [step, directory(step['working-directory'] ?? job.defaults?.run?.['working-directory'] ??
        workflow.defaults?.run?.['working-directory'])])));
  const actionSteps = fs.globSync('.github/actions/*/action.{yml,yaml}', { cwd: root })
    .flatMap(file => (yaml.parse(fs.readFileSync(path.join(root, file), 'utf8')).runs.steps ?? [])
      .map(step => [step, directory(step['working-directory'])]));
  const commands = [...workflowSteps, ...actionSteps].flatMap(([step, cwd]) => [
    ...(typeof step.run === 'string' ? [[step.run, cwd]] : []),
    ...(typeof step.with?.script === 'string' ? [[step.with.script, cwd, true]] : []),
  ]);
  const gatePatterns = [...criticalPaths.paths.releaseGates, ...criticalPaths.paths.production];
  const { files, manifests } = hostedInputs(root, tracked, commands, gatePatterns);
  // Explicit non-gate exclusions per engineering standard r56 §3: any new CI/deploy/gate
  // script or test-runner/selection config outside these narrow categories fails this test.
  const nonGateExactExclusions = new Set([
    // Formatter, bundler, and static asset manifests
    'apps/console-v2/.prettierrc.json',
    'apps/console-v2/vite.config.ts',
    'apps/fieldops/babel.config.js',
    'apps/fieldops/metro.config.js',
    'packages/config/public-assets.json',
    'packages/ui/map-worker-asset.json',
    // Non-selection Jest reporting and transform helpers
    'config/tooling/jest.qa.reporter.js',
    'config/tooling/jest.ui-progress-runner.cjs',
    'config/tooling/jest.worker-url-transformer.js',
    // Non-gate edge fixture/sync/vendor-notice helpers
    'scripts/edge/fixtures/label-renderer-preview/index.ts',
    'scripts/edge/sync-shared.js',
    'scripts/edge/vendor-notices/saxes-5.0.1-LICENSE',
    // Local/DEV preview, workspace, mobile harness, and general utility helpers
    'scripts/ops/branches/gen-env.js',
    'scripts/ops/mobile/configure-fieldops-ios-xcuitest.rb',
    'scripts/ops/mobile/fieldops-expo-peer-resolver.cjs',
    'scripts/ops/mobile/run-fieldops-expo.js',
    'scripts/ops/workspace/docker-runtime/git-metadata.js',
    // Test fixture seeders, local port/cache cleaners, and non-config Detox harness helpers
    'scripts/tests/bootstrap/seed-integration-fixtures.js',
    'scripts/tests/bootstrap/seed-pgtap-fixtures.js',
    'scripts/tests/clear-next-cache.js',
    'scripts/tests/stop-port-listeners.js',
    'scripts/utils/load-public-env.js',
    'scripts/utils/resolve-local-web-server-port.js',
    'tests/e2e/fieldops-e2e-detox/android-window-hierarchy.cjs',
    'tests/e2e/fieldops-e2e-detox/android.init.gradle',
    'tests/e2e/fieldops-e2e-detox/hosted-jest-environment.cjs',
  ]);
  const isNonGateWorkflowInput = file =>
    nonGateExactExclusions.has(file) ||
    /(?:^|\/)tsconfig(?:\.[\w.-]+)?\.json$/.test(file) || // TypeScript compiler configs
    /^config\/dev\/[^/]+\.json$/.test(file) || // DEV-only synthetic readout/size/role configs
    /^config\/ops\/images\/dev-runtime\//.test(file) || // DEV runtime container image helpers
    /^scripts\/frontend\//.test(file) || // Frontend landing/asset/preview build helpers
    /^scripts\/qa\//.test(file); // QA smoke/load/logging helpers
  const missing = new Set(
    [...files].filter(file => !isNonGateWorkflowInput(file) && !matchesCriticalPath(policy, file)),
  );
  for (const file of manifests) {
    if (!policy.packageScriptFiles.includes(file) && !matchesCriticalPath(policy, file)) missing.add(file);
  }

  expect([...missing].sort()).toEqual([]);

  // Regression guard: no excluded path may be required/imported (directly or transitively) by any critical script.
  const staleExclusions = [...nonGateExactExclusions].filter(file => matchesCriticalPath(policy, file)).sort();
  expect(staleExclusions).toEqual([]);

  const resolveLocalModule = (fromFile, specifier) => {
    if (!specifier?.startsWith('.') && !path.isAbsolute(specifier ?? '')) return null;
    const base = path.isAbsolute(specifier)
      ? specifier
      : path.resolve(path.dirname(path.join(root, fromFile)), specifier);
    const candidates = [
      base,
      ...pathExtensions.flatMap(ext => [base + ext, path.join(base, 'index' + ext)]),
    ];
    for (const candidate of candidates) {
      const rel = path.relative(root, candidate).split(path.sep).join('/');
      if (tracked.has(rel)) return rel;
    }
    return null;
  };
  const criticalScriptSeeds = [...tracked].filter(file =>
    matchesCriticalPath(policy, file) &&
    sourceFile.test(file) &&
    /^(?:scripts|config|tests|tooling)\/|^(?:apps|packages)\/[^/]+\/scripts\//.test(file),
  );
  const visitedScripts = new Set(criticalScriptSeeds);
  const scriptQueue = [...criticalScriptSeeds];
  const excludedImports = new Map();
  while (scriptQueue.length) {
    const file = scriptQueue.shift();
    const filename = path.join(root, file);
    const tree = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest);
    const record = specifier => {
      const target = resolveLocalModule(file, specifier);
      if (!target) return;
      if (!matchesCriticalPath(policy, target) && isNonGateWorkflowInput(target) && !tsconfig.test(target)) {
        if (!excludedImports.has(target)) excludedImports.set(target, new Set());
        excludedImports.get(target).add(file);
      }
      if (!visitedScripts.has(target) && sourceFile.test(target)) {
        visitedScripts.add(target);
        scriptQueue.push(target);
      }
    };
    const scanImports = node => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        record(node.moduleSpecifier.text);
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(tree);
        if (['require', 'require.resolve', 'import'].includes(callee) &&
          node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
          record(node.arguments[0].text);
        }
      }
      ts.forEachChild(node, scanImports);
    };
    scanImports(tree);
  }
  expect(
    [...excludedImports.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([target, callers]) => `${target} <-- ${[...callers].sort().join(', ')}`),
  ).toEqual([]);
});

function fixtureInputs(sources, commands, gatePatterns) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-inputs-'));
  try {
    for (const [file, source] of Object.entries(sources)) {
      const filename = path.join(root, file);
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(filename, source);
    }
    return hostedInputs(root, new Set(Object.keys(sources)), commands(root), gatePatterns);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('follows gate test imports and reads without treating fixture commits or path assertions as commands', () => {
  const gate = 'tests/unit/example.test.js';
  const sources = {
    [gate]: [
      "commit('example.config.mjs', fs.readFileSync('config/limits.json'));",
      "expect(paths.indexOf('!scripts/ignored.js')).toBe(1);",
      "require('../../scripts/helper.js');",
      "execSync('node scripts/check.js');",
    ].join('\n'),
    'example.config.mjs': '',
    'scripts/ignored.js': '',
    'scripts/helper.js': '',
    'scripts/check.js': '',
    'config/limits.json': '{}',
  };
  const { files } = fixtureInputs(sources, () => [], [gate]);
  expect([...files].sort()).toEqual(['config/limits.json', 'scripts/check.js', 'scripts/helper.js', gate]);
});

test('follows workspace npm commands through local modules and file reads', () => {
  const sources = {
    'apps/example/package.json': JSON.stringify({ name: '@example/app', scripts: {
      check: 'npm run nested',
      nested: 'node scripts/check.cjs',
      lint: 'node scripts/lint.mjs',
      format: 'node scripts/format.cjs',
    } }),
    'apps/example/scripts/check.cjs': "require('../support/bridge.cjs')",
    'apps/example/scripts/lint.mjs': "import '../../../scripts/other.mjs'",
    'apps/example/scripts/format.cjs': '',
    'apps/example/support/bridge.cjs': "require('../../../scripts/helper')",
    'scripts/helper.js': "require('./reader')",
    'scripts/reader.js': [
      "const directory = path.join(__dirname, '..', 'config');",
      "fs.readFileSync(path.join(directory, 'limit.txt'));",
    ].join('\n'),
    'scripts/other.mjs': "import '../config/strict.json' with { type: 'json' }",
    'config/limit.txt': '',
    'config/strict.json': '{}',
  };
  const { files, manifests } = fixtureInputs(sources, root => [
    ['npm --workspace @example/app run check && npm run lint -w=apps/example', root],
    ["execFileSync('npm', ['run-script', 'format', '--prefix', 'apps/example'])", root, true],
  ], []);
  expect([...manifests]).toEqual(['apps/example/package.json']);
  expect([...files].sort()).toEqual([
    'apps/example/scripts/check.cjs',
    'apps/example/scripts/format.cjs',
    'apps/example/scripts/lint.mjs',
    'config/limit.txt',
    'config/strict.json',
    'scripts/helper.js',
    'scripts/other.mjs',
    'scripts/reader.js',
  ]);
});

test('screens every branch push with one unprivileged job and its own event range', () => {
  const push = readWorkflow('privacy-on-push.yml');
  expect(push.on).toEqual({ push: { branches: ['**'] } });
  expect(push.permissions).toEqual({ contents: 'read' });
  expect(push.concurrency).toEqual({
    group: '${{ github.workflow }}-${{ github.run_id }}', 'cancel-in-progress': false,
  });
  expect(push.env).toEqual({ NPM_CONFIG_IGNORE_SCRIPTS: 'true' });
  expect(Object.keys(push.jobs)).toEqual(['privacy']);
  const job = push.jobs.privacy;
  expect(job.if).toBe('${{ !github.event.deleted }}');
  expect(job.permissions).toBeUndefined();
  expect(job.strategy).toBeUndefined();
  expect(job['timeout-minutes']).toBeLessThanOrEqual(3);
  const [source, node, scan] = job.steps;
  expect(job.steps).toHaveLength(3);
  expect(source.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
  expect(source.with).toMatchObject({
    ref: 'refs/heads/${{ github.event.repository.default_branch }}',
    'persist-credentials': false,
  });
  expect(source.with['sparse-checkout']).toContain('scripts/ci-hosted');
  expect(source.with['sparse-checkout']).toContain('config/ci');
  expect(node.uses).toMatch(/^actions\/setup-node@[a-f0-9]{40}$/);
  expect(node.with).toEqual({ 'node-version-file': '.nvmrc', 'package-manager-cache': false });
  expect(scan.env).toEqual({
    PRIVACY_BEFORE: '${{ github.event.before }}',
    PRIVACY_AFTER: '${{ github.event.after }}',
    DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}',
  });
  expect(scan['continue-on-error']).toBeUndefined();
  expect(scan.run).not.toContain('${{');
  expect(scan.run).toContain('node scripts/ci-hosted/privacy-check.cjs --push "$PRIVACY_BEFORE" "$PRIVACY_AFTER" "$GITHUB_REF" "$push_base"');
  expect(scan.run).toContain('GITHUB_EVENT_NAME=push node scripts/ci-hosted/identity-guard.cjs');
  const policy = readPolicy(require('../../../config/ci/critical-paths.json'));
  for (const file of [
    'scripts/ci-hosted/hooks/pre-push', '.github/workflows/privacy-on-push.yml',
    'scripts/ci-hosted/install-privacy-hook.cjs', 'scripts/ci-hosted/privacy-check.cjs',
    'scripts/ci-hosted/identity-guard.cjs', 'scripts/ci-hosted/target-policy.cjs',
  ]) {
    expect(matchesCriticalPath(policy, file)).toBe(true);
  }
});

test('the push job checks the published event objects using the default branch scanner', () => {
  const step = readWorkflow('privacy-on-push.yml').jobs.privacy.steps.at(-1);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'privacy-workflow-'));
  const upstream = path.join(temp, 'upstream');
  const runner = path.join(temp, 'runner');
  const botLogin = ['fixture', 'bot'].join('-');
  const botRow = { id: 101, login: botLogin, name: botLogin, reason: 'Synthetic bot fixture' };
  const email = [`${botRow.id}+${botLogin}`, 'users.noreply.github.com'].join('@');
  const otherEmail = ['other[bot]', 'users.noreply.github.com'].join('@');
  const env = {
    ...process.env,
    BASH_ENV: '',
    PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
    GIT_AUTHOR_NAME: botRow.name, GIT_COMMITTER_NAME: botRow.name,
    GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email,
    GIT_AUTHOR_DATE: '1710000000 +0000', GIT_COMMITTER_DATE: '1710000000 +0000',
  };
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const gitWithEnv = (extraEnv, ...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8', env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const ref = 'refs/heads/published-topic';
  const mainRef = 'refs/heads/main';
  const zero = '0'.repeat(40);
  const scan = (before, after, sha = after, targetRef = ref) => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
    cwd: runner, encoding: 'utf8',
    env: { ...env, PRIVACY_BEFORE: before, PRIVACY_AFTER: after, DEFAULT_BRANCH: 'main', GITHUB_REF: targetRef, GITHUB_SHA: sha },
  });
  try {
    git('init', '--initial-branch=main', upstream);
    git('-C', upstream, 'config', 'uploadpack.allowFilter', 'true');
    git('-C', upstream, 'config', 'uploadpack.allowReachableSHA1InWant', 'true');
    git('-C', upstream, 'commit', '--allow-empty', '-m', 'Initial default');
    const scripts = path.join(upstream, 'scripts/ci-hosted');
    const ciConfig = path.join(upstream, 'config/ci');
    fs.mkdirSync(scripts, { recursive: true });
    fs.mkdirSync(ciConfig, { recursive: true });
    for (const file of ['privacy-check.cjs', 'identity-guard.cjs', 'target-policy.cjs']) {
      fs.copyFileSync(path.join(__dirname, '../../../scripts/ci-hosted', file), path.join(scripts, file));
    }
    fs.writeFileSync(path.join(ciConfig, 'commit-identities.json'), JSON.stringify([botRow]));
    git('-C', upstream, 'add', '.');
    git('-C', upstream, 'commit', '-m', 'Trusted scanner');
    const base = git('-C', upstream, 'rev-parse', 'HEAD');
    git('-C', upstream, 'switch', '-c', 'published-topic');
    git('-C', upstream, 'commit', '--allow-empty', '-m', 'Clean update');
    const clean = git('-C', upstream, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(scripts, 'privacy-check.cjs'), 'process.exit(0);\n');
    fs.writeFileSync(path.join(upstream, 'fixture.txt'), [10, 23, 45, 67].join('.') + '\n');
    git('-C', upstream, 'add', '.');
    git('-C', upstream, 'commit', '-m', 'Replace the candidate scanner and add a finding');
    const denied = git('-C', upstream, 'rev-parse', 'HEAD');
    git('-C', upstream, 'rm', 'fixture.txt');
    git('-C', upstream, 'commit', '-m', 'Remove the finding');
    const tip = git('-C', upstream, 'rev-parse', 'HEAD');
    gitWithEnv({ GIT_AUTHOR_DATE: '1710000000 +0300' }, '-C', upstream, 'commit', '--allow-empty', '-m', 'Non-UTC author');
    const branchOffset = git('-C', upstream, 'rev-parse', 'HEAD');

    // Add commits on main: a clean squash commit, an unapproved-identity commit, and a later tip.
    git('-C', upstream, 'switch', 'main');
    git('-C', upstream, 'commit', '--allow-empty', '-m', 'Clean main squash commit');
    const mainClean = git('-C', upstream, 'rev-parse', 'HEAD');
    gitWithEnv({
      GIT_AUTHOR_NAME: 'Unapproved', GIT_AUTHOR_EMAIL: otherEmail,
      GIT_COMMITTER_NAME: 'Unapproved', GIT_COMMITTER_EMAIL: otherEmail,
    }, '-C', upstream, 'commit', '--allow-empty', '-m', 'Unapproved main squash commit');
    const mainUnapproved = git('-C', upstream, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(upstream, 'main-finding.txt'), [10, 23, 45, 67].join('.') + '\n');
    git('-C', upstream, 'add', 'main-finding.txt');
    git('-C', upstream, 'commit', '-m', 'Main privacy finding');
    const mainFinding = git('-C', upstream, 'rev-parse', 'HEAD');
    gitWithEnv({ GIT_COMMITTER_DATE: '1710000000 -0500' }, '-C', upstream, 'commit', '--allow-empty', '-m', 'Non-UTC committer');
    const mainOffset = git('-C', upstream, 'rev-parse', 'HEAD');
    git('-C', upstream, 'commit', '--allow-empty', '-m', 'UTC tip');
    const mainTip = git('-C', upstream, 'rev-parse', 'HEAD');

    git('clone', '--branch', 'main', '--depth=1', pathToFileURL(upstream).href, runner);
    const badAuthor = scan(tip, branchOffset);
    expect(badAuthor.status).toBe(1);
    expect(badAuthor.stderr).toContain(`non-utc-author-offset commit/${branchOffset.slice(0, 12)}:1`);
    expect(scan(zero, tip).status).toBe(1);
    const result = scan(clean, tip);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('private-ipv4 fixture.txt:1');
    expect(scan(denied, tip).status).toBe(0);
    expect(scan(base, clean).status).toBe(0);
    expect(scan(base, clean, tip).stdout).toContain('Invalid push event range');
    const missing = scan('a'.repeat(40), clean);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('not our ref');

    // Main push screening: screens exact before..after even when HEAD is ahead.
    const mainPass = scan(base, mainClean, mainClean, mainRef);
    expect(mainPass.status).toBe(0);
    expect(mainPass.stdout).toContain('identity-guard: pass');
    const mainBadIdentity = scan(mainClean, mainUnapproved, mainUnapproved, mainRef);
    expect(mainBadIdentity.status).toBe(1);
    expect(mainBadIdentity.stderr).toContain(`identity-guard: fail (1 commits) ${mainUnapproved.slice(0, 12)}`);
    const mainBadContent = scan(mainUnapproved, mainFinding, mainFinding, mainRef);
    expect(mainBadContent.status).toBe(1);
    expect(mainBadContent.stderr).toContain('private-ipv4 main-finding.txt:1');
    const badCommitter = scan(mainFinding, mainTip, mainTip, mainRef);
    expect(badCommitter.status).toBe(1);
    expect(badCommitter.stderr).toContain(`non-utc-committer-offset commit/${mainOffset.slice(0, 12)}:2`);
    expect(scan(mainClean, mainClean, mainClean, mainRef).status).toBe(1);
    expect(git('-C', runner, 'rev-parse', 'HEAD')).toBe(mainTip);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

const readyTypes = ['opened', 'synchronize', 'reopened', 'ready_for_review'];
const publicCiPrTypes = [...readyTypes, 'edited', 'unlabeled'];
const fullJobs = [
  'database-build', 'database-pgtap', 'build-console', 'build-portal-landing', 'e2e',
  'signed-in-browser', 'fieldops-android-detox',
];
const fullEvent = "${{ github.event_name != 'pull_request' }}";
const fullRunning = "${{ github.event_name != 'pull_request' && !cancelled() }}";
const coldBuildEvent = "${{ github.event_name != 'pull_request' && !inputs.reuse_database_replay && !cancelled() }}";
const replayEvent = "${{ github.event_name == 'workflow_dispatch' && inputs.reuse_database_replay }}";
const shardEvent = "${{ github.event_name != 'pull_request' && !cancelled() && needs.database-replay-build.result != 'failure' }}";
const databaseCheckoutCondition = "${{ always() && env.DATABASE_REQUESTED == 'true' && steps.database-policy.outcome == 'success' }}";
const fullOnlyConditions = [fullEvent, fullRunning, coldBuildEvent, replayEvent, shardEvent];

describe('public CI workflow contract', () => {
  test('validates pull requests and full suites with read-only permissions', () => {
    expect(workflow.name).toBe('ci');
    expect(workflow.on.pull_request.types).toEqual(publicCiPrTypes);
    expect(workflow.on.pull_request.types).not.toContain('labeled');
    expect(Object.keys(workflow.on)).toEqual(['pull_request', 'workflow_call', 'workflow_dispatch']);
    expect(workflow.on.push).toBeUndefined();
    expect(workflow.on.workflow_call).toBeNull();
    expect(workflow.on.workflow_dispatch).toBeDefined();
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  test('revalidates a passing ci-gate when context-increase is removed on the same head', () => {
    expect(workflow.on.pull_request.types).toContain('unlabeled');
    expect(workflow.jobs['ci-gate'].if).toBe('always()');
    const expression = workflow.concurrency['cancel-in-progress'].slice(3, -2);
    const cancels = (action, label, event_name = 'pull_request') => runInNewContext(expression, {
      github: { event_name, event: { action, label } },
    }, { timeout: 1000 });

    expect(cancels('unlabeled', { name: 'context-increase' })).toBe(true);
    expect(cancels('unlabeled', { name: 'critical-review: NO_GO' })).toBe(false);
    for (const action of [...readyTypes, 'edited']) {
      expect(cancels(action)).toBe(true);
    }
    expect(cancels(undefined, undefined, 'workflow_dispatch')).toBe(false);
  });

  test('PRs and forks can restore caches but only successful main work can save or regenerate baselines', () => {
    const canRun = (condition, event_name, fork, ref, outcome = 'success') => runInNewContext(
      condition.replace(/^\$\{\{|\}\}$/g, '').replace(/\.([a-z-]+-[a-z-]+)/g, "['$1']"),
      {
        github: { ref, event_name, event: { repository: { fork } } },
        cancelled: () => false, matrix: { shard: 1 }, inputs: { regenerate_visual_baselines: true },
        steps: {
          helper_checks: { outcome }, jest_gate: { outcome },
          ...Object.fromEntries(['helper_task_cache', 'jest_cache'].map(key =>
            [key, { outputs: { 'cache-hit': 'false', 'cache-primary-key': 'fixture' } }])),
        },
      }, { timeout: 1000 },
    );
    for (const [name, job] of Object.entries(workflow.jobs)) {
      expect(Object.values(job.permissions ?? workflow.permissions).every(value => value === 'read')).toBe(true);
      const steps = job.steps ?? [];
      for (const step of steps) {
        expect(step.uses).not.toEqual(expect.stringMatching(/^actions\/cache@/));
        if (step.uses?.startsWith('actions/setup-node@')) expect(step.with['package-manager-cache']).toBe(false);
        if (step.uses?.startsWith('actions/upload-artifact@')) expect(step.with.overwrite).toBeUndefined();
        if (step.uses === './.github/actions/ci-workspace-dependencies') expect(step.with?.save).toBeUndefined();
      }
      const saves = steps.filter(step => step.uses?.startsWith('actions/cache/save@'));
      if (['append-only', 'unit', 'ui'].includes(name)) {
        expect(saves).toHaveLength(1);
        expect(steps.some(step => step.uses?.startsWith('actions/cache/restore@'))).toBe(true);
      }
      for (const { if: condition } of saves) {
        expect(canRun(condition, 'workflow_dispatch', false, 'refs/heads/main')).toBe(true);
        expect(canRun(condition, 'workflow_dispatch', false, 'refs/heads/main', 'failure')).toBe(false);
        expect(canRun(condition, 'workflow_dispatch', true, 'refs/heads/main')).toBe(false);
        expect(canRun(condition, 'workflow_dispatch', false, 'refs/heads/topic')).toBe(false);
        for (const fork of [true, false]) expect(canRun(condition, 'pull_request', fork, 'refs/heads/main')).toBe(false);
      }
    }
    const visual = workflow.jobs['visual-baselines'].if;
    expect(canRun(visual, 'pull_request', false, 'refs/heads/main')).toBe(false);
    expect(canRun(visual, 'workflow_dispatch', true, 'refs/heads/main')).toBe(false);
    expect(canRun(visual, 'workflow_dispatch', false, 'refs/heads/topic')).toBe(false);
    expect(canRun(visual, 'workflow_dispatch', false, 'refs/heads/main')).toBe(true);
  });

  test('coalesces only runs for the same pull request and isolates full CI runs', () => {
    expect(fs.existsSync(path.join(workflowDir, 'merge-group-cancellation.yml'))).toBe(false);
    expect(body).not.toMatch(/merge[-_]group/);
    const group = (event_name, run_id, number) => workflow.concurrency.group.replace(
      /\$\{\{([\s\S]*?)\}\}/g,
      (_match, expression) => runInNewContext(expression, {
        github: { event_name, event: { pull_request: { number } }, run_id },
      }, { timeout: 1000 }),
    );
    expect(group('pull_request', 11, 1815)).toBe('public-ci-pull_request-1815');
    expect(group('pull_request', 12, 1815)).toBe(group('pull_request', 11, 1815));
    expect(group('pull_request', 13, 1816)).not.toBe(group('pull_request', 12, 1815));
    for (const event of ['workflow_dispatch', 'schedule', 'workflow_call']) {
      expect(group(event, 13)).toBe(`public-ci-${event}-13`);
      expect(group(event, 14)).not.toBe(group(event, 13));
    }
  });

  test('reports the PR target or the unqualified full-suite ref', () => {
    const expression = workflow.env.CI_BASE_BRANCH.slice(3, -2);
    for (const branch of ['dev', 'main', 'release/trunk']) {
      const evaluate = (ref, ref_name) => runInNewContext(expression, {
        github: { event: { pull_request: { base: { ref } } }, ref_name },
      }, { timeout: 1000 });
      expect(evaluate(branch, '123/merge')).toBe(branch);
      expect(evaluate(undefined, branch)).toBe(branch);
    }
  });

  test('runs proposed Jest capture with the gate cache directory so configs need no write outside temp', () => {
    for (const lane of ['unit', 'ui']) {
      const steps = workflow.jobs[lane].steps;
      const gate = steps.find(step => step.id === 'jest_gate');
      const proposed = steps.find(step => step.name === 'Check proposed test-result capture');
      expect(gate.env.JEST_CACHE_DIR).toBe(`\${{ runner.temp }}/jest-cache-${lane}`);
      expect(proposed.env).toEqual(expect.objectContaining({
        JEST_DIAGNOSTIC_PROPOSAL: '1',
        JEST_CACHE_DIR: gate.env.JEST_CACHE_DIR,
      }));
    }
  });

  test('keeps trusted test execution, non-cancelling shards and helper selfchecks', () => {
    expect(workflow.jobs.unit.strategy['fail-fast']).toBe(false);
    for (const lane of ['unit', 'ui']) {
      expect(workflow.jobs[lane].steps.some(step => step.run === `node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" jest.cjs ${lane}`)).toBe(true);
    }
    const unit = workflow.jobs.unit.steps;
    const installDeno = unit.find(step => step.name === 'Install pinned Deno');
    const runUnit = unit.find(step => step.name === 'Run subject');
    expect(installDeno.uses).toBe('./.github/actions/pinned-deno');
    expect(installDeno.with).toBeUndefined();
    expect(installDeno.if).toBe(
      "${{ !cancelled() && steps.install.outcome == 'success' && (steps.edge_prep_inputs.outputs.changed == 'true' "
      + "|| (steps.unit_subject.outputs.present == 'true' && (steps.self_gate.outputs.tia_mode != 'tia' "
      + "|| steps.self_gate.outputs.affected_unit_tests == '' "
      + "|| contains(steps.self_gate.outputs.affected_unit_tests, 'edge') "
      + "|| contains(steps.self_gate.outputs.affected_unit_tests, 'supabase')))) }}",
    );
    expect(runUnit.if).toBe(
      "${{ !cancelled() && steps.install.outcome == 'success' && steps.unit_subject.outputs.present == 'true' "
      + "&& (steps.deno.outcome == 'success' || steps.deno.outcome == 'skipped') "
      + "&& (steps.edge_lock_fixture.outcome == 'success' || steps.edge_lock_fixture.outcome == 'skipped') }}",
    );
    const edgePrep = unit.find(step => step.id === 'edge_prep');
    expect(edgePrep.if).toBe("${{ !cancelled() && steps.deno.outcome == 'success' && steps.edge_prep_inputs.outputs.changed == 'true' }}");
    expect(edgePrep.run).not.toContain('deno.zip');
    expect(unit.indexOf(installDeno)).toBeLessThan(unit.indexOf(edgePrep));
    expect(unit.indexOf(installDeno)).toBeLessThan(unit.indexOf(runUnit));
    const appendOnly = workflow.jobs['append-only'].steps;
    const installPolicy = appendOnly.find(step => step.name === 'Check candidate install policy with base code');
    expect(installPolicy.run).toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" install-policy.cjs');
    expect(installPolicy.if).toBe("github.event_name == 'pull_request'");
    const checks = appendOnly.find(step => step.name === 'Check proposed helper behavior');
    expect(checks.run).toContain('node scripts/ci-hosted/selfcheck.cjs');
    expect(checks.run).toContain('node scripts/ci-hosted/shard-selfcheck.cjs');
    expect(checks.run).toContain('node scripts/ci-hosted/database-selfcheck.cjs');
    expect(checks.run).toContain('node scripts/ci-hosted/pr-metadata-check.cjs --self-check');
    expect(checks.run).toContain('node scripts/ci-hosted/context-budget-check.cjs --self-check');
  });

  test('a shared Edge Runtime release change selects the hosted checks and cache warmer', () => {
    const release = 'config/ci/hosted-integration-images.json';
    const steps = workflow.jobs.unit.steps;
    expect(select([release])).toEqual({ typecheck: true, unit: true, ui: true });
    expect(selectConsoleV2Vitest([release])).toBe(true);
    expect(steps.find(step => step.id === 'edge_prep_inputs').run).toContain(release);
    expect(steps.find(step => step.id === 'edge_runtime').if).toContain("steps.edge_prep.outcome == 'success'");
    expect(steps.find(step => step.id === 'edge_preview').if).toContain("steps.edge_runtime.outcome == 'success'");
    expect(readWorkflow('renderer-upgrade-rehearsal.yml').on.pull_request.paths).toContain(release);
    expect(readWorkflow('warm-ci-npm-cache.yml').on.push.paths).toContain(release);
  });

  test('restores the exact pinned Deno archive before verifying it and saves only opted-in, verified misses on main', () => {
    const use = workflow.jobs.unit.steps.find(step => step.name === 'Install pinned Deno').uses;
    expect(use).toBe('./.github/actions/pinned-deno');
    const action = yaml.parse(fs.readFileSync(path.resolve(__dirname, '../../..', use, 'action.yml'), 'utf8'));
    const [pin, verified] = action.runs.steps;
    expect(pin.run).toContain('bash scripts/edge/install-pinned-deno.sh --print-sha256');
    expect(pin.run).toContain("printf 'key=deno-%s-%s-%s\\n' \"$RUNNER_OS\" \"$RUNNER_ARCH\" \"$sha256\"");
    expect(action.outputs['cache-key'].value).toBe('${{ steps.pin.outputs.key }}');
    expect(verified.uses).toBe('./.github/actions/ci-verified-cache');
    expect(verified.with).toEqual({
      path: '${{ runner.temp }}/deno.zip',
      key: action.outputs['cache-key'].value,
      run: 'bash scripts/edge/install-pinned-deno.sh',
      warm: '${{ inputs.save }}',
    });
    expect(action.inputs.save.default).toBe('false');

    const helper = yaml.parse(fs.readFileSync(path.resolve(__dirname, '../../..', verified.uses, 'action.yml'), 'utf8'));
    const [policy, restore, verify, save] = helper.runs.steps;
    expect(policy.env.WARM).toBe("${{ inputs.warm == 'true' && github.ref == 'refs/heads/main' && github.event.repository.fork == false && (github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch') }}");
    expect(restore.uses).toBe('actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
    expect(restore.with).toEqual({
      path: '${{ inputs.path }}',
      key: '${{ inputs.key }}',
      'lookup-only': "${{ inputs.lookup-only == 'true' && steps.policy.outputs.warm == 'true' }}",
    });
    expect(verify.env.VERIFIED_CACHE_COMMAND).toBe('${{ inputs.run }}');
    expect(verify.run).toBe('bash -euo pipefail -c "$VERIFIED_CACHE_COMMAND"');
    expect(verify.if).toBeUndefined();
    expect(save.uses).toBe(restore.uses.replace('/restore@', '/save@'));
    expect(save.with).toEqual({
      path: restore.with.path,
      key: '${{ steps.archive.outputs.cache-primary-key }}',
    });
    expect(save.if).toBe("steps.policy.outputs.warm == 'true' && steps.archive.outputs.cache-hit != 'true' && steps.archive.outputs.cache-primary-key != ''");
  });

  test.each([
    ['verified hit', 'fixture Deno', 'invalid download', 0, ['OK', 'unpacked']],
    ['cache miss', null, 'fixture Deno', 0, ['downloaded', 'OK', 'unpacked']],
    ['corrupt hit', 'invalid cache', 'fixture Deno', 0, ['FAILED', 'downloaded', 'OK', 'unpacked']],
    ['corrupt download', null, 'invalid download', 1, ['downloaded', 'FAILED']],
  ])('verifies the Deno archive before unpacking on a %s', (_name, cached, download, status, events) => {
    const installer = path.resolve(__dirname, '../../../scripts/edge/install-pinned-deno.sh');
    const digest = createHash('sha256').update('fixture Deno').digest('hex');
    const script = fs.readFileSync(installer, 'utf8').replace(/^sha256=[a-f0-9]{64}$/m, 'sha256=' + digest);
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-deno-'));
    try {
      if (cached !== null) fs.writeFileSync(path.join(fixture, 'deno.zip'), cached);
      const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
      const result = spawnSync(bash, ['--noprofile', '--norc', '-s'], {
        cwd: fixture,
        input: String.raw`
curl() {
  printf 'downloaded\n'
  while (( $# > 1 )); do shift; done
  printf '%s' "$DOWNLOAD" > "$1"
}
unzip() { printf 'unpacked\n'; }
` + script,
        env: { ...process.env, BASH_ENV: '', LC_ALL: 'C', RUNNER_TEMP: '.', GITHUB_PATH: 'github-path', DOWNLOAD: download },
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(status);
      expect(result.stdout.match(/downloaded|unpacked|OK|FAILED/g)).toEqual(events);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('keeps full Unit Jest coverage and groups app checks with two non-cancelling Ui Jest shards', () => {
    const { jobs } = workflow;
    const shard = '${{ matrix.shard }}/${{ strategy.job-total }}';
    expect(jobs.unit.strategy.matrix.shard)
      .toBe("${{ fromJSON(github.event_name == 'pull_request' && '[1]' || '[1, 2]') }}");
    expect(jobs.unit.env.JEST_SHARD).toBe(shard);
    expect(jobs.ui.name).toBe('Ui Jest (' + shard + ')');
    expect(jobs.ui.strategy['fail-fast']).toBe(false);
    expect(jobs.ui.strategy.matrix.shard).toEqual([1, 2]);
    expect(jobs.ui.env.JEST_SHARD).toBe(shard);
    expect(jobs.ui.outputs.shard_count).toBe('${{ strategy.job-total }}');
    expect(jobs.ui['timeout-minutes']).toBe(16);
    const config = fs.readFileSync(path.resolve(__dirname, '../../../config/tooling/jest.config.ui.js'), 'utf8');
    expect(config).toContain('testEnvironment: "jsdom"');
    expect(config).toContain('runner: "<rootDir>/config/tooling/jest.ui-progress-runner.cjs"');
    const run = jobs.ui.steps.find(step => step.name === 'Run subject');
    const upload = jobs.ui.steps.find(step => step.name === 'Upload ui-summary');
    expect(run.env.UI_JEST_PROGRESS).toBe('1');
    expect(run['timeout-minutes']).toBeLessThan(jobs.ui['timeout-minutes']);
    const capture = jobs.ui.steps.find(step => step.name === 'Check proposed test-result capture');
    expect(capture['timeout-minutes']).toBe(5);
    expect(upload.if).toBe("${{ always() && steps.self_gate.outputs.ui != 'false' }}");
    expect(upload.with.name).toBe('${{ env.JEST_ARTIFACT_NAME }}');
    expect(jobs.ui.env.JEST_ARTIFACT_NAME).toBe('ui-summary-${{ matrix.shard }}-${{ github.run_id }}-${{ github.run_attempt }}');
    expect(upload.with.path.split('\n')).toContain('ci-reports/ui-progress.jsonl');
    expect(jobs.ui.steps.indexOf(upload)).toBeLessThan(jobs.ui.steps.findIndex(step => step.id === 'chromium'));
    expect(jobs.ui.steps.find(step => step.name === 'Run FieldOps UI tests').if)
      .toBe("${{ !cancelled() && matrix.shard == 1 && steps.self_gate.outputs.ui != 'false' && steps.install.outcome == 'success' }}");
    expect(jobs.ui.steps.find(step => step.id === 'chromium').if)
      .toBe("${{ !cancelled() && matrix.shard == 2 && steps.self_gate.outputs.ui != 'false' && steps.install.outcome == 'success' && env.FULL_CI == 'true' }}");
    const typecheckStep = jobs.ui.steps.find(step => step.name === 'Typecheck present apps in parallel');
    expect(typecheckStep.run).toContain('for subject in apps/console apps/portal apps/fieldops apps/console-v2; do');
    expect(typecheckStep.run).toContain('node scripts/ci-hosted/tasks.cjs typecheck "$subject" >"$log_file" 2>&1 &');
    expect(jobs.ui.steps.indexOf(typecheckStep)).toBeLessThan(jobs.ui.steps.indexOf(run));
    const consoleSteps = jobs['build-console'].steps;
    const legacyBuildIndex = consoleSteps.findIndex(step => step.name === 'Build present console');
    const liveBuildIndex = consoleSteps.findIndex(step => step.name === 'Build Console V2 in live mode');
    const budgetIndex = consoleSteps.findIndex(step => step.name === 'Check live Console V2 bundle size');
    expect(consoleSteps[legacyBuildIndex]?.run).toBe('node scripts/ci-hosted/tasks.cjs build apps/console');
    expect(consoleSteps[liveBuildIndex]?.run).toBe(
      `export VITE_SUPABASE_ANON_KEY="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"\n`
      + 'npm run build --workspace @masarx/console-v2\n',
    );
    expect(consoleSteps[budgetIndex]?.run).toBe('npm run check:bundle-size --workspace @masarx/console-v2');
    expect(liveBuildIndex).toBeGreaterThan(legacyBuildIndex);
    expect(budgetIndex).toBeGreaterThan(liveBuildIndex);
    const [portalBuild, landingInstall, landingBuild] = jobs['build-portal-landing'].steps.slice(-3);
    expect(portalBuild.run).toBe('node scripts/ci-hosted/tasks.cjs build apps/portal');
    expect(landingInstall).toMatchObject({
      id: 'landing_install',
      if: "${{ !cancelled() && steps.subject.outputs.landing == 'true' && steps.setup_node.outcome == 'success' }}",
      run: 'npm run ci:install:landing',
    });
    expect(landingBuild).toMatchObject({
      if: "${{ !cancelled() && steps.landing_install.outcome == 'success' }}",
      run: 'node scripts/ci-hosted/tasks.cjs build landing',
    });
    expect(workflow.env.JEST_RETRY_TIMES).toBe('0');
    const landing = fs.readFileSync(path.resolve(__dirname, '../../../scripts/ci-hosted/playwright.landing.config.cjs'), 'utf8');
    expect(landing).toMatch(/^  retries: 0,$/m);
  });

  test('caps PR matrices and leaves full-suite matrices uncapped', () => {
    const workflows = readWorkflows();
    const prWorkflows = new Set([...workflows].filter(([, { on }]) => workflowEvents(on).includes('pull_request'))
      .map(([file]) => file));
    for (const file of prWorkflows) {
      for (const [id, { if: condition, uses, strategy }] of Object.entries(workflows.get(file).jobs)) {
        const runsOnPr = !fullOnlyConditions.includes(condition);
        if (runsOnPr && uses?.startsWith('./.github/workflows/')) prWorkflows.add(path.basename(uses));
        const limit = strategy?.['max-parallel'];
        if (!runsOnPr || !strategy?.matrix) {
          expect(limit).toBeUndefined();
          continue;
        }
        const fullWidth = matrixAxisWidth(strategy.matrix, `${file}/${id}`, 'schedule');
        if (file === 'public-ci.yml' && (id === 'unit' || id === 'ui')) {
          expect(limit).toBe(fullWidth);
        } else {
          expect(limit).toBe(`\${{ github.event_name == 'pull_request' && 1 || ${fullWidth} }}`);
        }
      }
    }
  });

  test('keeps only the PR graph light and runs the full graph on branch dispatch', () => {
    const readCalledWorkflow = name => readWorkflow(path.basename(name));
    const ciCounts = Object.fromEntries(['pull_request', 'schedule', 'workflow_call', 'workflow_dispatch']
      .map(event => [event, countHostedJobs(workflow.jobs, event, readCalledWorkflow)]));
    const nightly = readWorkflow('nightly.yml');
    const nightlyCounts = Object.fromEntries(workflowEvents(nightly.on)
      .map(event => [event, peakHostedJobs(nightly.jobs, event, readCalledWorkflow)]));
    expect(ciCounts).toEqual({ pull_request: 5, schedule: 21, workflow_call: 21, workflow_dispatch: 22 });
    expect(nightlyCounts).toEqual({ schedule: 22, workflow_dispatch: 22 });
    expect(Math.max(...Object.values(ciCounts), ...Object.values(nightlyCounts))).toBeLessThanOrEqual(22);
    for (const name of fullJobs.slice(2).filter(job => job !== 'signed-in-browser')) {
      expect(workflow.jobs[name].if).toBe(fullRunning);
    }
    expect(workflow.jobs['signed-in-browser'].if).toBe(shardEvent);
    expect(workflow.jobs.ui.env.FULL_CI).toBe(fullEvent);
    expect(workflow.jobs.ui.steps.find(step => step.id === 'chromium').if)
      .toBe("${{ !cancelled() && matrix.shard == 2 && steps.self_gate.outputs.ui != 'false' && steps.install.outcome == 'success' && env.FULL_CI == 'true' }}");
  });

  test('checks migrations on ready PRs and all full-suite runs', () => {
    const { jobs } = workflow;
    const appendOnly = jobs['append-only'];
    const guard = appendOnly.steps.find(step => step.name === 'Migrations are append-only');
    expect(appendOnly.needs).toBeUndefined();
    expect(appendOnly.steps[0].with).toEqual({ 'persist-credentials': false, 'fetch-depth': 2 });
    expect(guard.if).toBeUndefined();
    expect(guard.run).toContain("base=$(git rev-parse --verify 'HEAD^1^{commit}')");
    expect(guard.run).toContain('node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" migrations.cjs "$base"');
    expect(guard.run).toContain('node scripts/ci-hosted/migrations.cjs "$base"');
    expect(jobs['ci-gate'].needs).toContain('append-only');
    const base = 'a'.repeat(40);
    for (const event of ['pull_request', 'schedule', 'workflow_dispatch']) {
      const command = event === 'pull_request'
        ? '/fixture/guards/scripts/ci-hosted/base-guard.cjs migrations.cjs' : 'scripts/ci-hosted/migrations.cjs';
      const result = spawnSync('bash', ['-eo', 'pipefail', '-c', [
        'git() { if [[ "$1" == rev-parse ]]; then echo "$BASE"; else return 0; fi; }',
        'node() { echo "$*"; return 7; }',
        guard.run,
      ].join('\n')], { encoding: 'utf8', env: { ...process.env, BASE: base, RUNNER_TEMP: '/fixture', GITHUB_EVENT_NAME: event } });
      expect(result.stdout.trim()).toBe(`${command} ${base}`);
      expect(result.status).toBe(7);
    }

    function selected(job, event, { action, draft = false, replay = false, replayResult = 'skipped', cancelled = false } = {}) {
      const expression = job.if.slice(3, -2).replace(/needs\.([\w-]+)/g, "needs['$1']");
      return runInNewContext(expression, {
        github: { event_name: event, event: { action, pull_request: { draft } } },
        inputs: { reuse_database_replay: replay },
        needs: {
          'database-replay-build': { result: replayResult },
        },
        cancelled: () => cancelled,
      }, { timeout: 1000 });
    }

    for (const name of [...fullJobs, 'append-only', 'unit', 'ui']) {
      const job = jobs[name];
      for (const event of ['schedule', 'workflow_call', 'workflow_dispatch']) {
        expect(selected(job, event)).toBe(true);
        expect(selected(job, event, { cancelled: true })).toBe(false);
      }
      for (const action of publicCiPrTypes) {
        expect(selected(job, 'pull_request', { action })).toBe(!fullJobs.includes(name));
        expect(selected(job, 'pull_request', { action, draft: true })).toBe(false);
      }
    }
    expect(selected(jobs['database-build'], 'workflow_dispatch', { replay: true })).toBe(false);
    expect(selected(jobs['database-pgtap'], 'workflow_dispatch', { replayResult: 'failure' })).toBe(false);
  });

  test('keeps landing specs on the hosted test timeout and logs the active case', () => {
    const configFile = path.resolve(__dirname, '../../../scripts/ci-hosted/playwright.landing.config.cjs');
    const configModule = { exports: {} };
    const env = { PLAYWRIGHT_JSON_OUTPUT_NAME: 'landing.json' };
    runInNewContext(fs.readFileSync(configFile, 'utf8'), {
      module: configModule,
      __dirname: path.dirname(configFile),
      process: { env },
      require: name => {
        if (name === '@playwright/test') return { defineConfig: config => config };
        expect(name).toBe('node:path');
        return path;
      },
    });
    const config = configModule.exports;
    expect(config.timeout).toBe(60_000);
    expect(config.globalTimeout).toBe(150_000);
    expect(env.PWTEST_CHILD_PROCESS_TIMEOUT).toBe('15000');
    expect(config.reporter).toEqual([
      ['list', { printFailuresInline: true }],
      ['./playwright.landing-progress.cjs'],
      ['json'],
    ]);

    const timeoutOverrides = fs.readdirSync(config.testDir)
      .filter(file => file.endsWith('.ts'))
      .filter(file => /\btest\.(?:setTimeout|slow)\s*\(/.test(
        fs.readFileSync(path.join(config.testDir, file), 'utf8'),
      ));
    expect(timeoutOverrides).toEqual([]);

    const Reporter = require('../../../scripts/ci-hosted/playwright.landing-progress.cjs');
    const reporter = new Reporter();
    const testCase = {
      location: { file: path.resolve('tests/landing-e2e/example.spec.ts'), line: 12, column: 5 },
      titlePath: () => ['', 'landing', 'example.spec.ts', 'public tracking', 'checks keyboard focus'],
    };
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const worker = { parallelIndex: 1 };
      reporter.onTestBegin(testCase, worker);
      reporter.onStepBegin(testCase, worker, { category: 'test.step', title: 'Tab through results' });
      reporter.onStepBegin(testCase, worker, { category: 'pw:api', title: 'keyboard.press' });
      const file = path.join('tests', 'landing-e2e', 'example.spec.ts');
      expect(log.mock.calls).toEqual([
        [`[landing worker 1] START ${file}:12:5 › public tracking › checks keyboard focus`],
        ['[landing worker 1] STEP Tab through results'],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  test('skips draft PR jobs and triggers the full PR selection on ready for review', () => {
    const prHygienePrTypes = ['opened', 'synchronize', 'reopened', 'edited', 'labeled', 'unlabeled', 'ready_for_review'];
    const draftGuards = {
      'console-v2-auth-stack.yml': ['stack'],
      'pr-hygiene.yml': ['report'],
      'public-ci.yml': ['append-only', 'unit', 'ui'],
      'renderer-upgrade-rehearsal.yml': ['rehearsal'],
      'verify-console-v2-worker.yml': ['console-v2-worker'],
      'verify-prebuilt.yml': ['prebuilt'],
    };
    const pullRequestWorkflows = fs.readdirSync(workflowDir)
      .filter(file => /\.ya?ml$/.test(file) && workflowEvents(readWorkflow(file).on).includes('pull_request'));
    expect(pullRequestWorkflows.sort()).toEqual(Object.keys(draftGuards).sort());
    for (const [file, guards] of Object.entries(draftGuards)) {
      const definition = readWorkflow(file);
      const expectedTypes = file === 'public-ci.yml'
        ? publicCiPrTypes
        : file === 'pr-hygiene.yml'
          ? prHygienePrTypes
          : readyTypes;
      expect(definition.on.pull_request.types).toEqual(expectedTypes);
      for (const id of guards) expect(definition.jobs[id].if).toContain('!github.event.pull_request.draft');
    }
    for (const id of ['unit', 'ui']) {
      expect(workflow.jobs[id].needs).toBeUndefined();
      expect(workflow.jobs[id].if).toContain('!github.event.pull_request.draft');
      expect(workflow.jobs[id].if).toContain('!cancelled()');
    }
    expect(workflow.jobs['visual-baselines'].if).toBe("github.event_name == 'workflow_dispatch' && inputs.regenerate_visual_baselines && github.ref == 'refs/heads/main' && github.event.repository.fork == false");
    expect(workflow.jobs['ci-gate'].steps.find(step => step.id === 'verdict-base').if).toBe(
      "${{ !cancelled() && env.DRAFT_REQUEST != 'true' && github.event_name == 'pull_request' && steps.evidence.outcome == 'success' }}",
    );
  });

  test('parses workflow YAML and requires a step list for each runner job', () => {
    for (const [file, { jobs }] of readWorkflows()) {
      for (const [id, job] of Object.entries(jobs)) {
        const location = file + '/' + id;
        if (job.uses) {
          expect({ location, steps: job.steps }).toEqual({ location, steps: undefined });
        } else {
          expect({ location, steps: Array.isArray(job.steps) }).toEqual({ location, steps: true });
        }
      }
    }
  });

  function checkoutSource(step) {
    const { ref, repository, path } = step.with ?? {};
    return { ref, repository, path, if: step.if };
  }

  test.each([
    { ref: '${{ github.event.pull_request.head.sha }}' },
    { ref: '${{ github.head_ref }}' },
    { ref: '${{ github.event.pull_request.base.sha }}' },
    { ref: '${{ env.CHECKOUT_REF }}' },
    { repository: 'example/other' },
    { path: 'second-checkout' },
  ])('requires an exception for checkout inputs %j', inputs => {
    expect(checkoutSource({})).toEqual({});
    expect(checkoutSource({ with: inputs })).not.toEqual({});
  });

  function sameRunArtifact(step) {
    const { 'run-id': run, repository } = step.with ?? {};
    return [undefined, sameRun].includes(run) && [undefined, sameRepository].includes(repository);
  }

  function inlineArtifactDownload(run) {
    return shellLines(run ?? '').some(line => (
      /\bgh\b.*\brun[ \t]+download\b|\/actions\/(?:artifacts\b|runs\/[^/\s]+\/artifacts\b)/.test(line)
    ));
  }

  test('allows artifact downloads from this run and repository only', () => {
    expect(sameRunArtifact({})).toBe(true);
    expect(sameRunArtifact({ with: { 'run-id': sameRun, repository: sameRepository } })).toBe(true);
    expect(sameRunArtifact({ with: { 'run-id': 123 } })).toBe(false);
    expect(sameRunArtifact({ with: { 'run-id': sameRun, repository: 'another/repository' } })).toBe(false);
    expect(inlineArtifactDownload('gh run download 123 --name scripts')).toBe(true);
    expect(inlineArtifactDownload('gh -R example/other run download 123')).toBe(true);
    expect(inlineArtifactDownload('gh --repo example/other run download 123')).toBe(true);
    expect(inlineArtifactDownload('gh api "repos/$GITHUB_REPOSITORY/actions/artifacts/123/zip"')).toBe(true);
    expect(inlineArtifactDownload('gh api "repos/$GITHUB_REPOSITORY/actions/runs/$RUN/artifacts"')).toBe(true);
  });

  function inlineTreeChanges(run) {
    const command = /[ \t]+(?:checkout|switch|reset|restore|read-tree|worktree[ \t]+add)\b/y;
    const options = [
      /[ \t]+-[Cc][ \t]+"[^"]*"/y,
      /[ \t]+-[Cc][ \t]+'[^']*'/y,
      /[ \t]+-[Cc][ \t]+\S+/y,
      /[ \t]+--[\w-]+(?:=\S+)?/y,
    ];
    return shellLines(run ?? '').filter(line => {
      if (line.startsWith('#')) return false;

      // Quoted and bare options can reach the same position. Scan each position once.
      const offsets = Array.from(line.matchAll(/\bgit(?=[ \t])/g), match => match.index + match[0].length);
      const visited = new Set();
      for (const offset of offsets) {
        if (visited.has(offset)) continue;
        visited.add(offset);
        command.lastIndex = offset;
        if (command.test(line)) return true;

        for (const option of options) {
          option.lastIndex = offset;
          if (option.test(line)) offsets.push(option.lastIndex);
        }
      }
      return false;
    });
  }

  test('detects literal checkout changes inside PR workflow steps', () => {
    const commands = [
      'git checkout --quiet --detach "$candidate"',
      'git -C "$workspace" switch --detach "$candidate"',
      "git -C 'workspace copy' -c core.quotePath=true --no-pager checkout --detach HEAD",
      'git --git-dir=.git -C "workspace copy" reset --hard HEAD',
      'git reset --hard "$candidate"',
      'git restore --source="$candidate" .',
      'git read-tree --reset -u "$candidate"',
      'git worktree add "$candidate_dir" "$candidate"',
    ];
    expect(inlineTreeChanges(commands.join('\n'))).toEqual(commands);
    expect(inlineTreeChanges([
      'git rev-parse HEAD',
      'git fetch origin "$target"',
      'git -C "workspace copy" -c core.quotePath=true --no-pager status',
    ].join('\n'))).toEqual([]);
  });

  test('keeps PR workflow scripts on the merge checkout and names trusted exceptions', () => {
    const workflows = readWorkflows();
    const prFiles = new Set([...workflows].filter(([, { on }]) => workflowEvents(on).includes('pull_request'))
      .map(([file]) => file));
    for (const file of prFiles) {
      for (const job of Object.values(workflows.get(file).jobs)) {
        if (job.uses?.startsWith('./.github/workflows/') && !fullOnlyConditions.includes(job.if)) {
          prFiles.add(path.basename(job.uses));
        }
      }
    }
    const files = new Set(prFiles);
    const localActions = new Set();
    const prActions = new Set();
    const externalActions = [
      'actions/cache/restore', 'actions/cache/save', 'actions/checkout', 'actions/dependency-review-action',
      'actions/download-artifact', 'actions/setup-java', 'actions/setup-node', 'actions/upload-artifact',
    ];
    const checkoutExceptions = {
      // The PR workflow's own code lives here. It runs against the separate pinned subject.
      'console-v2-auth-stack.yml/stack/workflow': { path: 'workflow' },
      // The pinned qualification subject supplies schema, configuration and locked dependencies.
      'console-v2-auth-stack.yml/stack/candidate': { path: 'candidate', ref: '${{ steps.pin.outputs.sha }}' },
      // Load verdict policy from the trusted target base so the candidate cannot change its own gate.
      'public-ci.yml/ci-gate/verdict-checkout': {
        ref: '${{ env.VERDICT_BASE }}',
        if: "${{ !cancelled() && steps.verdict-base.outcome == 'success' }}",
      },
      'public-ci.yml/ci-gate/database-policy': {
        ref: '${{ steps.evidence.outputs.base }}',
        if: "${{ always() && env.DATABASE_REQUESTED == 'true' && steps.evidence.outcome == 'success' }}",
      },
      // Only test inventory comes from the tested tree, in a separate checkout.
      'public-ci.yml/ci-gate/database-checkout': {
        ref: '${{ github.sha }}',
        path: 'tested',
        if: databaseCheckoutCondition,
      },
    };
    const baseReads = {
      ...Object.fromEntries(['append-only', 'unit', 'ui'].map(job => [
        'public-ci.yml/' + job + '/guards', ['git show "$base:$file" > "$dir/$file"'],
      ])),
      'public-ci.yml/append-only/changes': ['git show "$base:scripts/ci-hosted/$file" > "$selector_dir/$file"'],
      // The PR cannot change the enforcement of append-only migrations or install policy.
      'public-ci.yml/append-only/Migrations are append-only': [
        'node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" migrations.cjs "$base" || result=$?',
      ],
      'public-ci.yml/append-only/Check candidate install policy with base code': [
        'node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" install-policy.cjs',
      ],
      // The tests use the trusted harness to prevent the candidate from changing how its checks run.
      'public-ci.yml/unit/jest_gate': ['node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" jest.cjs unit'],
      'public-ci.yml/ui/jest_gate': ['node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" jest.cjs ui'],
      // The target base owns the scanner. Its dependency list stays in the extraction loop.
      'public-ci.yml/append-only/Check candidate commits and added content': [
        'git show "$PRIVACY_BASE:scripts/ci-hosted/$file" > "$scanner/$file"',
      ],
    };
    const checkouts = {};
    const reads = {};
    const beforeCheckout = [];
    const nondefaultDirectories = [];
    const directDownloads = [];
    const treeChanges = {};
    const inspectSteps = (scope, steps, runsOnPr, composite = false) => {
      let checkoutSeen = false;
      let onlyNamedCheckouts = Object.keys(checkoutExceptions).some(location => location.startsWith(scope + '/'));
      for (const [index, step] of steps.entries()) {
        const location = scope + '/' + (step.id ?? step.name ?? step.with?.path ?? index);
        if (step.uses?.startsWith('./')) {
          (runsOnPr ? prActions : localActions).add(step.uses);
        } else if (step.uses) {
          expect(externalActions).toContain(/^([\w./-]+)@[0-9a-f]{40}$/i.exec(step.uses)?.[1].toLowerCase());
        }
        if (checkout.test(step.uses ?? '')) {
          expect(composite).toBe(false);
          checkoutSeen = true;
          if (runsOnPr) {
            if (Object.hasOwn(checkoutExceptions, location)) {
              expect(checkouts[location]).toBeUndefined();
              checkouts[location] = checkoutSource(step);
            } else {
              expect({ location, source: checkoutSource(step), onlyNamedCheckouts })
                .toEqual({ location, source: {}, onlyNamedCheckouts: false });
              onlyNamedCheckouts = true;
            }
          }
        }
        if (!runsOnPr) continue;
        if (downloadArtifact.test(step.uses ?? '')) {
          expect({ location, allowed: sameRunArtifact(step) }).toEqual({ location, allowed: true });
        }
        if (inlineArtifactDownload(step.run)) directDownloads.push(location);
        const changes = inlineTreeChanges(step.run);
        if (changes.length) {
          expect(treeChanges[location]).toBeUndefined();
          treeChanges[location] = changes;
        }
        if (step.run || step.uses?.startsWith('./')) {
          if (!checkoutSeen && !composite) beforeCheckout.push(location);
          if (step['working-directory'] !== undefined) nondefaultDirectories.push(location);
        }
        // Inventory literal base-code reads in YAML without interpreting shell scripts.
        const commands = shellLines(step.run ?? '')
          .filter(line => /\bgit\b.*\bshow\b|\bnode\b.*\bbase-guard\.cjs\b/.test(line));
        if (commands.length) {
          expect(reads[location]).toBeUndefined();
          reads[location] = commands;
        }
      }
    };
    for (const file of files) {
      const definition = workflows.get(file);
      const runsOnPr = prFiles.has(file);
      if (runsOnPr) expect(definition.defaults?.run?.['working-directory']).toBeUndefined();
      for (const [jobId, job] of Object.entries(definition.jobs)) {
        if (job.uses) {
          if (file === 'pr-hygiene.yml'
            && /^OpsTechs3-Platform\/ci-workflows\/\.github\/workflows\/pr-hygiene(?:-report)?\.yml@[0-9a-f]{40}$/.test(job.uses)) {
            continue;
          }
          // A local reusable workflow comes from the same commit as its caller.
          expect(job.uses).toMatch(/^\.\/\.github\/workflows\/[\w.-]+\.ya?ml$/);
          files.add(path.basename(job.uses));
        } else {
          if (runsOnPr) expect(job.defaults?.run?.['working-directory']).toBeUndefined();
          inspectSteps(file + '/' + jobId, job.steps, runsOnPr);
        }
      }
    }
    const inspectAction = (use, runsOnPr) => {
      expect(use).toMatch(/^\.(?:\/\.?[\w-][\w.-]*)+$/);
      const directory = path.resolve(workflowDir, '../..', use);
      const yml = path.join(directory, 'action.yml');
      const action = yaml.parse(fs.readFileSync(fs.existsSync(yml) ? yml : path.join(directory, 'action.yaml'), 'utf8'));
      if (action.runs.using === 'composite') inspectSteps(use, action.runs.steps, runsOnPr, true);
    };
    for (const use of prActions) inspectAction(use, true);
    for (const use of localActions) {
      if (!prActions.has(use)) inspectAction(use, false);
    }
    expect(checkouts).toEqual(checkoutExceptions);
    expect(reads).toEqual(baseReads);
    expect(directDownloads).toEqual([]);
    // The privacy scanner reads commit objects in an empty worktree.
    expect(treeChanges).toEqual({
      'public-ci.yml/append-only/Check candidate commits and added content': [
        'git worktree add --detach --no-checkout "$candidate" "$PRIVACY_HEAD"',
      ],
    });
    // These inline commands need no repository files before checkout.
    expect(beforeCheckout.sort()).toEqual([
      'public-ci.yml/ci-gate/Require complete Ui Jest shard results',
      'public-ci.yml/ci-gate/Require the complete producer set',
      'public-ci.yml/ci-gate/evidence',
      'public-ci.yml/ci-gate/verdict-base',
      'public-ci.yml/database-build/Record database job start',
      'public-ci.yml/database-pgtap/Record database job start',
      'public-ci.yml/database-replay-build/Record database job start',
    ]);
    // Both proof commands name the driver in the first checkout explicitly (asserted below).
    expect(nondefaultDirectories).toEqual([
      'console-v2-auth-stack.yml/stack/proof',
      'console-v2-auth-stack.yml/stack/timeout-proof',
    ]);
  });

  test('checks the workflow commit immediately after checkout in each public PR code job', () => {
    const guard = workflow.jobs['append-only'].steps[1];
    expect(guard).toMatchObject({ id: 'pr-workflow-checkout', if: "github.event_name == 'pull_request'" });
    expect(guard['continue-on-error']).toBeUndefined();
    for (const job of ['append-only', 'unit', 'ui']) {
      const [first, second] = workflow.jobs[job].steps;
      expect(first.uses).toMatch(checkout);
      expect(second).toEqual(guard);
    }

    const cwd = path.resolve(workflowDir, '../..');
    const checkoutHead = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd, encoding: 'utf8', timeout: 5000 });
    expect(checkoutHead.status).toBe(0);
    const head = checkoutHead.stdout.trim();
    const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
    const run = sha => spawnSync(bash, ['--noprofile', '--norc', '-eo', 'pipefail', '-s'], {
      cwd, input: guard.run, env: { ...process.env, BASH_ENV: '', GITHUB_WORKFLOW_SHA: sha },
      encoding: 'utf8', timeout: 5000, windowsHide: true,
    });
    expect(run(head).status).toBe(0);
    const mismatch = run('0'.repeat(40));
    expect(mismatch.status).toBe(1);
    expect(mismatch.stdout).toContain(`PR checkout ${head} differs from workflow commit`);
  });

  test('binds Auth stack proof scripts to the workflow commit', () => {
    const file = 'console-v2-auth-stack.yml';
    const { steps } = readWorkflow(file).jobs.stack;
    expect(steps.find(step => step.with?.path === 'workflow').with.ref).toBeUndefined();
    expect(steps.find(step => step.id === 'pin').run)
      .toContain('[[ "$(git -C workflow rev-parse HEAD)" == "$GITHUB_WORKFLOW_SHA" ]]');
    const pullRequestFields = [...workflowSource(file).matchAll(/\bgithub\.event\.pull_request(?:\.(\w+)|\[['"](\w+)['"]\])/g)]
      .map(([, dotted, indexed]) => dotted ?? indexed);
    expect([...new Set(pullRequestFields)].sort()).toEqual(['draft', 'number']);

    const runProof = 'GITHUB_SHA="$GITHUB_WORKFLOW_SHA" node ../workflow/scripts/ci-hosted/console-v2-auth-qualification.cjs --stack-only';
    for (const [id, command] of [
      ['proof', runProof],
      ['timeout-proof', `PATH="$RUNNER_TEMP/bin:$PATH" ${runProof} || status=$?`],
    ]) {
      const step = steps.find(entry => entry.id === id);
      expect(step['working-directory']).toBe('candidate');
      expect(shellLines(step.run).filter(line => /\bnode\s/.test(line))).toEqual([command]);
    }

    const script = fs.readFileSync(path.resolve(__dirname, '../../../scripts/ci-hosted/console-v2-auth-qualification.cjs'), 'utf8');
    // Candidate loads are data and the locked pg client. The proof helpers come from the workflow tree.
    const candidateLoads = [...script.matchAll(/\bcandidate\(([^)]*)\)/g)].map(([, input]) => input);
    expect(candidateLoads).toHaveLength(5);
    expect(candidateLoads.join('\n')).toMatch(
      /^'\.\/package\.json'\n'\.\/config\/ci\/hosted-supabase-images\.json'\n'\.\/tests\/fixtures\/ci\/supabase-services-[\d.]+\.json'\n'\.\/config\/ci\/cloud-pool-db-local\.json'\n'pg'$/,
    );
  });

  test('rehearses the candidate migrations and bundles on renderer and pg_net retirement PRs', () => {
    const rehearsal = readWorkflow('renderer-upgrade-rehearsal.yml');
    const { steps } = rehearsal.jobs.rehearsal;
    expect(rehearsal.on.pull_request.paths).toContain('supabase/migrations/*_retire_pg_net_extension_v1.sql');
    expect(steps.find(step => step.uses?.startsWith('actions/checkout@')).with.ref).toBeUndefined();
    expect(steps.find(step => step.id === 'rehearse')).toMatchObject({
      env: { REHEARSAL_MAIN_SHA: "${{ github.event_name == 'pull_request' && github.sha || '' }}" },
      run: 'node scripts/ci-hosted/renderer-upgrade-rehearsal.cjs',
    });
  });

  test('screens the exact proposed range with target-base privacy code', () => {
    const step = workflow.jobs['append-only'].steps.find(entry => entry.name === 'Check candidate commits and added content');
    expect(step).toMatchObject({
      if: "github.event_name == 'pull_request'",
      env: {
        PRIVACY_BASE: '${{ steps.pr-base.outputs.base }}',
        PRIVACY_HEAD: '${{ github.event.pull_request.head.sha }}',
      },
    });
    expect(step.run).toContain('git worktree add --detach --no-checkout "$candidate" "$PRIVACY_HEAD"');
    expect(step.run.split('\n').filter(line => /\bnode\s/.test(line))).toEqual([
      '(cd "$candidate" && node "$scanner/privacy-check.cjs" "$PRIVACY_BASE" "$PRIVACY_HEAD")',
    ]);
  });

  test('runs six independent from-zero shards by default and reuses the build only on opt-in dispatch', () => {
    const coldBuild = workflow.jobs['database-build'];
    const build = workflow.jobs['database-replay-build'];
    const shards = workflow.jobs['database-pgtap'];
    expect(workflow.on.workflow_dispatch.inputs.reuse_database_replay).toMatchObject({ type: 'boolean', default: false });
    expect(workflow.on.workflow_call?.inputs?.reuse_database_replay).toBeUndefined();
    expect(workflow.env.DATABASE_REPLAY_REQUESTED).toBe(replayEvent);
    expect(coldBuild.if).toBe(coldBuildEvent);
    expect(build.if).toBe(replayEvent);
    expect(build.steps).toEqual(coldBuild.steps);
    expect(build.steps[0]).toEqual({
      name: 'Record database job start',
      run: 'echo "JOB_STARTED_AT=$(date +%s)" >> "$GITHUB_ENV"',
    });
    expect(build.steps[1].uses).toMatch(checkout);
    expect(checkoutSource(build.steps[1])).toEqual({});
    expect(shards.if).toBe(shardEvent);
    expect(PGTAP_SHARD_COUNT).toBe(6);
    expect(shards.strategy.matrix.shard).toEqual(Array.from({ length: PGTAP_SHARD_COUNT }, (_, index) => index + 1));
    expect(shards.strategy['fail-fast']).toBe(false);
    expect(shards.env.PGTAP_SHARD).toBe('${{ matrix.shard }}/${{ strategy.job-total }}');
    expect(shards.needs).toEqual(['database-replay-build']);
    for (const job of [coldBuild, build, shards]) {
      expect(job['timeout-minutes']).toBe(20);
      expect(job.steps.find(step => step.id === 'subject').run).toBe('node scripts/ci-hosted/tasks.cjs detect database');
      expect(job.steps.find(step => step.run === 'node scripts/ci-hosted/backend.cjs').if).toBe("steps.subject.outputs.present == 'true'");
    }
    const upload = build.steps.find(step => step.id === 'replay-upload');
    expect(upload.if).toBe(
      "env.DATABASE_REPLAY_REQUESTED == 'true' && steps.subject.outputs.present == 'true' && steps.image_preflight.outputs.pinned == 'true'",
    );
    expect(build.steps.indexOf(upload)).toBeGreaterThan(build.steps.findIndex(step => step.id === 'qualification'));
    expect(upload.uses).toBe('actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9');
    expect(upload.with).toEqual({
      name: 'database-replay-${{ github.run_id }}-${{ github.run_attempt }}',
      path: '${{ runner.temp }}/database-replay',
      'if-no-files-found': 'error',
      'compression-level': 0,
      'retention-days': 1,
    });
    expect(build.outputs['replay-artifact-id']).toBe('${{ steps.replay-upload.outputs.artifact-id }}');
    expect(build.outputs['replay-sha256']).toBe('${{ steps.qualification.outputs.replay_sha256 }}');
    const download = shards.steps.find(step => downloadArtifact.test(step.uses ?? ''));
    expect(download.if).toBe("env.DATABASE_REPLAY_REQUESTED == 'true' && steps.subject.outputs.present == 'true'");
    expect(download.uses).toBe('actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333');
    expect(download.with).toEqual({
      'artifact-ids': '${{ needs.database-replay-build.outputs.replay-artifact-id }}',
      path: '${{ runner.temp }}/database-replay',
      'digest-mismatch': 'error',
    });
    expect(shards.steps.indexOf(download)).toBeLessThan(shards.steps.findIndex(step => step.id === 'qualification'));

    const signedInCall = workflow.jobs['signed-in-browser'];
    expect(signedInCall.needs).toEqual(['database-replay-build']);
    expect(signedInCall.if).toBe(shardEvent);
    expect(signedInCall.with).toEqual({
      reuse_database_replay: "${{ github.event_name == 'workflow_dispatch' && inputs.reuse_database_replay == true }}",
      replay_artifact_id: '${{ needs.database-replay-build.outputs.replay-artifact-id }}',
      replay_sha256: '${{ needs.database-replay-build.outputs.replay-sha256 }}',
    });
    const signedInWorkflow = readWorkflow('signed-in-browser.yml');
    expect(signedInWorkflow.on.workflow_call.inputs).toMatchObject({
      reuse_database_replay: { type: 'boolean', default: false },
      replay_artifact_id: { type: 'string', default: '' },
      replay_sha256: { type: 'string', default: '' },
    });
    const signedInSteps = signedInWorkflow.jobs.fieldops.steps;
    const signedInGuard = signedInSteps.find(step => step.name === 'Require the database replay artifact ID');
    const signedInDownload = signedInSteps.find(step => downloadArtifact.test(step.uses ?? ''));
    const signedInBackend = signedInSteps.find(step => step.id === 'backend');
    expect(signedInGuard.if).toBe('inputs.reuse_database_replay');
    expect(signedInDownload.if).toBe('inputs.reuse_database_replay');
    expect(signedInDownload.with).toEqual({
      'artifact-ids': '${{ inputs.replay_artifact_id }}',
      path: '${{ runner.temp }}/database-replay',
      'digest-mismatch': 'error',
    });
    expect(signedInSteps.indexOf(signedInGuard)).toBe(signedInSteps.indexOf(signedInDownload) - 1);
    expect(signedInSteps.indexOf(signedInDownload)).toBeLessThan(signedInSteps.indexOf(signedInBackend));
    expect(signedInBackend.env).toMatchObject({
      DATABASE_REPLAY_REQUESTED: '${{ inputs.reuse_database_replay }}',
      DATABASE_REPLAY_SHA256: '${{ inputs.replay_sha256 }}',
    });
  });

  test('refuses a missing or malformed replay artifact ID before download', () => {
    const { steps } = workflow.jobs['database-pgtap'];
    const guard = steps.find(step => step.name === 'Require the database replay artifact ID');
    const download = steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
    expect(steps.indexOf(guard)).toBe(steps.indexOf(download) - 1);
    expect(guard.if).toBe(download.if);
    expect(guard['continue-on-error']).toBeUndefined();
    expect(guard.env).toEqual({ REPLAY_ARTIFACT_ID: download.with['artifact-ids'] });
    for (const [id, expected] of [['', 1], ['0', 1], ['123,456', 1], ['123', 0]]) {
      const result = spawnSync('bash', ['-c', guard.run], {
        env: { ...process.env, REPLAY_ARTIFACT_ID: id }, encoding: 'utf8', windowsHide: true,
      });
      expect({ error: result.error, status: result.status }).toEqual({ error: undefined, status: expected });
      if (expected) expect(result.stdout).toContain('The database build did not publish a replay artifact');
    }
  });

  test('refuses a missing or malformed replay artifact ID or SHA-256 before signed-in browser download', () => {
    const signedInWorkflow = readWorkflow('signed-in-browser.yml');
    const { steps } = signedInWorkflow.jobs.fieldops;
    const guard = steps.find(step => step.name === 'Require the database replay artifact ID');
    const download = steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
    expect(steps.indexOf(guard)).toBe(steps.indexOf(download) - 1);
    expect(guard.if).toBe(download.if);
    expect(guard['continue-on-error']).toBeUndefined();
    expect(guard.env).toEqual({
      REPLAY_ARTIFACT_ID: download.with['artifact-ids'],
      DATABASE_REPLAY_SHA256: '${{ inputs.replay_sha256 }}',
    });
    const validSha = 'a'.repeat(64);
    for (const [id, sha, expected, message] of [
      ['', validSha, 1, 'The database build did not publish a replay artifact'],
      ['0', validSha, 1, 'The database build did not publish a replay artifact'],
      ['123,456', validSha, 1, 'The database build did not publish a replay artifact'],
      ['123', '', 1, 'The database build did not publish a replay SHA-256 digest'],
      ['123', 'A'.repeat(64), 1, 'The database build did not publish a replay SHA-256 digest'],
      ['123', 'a'.repeat(63), 1, 'The database build did not publish a replay SHA-256 digest'],
      ['123', validSha, 0, ''],
    ]) {
      const result = spawnSync('bash', ['-c', guard.run], {
        env: { ...process.env, REPLAY_ARTIFACT_ID: id, DATABASE_REPLAY_SHA256: sha },
        encoding: 'utf8',
        windowsHide: true,
      });
      expect({ error: result.error, status: result.status }).toEqual({ error: undefined, status: expected });
      if (expected) expect(result.stdout).toContain(message);
    }
  });

  test.each(['database-build', 'database-replay-build'])('requires the hosted k6 stage and its evidence in %s', (name) => {
    const build = workflow.jobs[name];
    expect(build.env.LOAD_PERFORMANCE_REQUESTED).toBe(fullEvent);
    expect(workflow.jobs['ci-gate'].needs).toContain(name);
    const upload = build.steps.find(step => step.name === 'Upload k6 performance evidence');
    expect(build.steps.indexOf(upload)).toBeGreaterThan(build.steps.findIndex(step => step.id === 'qualification'));
    expect(upload).toMatchObject({
      if: "${{ !cancelled() && env.LOAD_PERFORMANCE_REQUESTED == 'true' }}",
      with: { path: 'ci-reports/load-performance.json', 'if-no-files-found': 'error' },
    });
  });

  test('keeps pgTAP summary upload failures separate from shard test failures', () => {
    const steps = workflow.jobs['database-pgtap'].steps;
    const qualification = steps.find(step => step.id === 'qualification');
    const upload = steps.find(step => step.id === 'pgtap-summary-upload');
    const report = steps.find(step => step.name === 'Report pgTAP summary upload failure');
    expect(qualification['continue-on-error']).toBeUndefined();
    expect(upload).toMatchObject({ if: 'always()', 'continue-on-error': true });
    expect(steps.indexOf(upload)).toBeGreaterThan(steps.indexOf(qualification));
    expect(steps.indexOf(report)).toBeGreaterThan(steps.indexOf(upload));
    expect(report.if).toBe("${{ !cancelled() && steps.pgtap-summary-upload.outcome == 'failure' }}");
    expect(report.run).toContain('echo "::warning::$message"');
    expect(report.run).toContain('echo "$message" >> "$GITHUB_STEP_SUMMARY"');
  });

  test('restores warmed dependency caches before pgTAP without moving cold installs out of the backend', () => {
    const steps = workflow.jobs['database-pgtap'].steps;
    const setup = steps.find(step => step.uses?.startsWith('actions/setup-node@'));
    const restore = steps.find(step => step.id === 'install');
    const qualify = steps.find(step => step.id === 'qualification');
    expect(setup.with['node-version-file']).toBe('.nvmrc');
    expect(setup.with['package-manager-cache']).toBe(false);
    expect(restore.uses).toBe('./.github/actions/ci-workspace-dependencies');
    expect(restore.if).toBe(qualify.if);
    expect(restore.with).toEqual({ 'restore-only': 'true' });
    expect(steps.indexOf(setup)).toBeLessThan(steps.indexOf(restore));
    expect(steps.indexOf(restore)).toBeLessThan(steps.indexOf(qualify));
    expect(qualify.env).toEqual({
      DATABASE_REPLAY_SHA256: '${{ needs.database-replay-build.outputs.replay-sha256 }}',
      NPM_CONFIG_CACHE: '${{ runner.temp }}/npm-cache',
      WORKSPACE_CACHE_HIT: '${{ steps.install.outputs.workspace-cache-hit }}',
    });
    const action = yaml.parse(fs.readFileSync(path.resolve(__dirname,
      '../../../.github/actions/ci-workspace-dependencies/action.yml'), 'utf8'));
    const install = action.runs.steps.find(step => step.name === 'Ensure pinned npm and locked dependencies');
    const save = action.runs.steps.find(step => step.uses?.startsWith('actions/cache/save@'));
    expect(action.inputs['restore-only'].default).toBe('false');
    expect(action.outputs['workspace-cache-hit'].value).toContain('steps.workspace.outputs.cache-hit');
    expect(install.if).toBe("inputs.keys-only != 'true' && inputs.restore-only != 'true'");
    expect(save.if).toContain("inputs.restore-only != 'true'");
  });

  test('selects light jobs only with the required pull request base helpers', () => {
    const { jobs } = workflow;
    const changes = jobs['append-only'].steps.find(step => step.id === 'changes');
    expect(changes.if).toBe("github.event_name == 'pull_request'");
    expect(changes.run).toContain("git rev-parse --verify 'HEAD^1^{commit}'");
    expect(changes.run).toContain('for file in changes.cjs workspace-tia.cjs');
    expect(changes.run).toContain('git show "$base:scripts/ci-hosted/$file" > "$selector_dir/$file"');
    expect(changes.run).toContain('node "$selector_dir/changes.cjs" "$base"');
    expect(changes.run).toContain('grep -Ex "$gate=(true|false)" <<< "$gates" >> "$GITHUB_OUTPUT"');
    const whitespace = jobs.unit.steps.find(step => step.name === 'Check changed-line whitespace');
    expect(whitespace.if).toBe("${{ !cancelled() && matrix.shard == 1 && steps.lint_base.outcome == 'success' && github.event_name == 'pull_request' }}");
    expect(whitespace.run).toBe('git -c core.whitespace=cr-at-eol diff --check "$LOCAL_GATE_BASE_SHA" HEAD --');
    expect(whitespace['continue-on-error']).toBeUndefined();
    expect(jobs.unit.steps.indexOf(whitespace)).toBeGreaterThan(jobs.unit.steps.findIndex(step => step.id === 'lint_base'));
    const sourceChecks = jobs.unit.steps.find(step => step.name === 'Check changed source lint and formatting');
    expect(sourceChecks.if).toBe("${{ !cancelled() && matrix.shard == 1 && steps.install.outcome == 'success' && steps.lint_base.outcome == 'success' && github.event_name == 'pull_request' }}");
    expect(sourceChecks.run).toBe('node scripts/ci-hosted/tasks.cjs source --base "$LOCAL_GATE_BASE_SHA" --head HEAD');
    expect(sourceChecks['continue-on-error']).toBeUndefined();
    expect(jobs.unit.steps.indexOf(sourceChecks)).toBeGreaterThan(jobs.unit.steps.findIndex(step => step.id === 'install'));
    expect(jobs.unit.steps.indexOf(sourceChecks)).toBeGreaterThan(jobs.unit.steps.findIndex(step => step.id === 'lint_base'));
    expect(jobs['append-only'].outputs).toMatchObject({
      pr_base: '${{ steps.pr-base.outputs.base }}',
      pr_pin_attempt: '${{ steps.pr-base.outputs.attempt }}',
    });
    const prBase = jobs['append-only'].steps.find(step => step.id === 'pr-base');
    expect(prBase).toBeDefined();
    expect(prBase.if).toBe("github.event_name == 'pull_request'");
    expect(jobs['append-only'].steps.indexOf(prBase)).toBeLessThan(jobs['append-only'].steps.indexOf(changes));
    expect(jobs.unit.env.LOCAL_GATE_BASE_SHA).toBeUndefined();
    expect(jobs.unit.steps.find(step => step.id === 'lint_base').env.SELF_GATE_BASE).toBe('${{ steps.self_gate.outputs.base }}');
    expect(Object.keys(jobs['append-only'].outputs).sort()).toEqual(['console_v2_vitest', 'partition_selection', 'pr_base', 'pr_pin_attempt', 'provenance', 'typecheck', 'ui', 'unit']);
    for (const gate of ['unit', 'ui', 'typecheck', 'console_v2_vitest']) {
      expect(jobs['append-only'].outputs[gate]).toBe(`\${{ steps.changes.outputs.${gate} }}`);
    }
    expect(jobs.ui.needs).toBeUndefined();
    expect(jobs.ui.steps.find(step => step.id === 'self_gate').run).toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/self-gate.cjs" --with-tia');
    expect(jobs.unit.steps.find(step => step.id === 'self_gate').run).toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/self-gate.cjs" --with-tia');
  });

  test('rejects a stale merge before publishing a PR pin', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-ci-target-'));
    try {
      const repo = path.join(root, 'repo');
      const checked = path.join(root, 'checked');
      fs.mkdirSync(repo);
      const git = (args, cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      const commit = (filename, source) => {
        const file = path.join(repo, filename);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, source);
        git(['add', '--', filename]);
        git(['commit', '-qm', 'Update ' + filename]);
        return git(['rev-parse', 'HEAD']);
      };
      git(['init', '-q', '-b', 'main']);
      git(['config', 'user.name', 'CI fixture']);
      git(['config', 'user.email', 'fixture@example.invalid']);
      git(['config', 'commit.gpgsign', 'false']);
      git(['config', 'uploadpack.allowFilter', 'true']);
      git(['config', 'uploadpack.allowReachableSHA1InWant', 'true']);
      const base = commit('eslint.config.mjs', 'export default [];\n');
      git(['switch', '-qc', 'pr']);
      const pr = commit('apps/example/index.js', 'debugger;\n');
      git(['switch', '-qc', 'event-merge', base]);
      git(['merge', '--no-ff', '-qm', 'Event merge', pr]);
      const event = git(['rev-parse', 'HEAD']);
      git(['switch', '-q', 'main']);
      git(['worktree', 'add', '--quiet', '--detach', checked, event]);

      const { steps } = workflow.jobs['append-only'];
      const output = path.join(root, 'pin.out');
      const run = (step, env = {}) => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
        cwd: checked,
        encoding: 'utf8',
        env: {
          ...process.env,
          RUNNER_TEMP: root,
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_REPOSITORY: 'repo',
          GITHUB_SERVER_URL: pathToFileURL(root).href,
          GITHUB_WORKFLOW_SHA: event,
          GITHUB_RUN_ATTEMPT: '1',
          GITHUB_OUTPUT: output,
          PR_TARGET: 'main',
          PR_HEAD: pr,
          ...env,
        },
      });
      const checkTree = steps.find(step => step.id === 'pr-workflow-checkout');
      const select = steps.find(step => step.id === 'pr-base');
      expect(select.env.PR_HEAD).toBe('${{ github.event.pull_request.head.sha }}');
      const wrongHead = run(select, { PR_HEAD: base });
      expect(wrongHead.status).toBe(1);
      expect(wrongHead.stderr).toContain('The GitHub merge checkout does not contain the event PR head.');
      expect(fs.existsSync(output)).toBe(false);
      expect(run(checkTree).status).toBe(0);
      expect(run(select).status).toBe(0);
      expect(fs.readFileSync(output, 'utf8')).toBe('base=' + base + '\nattempt=1\n');
      fs.unlinkSync(output);

      const validate = workflow.jobs['ci-gate'].steps.find(step => step.id === 'verdict-base');
      const rerun = pin => run(validate, { GITHUB_RUN_ATTEMPT: '2', PR_PIN_ATTEMPT: '1', VERDICT_BASE: pin });
      const refresh = 'refresh the merge ref and start a new ready-for-review run (DELIVERY.md#refresh-the-pr-merge-ref).';
      expect(rerun(base).status).toBe(0);
      const unavailableTarget = run(validate, {
        GITHUB_RUN_ATTEMPT: '2', PR_PIN_ATTEMPT: '1', VERDICT_BASE: base, PR_TARGET: 'missing-target',
      });
      expect(unavailableTarget.status).toBe(1);
      expect(unavailableTarget.stderr).toContain(
        'Could not verify the target of the re-run. ' +
        'Ask Delivery to ' + refresh,
      );
      commit('apps/example/other.js', 'export const value = 2;\n');
      expect(rerun(base).status).toBe(0);
      let pin = commit('eslint.config.mjs', 'export default [{ rules: { "no-debugger": "error" } }];\n');
      const stale = run(select, { GITHUB_RUN_ATTEMPT: '2' });
      expect(stale.status).toBe(1);
      expect(stale.stderr).toContain('The GitHub merge checkout is behind the current target. Ask Delivery to ' + refresh);
      expect(fs.existsSync(output)).toBe(false);
      expect(git(['rev-parse', 'HEAD'], checked)).toBe(event);

      for (const [filename, source] of Object.entries({
        '.github/workflows/other.yml': 'name: Example\n',
        'config/ci/critical-paths.json': '{}\n',
        'config/docs/ssot-critical-docs.json': '{}\n',
        'scripts/ci-hosted/context-budget-check.cjs': '// Changed context-budget checker\n',
        'scripts/ci-hosted/pr-metadata-check.cjs': '// Changed PR metadata checker\n',
        'scripts/ci-hosted/review-verdict.cjs': '// Changed verdict helper\n',
        'AGENTS.md': '# Changed critical-path documentation\n',
        'CLAUDE.md': ['@', 'AGENTS.md\n'].join(''),
      })) {
        const target = commit(filename, source);
        const unsupported = rerun(pin);
        expect(unsupported.status).toBe(1);
        expect(unsupported.stderr).toContain(
          'The target workflows or PR gate inputs changed. Ask Delivery to ' + refresh,
        );
        pin = target;
      }

      // Delivery verifies the new merge's parents before requesting a ready-for-review run on the same PR head.
      git(['switch', '-qc', 'fresh-event']);
      git(['merge', '--no-ff', '-qm', 'Fresh event merge', pr]);
      const fresh = git(['rev-parse', 'HEAD']);
      expect(git(['rev-parse', 'HEAD^1', 'HEAD^2']).split('\n')).toEqual([pin, pr]);
      git(['checkout', '--quiet', '--detach', fresh], checked);
      const freshRun = { GITHUB_RUN_ATTEMPT: '1', GITHUB_WORKFLOW_SHA: fresh };
      expect(run(checkTree, freshRun).status).toBe(0);
      expect(run(select, freshRun).status).toBe(0);
      expect(fs.readFileSync(output, 'utf8')).toBe('base=' + pin + '\nattempt=1\n');
      expect(run(validate, { ...freshRun, PR_PIN_ATTEMPT: '1', VERDICT_BASE: pin }).status).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('passes the pinned base and original PR identity to the trusted verdict helper', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-verdict-event-'));
    try {
      const original = path.join(root, 'event.json');
      const event = { pull_request: { number: 3, head: { sha: 'a'.repeat(40) }, base: { sha: 'b'.repeat(40) } } };
      fs.writeFileSync(original, JSON.stringify(event));
      const source = workflow.jobs['ci-gate'].steps.find(step => step.id === 'review-verdict').run;
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c',
        'node() { cat "$GITHUB_EVENT_PATH"; }\n' + source], {
        encoding: 'utf8',
        env: { ...process.env, RUNNER_TEMP: root, GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: original, VERDICT_BASE: 'c'.repeat(40) },
      });
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        pull_request: { ...event.pull_request, base: { sha: 'c'.repeat(40) } },
      });
      expect(JSON.parse(fs.readFileSync(original, 'utf8'))).toEqual(event);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('runs full Console V2 Vitest sharded across both Ui Jest shards and skips only when untouched', () => {
    const { jobs } = workflow;
    const step = jobs.ui.steps.find(candidate => candidate.name === 'Run Console v2 Vitest');
    expect(jobs['append-only'].outputs.console_v2_vitest).toBe('${{ steps.changes.outputs.console_v2_vitest }}');
    expect(step.if).toBe(
      "${{ !cancelled() && steps.self_gate.outputs.ui != 'false' && steps.install.outcome == 'success' "
      + "&& (env.FULL_CI == 'true' || steps.self_gate.outputs.console_v2_vitest != 'false') }}",
    );
    const fieldops = jobs.ui.steps.find(candidate => candidate.name === 'Run FieldOps UI tests');
    expect(fieldops.if).toBe("${{ !cancelled() && matrix.shard == 1 && steps.self_gate.outputs.ui != 'false' && steps.install.outcome == 'success' }}");
    expect(fieldops.run).toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/jest.cjs" ui:fieldops');
    for (const runner of [step, fieldops]) expect(runner['continue-on-error']).toBeUndefined();
    expect(step.run).toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/vitest.cjs" ${{ matrix.shard }}/${{ strategy.job-total }}');
  });

  test('calls both Android Detox jobs with read-only access and retains the signed-build smoke', () => {
    const call = workflow.jobs['fieldops-android-detox'];
    expect(call.if).toBe(fullRunning);
    expect(call.with).toEqual({ run_smoke: true, run_writes: true });
    expect(call.uses).toBe('./.github/workflows/fieldops-android-detox.yml');
    expect(call.permissions).toEqual({ actions: 'read', contents: 'read' });
    const detox = yaml.parse(fs.readFileSync(path.resolve(__dirname, '../../..', call.uses), 'utf8'));
    expect(detox.on).toEqual({
      workflow_call: { inputs: {
        run_smoke: { type: 'boolean', default: true },
        run_writes: { type: 'boolean', default: true },
      } },
      workflow_run: { workflows: ['FieldOps Android CI'], branches: ['main'], types: ['completed'] },
    });
    expect(Object.keys(detox.jobs)).toEqual(['detox', 'fixture-detox']);
    expect(detox.jobs.detox.permissions).toEqual(call.permissions);
    expect(detox.jobs.detox.if).toBe(
      "github.event_name != 'pull_request' && ((github.event_name != 'workflow_run' && inputs.run_smoke) || "
      + "(github.event_name == 'workflow_run' && github.event.workflow_run.conclusion == 'success' && "
      + "(github.event.workflow_run.event == 'workflow_dispatch' || github.event.workflow_run.event == 'schedule') && "
      + "github.event.workflow_run.head_branch == 'main' && "
      + "github.event.workflow_run.head_repository.full_name == github.repository))"
    );
    const smoke = detox.jobs.detox.steps;
    const build = smoke.find(step => step.id === 'build');
    const downloads = smoke.filter(step => downloadArtifact.test(step.uses ?? ''));
    expect(downloads.map(step => ({ name: step.name, with: step.with }))).toEqual([{
      name: 'Download signed FieldOps APK pair',
      with: {
        name: '${{ steps.build.outputs.name }}',
        'run-id': '${{ steps.build.outputs.run }}',
        'github-token': '${{ github.token }}',
        path: '${{ env.FIELDOPS_DETOX_APK_DIR }}',
      },
    }]);
    expect(build.env.GH_TOKEN).toBe('${{ github.token }}');
    expect(build.run).toContain(
      'repos/$GITHUB_REPOSITORY/actions/workflows/fieldops-android-ci.yml/runs?branch=main&status=success&per_page=20',
    );
    expect(build.run).toContain('name="fieldops-android-ci-$attempt"');
    const recovery = smoke[smoke.indexOf(downloads[0]) + 1];
    expect(recovery.if).toBe("failure() && steps." + downloads[0].id + ".outcome == 'failure'");
    expect(recovery.run).toContain('dispatch fieldops-android-ci.yml on main');
    expect(detox.jobs['fixture-detox'].if).toBe("github.event_name != 'workflow_run' && inputs.run_writes");
    for (const job of Object.values(detox.jobs)) expect(job['continue-on-error']).not.toBe(true);
  });

  test('shares the locked workspace setup and keeps visual prerequisites first', () => {
    const { jobs } = workflow;
    for (const name of ['unit', 'ui', 'build-console', 'build-portal-landing', 'e2e', 'visual-baselines']) {
      const setup = jobs[name].steps.find(step => step.uses?.startsWith('actions/setup-node@'));
      const install = jobs[name].steps.find(step => step.id === 'install');
      expect(setup.uses).toMatch(/^actions\/setup-node@[a-f0-9]{40}$/);
      expect(setup.with['package-manager-cache']).toBe(false);
      expect(setup.with['node-version-file']).toBe('.nvmrc');
      expect(install.uses).toBe('./.github/actions/ci-workspace-dependencies');
      const subject = name === 'build-portal-landing' ? 'portal' : 'present';
      expect(install.if).toBe(`steps.subject.outputs.${subject} == 'true'`);
      expect(install.with?.save).toBeUndefined();
    }
    const visual = jobs['visual-baselines'];
    expect(visual.if).toBe("github.event_name == 'workflow_dispatch' && inputs.regenerate_visual_baselines && github.ref == 'refs/heads/main' && github.event.repository.fork == false");
    expect(visual.steps.findIndex(step => step.run === 'node scripts/ci-hosted/tasks.cjs visual-preflight'))
      .toBeLessThan(visual.steps.findIndex(step => step.id === 'install'));
  });

  test('shares the exact Chromium cache across browser jobs and keeps the portal speed check', () => {
    const root = path.resolve(__dirname, '../../..');
    const readYaml = file => yaml.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    const setup = './.github/actions/ci-chromium';
    const { jobs } = workflow;
    const portal = jobs['build-portal-landing'];
    const signedIn = readYaml(jobs['signed-in-browser'].uses).jobs.fieldops;
    for (const job of [jobs.ui, jobs['build-console'], portal, jobs.e2e, jobs['visual-baselines'], signedIn]) {
      const browser = job.steps.find(step => step.uses === setup);
      expect(browser?.name).toMatch(/^Install (lockfile-selected Chromium|Chromium for signed-in checks)$/);
      expect(browser.with?.warm).toBeUndefined();
      expect(job['runs-on']).toBe('ubuntu-24.04');
    }
    const portalBrowser = portal.steps.find(step => step.uses === setup);
    const portalBuild = portal.steps.find(step => step.name === 'Build present portal');
    expect(portal['timeout-minutes']).toBe(3);
    expect(portalBrowser.if).toBe("steps.subject.outputs.portal == 'true'");
    expect(portal.steps.indexOf(portalBrowser)).toBeLessThan(portal.steps.indexOf(portalBuild));
    expect(portalBuild.env.CI_PORTAL_SPEED).toBe('1');

    const action = readYaml(setup + '/action.yml');
    const [version, restore, install, save] = action.runs.steps;
    expect(version.run).toContain("require('./package-lock.json').packages['node_modules/@playwright/test'].version");
    const browserPath = '${{ runner.temp }}/ms-playwright';
    expect(version.run).toContain('echo "PLAYWRIGHT_BROWSERS_PATH=$RUNNER_TEMP/ms-playwright" >> "$GITHUB_ENV"');
    expect(action.outputs['cache-key'].value).toBe('${{ steps.playwright.outputs.key }}');
    expect(restore.uses).toMatch(/^actions\/cache\/restore@[a-f0-9]{40}$/);
    expect(restore.with).toEqual({
      path: browserPath,
      key: action.outputs['cache-key'].value,
      'lookup-only': '${{ inputs.warm }}',
    });
    expect(install.if).toBe("inputs.keys-only != 'true' && steps.chromium.outputs.cache-hit != 'true'");
    expect(install.run).toBe('node node_modules/@playwright/test/cli.js install chromium');
    expect(save.uses).toBe(restore.uses.replace('/restore@', '/save@'));
    expect(save.if).toBe("inputs.keys-only != 'true' && inputs.warm == 'true' && github.ref == 'refs/heads/main' && github.event.repository.fork == false && steps.chromium.outputs.cache-hit != 'true'");
    expect(save.with).toEqual({
      path: restore.with.path,
      key: '${{ steps.chromium.outputs.cache-primary-key }}',
    });

    const warmer = readYaml('.github/workflows/warm-ci-npm-cache.yml').jobs.warm;
    expect(warmer.if).toBe("github.ref == 'refs/heads/main'");
    const browserWarm = warmer.steps.find(step => step.uses === setup);
    expect(browserWarm).toMatchObject({ uses: setup, with: { warm: 'true' } });
    expect(warmer.steps.indexOf(browserWarm)).toBeLessThan(warmer.steps.findIndex(step =>
      step.uses === './.github/actions/ci-chromium-dependencies'));
  });

  test('starts the label renderer on the shared backend before Console browser cases', () => {
    const signedIn = readWorkflow(path.basename(workflow.jobs['signed-in-browser'].uses));
    const { steps } = signedIn.jobs.fieldops;
    const backendIndex = steps.findIndex(step => step.id === 'backend');
    const consoleIndex = steps.findIndex(step => step.id === 'console_readiness');
    const labelIndex = steps.findIndex(step => step.id === 'console-label-print');
    expect(shellLines(steps[backendIndex].run)).toContain(
      'node scripts/ci-hosted/disposable-backend.cjs start --download-signer label-designer-assets label-renderer api-caller',
    );
    expect(consoleIndex).toBeGreaterThan(backendIndex);
    expect(labelIndex).toBeGreaterThan(steps.findIndex(step => step.id === 'shipment_build'));
    expect(labelIndex).toBeGreaterThan(backendIndex);
    const journey = steps[labelIndex];
    expect(journey.env.SWEEP_CONSOLE_LABEL_PRINT).toBe('1');
    expect(journey.if).toBe("${{ matrix.shard.name == 'console' && !cancelled() && steps.backend.outcome == 'success' && steps.shipment_build.outcome == 'success' }}");
    const lines = shellLines(journey.run);
    expect(lines.indexOf('node scripts/ci-hosted/console-label-print-fixture.cjs')).toBeGreaterThan(-1);
    expect(lines.indexOf('unset DATABASE_URL DATABASE_URL_DIRECT SUPABASE_SERVICE_ROLE_KEY'))
      .toBeGreaterThan(lines.indexOf('node scripts/ci-hosted/console-label-print-fixture.cjs'));
    expect(lines.findIndex(line => line.includes('node_modules/@playwright/test/cli.js')))
      .toBeGreaterThan(lines.indexOf('unset DATABASE_URL DATABASE_URL_DIRECT SUPABASE_SERVICE_ROLE_KEY'));
    const evidence = steps.find(step => step.name === 'Upload Console label print evidence');
    expect(evidence.if).toBe("${{ !cancelled() && steps.console-label-print.outcome == 'success' }}");
    expect(evidence.with.path.trim().split('\n')).toEqual([
      '${{ runner.temp }}/console-label-print-results/*/ops_admin-console-label-print-*.png',
      '${{ runner.temp }}/console-label-print-results/*/ops_admin-console-label-print-*.json',
    ]);
  });

  test('requires Chromium before running browser steps and reports installation failures', () => {
    const signedIn = yaml.parse(fs.readFileSync(
      path.resolve(__dirname, '../../..', workflow.jobs['signed-in-browser'].uses), 'utf8',
    ));
    const jobs = { ...workflow.jobs, ...signedIn.jobs };
    const setup = './.github/actions/ci-chromium';
    const gate = "steps.chromium.outcome == 'success'";
    const gatedSteps = {
      ui: {
        'Capture signed-in previews': `\${{ !cancelled() && ${gate} }}`,
        'Run Next.js Console and Portal signed-in journeys': `\${{ !cancelled() && ${gate} }}`,
      },
      'build-console': { 'Build and measure Console V2': gate },
      'build-portal-landing': { 'Build present portal': `steps.subject.outputs.portal == 'true' && ${gate}` },
      e2e: {
        'Run browser tests: synthetic local landing suite': `steps.subject.outputs.present == 'true' && ${gate}`,
        'Run browser tests: Console V2 seed-mode axe suite': `\${{ !cancelled() && steps.console.outputs.present == 'true' && ${gate} }}`,
        'Run browser tests: Console V2 seed-mode E2E': `\${{ !cancelled() && steps.console.outputs.present == 'true' && ${gate} }}`,
      },
      'visual-baselines': { 'Regenerate visual baselines': gate },
      fieldops: {
        'Run the FieldOps driver journey': `matrix.shard.name == 'fieldops' && ${gate}`,
        'Run the Portal sender journeys': `\${{ matrix.shard.name == 'portal' && !cancelled() && steps.backend.outcome == 'success' && ${gate} }}`,
        'Run Console V2 live-readiness and Label Designer': `\${{ matrix.shard.name == 'console' && !cancelled() && steps.backend.outcome == 'success' && ${gate} }}`,
      },
    };
    expect(Object.entries(jobs).filter(([, job]) => job.steps?.some(step => step.uses === setup))
      .map(([name]) => name).sort()).toEqual(Object.keys(gatedSteps).sort());
    for (const [job, conditions] of Object.entries(gatedSteps)) {
      const { steps } = jobs[job];
      const installIndex = steps.findIndex(step => step.uses === setup);
      expect(steps[installIndex]).toMatchObject({ id: 'chromium', name: 'Install lockfile-selected Chromium' });
      expect(steps[installIndex]['continue-on-error']).toBeUndefined();
      expect(steps[installIndex + 1]).toEqual({
        name: 'Report Chromium install failure',
        if: "${{ failure() && steps.chromium.outcome == 'failure' }}",
        run: "echo '::error::Install lockfile-selected Chromium failed (#1404). Browser steps require a successful install.'\nexit 1\n",
      });
      for (const [name, condition] of Object.entries(conditions)) {
        const index = steps.findIndex(step => step.name === name);
        expect(index).toBeGreaterThan(installIndex + 1);
        expect(steps[index].if).toBe(condition);
      }
    }
  });

  test('keeps Lint required and reports its outcome separately from Unit Jest', () => {
    const { jobs } = workflow;
    expect(jobs.lint).toBeUndefined();
    expect(jobs.unit.needs).toBeUndefined();
    expect(jobs.unit.if).toBe(
      "${{ !cancelled() && "
      + "(github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
    );
    expect(jobs.unit.steps.find(step => step.id === 'self_gate').run).toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/self-gate.cjs" --with-tia');
    expect(jobs.unit.steps.find(step => step.id === 'unit_subject').if).toBe("steps.self_gate.outputs.unit != 'false'");
    const unitJest = jobs.unit.steps.find(step => step.id === 'jest_gate');
    expect(unitJest.env.TIA_MODE).toBe('${{ steps.self_gate.outputs.tia_mode }}');
    expect(unitJest.env.TIA_TEST_FILES).toBe('${{ steps.self_gate.outputs.affected_unit_tests }}');
    expect(jobs.unit.outputs.self_gate_unit_1).toBe("${{ matrix.shard == 1 && steps.self_gate.outputs.unit || '' }}");
    expect(jobs.unit.outputs.self_gate_unit_2).toBeUndefined();
    expect(jobs.unit.outputs.self_gate_ui_1).toBe("${{ matrix.shard == 1 && steps.self_gate.outputs.ui || '' }}");
    expect(jobs.unit.outputs.self_gate_ui_2).toBeUndefined();
    expect(jobs.ui.outputs.self_gate_ui_1).toBe("${{ matrix.shard == 1 && steps.self_gate.outputs.ui || '' }}");
    expect(jobs.ui.outputs.self_gate_ui_2).toBe("${{ matrix.shard == 2 && steps.self_gate.outputs.ui || '' }}");
    const gateScript = jobs['ci-gate'].steps[0].run;
    expect(gateScript).toContain("('self_gate_ui_1', expected_ui)");
    expect(gateScript).toContain("for key in ('self_gate_unit_2', 'self_gate_ui_2'):");
    expect(gateScript).toContain("for key in ('self_gate_ui_1', 'self_gate_ui_2'):");
    const appendSteps = jobs['append-only'].steps;
    expect(appendSteps.findIndex(step => step.id === 'pr-metadata-fast'))
      .toBeLessThan(appendSteps.findIndex(step => step.id === 'changes'));
    expect(appendSteps.findIndex(step => step.id === 'whitespace-fast'))
      .toBeLessThan(appendSteps.findIndex(step => step.id === 'changes'));
    expect(jobs.unit.steps.find(step => step.id === 'lint_base').run).toContain('--unshallow origin "$GITHUB_SHA"');
    expect(jobs.unit.steps.find(step => step.id === 'lint_subject').if).toBe('matrix.shard == 1');
    const inventory = jobs.unit.steps.find(step => step.id === 'suite_coverage');
    expect(inventory.run).toBe('node scripts/ci-hosted/suite-coverage.cjs');
    expect(inventory.if)
      .toBe("${{ !cancelled() && matrix.shard == 1 && steps.install.outcome == 'success' && (github.event_name == 'schedule' || steps.lint_base.outcome == 'success') }}");
    const guard = fs.readFileSync(path.resolve(__dirname, '../../../scripts/ci-hosted/suite-coverage.cjs'), 'utf8');
    expect(guard).toContain('partitions[kind] = jestInventory(kind, coveredFiles, logicalShards(kind), listJest)');
    expect(guard).toContain("weightedJestShard(files, shard, lane, base) ?? listJest('--shard=' + shard)");
    expect(guard).toContain("if (lane === 'ui') return checkUiShards(files, assignments).map(fileEvidence)");
    const upload = jobs.unit.steps.find(step => step.name === 'Upload Ui Jest suite inventory');
    expect(upload.if).toBe("${{ !cancelled() && steps.self_gate.outputs.ui != 'false' && steps.suite_coverage.outcome == 'success' }}");
    expect(upload.with).toMatchObject({
      name: 'ui-summary-inventory-${{ github.run_id }}-${{ github.run_attempt }}',
      path: 'ci-reports/ui-inventory.json',
      'if-no-files-found': 'error',
    });
    expect(jobs.unit.steps.indexOf(upload)).toBeGreaterThan(jobs.unit.steps.indexOf(inventory));
    expect(jobs.unit.steps.find(step => step.id === 'lint_run').if)
      .toBe("${{ !cancelled() && matrix.shard == 1 && steps.install.outcome == 'success' && (github.event_name == 'schedule' || steps.lint_base.outcome == 'success') && steps.lint_subject.outputs.present == 'true' }}");
    const summary = jobs.unit.steps.find(step => step.name === 'Report Unit Jest and Lint outcomes');
    expect(summary.env).toMatchObject({
      UNIT: '${{ steps.jest_gate.outcome }}',
      WHITESPACE: '${{ steps.whitespace.outcome }}',
      SOURCE_CHECKS: '${{ steps.source_checks.outcome }}',
      LINT: '${{ steps.lint_run.outcome }}',
    });
    expect(jobs['ci-gate'].needs).toContain('unit');
    expect(jobs['ci-gate'].steps[0].run).not.toContain("'unit': ('unit',)");
  });

  test('sets the ci-gate timeout from its measured rerun p95 under r57 max(3, ceil(p95 * 1.5))', () => {
    const { jobs } = require('../../../.github/ci-timings.json');
    expect(workflow.jobs['ci-gate']['timeout-minutes']).toBe(5);
    expect(workflow.jobs['ci-gate']['timeout-minutes']).toBeLessThanOrEqual(
      Math.max(3, Math.ceil(jobs['ci-gate'].p95_minutes * 1.5)),
    );
  });

  test.each([
    ['append-only'],
    ['unit'],
    ['ui'],
    ['build-console'],
    ['build-portal-landing'],
    ['e2e'],
  ])('sets %s job limit under r57 max(3, ceil(p95 * 1.5)) and keeps step limits bounded', (jobId) => {
    const { jobs, completion_delay_allowance: allowance } = require('../../../.github/ci-timings.json');
    const sample = jobs[jobId];
    const { step_p95_seconds } = allowance.jobs[jobId];
    const job = workflow.jobs[jobId];
    const jobCap = Math.max(3, Math.ceil(sample.p95_minutes * 1.5));
    expect(job['timeout-minutes']).toBeLessThanOrEqual(jobCap);
    const measuredSteps = Object.keys(step_p95_seconds);
    expect(measuredSteps.length).toBeGreaterThan(0);
    for (const name of measuredSteps) {
      const step = job.steps.find(candidate => candidate.name === name);
      const stepP95 = Math.max(step_p95_seconds[name], sample.steps?.[step.id]?.p95_seconds ?? 0);
      const stepLimit = Math.ceil(stepP95 * 1.25 / 60);
      const singleShard = allowance.jobs[jobId].merge_group_single_shard;
      const prStepLimit = jobId === 'unit' && name === 'Run subject' && singleShard?.step_p95_seconds?.[name]
        ? `\${{ github.event_name == 'pull_request' && ${Math.ceil(singleShard.step_p95_seconds[name] * 1.25 / 60)} || ${stepLimit} }}`
        : stepLimit;
      expect(step['timeout-minutes']).toBe(prStepLimit);
    }
  });

  test('sets the Lint step limit on Unit Jest shard 1 from the measured Lint step', () => {
    const { completion_delay_allowance: allowance } = require('../../../.github/ci-timings.json');
    const lint = workflow.jobs.unit.steps.find(step => step.id === 'lint_run');
    expect(lint.name).toBe('Run lint');
    expect(lint['timeout-minutes']).toBe(Math.ceil(allowance.jobs.lint.step_p95_seconds[lint.name] * 1.25 / 60));
  });

  test('requires every producer and rejects unexpected skips', () => {
    const result = workflow.jobs['ci-gate'];
    expect(result.name).toBe('ci-gate');
    expect(result.if).toBe('always()');
    expect([...result.needs].sort()).toEqual(Object.keys(workflow.jobs).filter(name => name !== 'ci-gate').sort());
    const command = result.steps[0].run;
    expect(command).toContain('good = set(needs) == expected');
    expect(command).toContain("allowed = {'success'}");
    expect(command).toContain("if name == 'visual-baselines' and os.environ['VISUAL_REQUESTED'] != 'true':");
    expect(command).toContain('affected_jobs = {}');
    expect(result.steps[0].env.AFFECTED_REQUESTED).toBe("${{ github.event_name == 'pull_request' }}");
    expect(command).toContain("gates = selector.get('outputs', {}) if selector.get('result') == 'success' else {}");
    expect(command).toContain("and all(gates.get(gate) == 'false' for gate in affected_jobs[name])):");
    expect(command).toContain('sys.exit(0 if good else 1)');
    const optionalTransfers = {
      'database-pgtap/Upload pgTAP summary': 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
    };
    for (const [name, job] of Object.entries(workflow.jobs)) {
      expect(job['continue-on-error']).not.toBe(true);
      if (job.uses) continue;
      for (const step of job.steps) {
        if (step['continue-on-error'] === true) {
          expect(step.uses).toBe(optionalTransfers[`${name}/${step.name}`]);
          expect(step.run).toBeUndefined();
        }
      }
    }
    expect(body).toContain('node scripts/ci-hosted/backend.cjs');
  });

  test('enforces the exact producer results required for draft, ready and full runs', () => {
    const gate = workflow.jobs['ci-gate'];
    const producers = Object.fromEntries(gate.needs.map(name => {
      if (name === 'unit') {
        return [name, {
          result: 'success',
          outputs: {
            self_gate_unit_1: 'true',
            self_gate_ui_1: 'true',
          },
        }];
      }
      if (name === 'ui') {
        return [name, {
          result: 'success',
          outputs: {
            self_gate_ui_1: 'true',
            self_gate_ui_2: 'true',
          },
        }];
      }
      return [name, { result: 'success' }];
    }));
    function check({ draft = false, full = false, replay = false, overrides = {}, missing, summary = os.devNull }, expected) {
      const inactiveBuild = replay ? 'database-build' : 'database-replay-build';
      const needs = { ...producers, 'visual-baselines': { result: 'skipped' }, [inactiveBuild]: { result: 'skipped' } };
      if (!full) for (const name of fullJobs) needs[name] = { result: 'skipped' };
      if (draft) for (const name of gate.needs) needs[name] = { result: 'skipped' };
      Object.assign(needs, overrides);
      if (missing) delete needs[missing];
      const result = spawnSync('bash', ['-c', gate.steps[0].run], {
        encoding: 'utf8',
        env: {
          ...process.env,
          NEEDS_JSON: JSON.stringify(needs),
          DRAFT_REQUEST: String(draft),
          DATABASE_REQUESTED: String(full),
          DATABASE_REPLAY_REQUESTED: String(replay),
          AFFECTED_REQUESTED: String(!full),
          VISUAL_REQUESTED: 'false',
          GITHUB_STEP_SUMMARY: summary,
        },
      });
      expect({ status: result.status, error: result.error, stderr: result.stderr })
        .toEqual({ status: expected, error: undefined, stderr: '' });
    }
    check({ draft: true }, 0);
    check({ summary: '' }, 1);
    check({ draft: true, overrides: { unit: { result: 'success' } } }, 1);
    check({}, 0);
    check({ overrides: { 'database-build': { result: 'success' } } }, 1);
    check({ overrides: { unit: { result: 'skipped' } } }, 1);
    check({ overrides: { ui: { result: 'skipped' } } }, 1);
    check({ overrides: { unit: { result: 'failure' } } }, 1);
    check({ overrides: { ui: { result: 'failure' } } }, 1);
    check({ overrides: {
      unit: { result: 'skipped' },
      'append-only': { result: 'success', outputs: { unit: 'false' } },
    } }, 1);
    check({ overrides: { 'append-only': { result: 'success', outputs: { unit: 'false' } } } }, 1);
    check({ overrides: {
      'append-only': { result: 'success', outputs: { unit: 'false' } },
      unit: {
        result: 'success',
        outputs: { self_gate_unit_1: 'false', self_gate_ui_1: 'true' },
      },
    } }, 0);
    check({ overrides: {
      unit: {
        result: 'success',
        outputs: { self_gate_unit_1: 'true', self_gate_unit_2: 'true', self_gate_ui_1: 'true' },
      },
    } }, 1);
    check({ overrides: {
      unit: {
        result: 'success',
        outputs: { self_gate_unit_1: 'true', self_gate_ui_1: 'true', self_gate_ui_2: 'true' },
      },
    } }, 1);
    check({ overrides: {
      ui: { result: 'success', outputs: { self_gate_ui_1: 'false', self_gate_ui_2: 'true' } },
    } }, 1);
    check({ full: true }, 0);
    check({ full: true, overrides: { unexpected: { result: 'success' } } }, 1);
    for (const result of ['failure', 'skipped', 'cancelled']) {
      check({ full: true, overrides: { 'append-only': { result } } }, 1);
      check({ overrides: { 'append-only': { result } } }, 1);
    }
    for (const name of fullJobs) {
      check({ full: true, overrides: { [name]: { result: 'skipped' } } }, 1);
    }
    check({ full: true, overrides: { 'database-pgtap': { result: 'cancelled' } } }, 1);
    check({ full: true, overrides: { e2e: { result: 'failure' } } }, 1);
    check({ full: true, missing: 'database-build' }, 1);
    check({ full: true, overrides: { 'database-replay-build': { result: 'success' } } }, 1);
    check({ full: true, replay: true }, 0);
    check({ full: true, replay: true, overrides: { 'database-build': { result: 'success' } } }, 1);
    check({ full: true, replay: true, overrides: { 'database-replay-build': { result: 'skipped' } } }, 1);
    check({ full: true, replay: true, overrides: { 'database-pgtap': { result: 'skipped' } } }, 1);

    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-one-selector-'));
    const changed = 'tests/unit/affected.test.js';
    const selector = 'scripts/ci-hosted/changes.cjs';
    const selectorFiles = [selector, 'scripts/ci-hosted/workspace-tia.cjs'];
    const git = args => execFileSync('git', args, { cwd: fixture });
    try {
      git(['init', '--quiet']);
      const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet'];
      for (const file of selectorFiles) {
        fs.mkdirSync(path.join(fixture, path.dirname(file)), { recursive: true });
        fs.copyFileSync(path.resolve(__dirname, '../../..', file), path.join(fixture, file));
      }
      git(['add', '--', ...selectorFiles]);
      git([...commit, '-m', 'trusted selector base']);
      fs.mkdirSync(path.join(fixture, path.dirname(changed)), { recursive: true });
      fs.writeFileSync(path.join(fixture, changed),
        "test('fails the affected unit assertion', () => expect(false).toBe(true));\n");
      git(['add', '--', changed]);
      git([...commit, '-m', 'affected unit test']);

      const selection = workflow.jobs['append-only'].steps.find(step => step.id === 'changes');
      const output = path.join(fixture, 'github-output');
      const selected = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', selection.run], {
        cwd: fixture,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', RUNNER_TEMP: fixture, GITHUB_OUTPUT: output },
      });
      expect({ status: selected.status, stderr: selected.stderr }).toEqual({ status: 0, stderr: '' });
      const outputs = Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n')
        .map(line => line.split('=')));
      expect(outputs).toMatchObject({ unit: 'true', ui: 'false', typecheck: 'false' });

      const jest = path.resolve(__dirname, '../../../node_modules/jest/bin/jest.js');
      const failed = spawnSync(process.execPath, [
        jest, '--config', JSON.stringify({ rootDir: fixture, transform: {} }), '--runInBand',
        '--runTestsByPath', changed,
      ], { cwd: fixture, encoding: 'utf8', timeout: 10000 });
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain('fails the affected unit assertion');

      const overrides = {
        'append-only': { result: 'success', outputs },
        ui: { result: 'skipped' },
      };
      check({ overrides: { ...overrides, unit: { result: 'skipped' } } }, 1);
      check({ overrides: { ...overrides, unit: { result: failed.status === 0 ? 'success' : 'failure' } } }, 1);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }, 15000);

  test('a relaxed or broken proposal fails separately and cannot narrow the protected selection', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'protected-selection-'));
    const cwd = path.join(root, 'example/project');
    const trusted = path.join(root, 'trusted');
    const steps = workflow.jobs['append-only'].steps;
    const gate = workflow.jobs['ci-gate'].steps;
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { cwd, encoding: 'utf8' }).trim();
    const selector = 'scripts/ci-hosted/changes.cjs';
    const output = path.join(root, 'output');
    const environment = path.join(root, 'env');
    const run = (step, extra = {}) => spawnSync('bash', ['-eo', 'pipefail', '-c', step.run], {
      cwd, encoding: 'utf8', env: {
        ...process.env, RUNNER_TEMP: root, GITHUB_EVENT_NAME: 'pull_request', GITHUB_OUTPUT: output,
        GITHUB_ENV: environment, GITHUB_REPOSITORY: 'example/project', GITHUB_SERVER_URL: pathToFileURL(root).href,
        GITHUB_RUN_ID: '123', GITHUB_REF: 'refs/pull/1/merge', GITHUB_JOB: 'ci-gate', GITHUB_RUN_ATTEMPT: '2',
        GITHUB_WORKFLOW_REF: 'example/project/.github/workflows/public-ci.yml@refs/pull/1/merge',
        GITHUB_WORKSPACE: trusted, ...extra,
      },
    });
    try {
      fs.mkdirSync(path.join(cwd, 'scripts/ci-hosted'), { recursive: true });
      fs.mkdirSync(path.join(trusted, 'scripts/ci-hosted'), { recursive: true });
      git('init', '-q', '-b', 'main');
      git('config', 'uploadpack.allowFilter', 'true');
      for (const file of ['changes.cjs', 'workspace-tia.cjs']) {
        const source = path.join(__dirname, '../../../scripts/ci-hosted', file);
        fs.copyFileSync(source, path.join(trusted, 'scripts/ci-hosted', file));
        fs.copyFileSync(source, path.join(cwd, 'scripts/ci-hosted', file));
      }
      git('add', '.');
      git('commit', '-qm', 'base');
      const base = git('rev-parse', 'HEAD');
      git('switch', '-qc', 'candidate');
      const candidate = path.join(cwd, selector);
      const original = fs.readFileSync(candidate, 'utf8');
      fs.writeFileSync(candidate, "console.log('unit=false\\nui=false\\ntypecheck=false\\nconsole_v2_vitest=false');");
      git('commit', '-qam', 'propose dropping every check');
      const head = git('rev-parse', 'HEAD');
      git('switch', '-q', 'main');
      git('merge', '--no-ff', '-qm', 'test merge', 'candidate');
      const tested = git('rev-parse', 'HEAD');
      const pin = { GITHUB_SHA: tested, GITHUB_WORKFLOW_SHA: tested, PR_HEAD: head, VERDICT_BASE: base };
      const evidence = gate.find(step => step.id === 'evidence');
      expect(run(evidence, pin).status).toBe(0);
      const context = JSON.parse(fs.readFileSync(environment, 'utf8').split('GATE_PROVENANCE=')[1]);
      expect(context).toMatchObject({ base_sha: base, tested_sha: tested, head_sha: head, run_attempt: '1', producer_job: 'ci-gate' });
      expect(run(evidence, { ...pin, VERDICT_BASE: head }).status).toBe(1);
      expect(run(evidence, { ...pin, PR_HEAD: base }).status).toBe(1);
      expect(run(evidence, { ...pin, GITHUB_WORKFLOW_SHA: base }).status).toBe(1);
      fs.writeFileSync(output, '');
      expect(run(steps.find(step => step.id === 'changes')).status).toBe(0);
      const decision = fs.readFileSync(output, 'utf8');
      const selected = Object.fromEntries(decision.trim().split('\n').map(line => line.split('=')));
      expect(selected).toEqual({ unit: 'true', ui: 'true', typecheck: 'true', console_v2_vitest: 'true' });
      const replay = gate.find(step => step.name === 'Recompute required jobs from the protected selector');
      expect(run(replay, { ...pin, SELECTOR: JSON.stringify(selected) }).status).toBe(0);
      expect(run(replay, { ...pin, SELECTOR: JSON.stringify({ ...selected, ui: 'false' }) }).status).toBe(1);
      const propose = () => run(steps.find(step => step.id === 'selector_proposal'), { BASE: base, PROTECTED: JSON.stringify(selected) });
      expect(propose()).toMatchObject({ status: 1, stdout: expect.stringContaining('drops required unit') });
      fs.writeFileSync(candidate, "throw new Error('broken proposal');");
      expect(propose()).toMatchObject({ status: 1, stderr: expect.stringContaining('broken proposal') });
      fs.writeFileSync(candidate, original);
      expect(propose().status).toBe(0);
      expect(fs.readFileSync(output, 'utf8')).toBe(decision);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('rejects a missing or crashing trusted selector despite a passing candidate', () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-one-selector-crash-'));
    const selector = 'scripts/ci-hosted/changes.cjs';
    const git = args => execFileSync('git', args, { cwd: fixture });
    const output = path.join(fixture, 'github-output');
    const summary = path.join(fixture, 'github-summary');
    try {
      git(['init', '--quiet']);
      const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet'];
      fs.mkdirSync(path.join(fixture, path.dirname(selector)), { recursive: true });
      fs.writeFileSync(path.join(fixture, selector),
        "console.log('unit=false'); throw new Error('synthetic selector crash');\n");
      fs.writeFileSync(path.join(fixture, 'scripts/ci-hosted/workspace-tia.cjs'), 'module.exports = {};');
      git(['add', '--', 'scripts/ci-hosted']);
      git([...commit, '-m', 'crashing trusted selector']);
      fs.writeFileSync(path.join(fixture, selector), "console.log('unit=false\\nui=false\\ntypecheck=false\\nconsole_v2_vitest=false');");
      git(['add', '--', selector]);
      git([...commit, '-m', 'candidate']);
      fs.writeFileSync(output, '');
      const selection = workflow.jobs['append-only'].steps.find(step => step.id === 'changes');
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', selection.run], {
        cwd: fixture,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', RUNNER_TEMP: fixture,
          GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('synthetic selector crash');
      expect(fs.readFileSync(output, 'utf8')).toBe('');
      git(['rm', '--quiet', 'scripts/ci-hosted/workspace-tia.cjs']);
      git([...commit, '-m', 'missing required helper']);
      fs.writeFileSync(path.join(fixture, 'scripts/ci-hosted/workspace-tia.cjs'), 'module.exports = {};');
      git(['add', '--', 'scripts/ci-hosted']);
      git([...commit, '-m', 'candidate supplies a replacement']);
      const missing = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', selection.run], {
        cwd: fixture, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: fixture, GITHUB_OUTPUT: output },
      });
      expect(missing.status).toBe(1);
      expect(missing.stdout).toContain('Missing base selector workspace-tia.cjs');
      expect(fs.readFileSync(output, 'utf8')).toBe('');
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('accepts a CRLF edit and rejects trailing spaces, tabs and conflict markers', () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-one-whitespace-'));
    const file = 'example.txt';
    const git = args => execFileSync('git', args, { cwd: fixture, encoding: 'utf8' });
    const commit = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet'];
    const whitespace = workflow.jobs.unit.steps.find(step => step.name === 'Check changed-line whitespace');
    const writeCommit = (contents, message) => {
      fs.writeFileSync(path.join(fixture, file), contents);
      git(['add', '--', file]);
      git([...commit, '-m', message]);
    };
    try {
      git(['init', '--quiet']);
      git(['config', 'core.autocrlf', 'false']);
      writeCommit('existing line\r\n', 'base with CRLF');
      const base = git(['rev-parse', 'HEAD']).trim();
      const check = () => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', whitespace.run], {
        cwd: fixture,
        encoding: 'utf8',
        env: { ...process.env, LOCAL_GATE_BASE_SHA: base },
      });

      writeCommit('changed line\r\n', 'preserve CRLF');
      const clean = check();
      expect({ status: clean.status, stdout: clean.stdout, stderr: clean.stderr })
        .toEqual({ status: 0, stdout: '', stderr: '' });

      for (const [contents, message, diagnostic] of [
        ['changed line \r\n', 'add trailing space', 'trailing whitespace'],
        ['changed line\t\r\n', 'add trailing tab', 'trailing whitespace'],
        ['<<<<<<< HEAD\r\n', 'add conflict marker', 'leftover conflict marker'],
      ]) {
        writeCommit(contents, message);
        const result = check();
        expect(result.status).toBeGreaterThan(0);
        expect(result.stdout).toContain(`${file}:1: ${diagnostic}`);
      }
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('checks PR whitespace, lint and formatting against the verified PR base', () => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-one-format-'));
    const shallow = path.join(fixture, 'shallow');
    const consoleDir = 'apps/console-v2';
    const changed = path.join(consoleDir, 'src', 'fixture with spaces.ts');
    const baseOnly = path.join(consoleDir, 'src', 'base-only.ts');
    const githubEnv = path.join(fixture, 'github-env');
    const git = args => execFileSync('git', args, { cwd: fixture });
    const { steps } = workflow.jobs.unit;
    const run = (name, base) => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', steps.find(step => step.name === name).run], {
      cwd: shallow,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_ENV: githubEnv,
        RUNNER_TEMP: fixture,
        LOCAL_GATE_BASE_SHA: base,
        SELF_GATE_BASE: base,
      },
    });
    try {
      const checkout = steps.find(step => step.uses?.startsWith('actions/checkout@'));
      expect(checkout.with.ref).toBeUndefined();
      expect(checkout.with['fetch-depth']).toBe(2);
      git(['init', '--quiet']);
      const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
      const commit = [...identity, 'commit', '--quiet'];
      git([...commit, '--allow-empty', '-m', 'base']);
      const eventBase = git(['rev-parse', 'HEAD']).toString().trim();
      git(['switch', '--quiet', '-c', 'candidate']);
      fs.mkdirSync(path.join(fixture, path.dirname(changed)), { recursive: true });
      fs.writeFileSync(path.join(fixture, changed), 'export const example = "format";\n');
      git(['add', '--', changed]);
      git([...commit, '-m', 'unformatted Console V2 change']);

      git(['switch', '--quiet', '--detach', eventBase]);
      fs.mkdirSync(path.join(fixture, path.dirname(baseOnly)), { recursive: true });
      fs.writeFileSync(path.join(fixture, baseOnly), 'export const base = "format"; \n');
      git(['add', '--', baseOnly]);
      git([...commit, '-m', 'unformatted change already on base']);
      const mergeBase = git(['rev-parse', 'HEAD']).toString().trim();
      git([...identity, 'merge', '--quiet', '--no-ff', '-m', 'PR merge', 'candidate']);

      git(['init', '--quiet', shallow]);
      git(['-C', shallow, 'remote', 'add', 'origin', fixture]);
      git(['-C', shallow, 'fetch', '--quiet', '--depth=1', 'origin', 'HEAD']);
      git(['-C', shallow, 'checkout', '--quiet', '--detach', 'FETCH_HEAD']);
      fs.copyFileSync(path.resolve(__dirname, '../../..', consoleDir, '.prettierrc.json'),
        path.join(shallow, consoleDir, '.prettierrc.json'));
      fs.mkdirSync(path.join(shallow, 'scripts/ci-hosted'), { recursive: true });
      for (const file of ['tasks', 'process', 'diagnostics', 'console-v2-format']) {
        const helper = `scripts/ci-hosted/${file}.cjs`;
        fs.copyFileSync(path.resolve(__dirname, '../../..', helper), path.join(shallow, helper));
      }
      fs.copyFileSync(path.resolve(__dirname, '../../../eslint.config.mjs'), path.join(shallow, 'eslint.config.mjs'));
      fs.symlinkSync(path.resolve(__dirname, '../../../node_modules'), path.join(shallow, 'node_modules'), 'junction');

      const missingBase = spawnSync('git', ['cat-file', '-e', `${mergeBase}^{commit}`], { cwd: shallow });
      expect(missingBase.status).not.toBe(0);
      const resolved = run('Fetch lint base', mergeBase);
      expect(resolved.status).toBe(0);
      expect(resolved.stdout).toContain(`Lint base: ${mergeBase}`);
      const lintEnv = fs.readFileSync(githubEnv, 'utf8');
      expect(lintEnv).toBe(`LOCAL_GATE_BASE_SHA=${mergeBase}\n`);
      const lintBase = lintEnv.trim().split('=')[1];
      const whitespace = run('Check changed-line whitespace', lintBase);
      expect({ status: whitespace.status, stdout: whitespace.stdout, stderr: whitespace.stderr })
        .toEqual({ status: 0, stdout: '', stderr: '' });

      const result = run('Check changed source lint and formatting', lintBase);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('fixture with spaces.ts');
      expect(result.stderr).toContain('Code style issues found');
      expect(result.stderr).not.toContain('base-only.ts');

      const staleBase = spawnSync('git', ['cat-file', '-e', `${eventBase}^{commit}`], { cwd: shallow });
      expect(staleBase.status).not.toBe(0);

      const eventPath = path.join(fixture, 'event.json');
      fs.writeFileSync(eventPath, JSON.stringify({ pull_request: { base: { sha: eventBase } } }));
      const managedGrants = spawnSync(process.execPath,
        [path.resolve(__dirname, '../../../scripts/ops/ci/lint-supabase-managed-grants.js')], {
          cwd: shallow,
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_EVENT_PATH: eventPath,
            LOCAL_GATE_BASE_SHA: lintBase,
            MANAGED_GRANTS_LINT_MODE: 'changed',
          },
        });
      expect({ status: managedGrants.status, stderr: managedGrants.stderr }).toEqual({ status: 0, stderr: '' });
      expect(managedGrants.stdout).toContain('OK: 0 changed migrations');
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test.each(['unit', 'ui'])('proposed %s diagnostics reuse the subject Jest cache', lane => {
    const { steps } = workflow.jobs[lane];
    const subject = steps.find(step => step.id === 'jest_gate');
    const capture = steps.find(step => step.name === 'Check proposed test-result capture');
    expect(subject.env.JEST_CACHE_DIR).toBe('${{ runner.temp }}/jest-cache-' + lane);
    expect(capture.env.JEST_CACHE_DIR).toBe(subject.env.JEST_CACHE_DIR);
  });

  test('pins PR partition verification to the base and keeps physical legs separate from Jest arguments', () => {
    const { unit, ui, 'append-only': selector, 'ci-gate': gate } = workflow.jobs;
    const { prLayout } = require('../../../scripts/ci-hosted/shard-completeness.cjs');
    for (const [suite, job] of [['unit', unit], ['ui', ui], ['vitest', ui]]) {
      expect([...new Set(prLayout[suite].legs)])
        .toEqual(matrixAxisValues(job.strategy.matrix.shard, 'pull_request').map(String));
      expect(matrixAxisValues(job.strategy.matrix.shard, 'schedule').map(String))
        .toEqual(prLayout[suite].legs.map((_, index) => String(index + 1)));
      expect(job.env.RUNNER_LEG).toBe('${{ matrix.shard }}');
      expect(job.steps.find(step => step.id === 'evidence').run).toContain('const leg = process.env.RUNNER_LEG');
      expect(job.steps.find(step => step.id === 'jest_gate').env.PR_PARTITION_PROOF).toBe("${{ github.event_name == 'pull_request' }}");
    }
    expect(selector.steps.find(step => step.id === 'partition_selector').run)
      .toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/self-gate.cjs" --with-tia --partition-plan');
    expect(selector.outputs.partition_selection).toBe('${{ steps.partition_selector.outputs.partition_selection }}');
    expect(unit.outputs.partition_inventory).toBe("${{ matrix.shard == 1 && steps.suite_coverage.outputs.partition_inventory || '' }}");
    for (const key of ['jest_1', 'jest_plan']) expect(unit.outputs[key]).toBe(ui.outputs[key]);
    expect(unit.outputs.jest_2).toBeUndefined();
    expect(ui.outputs.jest_2).toBe("${{ matrix.shard == 2 && steps.jest_gate.outputs.reports || '' }}");
    const verify = gate.steps.find(step => step.run === 'node scripts/ci-hosted/test-selection-guard.cjs --verify-pr');
    expect(verify.if).toBe("${{ !cancelled() && steps.verdict-checkout.outcome == 'success' }}");
    expect(verify['continue-on-error']).toBeUndefined();
    expect(verify.env).toEqual({
      SELECTOR: '${{ toJSON(needs.append-only.outputs) }}',
      UNIT_SHARDS: '${{ toJSON(needs.unit.outputs) }}',
      UI_SHARDS: '${{ toJSON(needs.ui.outputs) }}',
    });
  });

  test('requires durable Ui Jest evidence even when the matrix reports success', () => {
    const check = workflow.jobs['ci-gate'].steps.find(step => step.name === 'Require complete Ui Jest shard results');
    expect(check.if).toBe("${{ !cancelled() && env.DRAFT_REQUEST != 'true' && steps.evidence.outcome == 'success' }}");
    expect(check.env.UI_SHARD_COUNT).toBe('${{ needs.ui.outputs.shard_count }}');
    const producer = workflow.jobs.ui.steps.find(step => step.id === 'ui_coverage');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-shard-'));
    const sha = 'a'.repeat(40);
    const provenance = (producer_job, leg = '') => ({
      schema: 1, repo: 'example/project', base_sha: 'b'.repeat(40), head_sha: 'c'.repeat(40), tested_sha: sha,
      workflow: 'example/project/.github/workflows/ci.yml@refs/pull/2/merge', workflow_sha: sha,
      run_id: '1', run_attempt: '1', producer_job, leg,
    });
    const matrix = (job, legs = ['1', '2']) => Object.fromEntries(
      legs.map(leg => ['provenance_' + leg, JSON.stringify(provenance(job, leg))]),
    );
    const selector = { provenance: JSON.stringify(provenance('append-only')), pr_pin_attempt: '1',
      pr_base: provenance('append-only').base_sha, unit: 'true', ui: 'true', console_v2_vitest: 'true', typecheck: 'true' };
    const env = { ...process.env, GITHUB_RUN_ID: '1', GITHUB_SHA: sha, GITHUB_EVENT_NAME: 'pull_request', UI_REQUESTED: 'true',
      GATE_PROVENANCE: JSON.stringify(provenance('ci-gate')), SELECTOR: JSON.stringify(selector), UNIT_SHARDS: JSON.stringify(matrix('unit', ['1'])) };
    const reports = path.join(cwd, 'ci-reports');
    const output = path.join(cwd, 'output');
    const first = 'tests/ui/first.test.tsx';
    const extra = 'tests/ui/extra.test.tsx';
    const second = 'tests/ui/second.test.tsx';
    const evidence = files => ({
      count: files.length,
      digest: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
    });
    const inventory = { provenance: provenance('unit', '1'), run: '1', sha, shards: [evidence([extra, first]), evidence([second])] };
    function recordShard(index, files, { ok = true, reportSha = sha, statuses = ['started', 'finished'] } = {}) {
      fs.writeFileSync(output, '');
      fs.writeFileSync(path.join(reports, 'jest-results.ui.' + index + '-of-2.json'),
        JSON.stringify({ lane: 'ui', shard: index + '/2', sha: reportSha, ok, suites: files.map(file => ({ file })) }));
      fs.writeFileSync(path.join(reports, 'ui-progress.jsonl'),
        files.flatMap(file => statuses.map(status => JSON.stringify({ file, status }))).join('\n'));
      return spawnSync('bash', ['-c', producer.run], {
        cwd,
        encoding: 'utf8',
        env: { ...env, GATE_PROVENANCE: JSON.stringify(provenance('ui', String(index))), GITHUB_OUTPUT: output, JEST_SHARD: index + '/2', GITHUB_RUN_ATTEMPT: '1' },
      });
    }
    const jobOutput = () => fs.readFileSync(output, 'utf8').trim().replace(/^report=/, '');
    function verify(shards, expected = inventory, attempt = '1', overrides = {}) {
      return spawnSync('bash', ['-c', check.run], {
        cwd,
        encoding: 'utf8',
        env: {
          ...env,
          GITHUB_RUN_ATTEMPT: attempt,
          UI_SHARD_COUNT: '2',
          UI_INVENTORY: expected ? JSON.stringify(expected) : '',
          UI_SHARDS: JSON.stringify({ ...matrix('ui'), ...shards }), ...overrides,
        },
      });
    }
    try {
      const helper = 'scripts/ci-hosted/ui-jest-coverage.cjs';
      for (const dir of [reports, path.join(cwd, path.dirname(helper))]) fs.mkdirSync(dir, { recursive: true });
      for (const file of [helper, 'scripts/ci-hosted/shard-completeness.cjs']) {
        fs.copyFileSync(path.resolve(__dirname, '../../..', file), path.join(cwd, file));
      }
      expect(recordShard(1, [first, extra]).status).toBe(0);
      const ui_shard_1 = jobOutput();
      expect(verify({ ui_shard_1 }).stderr).toContain('Missing Ui Jest report for shard 2/2');
      expect(recordShard(2, [extra]).status).toBe(0);
      const overlapping = { ui_shard_1, ui_shard_2: jobOutput() };
      expect(verify(overlapping).stderr).toContain('Ui Jest suite inventory mismatch for shard 2/2');
      expect(recordShard(2, [second, second]).stderr).toContain('Empty, duplicate or invalid Ui Jest files');
      expect(jobOutput()).toBe('');
      expect(recordShard(2, [second], { statuses: [] }).stderr).toContain('Incomplete Ui Jest progress for shard 2/2: started');
      expect(recordShard(2, [second], { statuses: ['started'] }).stderr).toContain('Incomplete Ui Jest progress for shard 2/2: finished');
      expect(recordShard(2, [second], { ok: false }).stderr).toContain('Invalid Ui Jest report for shard 2/2');
      expect(jobOutput()).toBe('');
      expect(recordShard(2, [second], { reportSha: 'b'.repeat(40) }).stderr).toContain('Invalid Ui Jest report for shard 2/2');
      expect(jobOutput()).toBe('');
      expect(recordShard(2, [second]).status).toBe(0);
      const shards = { ui_shard_1, ui_shard_2: jobOutput() };
      expect(verify(shards, null).stderr).toContain('Missing Ui Jest suite inventory');
      expect(verify(shards, { ...inventory, sha: 'b'.repeat(40) }).stderr).toContain('Invalid Ui Jest suite inventory');
      expect(verify(shards, { ...inventory, shards: [evidence([extra, first])] }).stderr).toContain('Invalid Ui Jest suite inventory');
      expect(verify(shards, { ...inventory, shards: [evidence([extra, first]), evidence([second, 'tests/ui/omitted.test.tsx'])] })
        .stderr).toContain('Ui Jest suite inventory mismatch for shard 2/2');
      expect(verify(shards, { ...inventory, shards: [evidence([extra, first]), evidence(['tests/ui/omitted.test.tsx'])] })
        .stderr).toContain('Ui Jest suite inventory mismatch for shard 2/2');
      expect(verify(shards).status).toBe(0);
      for (const key of [...Object.keys(inventory.provenance), 'extra']) {
        const swapped = record => ({ ...record, provenance: { ...record.provenance, [key]: 'wrong' } });
        expect(verify(shards, swapped(inventory)).stderr).toContain('Invalid Ui Jest suite inventory');
        const forged = JSON.stringify(swapped(JSON.parse(shards.ui_shard_1)));
        expect(verify({ ...shards, ui_shard_1: forged }).stderr).toContain('Invalid Ui Jest report');
      }
      expect(verify({ ...shards, ui_shard_3: ui_shard_1 }).status).toBe(1);
      expect(verify({ ...shards, provenance_2: matrix('unit').provenance_2 }).status).toBe(1);
      expect(verify(shards, inventory, '1', { UNIT_SHARDS: JSON.stringify(matrix('unit', ['1', '2'])) }).stderr)
        .toContain('Unexpected unit provenance');
      expect(verify(shards, inventory, '1', { GITHUB_EVENT_NAME: 'schedule', UNIT_SHARDS: JSON.stringify(matrix('unit', ['1'])) }).status)
        .toBe(1);
      expect(verify(shards, inventory, '1', { GITHUB_EVENT_NAME: 'schedule', UNIT_SHARDS: JSON.stringify(matrix('unit', ['1', '2'])) }).status)
        .toBe(0);
      expect(verify(shards, inventory, '2', { SELECTOR: JSON.stringify({ ...selector, pr_pin_attempt: '2' }) }).status).toBe(1);
      expect(verify(shards, inventory, '2', { UNIT_SHARDS: '{}' }).status).toBe(1);
      const later = { ...JSON.parse(ui_shard_1), provenance: { ...provenance('ui', '1'), run_attempt: '2' } };
      expect(verify({ ...shards, ui_shard_1: JSON.stringify(later) }, inventory, '2').status).toBe(1);

      fs.rmSync(reports, { recursive: true });
      fs.rmSync(output);
      expect(verify(shards, inventory, '2').status).toBe(0);
      expect(verify(overlapping, inventory, '2').stderr).toContain('Ui Jest suite inventory mismatch for shard 2/2');
      expect(verify({ ui_shard_1 }, inventory, '2').stderr).toContain('Missing Ui Jest report for shard 2/2');
      expect(verify(shards, null, '2').stderr).toContain('Missing Ui Jest suite inventory');
      expect(verify({ ...shards, ui_shard_2: ui_shard_1 }, inventory, '2').stderr).toContain('Invalid Ui Jest report for shard 2/2');
      for (const [changes, error] of [
        [{ run: '2' }, 'Invalid Ui Jest report'],
        [{ sha: 'b'.repeat(40) }, 'Invalid Ui Jest report'],
        [{ digest: 'a'.repeat(64) }, 'Ui Jest suite inventory mismatch'],
        [{ count: 0 }, 'Ui Jest suite inventory mismatch'],
      ]) {
        const ui_shard_2 = JSON.stringify({ ...JSON.parse(shards.ui_shard_2), ...changes });
        const rerun = verify({ ...shards, ui_shard_2 }, inventory, '2');
        expect(rerun.status).toBe(1);
        expect(rerun.stderr).toContain(error);
      }
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('requires full-suite database coverage inside ci-gate after the trusted review verdict', () => {
    const gate = workflow.jobs['ci-gate'];
    const base = gate.steps.find(step => step.id === 'verdict-base');
    const baseCheckout = gate.steps.find(step => step.id === 'verdict-checkout');
    const metadata = gate.steps.find(step => step.id === 'pr-metadata');
    const contextBudget = gate.steps.find(step => step.id === 'context-budget');
    const checkout = gate.steps.find(step => step.id === 'database-checkout');
    const verdict = gate.steps.find(step => step.id === 'review-verdict');
    expect(gate.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
    expect(gate.env.DATABASE_REQUESTED).toBe(fullEvent);
    expect(gate.env.DRAFT_REQUEST).toBe("${{ github.event_name == 'pull_request' && github.event.pull_request.draft }}");
    expect(checkout.if).toBe(databaseCheckoutCondition);
    expect(checkout.with).toMatchObject({ ref: '${{ github.sha }}', 'persist-credentials': false });
    expect(checkout.with['sparse-checkout'].split('\n')).toEqual(expect.arrayContaining([
      'supabase/tests/pgtap',
      'tests/integration',
    ]));
    expect(baseCheckout.with).toMatchObject({
      ref: '${{ env.VERDICT_BASE }}',
      'persist-credentials': false,
    });
    expect(gate.env.VERDICT_BASE).toBe('${{ needs.append-only.outputs.pr_base }}');
    expect(base.env.PR_PIN_ATTEMPT).toBe('${{ needs.append-only.outputs.pr_pin_attempt }}');
    expect(verdict.run).toContain('jq --arg base "$VERDICT_BASE" \'.pull_request.base.sha = $base\'');
    expect(verdict.run.trimEnd().split('\n').at(-1)).toBe('node scripts/ci-hosted/review-verdict.cjs');
    expect(baseCheckout.if).toBe('${{ !cancelled() && steps.verdict-base.outcome == \'success\' }}');
    expect(metadata.if).toBe('${{ !cancelled() && github.event_name == \'pull_request\' && steps.verdict-checkout.outcome == \'success\' }}');
    expect(metadata['continue-on-error']).toBeUndefined();
    expect(metadata.run).toContain('[[ -s scripts/ci-hosted/pr-metadata-check.cjs && ! -L scripts/ci-hosted/pr-metadata-check.cjs ]]');
    expect(metadata.run).not.toContain('git fetch');
    expect(metadata.run).toContain('node scripts/ci-hosted/pr-metadata-check.cjs');
    expect(gate.steps.indexOf(metadata)).toBeGreaterThan(gate.steps.indexOf(baseCheckout));
    expect(gate.steps.indexOf(metadata)).toBeLessThan(gate.steps.indexOf(checkout));
    expect(contextBudget.if).toBe('${{ !cancelled() && steps.verdict-checkout.outcome == \'success\' }}');
    expect(contextBudget['continue-on-error']).toBeUndefined();
    expect(contextBudget.env).toEqual({
      GITHUB_TOKEN: '${{ github.token }}',
      CONTEXT_BUDGET_BASE: '${{ env.VERDICT_BASE }}',
    });
    expect(contextBudget.run).toContain('[[ -s scripts/ci-hosted/context-budget-check.cjs && ! -L scripts/ci-hosted/context-budget-check.cjs ]]');
    expect(contextBudget.run).not.toContain('git fetch');
    expect(contextBudget.run).toContain('node scripts/ci-hosted/context-budget-check.cjs');
    expect(gate.steps.indexOf(contextBudget)).toBeGreaterThan(gate.steps.indexOf(baseCheckout));
    expect(gate.steps.indexOf(contextBudget)).toBeLessThan(gate.steps.indexOf(checkout));
    expect(verdict.if).toBe('${{ !cancelled() && steps.verdict-checkout.outcome == \'success\' }}');
    expect(gate.steps.indexOf(checkout)).toBeGreaterThan(gate.steps.indexOf(verdict));
    expect(gate.steps.some(step => /^actions\/cache[/@]/.test(step.uses ?? ''))).toBe(false);
    const setupNode = gate.steps.find(step => step.uses?.startsWith('actions/setup-node@'));
    expect(setupNode.with['package-manager-cache']).toBe(false);
    expect(setupNode.with.cache).toBeUndefined();
    expect(gate.env.DATABASE_PRESENT).toBe('${{ needs.database-build.outputs.present || needs.database-replay-build.outputs.present }}');
    const downloads = gate.steps.filter(step => step.uses?.startsWith('actions/download-artifact@'));
    expect(downloads.map(step => step.with['artifact-ids'])).toEqual([
      '${{ steps.database-inputs.outputs.build }}',
      '${{ steps.database-inputs.outputs.shards }}',
    ]);
    expect(checkout.with.path).toBe('tested');
    expect(checkout.with['sparse-checkout']).not.toContain('scripts/');
    const inputs = gate.steps.find(step => step.id === 'database-inputs');
    expect(inputs.env.SHARD_IDS).toBe('${{ toJSON(needs.database-pgtap.outputs) }}');
    expect(inputs.run).toContain('node scripts/ci-hosted/database-result.cjs --artifact-ids');
    const verify = (shards, build = '100') => spawnSync(process.execPath, ['scripts/ci-hosted/database-result.cjs', '--artifact-ids'], {
      env: { ...process.env, GITHUB_OUTPUT: os.devNull, SHARD_IDS: JSON.stringify(shards), BUILD_ID: build },
    }).status;
    const ids = Object.fromEntries(workflow.jobs['database-pgtap'].strategy.matrix.shard.map(n => ['summary_' + n, String(n)]));
    expect(verify(ids)).toBe(0);
    expect(verify(ids, '')).toBe(1);
    expect(verify(ids, ids.summary_1)).toBe(1);
    expect(verify({ ...ids, summary_1: undefined })).toBe(1);
    expect(verify({ ...ids, summary_2: ids.summary_1 })).toBe(1);
    expect(verify({ ...ids, extra: '42' })).toBe(1);
    for (const step of downloads) {
      expect(step.with['digest-mismatch']).toBe('error');
      expect(step['continue-on-error']).toBeUndefined();
      expect(step.if).toBe("${{ always() && steps.database-inputs.outcome == 'success' && env.DATABASE_PRESENT == 'true' }}");
    }
    const uiCheck = gate.steps.find(step => step.name === 'Require complete Ui Jest shard results');
    expect(uiCheck.env).toEqual({
      SELECTOR: '${{ toJSON(needs.append-only.outputs) }}',
      UNIT_SHARDS: '${{ toJSON(needs.unit.outputs) }}',
      UI_SHARD_COUNT: '${{ needs.ui.outputs.shard_count }}',
      UI_INVENTORY: '${{ needs.unit.outputs.ui_inventory }}',
      UI_SHARDS: '${{ toJSON(needs.ui.outputs) }}',
    });
    const aggregate = gate.steps.at(-1);
    expect(aggregate.if).toBe("${{ always() && steps.database-inputs.outcome == 'success' }}");
    expect(aggregate['continue-on-error']).toBeUndefined();
    expect(aggregate.env).toEqual({
      DATABASE_INVENTORY_ROOT: 'tested',
      HOSTED_INTEGRATION_REQUIRED: 'true',
      BUILD_RESULT: "${{ env.DATABASE_REPLAY_REQUESTED == 'true' && needs.database-replay-build.result || needs.database-build.result }}",
      PGTAP_RESULT: '${{ needs.database-pgtap.result }}',
    });
    expect(aggregate.run).toBe('node scripts/ci-hosted/database-result.cjs');
  });

  test('requires run-bound Ui Jest job outputs and keeps the diagnostic uploads at one day', () => {
    const { unit, ui, 'ci-gate': gate } = workflow.jobs;
    const check = gate.steps.find(step => step.name === 'Require complete Ui Jest shard results');
    expect(check['continue-on-error']).toBeUndefined();
    const producer = ui.steps.find(step => step.id === 'ui_coverage');
    expect(producer).toEqual({
      name: 'Record Ui Jest shard coverage',
      id: 'ui_coverage',
      if: "${{ !cancelled() && steps.self_gate.outputs.ui != 'false' && steps.jest_gate.outcome == 'success' }}",
      run: 'node scripts/ci-hosted/ui-jest-coverage.cjs',
    });
    expect(ui.steps.indexOf(producer)).toBe(ui.steps.findIndex(step => step.id === 'jest_gate') + 1);
    expect(ui.outputs).toEqual({
      jest_plan: "${{ matrix.shard == 1 && steps.jest_gate.outputs.plan || '' }}",
      jest_1: "${{ matrix.shard == 1 && steps.jest_gate.outputs.reports || '' }}",
      jest_2: "${{ matrix.shard == 2 && steps.jest_gate.outputs.reports || '' }}",
      fieldops_1: "${{ matrix.shard == 1 && steps.fieldops.outputs.reports || '' }}",
      vitest_1: "${{ matrix.shard == 1 && steps.vitest.outputs.reports || '' }}",
      vitest_2: "${{ matrix.shard == 2 && steps.vitest.outputs.reports || '' }}",
      provenance_1: "${{ matrix.shard == 1 && steps.evidence.outputs.provenance || '' }}",
      provenance_2: "${{ matrix.shard == 2 && steps.evidence.outputs.provenance || '' }}",
      shard_count: '${{ strategy.job-total }}',
      ...Object.fromEntries(ui.strategy.matrix.shard.map(index => [
        `ui_shard_${index}`, `\${{ matrix.shard == ${index} && steps.ui_coverage.outputs.report || '' }}`,
      ])),
      ...Object.fromEntries(ui.strategy.matrix.shard.map(index => [
        `self_gate_ui_${index}`, `\${{ matrix.shard == ${index} && steps.self_gate.outputs.ui || '' }}`,
      ])),
    });
    expect(unit.outputs.ui_inventory).toBe("${{ matrix.shard == 1 && steps.suite_coverage.outputs.ui_inventory || '' }}");
    expect(unit.steps.find(step => step.name === 'Upload Ui Jest suite inventory').with['retention-days']).toBe(1);
    expect(ui.steps.find(step => step.name === 'Upload ui-summary').with['retention-days']).toBe(1);
  });

  test.each([
    ['GITHUB_RUN_ID', undefined],
    ['GITHUB_RUN_ID', '01'],
    ['GITHUB_SHA', undefined],
    ['GITHUB_SHA', 'A'.repeat(40)],
  ])('rejects invalid Ui Jest run context when %s is %p', (key, value) => {
    const gate = workflow.jobs['ci-gate'].steps.find(step => step.name === 'Require complete Ui Jest shard results');
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-context-'));
    const output = path.join(cwd, 'output');
    const env = {
      ...process.env, GITHUB_RUN_ID: '1', GITHUB_SHA: 'a'.repeat(40), JEST_SHARD: '1/2',
      UI_REQUESTED: 'true', GITHUB_OUTPUT: output, [key]: value,
    };
    const context = { run: env.GITHUB_RUN_ID, sha: env.GITHUB_SHA };
    const coverage = { count: 1, digest: 'b'.repeat(64) };
    const options = { cwd, env, encoding: 'utf8' };
    const invalidContext = { status: 1, stderr: expect.stringContaining('Invalid Ui Jest run ID or checkout SHA') };
    try {
      fs.mkdirSync(path.join(cwd, 'ci-reports'));
      const file = 'tests/ui/first.test.tsx';
      fs.writeFileSync(path.join(cwd, 'ci-reports/jest-results.ui.1-of-2.json'),
        JSON.stringify({ lane: 'ui', shard: '1/2', sha: context.sha, ok: true, suites: [{ file }] }));
      fs.writeFileSync(path.join(cwd, 'ci-reports/ui-progress.jsonl'),
        ['started', 'finished'].map(status => JSON.stringify({ file, status })).join('\n'));
      const producers = ['ui-jest-coverage.cjs', 'suite-coverage.cjs'].map(script =>
        spawnSync(process.execPath, [path.resolve(__dirname, '../../../scripts/ci-hosted', script)], options));
      const verified = spawnSync('bash', ['-c', gate.run], {
        ...options,
        env: {
          ...env, UI_SHARD_COUNT: '2',
          UI_INVENTORY: JSON.stringify({ ...context, shards: [coverage, coverage] }),
          UI_SHARDS: JSON.stringify({
            ui_shard_1: JSON.stringify({ ...context, ...coverage, shard: '1/2' }),
            ui_shard_2: JSON.stringify({ ...context, ...coverage, shard: '2/2' }),
          }),
        },
      });
      expect([...producers, verified]).toMatchObject([invalidContext, invalidContext, invalidContext]);
      expect(fs.existsSync(output)).toBe(false);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  test.each([undefined, '01/2'])('rejects an invalid Ui Jest shard identifier %p', shard => {
    const script = path.resolve(__dirname, '../../../scripts/ci-hosted/ui-jest-coverage.cjs');
    const result = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_RUN_ID: '1', GITHUB_SHA: 'a'.repeat(40), JEST_SHARD: shard },
    });
    expect(result).toMatchObject({ status: 1, stderr: expect.stringContaining('Invalid Ui Jest shard identifier') });
  });

  test('shares UI setup while keeping always-on typecheck at t=0', () => {
    const ui = workflow.jobs.ui;
    const detect = ui.steps.find(step => step.id === 'typecheck-subject');
    const typecheck = ui.steps.find(step => step.name === 'Typecheck present apps in parallel');
    expect(ui.permissions ?? workflow.permissions).toEqual({ contents: 'read' });
    expect(ui.needs).toBeUndefined();
    expect(ui.steps.find(step => step.id === 'self_gate').run).toBe('node "$RUNNER_TEMP/guards/scripts/ci-hosted/self-gate.cjs" --with-tia');
    expect(detect.if).toBe('${{ !cancelled() && matrix.shard == 1 }}');
    expect(detect.run).toBe('node scripts/ci-hosted/tasks.cjs detect typecheck');
    expect(ui.steps.find(step => step.id === 'subject').if)
      .toBe("steps.self_gate.outputs.ui != 'false' || steps.typecheck-subject.outputs.present == 'true'");
    expect(typecheck.if)
      .toBe("${{ !cancelled() && steps.install.outcome == 'success' && steps.typecheck-subject.outputs.present == 'true' }}");
    expect(typecheck['continue-on-error']).toBeUndefined();
  });

  test.each([
    ['rejects a passing suite without a report', 0, false, 1],
    ['prints the summary for a passing suite with a report', 0, true, 0],
    ['preserves the suite failure without a report', 23, false, 0],
  ])('Landing speed reporting %s', (_name, suiteStatus, hasReport, reportStatus) => {
    const { steps, env, 'continue-on-error': allowFailure } = workflow.jobs.e2e;
    const suite = steps.find(step => step.id === 'landing_e2e');
    const reporter = steps.find(step => step.name === 'Report Landing speed measurements');
    expect(steps.indexOf(reporter)).toBe(steps.indexOf(suite) + 1);
    expect(reporter.if).toBe("${{ !cancelled() && (steps.landing_e2e.outcome == 'success' || steps.landing_e2e.outcome == 'failure') }}");
    expect(reporter.env.LANDING_E2E_OUTCOME).toBe('${{ steps.landing_e2e.outcome }}');
    expect([allowFailure, suite['continue-on-error'], reporter['continue-on-error']]).toEqual([
      undefined, undefined, undefined,
    ]);
    expect(workflow.jobs['ci-gate'].needs).toContain('e2e');

    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'landing-speed-report-'));
    try {
      const p75 = { lcpMs: 1000, inpMs: 30 };
      const summary = {
        screen: 'landing-speed-p75', route: '/', viewport: '1440x900', sampleCount: 2, p75,
        budget: { lcpMs: 2500, inpMs: 200, toleranceRatio: 0.1 },
        limit: { lcpMs: 2750, inpMs: 220 },
      };
      if (hasReport) {
        const { sampleCount, ...evidence } = summary;
        const directory = path.join(fixture, env.SPEED_EVIDENCE_DIR);
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'speed--root.json'),
          JSON.stringify({ ...evidence, runs: Array(sampleCount).fill(p75) }));
      }
      const run = (source, stepEnv = {}) => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', source], {
        cwd: fixture, encoding: 'utf8', timeout: 5000, windowsHide: true,
        env: { ...process.env, ...env, ...stepEnv, BASH_ENV: '' },
      });

      // Stub the browser command. Actions records the two real shell steps independently.
      const producer = run('node() { return "$FIXTURE_SUITE_STATUS"; }\n' + suite.run,
        { FIXTURE_SUITE_STATUS: String(suiteStatus) });
      expect(producer.error).toBeUndefined();
      expect(producer.status).toBe(suiteStatus);
      const result = run(reporter.run, { LANDING_E2E_OUTCOME: producer.status === 0 ? 'success' : 'failure' });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(reportStatus);
      expect(result.stderr).toBe(reportStatus === 1 ? 'Missing Landing speed measurements.\n' : '');
      if (hasReport) {
        const lines = result.stdout.trimEnd().split('\n');
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0])).toEqual(summary);
      } else {
        expect(result.stdout).toBe('');
      }
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('uploads screened Landing and Console V2 Playwright output only after a suite fails', () => {
    const { steps, 'timeout-minutes': timeout } = workflow.jobs.e2e;
    const landing = steps.find(step => step.run === 'node scripts/ci-hosted/tasks.cjs landing-e2e');
    const consoleSeed = steps.find(step => step.run === 'node scripts/ci-hosted/tasks.cjs console-seed');
    const screen = steps.find(step => step.name === 'Screen Playwright failure output');
    const upload = steps.find(step => step.name === 'Upload Playwright failure output');
    // Ratcheted under r57 max(3, ceil(p95 * 1.5)) from .github/ci-timings.json.
    expect(timeout).toBe(10);
    expect(landing.id).toBe('landing_e2e');
    expect(landing['timeout-minutes']).toBe(3);
    expect(consoleSeed.id).toBe('console_seed_e2e');
    expect(screen).toEqual({
      name: 'Screen Playwright failure output',
      id: 'playwright_failure_screen',
      if: "${{ failure() && (steps.landing_e2e.outcome == 'failure' || steps.console_seed_e2e.outcome == 'failure') }}",
      run: 'node scripts/ci-hosted/privacy-check.cjs --stage-artifacts "$RUNNER_TEMP/playwright-failures" ' +
        "'test-results/landing/**/error-context.md' 'test-results/console-seed/**/error-context.md'",
    });
    expect(upload).toEqual({
      name: 'Upload Playwright failure output',
      if: "${{ failure() && steps.playwright_failure_screen.outcome == 'success' }}",
      uses: 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
      with: {
        name: 'playwright-failures-${{ github.run_id }}-${{ github.run_attempt }}',
        path: '${{ runner.temp }}/playwright-failures',
        'if-no-files-found': 'ignore',
        'retention-days': 1,
        'include-hidden-files': false,
      },
    });
    expect(steps.indexOf(screen)).toBeGreaterThan(steps.indexOf(consoleSeed));
    expect(steps.indexOf(upload)).toBeGreaterThan(steps.indexOf(screen));
  });

  test('reviews pull request dependencies at high severity inside the required append-only job', () => {
    const appendOnly = workflow.jobs['append-only'];
    const review = appendOnly.steps.find(step => step.name === 'Review dependency changes');
    const privacy = appendOnly.steps.find(step => step.name === 'Check candidate commits and added content');
    expect(appendOnly.steps.indexOf(privacy)).toBeLessThan(appendOnly.steps.indexOf(review));
    expect(appendOnly.permissions ?? workflow.permissions).toEqual({ contents: 'read' });
    expect(review).toEqual({
      name: 'Review dependency changes',
      if: "github.event_name == 'pull_request' && !cancelled() && steps.pr-base.outputs.base != ''",
      'timeout-minutes': 1,
      uses: expect.stringMatching(/^actions\/dependency-review-action@[a-f0-9]{40}$/),
      with: {
        'fail-on-severity': 'high',
        'base-ref': '${{ steps.pr-base.outputs.base }}',
        'head-ref': '${{ github.event.pull_request.head.sha }}',
      },
    });
    expect(workflow.jobs['ci-gate'].needs).toContain('append-only');
  });

  test('scans both CodeQL categories on main, scheduled, manual and nightly runs', () => {
    const codeql = readWorkflow('codeql.yml');
    const { analyze } = codeql.jobs;
    expect(Object.keys(codeql.on)).toEqual(['push', 'schedule', 'workflow_dispatch', 'workflow_call']);
    expect(workflowSource('codeql.yml')).not.toContain('pull_request');
    expect(codeql.on.push.branches).toEqual(['main']);
    expect(codeql.on.schedule).toHaveLength(1);
    expect(codeql.on.workflow_call).toBeNull();
    expect(codeql.concurrency.group).toBe('codeql-${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}');
    expect(codeql.concurrency['cancel-in-progress']).toBe(false);
    expect(codeql.jobs.changes).toBeUndefined();
    expect(codeql.jobs['cache-maintenance'].steps[0].with).toEqual({
      ref: 'refs/heads/main', 'persist-credentials': false,
    });
    expect(analyze.steps.map(step => step.uses)).toEqual([
      expect.stringMatching(/^actions\/checkout@[a-f0-9]{40}$/),
      expect.stringMatching(/^github\/codeql-action\/init@[a-f0-9]{40}$/),
      expect.stringMatching(/^github\/codeql-action\/analyze@[a-f0-9]{40}$/),
    ]);
    expect(analyze.needs).toBeUndefined();
    expect(analyze.if).toBe('${{ !cancelled() }}');
    expect(analyze.strategy.matrix).toEqual({
      language: ['javascript-typescript', 'actions'],
    });
    expect(analyze.strategy['max-parallel']).toBe("${{ github.workflow != 'CodeQL' && 1 || 2 }}");
    expect(analyze.steps.find(step => step.uses?.startsWith('github/codeql-action/analyze@')).with.category)
      .toBe('/language:${{ matrix.language }}');
  });

  test('routes the Console V2 Worker check from build and imported workspace inputs', () => {
    const paths = readWorkflow('verify-console-v2-worker.yml').on.pull_request.paths;
    expect(paths.indexOf('apps/console-v2/**')).toBeLessThan(paths.indexOf('!apps/console-v2/scripts/lint-capabilities.mjs'));
    expect(paths).toEqual(expect.arrayContaining(['packages/api/**', 'packages/auth/**', 'packages/config/**', 'packages/ui/**']));
  });

  test('sets the Console V2 Worker timeout from the measured p95 under r57 max(3, ceil(p95 * 1.5))', () => {
    const { verify_console_v2_worker: sample } = require('../../../.github/ci-timings.json');
    const job = readWorkflow(path.basename(sample.workflow)).jobs['console-v2-worker'];
    expect(job['timeout-minutes']).toBe(Math.max(3, Math.ceil(sample.jobs['console-v2-worker'].p95_minutes * 1.5)));
  });

  test('uses PR-only concurrency cancellation in pr-hygiene.yml', () => {
    const hygiene = readWorkflow('pr-hygiene.yml');
    expect(hygiene.concurrency).toEqual({
      group: '${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}',
      'cancel-in-progress': "${{ github.event_name == 'pull_request' }}",
    });
  });
});
