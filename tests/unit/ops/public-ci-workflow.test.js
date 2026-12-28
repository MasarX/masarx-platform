const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { runInNewContext } = require('node:vm');
const { pathToFileURL } = require('node:url');
const yaml = require('yaml');
const ts = require('typescript');
const {
  countHostedJobs, matrixAxisWidth, peakHostedJobs, workflowEvents,
} = require('../../../scripts/ci-hosted/hosted-workflow-budget.cjs');
const { PGTAP_SHARD_COUNT } = require('../../../scripts/ci-hosted/database-result.cjs');
const { select, selectConsoleV2Vitest } = require('../../../scripts/ci-hosted/changes.cjs');
const { selectGateUnitTests } = require('../../../scripts/ci-hosted/gate-unit-tests.cjs');

const {
  body, browserEvent, checkout, coldBuildEvent, databaseCheckoutCondition, downloadArtifact, fullEvent, fullJobs,
  fullOnlyConditions, fullRunning, publicCiPrTypes, readWorkflow, readWorkflows, readyTypes,
  replayEvent, sameRepository, sameRun, shardEvent, shellLines, successfulJobGraph, workflow, workflowDir, workflowSource,
} = require('./public-ci-workflow.fixture');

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
    if (gatePatterns.includes(file) &&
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

describe('public CI workflow contract', () => {
  test('validates pull requests and full suites with read-only permissions', () => {
    expect(workflow.name).toBe('ci');
    expect(Object.keys(workflow.on)).toEqual(['workflow_call', 'workflow_dispatch']);
    expect(workflow.on.pull_request).toBeUndefined();
    expect(workflow.on.push).toBeUndefined();
    expect(workflow.on.workflow_call.inputs).toMatchObject({
      suites: { type: 'string', default: 'all' },
      regenerate_visual_baselines: { type: 'boolean', default: false },
      reuse_database_replay: { type: 'boolean', default: false },
    });
    expect(workflow.on.workflow_dispatch).toBeDefined();
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  test('cancels in-progress PR runs while keeping non-PR runs uncancelled', () => {
    expect(workflow.jobs['ci-gate'].if).toBe('always()');
    expect(workflow.concurrency['cancel-in-progress']).toBe("${{ github.event_name == 'pull_request' }}");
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
  });

  test('a shared Edge Runtime release change selects the hosted checks and cache warmer', () => {
    const release = 'config/ci/hosted-integration-images.json';
    const steps = workflow.jobs.unit.steps;
    expect(select([release])).toEqual({ typecheck: true, unit: true, ui: true });
    expect(selectConsoleV2Vitest([release])).toBe(true);
    expect(steps.find(step => step.id === 'edge_prep_inputs').run).toContain(release);
    expect(steps.find(step => step.id === 'edge_runtime').if).toContain("steps.edge_prep.outcome == 'success'");
    expect(steps.find(step => step.id === 'edge_preview').if).toContain("steps.edge_runtime.outcome == 'success'");
    expect(readWorkflow('renderer-upgrade-rehearsal.yml').on.pull_request).toBeUndefined();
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
      .toBe("${{ !cancelled() && steps.self_gate.outputs.ui != 'false' && steps.install.outcome == 'success' && env.FULL_CI == 'true' }}");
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
          const expectedPrLimit = file === 'public-ci.yml' && id === 'database-pgtap' ? 4 : 1;
          expect(limit).toBe(`\${{ github.event_name == 'pull_request' && ${expectedPrLimit} || ${fullWidth} }}`);
        }
      }
    }
  });

  test('keeps ci-gate as the light PR graph and runs the full graph on branch dispatch', () => {
    const readCalledWorkflow = name => readWorkflow(path.basename(name));
    const ciCounts = Object.fromEntries(['schedule', 'workflow_call', 'workflow_dispatch']
      .map(event => [event, countHostedJobs(workflow.jobs, event, readCalledWorkflow)]));
    const prGate = readWorkflow('ci-gate.yml');
    expect(countHostedJobs(prGate.jobs, 'pull_request', readCalledWorkflow)).toBe(10);
    // The production counter must match the widest evaluated dispatch graph.
    const counts = [];
    for (const suites of workflow.on.workflow_dispatch.inputs.suites.options) {
      for (const reuse_database_replay of [false, true]) {
        for (const regenerate_visual_baselines of [false, true]) {
          const { jobs } = successfulJobGraph('workflow_dispatch', { suites, reuse_database_replay, regenerate_visual_baselines });
          const selected = Object.fromEntries(jobs.map(id => [id, { ...workflow.jobs[id], if: undefined }]));
          const count = countHostedJobs(selected, 'workflow_dispatch', readCalledWorkflow);
          // Every dispatch graph adds only the one policy pin to the existing job bound (#2659).
          const { 'policy-base': pin, ...unpinned } = selected;
          expect(pin).toBeDefined();
          expect(countHostedJobs(unpinned, 'workflow_dispatch', readCalledWorkflow)).toBe(suites === 'pgtap' ? 8 : 22);
          expect(count).toBe(suites === 'pgtap' ? 9 : 23);
          counts.push(count);
        }
      }
    }
    expect(ciCounts.workflow_dispatch).toBe(Math.max(...counts));
    const nightly = readWorkflow('nightly.yml');
    const nightlyCounts = Object.fromEntries(workflowEvents(nightly.on)
      .map(event => [event, peakHostedJobs(nightly.jobs, event, readCalledWorkflow)]));
    // Full CI runs one policy pin (#2659) before its dependents. Without it the graph keeps the 22-job bound,
    // and with it peak concurrency is unchanged.
    expect(ciCounts).toEqual({ schedule: 23, workflow_call: 23, workflow_dispatch: 23 });
    const { 'policy-base': pin, ...unpinnedJobs } = workflow.jobs;
    expect(pin.needs).toBeUndefined();
    const withoutPin = Object.fromEntries(Object.entries(unpinnedJobs).map(([id, job]) => [id,
      { ...job, needs: job.needs && [].concat(job.needs).filter(need => need !== 'policy-base') }]));
    const unpinnedCounts = Object.fromEntries(Object.keys(ciCounts)
      .map(event => [event, countHostedJobs(withoutPin, event, readCalledWorkflow)]));
    expect(unpinnedCounts).toEqual({ schedule: 22, workflow_call: 22, workflow_dispatch: 22 });
    for (const event of Object.keys(ciCounts)) {
      expect(peakHostedJobs(workflow.jobs, event, readCalledWorkflow)).toBe(peakHostedJobs(withoutPin, event, readCalledWorkflow));
    }
    expect(nightlyCounts).toEqual({ schedule: 22, workflow_dispatch: 22 });
    expect(Math.max(...Object.values(unpinnedCounts), ...Object.values(nightlyCounts))).toBeLessThanOrEqual(22);
    // The policy pin also runs on a pgTAP dispatch, whose producers record it (#2659).
    for (const name of fullJobs.slice(2).filter(job => !['signed-in-browser', 'policy-base'].includes(job))) {
      expect(workflow.jobs[name].if).toBe(fullRunning);
    }
    expect(workflow.jobs['signed-in-browser'].if).toBe(browserEvent);
    expect(workflow.jobs.ui.env.FULL_CI).toBe(fullEvent);
    expect(workflow.jobs.ui.steps.find(step => step.id === 'chromium').if)
      .toBe("${{ !cancelled() && steps.self_gate.outputs.ui != 'false' && steps.install.outcome == 'success' && env.FULL_CI == 'true' }}");
  });

  test('selects only database replay, pgTAP and the diagnostic gate on a pgTAP dispatch', () => {
    expect(workflow.on.workflow_dispatch.inputs.suites).toMatchObject({
      type: 'choice', options: ['all', 'pgtap'], default: 'all',
    });
    expect(workflow.jobs['ci-gate'].steps[0].env.PGTAP_ONLY)
      .toBe("${{ inputs.suites == 'pgtap' }}");
    const full = ['policy-base', 'database-build', 'database-pgtap', 'append-only', 'unit', 'ui', 'build-console',
      'build-portal-landing', 'e2e', 'signed-in-browser', 'fieldops-android-detox', 'console-v2-visual', 'ci-gate'];
    // The pgTAP producers record the run's policy pin (#2659).
    const diagnostic = ['policy-base', 'database-replay-build', 'database-pgtap', 'ci-gate'];
    const prDiagnostic = ['database-replay-build', 'database-pgtap', 'ci-gate'];
    const branchDispatch = 'workflow_dispatch';
    const cases = [
      [branchDispatch, {}, full, 'ci-gate'],
      [branchDispatch, { suites: 'all' }, full, 'ci-gate'],
      [branchDispatch, { suites: 'all', reuse_database_replay: true, regenerate_visual_baselines: true },
        [full[0], ...full.slice(2, -2), 'database-replay-build', 'visual-baselines', 'ci-gate'], 'ci-gate'],
      [branchDispatch, { suites: 'pgtap' }, diagnostic, 'pgTAP dispatch gate'],
      [branchDispatch, { suites: 'pgtap', regenerate_visual_baselines: true }, diagnostic, 'pgTAP dispatch gate'],
      ['pull_request', { suites: 'pgtap' }, prDiagnostic, 'ci-gate'],
      ['workflow_call', {}, full, 'ci-gate'],
      ['push', {}, full, 'ci-gate'],
      ['schedule', {}, full, 'ci-gate'],
    ];
    for (const [event, inputs, expected, expectedGate] of cases) {
      const { jobs, gateName } = successfulJobGraph(event, inputs);
      expect({ event, inputs, jobs: jobs.sort(), gateName })
        .toEqual({ event, inputs, jobs: [...expected].sort(), gateName: expectedGate });
    }
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        expect(step.run ?? '').not.toMatch(/\$\{\{[^}]*\binputs(?:\.suites\b|\[['"]suites['"]\])/);
      }
    }
  });

  test('checks migrations on ready PRs and all full-suite runs', () => {
    const { jobs } = workflow;
    const appendOnly = jobs['append-only'];
    const guard = appendOnly.steps.find(step => step.name === 'Migrations are append-only');
    expect(appendOnly.needs).toEqual(['policy-base']);
    expect(appendOnly.steps[0].with).toEqual({ 'persist-credentials': false, 'fetch-depth': 2 });
    expect(guard.if).toBeUndefined();
    expect(guard.run).toContain("base=$(git rev-parse --verify 'HEAD^1^{commit}')");
    expect(guard.run).toContain('node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" migrations.cjs "$base"');
    expect(guard.run).toContain('node scripts/ci-hosted/migrations.cjs "$base"');
    expect(jobs['ci-gate'].needs).toContain('append-only');
    const base = 'a'.repeat(40);
    for (const event of ['schedule', 'workflow_dispatch']) {
      const command = 'scripts/ci-hosted/migrations.cjs';
      const result = spawnSync('bash', ['-eo', 'pipefail', '-c', [
        'git() { if [[ "$1" == rev-parse ]]; then echo "$BASE"; else return 0; fi; }',
        'node() { echo "$*"; return 7; }',
        guard.run,
      ].join('\n')], { encoding: 'utf8', env: { ...process.env, BASE: base, RUNNER_TEMP: '/fixture', GITHUB_EVENT_NAME: event } });
      expect(result.stdout.trim()).toBe(`${command} ${base}`);
      expect(result.status).toBe(7);
    }

    function selected(job, event, { action, draft = false, replay = false, suites, replayResult = 'skipped', policyResult, cancelled = false } = {}) {
      const expression = job.if.slice(3, -2).replace(/needs\.([\w-]+)/g, "needs['$1']");
      return runInNewContext(expression, {
        github: { event_name: event, event: { action, pull_request: { draft } } },
        inputs: { reuse_database_replay: replay, suites },
        needs: {
          'database-replay-build': { result: replayResult },
          'policy-base': { result: policyResult ?? (event === 'pull_request' ? 'skipped' : 'success') },
        },
        cancelled: () => cancelled,
        always: () => true,
      }, { timeout: 1000 });
    }

    for (const name of [...fullJobs, 'append-only', 'unit', 'ui']) {
      const job = jobs[name];
      for (const event of ['schedule', 'workflow_call', 'workflow_dispatch']) {
        expect(selected(job, event)).toBe(true);
        expect(selected(job, event, { cancelled: true })).toBe(false);
      }
    }
    expect(selected(jobs['database-build'], 'workflow_dispatch', { replay: true })).toBe(false);
    expect(selected(jobs['database-pgtap'], 'workflow_dispatch', { replayResult: 'failure' })).toBe(false);
    expect(selected(jobs['database-replay-build'], 'workflow_dispatch', { replay: true, replayResult: 'skipped' })).toBe(true);
    expect(selected(jobs['database-replay-build'], 'workflow_dispatch', { suites: 'pgtap', replayResult: 'skipped' })).toBe(true);
    expect(selected(jobs['database-replay-build'], 'workflow_dispatch', { suites: 'pgtap', replayResult: 'skipped', policyResult: 'skipped' })).toBe(false);
    expect(selected(jobs['append-only'], 'pull_request', { draft: false })).toBe(true);
    expect(selected(jobs['append-only'], 'pull_request', { draft: true })).toBe(false);
    expect(selected(jobs['database-pgtap'], 'pull_request', { suites: 'pgtap', draft: false })).toBe(true);
    expect(selected(jobs['database-pgtap'], 'pull_request', { suites: 'pgtap', draft: true })).toBe(false);
    expect(jobs['database-replay-build'].if).toContain("!github.event.pull_request.draft");
    expect(jobs['database-pgtap'].if).toContain("!github.event.pull_request.draft");
    expect(jobs['ci-gate'].steps.find(step => step.id === 'verdict-base').if)
      .toContain("env.DRAFT_REQUEST != 'true'");
    expect(successfulJobGraph('pull_request', { suites: 'pgtap' }, true).jobs).toEqual(['ci-gate']);
  });

  test('keeps landing specs on the hosted test timeout and logs the active case', () => {
    const configFile = path.resolve(__dirname, '../../../scripts/ci-hosted/playwright.landing.config.cjs');
    const requireFromConfig = createRequire(configFile);
    const configModule = { exports: {} };
    const env = { PLAYWRIGHT_JSON_OUTPUT_NAME: 'landing.json' };
    runInNewContext(fs.readFileSync(configFile, 'utf8'), {
      module: configModule,
      __dirname: path.dirname(configFile),
      process: { env },
      require: name => {
        if (name === '@playwright/test') return { defineConfig: config => config };
        expect(['node:path', './browser-servers.cjs']).toContain(name);
        return requireFromConfig(name);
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

  test('uses ci-gate as the sole pull request trigger and keeps full suites reusable', () => {
    const draftGuards = { 'ci-gate.yml': ['ci-gate'] };
    const pullRequestWorkflows = fs.readdirSync(workflowDir)
      .filter(file => /\.ya?ml$/.test(file) && workflowEvents(readWorkflow(file).on).includes('pull_request'));
    expect(pullRequestWorkflows.sort()).toEqual(Object.keys(draftGuards).sort());
    for (const [file, guards] of Object.entries(draftGuards)) {
      const definition = readWorkflow(file);
      expect(definition.on.pull_request.types).toEqual(readyTypes);
      for (const id of guards) expect(definition.jobs[id]).toBeDefined();
    }
    for (const file of ['public-ci.yml', 'console-v2-auth-stack.yml', 'renderer-upgrade-rehearsal.yml', 'verify-console-v2-worker.yml']) {
      expect(readWorkflow(file).on.pull_request).toBeUndefined();
    }
    expect(workflow.jobs['visual-baselines'].if).toBe("github.event_name == 'workflow_dispatch' && inputs.regenerate_visual_baselines && inputs.suites != 'pgtap' && github.ref == 'refs/heads/main' && github.event.repository.fork == false");
    expect(publicCiPrTypes).toEqual(readyTypes);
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
      'public-ci.yml/ci-gate/verdict-checkout': {
        ref: '${{ env.VERDICT_BASE }}',
        if: "${{ !cancelled() && steps.verdict-base.outcome == 'success' }}",
      },
      'public-ci.yml/ci-gate/database-policy': {
        ref: '${{ steps.evidence.outputs.base }}',
        if: "${{ always() && env.DATABASE_REQUESTED == 'true' && steps.evidence.outcome == 'success' }}",
      },
      'public-ci.yml/ci-gate/database-checkout': {
        ref: '${{ github.sha }}',
        path: 'tested',
        if: "${{ always() && env.DATABASE_REQUESTED == 'true' && steps.database-policy.outcome == 'success' }}",
      },
    };
    const baseReads = {
      'ci-gate.yml/ci-gate-checks/Require append-only migrations with protected-base guard': [
        'git show "$base:$path" > "$guard_dir/$file"',
        'node "$guard_dir/base-guard.cjs" migrations.cjs "$base"',
        'node "$guard_dir/base-guard.cjs" install-policy.cjs',
      ],
      'ci-gate.yml/ci-gate-checks/changes': [
        'git show "$base:scripts/ci-hosted/$file" > "$selector_dir/$file"',
        'git show "$base:scripts/ci-hosted/gate-unit-tests.cjs" > "$gate_file"',
      ],
      ...Object.fromEntries(['append-only', 'unit', 'ui'].map(job => [
        'public-ci.yml/' + job + '/guards', ['git show "$base:$file" > "$dir/$file"'],
      ])),
      'public-ci.yml/append-only/changes': ['git show "$base:scripts/ci-hosted/$file" > "$selector_dir/$file"'],
      'public-ci.yml/append-only/Migrations are append-only': [
        'node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" migrations.cjs "$base" || result=$?',
      ],
      'public-ci.yml/append-only/Check candidate install policy with base code': [
        'node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" install-policy.cjs',
      ],
      'public-ci.yml/unit/jest_gate': ['node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" jest.cjs unit'],
      'public-ci.yml/ui/jest_gate': ['node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" jest.cjs ui'],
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
    expect(treeChanges).toEqual({});
    // These inline commands need no repository files before checkout.
    expect(beforeCheckout.sort()).toEqual([
      'ci-gate.yml/ci-gate/Require every ci-gate lane to pass',
      'public-ci.yml/ci-gate/Require complete Ui Jest shard results',
      'public-ci.yml/ci-gate/Require the complete producer set',
      'public-ci.yml/ci-gate/evidence',
      'public-ci.yml/ci-gate/verdict-base',
      'public-ci.yml/database-build/Record database job start',
      'public-ci.yml/database-pgtap/Record database job start',
      'public-ci.yml/database-replay-build/Record database job start',
      'public-ci.yml/policy-base/pin',
    ]);
    expect(nondefaultDirectories).toEqual([]);
  });

  test('checks out the merge revision in the dedicated PR gate', () => {
    const gate = readWorkflow('ci-gate.yml');
    expect(gate.on.pull_request.types).toEqual(readyTypes);
    expect(gate.permissions).toEqual({ contents: 'read' });
    const checks = gate.jobs['ci-gate-checks'];
    const required = gate.jobs['ci-gate'];
    const checkoutStep = checks.steps.find(step => step.uses?.startsWith('actions/checkout@'));
    expect(checkoutStep.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
    expect(checkoutStep.with).toEqual({ 'fetch-depth': 2, 'persist-credentials': false });
    expect(checks.if).toBe("${{ !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}");
    expect(checks.steps.find(step => step.name === 'Verify PR checkout matches the workflow commit').run)
      .toContain('GITHUB_WORKFLOW_SHA');
    const verifyCheckout = checks.steps.find(step => step.name === 'Verify PR checkout matches the workflow commit').run;
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-gate-checkout-'));
    try {
      const git = args => execFileSync('git', args, { cwd: fixture, encoding: 'utf8' }).trim();
      git(['init', '--quiet']);
      git(['config', 'user.name', 'CI fixture']);
      git(['config', 'user.email', 'fixture@example.invalid']);
      fs.writeFileSync(path.join(fixture, 'workflow.yml'), 'name: fixture\n');
      git(['add', '--', 'workflow.yml']);
      git(['commit', '--quiet', '-m', 'fixture']);
      const sha = git(['rev-parse', 'HEAD']);
      const runVerify = expected => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', verifyCheckout], {
        cwd: fixture, encoding: 'utf8', env: { ...process.env, GITHUB_WORKFLOW_SHA: expected },
      });
      expect(runVerify(sha).status).toBe(0);
      expect(runVerify('f'.repeat(40)).status).toBe(1);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
    expect(checks.name).toBe('ci-gate checks');
    expect(required.name).toBe('ci-gate');
    expect(required.needs).toEqual(['ci-gate-checks', 'database-pgtap']);
    expect(required.if).toBe('always()');
    expect(required['timeout-minutes']).toBe(5);
    expect(required.steps[0].run).toContain('Database pgTAP verification finished');
    const runRequired = env => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', required.steps[0].run], {
      encoding: 'utf8', env: { ...process.env, ...env },
    });
    expect(runRequired({ CORE_RESULT: 'success', DATABASE_REQUESTED: 'false', DATABASE_RESULT: 'skipped' }).status).toBe(0);
    expect(runRequired({ CORE_RESULT: 'success', DATABASE_REQUESTED: 'true', DATABASE_RESULT: 'failure' }).status).toBe(1);
    expect(runRequired({ CORE_RESULT: 'failure', DATABASE_REQUESTED: 'true', DATABASE_RESULT: 'success' }).status).toBe(1);
  });

  test('runs bounded CI-contract fallback only for allowlisted CI/config changes without the protected gate helper', () => {
    const gate = readWorkflow('ci-gate.yml');
    const selection = gate.jobs['ci-gate-checks'].steps.find(step => step.id === 'changes');
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-gate-config-only-'));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
      cwd: fixture, encoding: 'utf8',
    }).trim();
    const output = path.join(fixture, 'github-output');
    const summary = path.join(fixture, 'github-summary');
    const run = () => spawnSync('bash', ['-e', '-o', 'pipefail', '-c', selection.run], {
      cwd: fixture,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', RUNNER_TEMP: fixture,
        GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
    });
    const parseOutputs = () => Object.fromEntries(fs.readFileSync(output, 'utf8').trim().split('\n').map(line => {
      const sep = line.indexOf('=');
      return [line.slice(0, sep), line.slice(sep + 1)];
    }));
    try {
      git('init', '--quiet');
      for (const file of ['changes.cjs', 'workspace-tia.cjs']) {
        const target = path.join(fixture, 'scripts/ci-hosted', file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(path.resolve(__dirname, '../../../scripts/ci-hosted', file), target);
      }
      git('add', '--', 'scripts/ci-hosted');
      git('commit', '--quiet', '-m', 'trusted selector base');
      fs.mkdirSync(path.join(fixture, '.github/workflows'), { recursive: true });
      fs.writeFileSync(path.join(fixture, '.github/workflows/synthetic.yml'), 'name: synthetic\non: workflow_dispatch\njobs: {}\n');
      fs.mkdirSync(path.join(fixture, 'tests/unit/ops'), { recursive: true });
      fs.writeFileSync(path.join(fixture, 'tests/unit/ops/public-ci-workflow.test.js'), "test('contract fixture', () => {});\n");
      for (const helper of ['selfcheck.cjs', 'database-replay.cjs', 'database-selfcheck.cjs']) {
        fs.writeFileSync(path.join(fixture, 'scripts/ci-hosted', helper), "'use strict';\n");
      }
      fs.mkdirSync(path.join(fixture, 'docs/security'), { recursive: true });
      fs.writeFileSync(path.join(fixture, 'docs/security/role-access-matrix.md'), '# Synthetic matrix\n');
      fs.writeFileSync(path.join(fixture, 'DELIVERY.md'), '# Synthetic delivery guide\n');
      git('add', '--', '.github/workflows/synthetic.yml', 'tests/unit/ops/public-ci-workflow.test.js',
        'scripts/ci-hosted/selfcheck.cjs', 'docs/security/role-access-matrix.md', 'DELIVERY.md');
      git('commit', '--quiet', '-m', 'allowlisted ci/config change');
      fs.writeFileSync(output, '');
      const configOnly = run();
      expect({ status: configOnly.status, stderr: configOnly.stderr }).toEqual({ status: 0, stderr: '' });
      expect(configOnly.stdout).toContain(
        '::notice::Protected base has no gate-unit-tests.cjs. Running bounded CI-contract unit tests for a workflow/config-only change.',
      );
      const configOutputs = parseOutputs();
      expect(configOutputs).toMatchObject({ config_only: 'true', unit_full: 'false' });
      const fallbackTests = configOutputs.unit_tests.split(',').filter(Boolean);
      expect(fallbackTests.length).toBeGreaterThan(0);
      expect(fallbackTests).toEqual(expect.arrayContaining([
        'tests/unit/ops/public-ci-workflow.test.js',
        'tests/unit/ops/hosted-workflow-budget.test.js',
        'tests/unit/ops/role-access-matrix.test.js',
        'tests/unit/ops/workflow-timeout-limits.test.js',
      ]));
      for (const testFile of fallbackTests) {
        expect(fs.existsSync(path.resolve(__dirname, '../../..', testFile))).toBe(true);
      }

      for (const [label, filePath, content] of [
        ['unknown ci-hosted helper', 'scripts/ci-hosted/unknown-helper.cjs', "'use strict';\n"],
        ['unknown github path', '.github/unknown-helper.cjs', "'use strict';\n"],
        ['deploy script', 'scripts/deploy/synthetic.cjs', "'use strict';\n"],
        ['ci config', 'config/ci/synthetic.json', '{}\n'],
        ['unlisted ops test', 'tests/unit/ops/synthetic-workflow.test.js', "test('unlisted', () => {});\n"],
        ['product source', 'apps/console/src/synthetic.js', 'export {}\n'],
      ]) {
        const target = path.join(fixture, filePath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
        git('add', '--', filePath);
        git('commit', '--quiet', '-m', label);
        fs.writeFileSync(output, '');
        const res = run();
        expect({ label, status: res.status, stderr: res.stderr }).toEqual({ label, status: 0, stderr: '' });
        expect({ label, ...parseOutputs() }).toMatchObject({ label, config_only: 'false', unit_full: 'true' });
      }
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('validates protected install policy and dependency severity before PR workspace execution', () => {
    const steps = readWorkflow('ci-gate.yml').jobs['ci-gate-checks'].steps;
    const guard = steps.find(step => step.name === 'Require append-only migrations with protected-base guard');
    const review = steps.find(step => step.name === 'Review dependency changes');
    const workspace = steps.find(step => step.uses === './.github/actions/ci-workspace-dependencies');
    expect(guard.run).toContain('install-policy.cjs');
    expect(review).toEqual({
      name: 'Review dependency changes',
      'timeout-minutes': 1,
      uses: 'actions/dependency-review-action@bbc44d14a204704ccc493733616cd1e93a0321ec',
      with: {
        'fail-on-severity': 'high',
        'base-ref': '${{ github.event.pull_request.base.sha }}',
        'head-ref': '${{ github.event.pull_request.head.sha }}',
      },
    });
    expect(steps.indexOf(guard)).toBeLessThan(steps.indexOf(review));
    expect(steps.indexOf(review)).toBeLessThan(steps.indexOf(workspace));
  });

  test('runs either the selected or the full pure unit suite in the PR gate, or reports the skip', () => {
    const { steps } = readWorkflow('ci-gate.yml').jobs['ci-gate-checks'];
    const named = name => steps.find(step => step.name === name);
    const selected = named('Run selected pure in-memory unit tests');
    const full = named('Run full pure in-memory unit suite');
    const skipped = named('Summarize skipped unit tests');
    const changesRun = steps.find(step => step.id === 'changes').run;
    expect(changesRun).toContain('gate=$(node "$gate_file" "$base" <<< "$selected")');
    expect(changesRun).toContain('config_only=true');
    expect(changesRun).toContain('DELIVERY.md|docs/security/role-access-matrix.md');
    expect(changesRun).not.toContain('scripts/ci-hosted/*');
    expect(changesRun).not.toContain('scripts/deploy/*');
    expect(changesRun).not.toContain('config/ci/*');
    expect(changesRun).toContain('Protected base has no gate-unit-tests.cjs. Running bounded CI-contract unit tests');
    expect(changesRun).toContain("gate=$(printf 'unit_full=false\\nunit_tests=%s' \"$fallback_tests\")");
    expect(selected.run).toContain('--maxWorkers=2 --testPathIgnorePatterns=tests/unit/e2e/ --runTestsByPath');
    expect(full.run).toBe('npm run test:unit -- --maxWorkers=2 --testPathIgnorePatterns=tests/unit/e2e/');
    const runs = (step, outputs) => runInNewContext(step.if, { steps: { changes: { outputs } } });
    for (const unit of ['true', 'false']) {
      for (const unit_full of ['true', 'false']) {
        for (const unit_tests of ['', 'tests/unit/a.test.js']) {
          const outputs = { unit, unit_full, unit_tests };
          const expected = unit_full === 'true' ? full : unit_tests ? selected : skipped;
          expect([selected, full, skipped].filter(step => runs(step, outputs))).toEqual([expected]);
        }
      }
    }
  });

  test('escalates database-path PRs to hosted pgTAP while leaving other PRs on ci-gate', () => {
    const gate = readWorkflow('ci-gate.yml');
    const escalation = gate.jobs['database-pgtap'];
    expect(gate.jobs['ci-gate-checks'].outputs.database).toBe("${{ steps.changes.outputs.database }}");
    expect(escalation).toMatchObject({
      needs: 'ci-gate-checks',
      if: "${{ !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) && needs.ci-gate-checks.outputs.database == 'true' }}",
      uses: './.github/workflows/public-ci.yml',
      with: { suites: 'pgtap' },
    });
    expect(gate.jobs['ci-gate'].needs).toEqual(['ci-gate-checks', 'database-pgtap']);
    expect(workflow.env.DATABASE_REPLAY_REQUESTED).toBe(replayEvent);
    expect(workflow.jobs['ci-gate'].steps[0].env.PGTAP_ONLY)
      .toBe("${{ inputs.suites == 'pgtap' }}");
    const changesRun = gate.jobs['ci-gate-checks'].steps.find(step => step.id === 'changes').run;
    for (const path of ['supabase/migrations/', 'supabase/functions/', 'supabase/tests/pgtap/', 'supabase/config.toml', 'supabase/seed.sql']) {
      expect(changesRun).toContain(path);
    }
  });

  test('selects the tests that read a workflow, config or document change without the full suite', () => {
    const root = path.resolve(workflowDir, '../..');
    const pick = (files, tiaMode = 'full', affected = '') => selectGateUnitTests(
      files, { unit: 'true', tia_mode: tiaMode, affected_unit_tests: affected }, { root });
    const own = 'tests/unit/ops/public-ci-workflow.test.js';

    const gate = pick(['.github/workflows/ci-gate.yml', 'scripts/ci-hosted/selfcheck.cjs', own]);
    expect(gate.full).toBe(false);
    // workflow-timeout-limits lists the workflow directory and never names ci-gate.yml.
    expect(gate.tests).toEqual(expect.arrayContaining([own, 'tests/unit/ops/workflow-timeout-limits.test.js']));
    expect(pick(['config/edge/functions.json']).tests).toContain('tests/unit/edge/functions-registry.test.js');
    for (const file of ['.github/unknown-helper.cjs', 'scripts/ci-hosted/unknown-helper.cjs', 'config/unknown-settings.json']) {
      expect(pick([file]).full).toBe(true);
    }
    expect(pick(['.github/workflows/ci-gate.yml', '.github/unknown-helper.cjs']).full).toBe(true);
    // The selector calls a document change "nothing affected", but some tests read documents.
    expect(pick(['DELIVERY.md'], 'tia').tests.length).toBeGreaterThan(0);
    // Only the tests/unit/e2e folder is left out, not pure tests whose names start with e2e.
    expect(pick([], 'tia', 'tests/unit/e2e-env.test.ts,tests/unit/e2e/navigation.test.ts').tests)
      .toEqual(['tests/unit/e2e-env.test.ts']);

    for (const file of ['apps/console/src/a.ts', 'package-lock.json', 'package.json', '.nvmrc', 'tsconfig.base.json',
      'config/tooling/jest.config.unit.js']) {
      expect([file, pick(['.github/workflows/ci-gate.yml', file]).full]).toEqual([file, true]);
    }
    expect(pick([]).full).toBe(true);
    // Fail closed when a source change selects no pure unit test, or only tests from the e2e folder.
    for (const affected of ['', 'tests/unit/e2e/navigation.test.ts']) {
      expect(pick(['apps/console-v2/src/a.tsx'], 'tia', affected)).toEqual({ full: true, tests: [], unmatched: [] });
    }
    expect(pick(['apps/console-v2/src/a.tsx'], 'full', '')).toEqual({ full: true, tests: [], unmatched: [] });
    expect(selectGateUnitTests(['apps/console-v2/src/a.tsx'], { unit: 'false', tia_mode: 'full', affected_unit_tests: '' }))
      .toEqual({ full: true, tests: [], unmatched: [] });
    expect(pick(['apps/console-v2/src/a.tsx'], 'tia', 'tests/unit/e2e-env.test.ts').full).toBe(true);
    expect(pick(['tests/ui/a.test.tsx'], 'tia').full).toBe(false);
    expect(selectGateUnitTests(['tests/ui/a.test.tsx'], { unit: 'false', tia_mode: 'full' }).full).toBe(false);
    expect(selectGateUnitTests(['DELIVERY.md'], { unit: 'false', tia_mode: 'full' }).tests.length).toBeGreaterThan(0);
    expect(selectGateUnitTests(['apps/console-v2/src/a.tsx'], {
      unit: 'false', tia_mode: 'full', affected_unit_tests: '',
    })).toEqual({ full: true, tests: [], unmatched: [] });
    expect(selectGateUnitTests(['apps/console-v2/src/a.tsx'], {
      unit: 'true', tia_mode: 'full', affected_unit_tests: 'tests/unit/ops/public-ci-workflow.test.js',
    })).toEqual({ full: true, tests: [], unmatched: [] });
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
    expect(rehearsal.on.pull_request).toBeUndefined();
    expect(rehearsal.on.workflow_dispatch).toBeNull();
    expect(steps.find(step => step.uses?.startsWith('actions/checkout@')).with.ref).toBeUndefined();
    expect(steps.find(step => step.id === 'rehearse')).toMatchObject({
      env: { REHEARSAL_MAIN_SHA: "${{ github.event_name == 'pull_request' && github.sha || '' }}" },
      run: 'node scripts/ci-hosted/renderer-upgrade-rehearsal.cjs',
    });
  });

  test('runs six independent from-zero shards by default and reuses the build only on opt-in dispatch', () => {
    const coldBuild = workflow.jobs['database-build'];
    const build = workflow.jobs['database-replay-build'];
    const shards = workflow.jobs['database-pgtap'];
    expect(workflow.on.workflow_dispatch.inputs.reuse_database_replay).toMatchObject({ type: 'boolean', default: false });
    expect(workflow.on.workflow_call.inputs.reuse_database_replay).toMatchObject({ type: 'boolean', default: false });
    expect(workflow.env.DATABASE_REPLAY_REQUESTED).toBe(replayEvent);
    expect(coldBuild.if).toBe(coldBuildEvent);
    expect(build.if).toContain("!cancelled()");
    expect(build.if).toContain("needs.policy-base.result == 'success'");
    expect(build.if).toContain("needs.policy-base.result == 'skipped'");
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
    expect(shards.strategy['max-parallel']).toBe("${{ github.event_name == 'pull_request' && 4 || 6 }}");
    expect(shards.env.PGTAP_SHARD).toBe('${{ matrix.shard }}/${{ strategy.job-total }}');
    expect(shards.needs).toEqual(['database-replay-build', 'policy-base']);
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
      'include-hidden-files': false,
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
    expect(signedInCall.if).toBe(browserEvent);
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
    expect(install.if).toBe("inputs.deploy-tools != 'only' && inputs.keys-only != 'true' && inputs.restore-only != 'true'");
    expect(save.if).toContain("inputs.restore-only != 'true'");
  });
});
