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

const {
  body, browserEvent, checkout, coldBuildEvent, databaseCheckoutCondition, downloadArtifact, fullEvent, fullJobs,
  eventLanes, fullRunning, mainWorkflow, readWorkflow, readWorkflows, readyTypes,
  replayBuildEvent, replayEvent, sameRepository, sameRun, shardEvent, shellLines, successfulJobGraph, workflow, workflowDir, workflowSource,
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
  test('runs full suites with read-only permissions and never on a pull request', () => {
    expect(Object.keys(mainWorkflow.on)).toEqual(['push', 'schedule', 'workflow_dispatch']);
    expect(mainWorkflow.permissions).toEqual({ contents: 'read' });
    expect(body).not.toMatch(/merge_group/);
    const gate = workflow.jobs['ci-gate'];
    expect(gate.if).toContain('always()');
    // The required pull request check must come only from ci-gate.yml.
    expect(gate.name).toBe("${{ inputs.suites == 'pgtap' && 'pgTAP dispatch gate' || 'hosted-ci-gate' }}");
  });

  test('PRs and forks can restore caches but only successful main work can save or regenerate baselines', () => {
    const canRun = (condition, event_name, fork, ref, outcome = 'success') => runInNewContext(
      condition.replace(/^\$\{\{|\}\}$/g, '').replace(/\.([a-z-]+-[a-z-]+)/g, "['$1']"),
      {
        github: { ref, event_name, event: { repository: { fork } } },
        cancelled: () => false, matrix: { shard: 1 }, inputs: { regenerate_visual_baselines: true },
        needs: { admit: { outputs: { lane: event_name === 'workflow_dispatch' ? 'hosted-ci' : eventLanes[event_name] } } },
        env: { KEEP_SDK_ARCHIVES: String(ref === 'refs/heads/main' && ['schedule', 'workflow_dispatch'].includes(event_name)) },
        steps: {
          helper_checks: { outcome }, jest_gate: { outcome },
          build_apks: { outcome },
          ...Object.fromEntries(['helper_task_cache', 'jest_cache', 'fixture_apks', 'sdk_emulator', 'sdk_system_image', 'sdk_platform',
            'sdk_build_tools', 'sdk_ndk', 'sdk_cmake'].map(key =>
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
        // SDK archives are checksum-verified downloads, so they need only the main guard.
        if (!condition.includes('KEEP_SDK_ARCHIVES')) {
          expect(canRun(condition, 'workflow_dispatch', false, 'refs/heads/main', 'failure')).toBe(false);
          expect(canRun(condition, 'workflow_dispatch', true, 'refs/heads/main')).toBe(false);
        }
        expect(canRun(condition, 'workflow_dispatch', false, 'refs/heads/topic')).toBe(false);
        // Main never runs on a pull request, so its ref guard is what keeps a branch from saving.
        if (!condition.includes('KEEP_SDK_ARCHIVES')) {
          for (const fork of [true, false]) expect(canRun(condition, 'pull_request', fork, 'refs/pull/1/merge')).toBe(false);
        }
      }
    }
    const visual = workflow.jobs['visual-baselines'].if;
    expect(canRun(visual, 'pull_request', false, 'refs/heads/main')).toBe(false);
    expect(canRun(visual, 'workflow_dispatch', true, 'refs/heads/main')).toBe(false);
    expect(canRun(visual, 'workflow_dispatch', false, 'refs/heads/topic')).toBe(false);
    expect(canRun(visual, 'workflow_dispatch', false, 'refs/heads/main')).toBe(true);
  });

  test('coalesces waiting main pushes and isolates every other run', () => {
    expect(mainWorkflow.concurrency['cancel-in-progress']).toBe(false);
    const group = (event_name, ref, run_id, operation) => runInNewContext(
      mainWorkflow.concurrency.group.replace(/^\$\{\{|\}\}$/g, ''), {
        github: { event_name, ref, run_id }, inputs: { operation },
        contains: (text, part) => text.includes(part), format: (text, value) => text.replace('{0}', value),
      }, { timeout: 1000 });
    const main = 'refs/heads/main';
    expect(group('push', main, 11)).toBe('main-train');
    expect(group('workflow_dispatch', main, 12, 'deploy')).toBe('main-train');
    for (const run of [['push', 'refs/tags/v1.2.3', 15], ['schedule', main, 15], ['workflow_dispatch', main, 15, 'hosted-ci'],
      ['workflow_dispatch', 'refs/heads/topic', 15, 'extended-tests']]) expect(group(...run)).toBe('main-15');
  });

  test('reports the PR target or the unqualified full-suite ref', () => {
    const expression = workflow.jobs.unit.env.CI_BASE_BRANCH.slice(3, -2);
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

  test('a shared Edge Runtime release change selects the hosted checks', () => {
    const release = 'config/ci/hosted-integration-images.json';
    const steps = workflow.jobs.unit.steps;
    expect(select([release])).toEqual({ typecheck: true, unit: true, ui: true });
    expect(selectConsoleV2Vitest([release])).toBe(true);
    expect(steps.find(step => step.id === 'edge_prep_inputs').run).toContain(release);
    expect(steps.find(step => step.id === 'edge_runtime').if).toContain("steps.edge_prep.outcome == 'success'");
    expect(steps.find(step => step.id === 'edge_preview').if).toContain("steps.edge_runtime.outcome == 'success'");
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
    expect(jobs.ui['timeout-minutes']).toBe(25);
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
    expect(jobs.unit.env.JEST_RETRY_TIMES).toBe('0');
    const landing = fs.readFileSync(path.resolve(__dirname, '../../../scripts/ci-hosted/playwright.landing.config.cjs'), 'utf8');
    expect(landing).toMatch(/^  retries: 0,$/m);
  });

  test('caps only the Unit and Ui Jest matrices, at their full width', () => {
    expect(readWorkflow('ci-gate.yml').jobs['ci-gate'].strategy).toBeUndefined();
    for (const [id, { strategy }] of Object.entries(workflow.jobs)) {
      if (!strategy?.matrix) continue;
      expect(strategy['max-parallel']).toBe(['unit', 'ui'].includes(id) ? matrixAxisWidth(strategy.matrix, id, 'schedule') : undefined);
    }
  });

  test('keeps the PR gate to one job and bounds every full graph at 22 concurrent jobs', () => {
    expect(countHostedJobs(readWorkflow('ci-gate.yml').jobs, 'pull_request')).toBe(1);
    // Evaluate every dispatch graph, then count it without conditions.
    for (const suites of mainWorkflow.on.workflow_dispatch.inputs.suites.options) {
      for (const reuse_database_replay of [false, true]) {
        for (const regenerate_visual_baselines of [false, true]) {
          const { jobs } = successfulJobGraph('workflow_dispatch', { suites, reuse_database_replay, regenerate_visual_baselines });
          const selected = Object.fromEntries(jobs.map(id => [id, { ...workflow.jobs[id], if: undefined,
            needs: [].concat(workflow.jobs[id].needs ?? []).filter(need => jobs.includes(need)) }]));
          expect(selected['policy-base']).toBeDefined();
          expect(countHostedJobs(selected, 'workflow_dispatch')).toBe(suites === 'pgtap' ? 9 : 23);
          expect(peakHostedJobs(selected, 'workflow_dispatch')).toBeLessThanOrEqual(22);
        }
      }
    }
    for (const event of workflowEvents(mainWorkflow.on)) expect(peakHostedJobs(mainWorkflow.jobs, event)).toBeLessThanOrEqual(22);
    // The policy pin runs before its dependents, so it never adds a concurrent job (#2659).
    expect(workflow.jobs['policy-base'].needs).toEqual(['admit']);
    for (const name of ['build-console', 'build-portal-landing', 'e2e', 'fixture-detox', 'append-only', 'unit', 'ui']) {
      expect(workflow.jobs[name].if).toBe(fullRunning);
    }
    expect(workflow.jobs['signed-in-browser'].if).toBe(browserEvent);
    expect(workflow.jobs.ui.env.FULL_CI).toBe(fullEvent);
    expect(workflow.jobs.ui.steps.find(step => step.id === 'chromium').if)
      .toBe("${{ !cancelled() && steps.self_gate.outputs.ui != 'false' && steps.install.outcome == 'success' && env.FULL_CI == 'true' }}");
  });

  test('binds database evidence to the actual pull request rerun attempt', () => {
    const evidence = workflow.jobs['ci-gate'].steps.find(step => step.id === 'evidence');
    expect(evidence.run).toContain("process.env.DATABASE_REQUESTED !== 'true' ? '1' : attempt");
    expect(evidence.run).toContain('Database evidence is produced on every affected PR rerun');
  });

  test('selects only database replay, pgTAP and the diagnostic gate on a pgTAP dispatch', () => {
    expect(workflow.on.workflow_dispatch.inputs.suites).toMatchObject({
      type: 'choice', options: ['all', 'pgtap'], default: 'all',
    });
    expect(workflow.jobs['ci-gate'].steps[0].env.PGTAP_ONLY)
      .toBe("${{ github.event_name == 'workflow_dispatch' && inputs.suites == 'pgtap' }}");
    const full = ['policy-base', 'database-build', 'database-pgtap', 'append-only', 'unit', 'ui', 'build-console',
      'build-portal-landing', 'e2e', 'signed-in-browser', 'detox', 'fixture-detox', 'console-v2-visual', 'ci-gate'];
    // The pgTAP producers record the run's policy pin (#2659).
    const diagnostic = ['policy-base', 'database-replay-build', 'database-pgtap', 'ci-gate'];
    const branchDispatch = 'workflow_dispatch';
    const cases = [
      [branchDispatch, {}, full, 'hosted-ci-gate'],
      [branchDispatch, { suites: 'all' }, full, 'hosted-ci-gate'],
      [branchDispatch, { suites: 'all', reuse_database_replay: true, regenerate_visual_baselines: true },
        [full[0], ...full.slice(2, -2), 'database-replay-build', 'visual-baselines', 'ci-gate'], 'hosted-ci-gate'],
      [branchDispatch, { suites: 'pgtap' }, diagnostic, 'pgTAP dispatch gate'],
      [branchDispatch, { suites: 'pgtap', regenerate_visual_baselines: true }, diagnostic, 'pgTAP dispatch gate'],
      ['push', {}, full, 'hosted-ci-gate'],
      ['schedule', {}, full, 'hosted-ci-gate'],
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

  test('checks migrations on every pull request and full-suite run', () => {
    const { jobs } = workflow;
    const prGuard = readWorkflow('ci-gate.yml').jobs['ci-gate'].steps.find(step => step.name === 'Require append-only migrations');
    expect(prGuard.run).toContain('node "${{ steps.migration-guard.outputs.dir }}/base-guard.cjs" migrations.cjs "${{ steps.plan.outputs.base }}"');
    expect(prGuard.run).toContain('node scripts/ci-hosted/migrations.cjs "${{ steps.plan.outputs.base }}"');
    const appendOnly = jobs['append-only'];
    const guard = appendOnly.steps.find(step => step.name === 'Migrations are append-only');
    expect(appendOnly.needs).toEqual(['admit', 'policy-base']);
    expect(appendOnly.steps[0].with).toEqual({ 'persist-credentials': false, 'fetch-depth': 2 });
    expect(guard.if).toBeUndefined();
    expect(guard.run).toContain("base=$(git rev-parse --verify 'HEAD^1^{commit}')");
    expect(guard.run).toContain('node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" migrations.cjs "$base"');
    expect(guard.run).toContain('node scripts/ci-hosted/migrations.cjs "$base"');
    expect(jobs['ci-gate'].needs).toContain('append-only');
    const base = 'a'.repeat(40);
    for (const event of ['push', 'schedule', 'workflow_dispatch']) {
      const command = 'scripts/ci-hosted/migrations.cjs';
      const result = spawnSync('bash', ['-eo', 'pipefail', '-c', [
        'git() { if [[ "$1" == rev-parse ]]; then echo "$BASE"; else return 0; fi; }',
        'node() { echo "$*"; return 7; }',
        guard.run,
      ].join('\n')], { encoding: 'utf8', env: { ...process.env, BASE: base, RUNNER_TEMP: '/fixture', GITHUB_EVENT_NAME: event } });
      expect(result.stdout.trim()).toBe(`${command} ${base}`);
      expect(result.status).toBe(7);
    }

    function selected(job, event, { action, draft = false, replay = false, replayResult = 'skipped', cancelled = false, database = false } = {}) {
      const expression = job.if.trim().slice(3, -2).replace(/needs\.([\w-]+)/g, "needs['$1']");
      return runInNewContext(expression, {
        github: { event_name: event, event: { action, pull_request: { draft } } },
        inputs: { reuse_database_replay: replay },
        needs: {
          admit: { outputs: { lane: eventLanes[event] } }, 'android-sign': { result: 'skipped' },
          'database-replay-build': { result: replayResult },
        },
        cancelled: () => cancelled,
      }, { timeout: 1000 });
    }

    for (const name of [...fullJobs, 'append-only', 'unit', 'ui']) {
      const job = jobs[name];
      for (const event of ['push', 'schedule', 'workflow_dispatch']) {
        expect(selected(job, event)).toBe(true);
        expect(selected(job, event, { cancelled: true })).toBe(false);
      }
    }
    expect(selected(jobs['database-build'], 'workflow_dispatch', { replay: true })).toBe(false);
    expect(selected(jobs['database-pgtap'], 'workflow_dispatch', { replayResult: 'failure' })).toBe(false);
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

  test('uses ci-gate for the pull request and merge queue triggers', () => {
    const draftGuards = { 'ci-gate.yml': ['ci-gate'] };
    const pullRequestWorkflows = fs.readdirSync(workflowDir)
      .filter(file => /\.ya?ml$/.test(file) && workflowEvents(readWorkflow(file).on).includes('pull_request'));
    expect(pullRequestWorkflows.sort()).toEqual(Object.keys(draftGuards).sort());
    for (const [file, guards] of Object.entries(draftGuards)) {
      const definition = readWorkflow(file);
      expect(workflowEvents(definition.on)).toEqual(['pull_request', 'merge_group']);
      expect(definition.on.pull_request.types).toEqual(readyTypes);
      expect(definition.on.merge_group.types).toEqual(['checks_requested']);
      for (const id of guards) expect(definition.jobs[id]).toBeDefined();
    }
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

  function defaultCheckoutSource(step) {
    const source = checkoutSource(step);
    if (source.ref === '${{ inputs.expected_sha || github.sha }}') source.ref = undefined;
    return source;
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
    const files = new Set(prFiles);
    const localActions = new Set();
    const prActions = new Set();
    const externalActions = [
      'actions/cache/restore', 'actions/cache/save', 'actions/checkout', 'actions/dependency-review-action',
      'actions/download-artifact', 'actions/setup-java', 'actions/setup-node', 'actions/upload-artifact',
    ];
    const checkoutExceptions = {};
    const baseReads = {
      'ci-gate.yml/ci-gate/plan': ['git show "$base:scripts/ci-hosted/$file" > "$selector_dir/$file"'],
      'ci-gate.yml/ci-gate/migration-guard': ['git show "$base:$path" > "$guard_dir/$file"'],
      'ci-gate.yml/ci-gate/Require append-only migrations': [
        'node "${{ steps.migration-guard.outputs.dir }}/base-guard.cjs" migrations.cjs "${{ steps.plan.outputs.base }}" || result=$?',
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
              expect({ location, source: defaultCheckoutSource(step), onlyNamedCheckouts })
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
    expect(beforeCheckout).toEqual([]);
    expect(nondefaultDirectories).toEqual([]);
  });

  test('checks out the merge revision in the dedicated PR gate', () => {
    const gate = readWorkflow('ci-gate.yml');
    expect(gate.on.pull_request.types).toEqual(readyTypes);
    expect(gate.permissions).toEqual({ contents: 'read' });
    const checkoutStep = gate.jobs['ci-gate'].steps.find(step => step.uses?.startsWith('actions/checkout@'));
    expect(checkoutStep.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
    expect(checkoutStep.with).toEqual({ 'fetch-depth': 2, 'persist-credentials': false });
    expect(gate.jobs['ci-gate'].name).toBe('ci-gate');
  });

  test('runs independent frontend typechecks concurrently', () => {
    const steps = readWorkflow('ci-gate.yml').jobs['ci-gate'].steps;
    expect(steps.filter(step => step.name === 'Typecheck frontend applications')).toHaveLength(1);
    expect(steps.some(step => step.name === 'Run source and frontend lint')).toBe(true);
    const parallel = steps.find(step => step.name === 'Typecheck frontend applications');
    expect(parallel.shell).toBe('bash');
    expect(parallel.run).toContain('npm --prefix apps/console run typecheck >"$log_dir/console.log" 2>&1 & console_pid=$!');
    expect(parallel.run).toContain('npm --prefix apps/portal run typecheck >"$log_dir/portal.log" 2>&1 & portal_pid=$!');
    expect(parallel.run).toContain('for name_pid in "console:$console_pid" "portal:$portal_pid"; do');
    expect(parallel.run).toContain('if ! wait "$pid"; then');
    expect(parallel.run).toContain('exit "$status"');
  });

  function runPlan(files, { baseHasPlan = true } = {}) {
    const step = readWorkflow('ci-gate.yml').jobs['ci-gate'].steps.find(({ id }) => id === 'plan');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-plan-'));
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
    const write = (file, content) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    };
    try {
      git('init', '--quiet', '--initial-branch=main', '--template=');
      const selectors = ['changes', 'workspace-tia', 'gate-units'].map(name => `scripts/ci-hosted/${name}.cjs`);
      for (const file of selectors) {
        if (baseHasPlan || !file.includes('gate-units')) write(file, fs.readFileSync(path.resolve(__dirname, '../../..', file)));
      }
      write('package.json', '{"name":"fixture","workspaces":[]}');
      write('scripts/deploy/tool.cjs', 'module.exports = 1;\n');
      write('scripts/deploy/lonely.cjs', 'module.exports = 1;\n');
      write('tests/unit/tool.test.js', "require('../../scripts/deploy/tool.cjs');\n");
      write('tests/unit/other.test.js', '\n');
      git('add', '-A'); git('commit', '--quiet', '-m', 'base');
      git('switch', '--quiet', '-c', 'topic');
      for (const [file, content] of Object.entries(files)) write(file, content);
      if (!baseHasPlan) write(selectors[2], fs.readFileSync(path.resolve(__dirname, '../../..', selectors[2])));
      git('add', '-A'); git('commit', '--quiet', '-m', 'change');
      git('switch', '--quiet', 'main'); git('merge', '--quiet', '--no-ff', 'topic', '-m', 'merge');
      const temp = path.join(root, '.git', 'runner'); fs.mkdirSync(temp);
      const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
        cwd: root, encoding: 'utf8',
        env: { ...process.env, RUNNER_TEMP: temp, GITHUB_OUTPUT: path.join(temp, 'output'), GITHUB_STEP_SUMMARY: path.join(temp, 'summary') },
      });
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
      const read = name => fs.readFileSync(path.join(temp, name), 'utf8');
      const outputs = Object.fromEntries(read('output').trim().split('\n').map(line => line.split('=')));
      expect(outputs.base).toBe(git('rev-parse', 'HEAD^1'));
      return { mode: outputs.mode, contracts: outputs.contracts, tests: read('unit-tests.txt').split('\n').filter(Boolean), summary: read('summary') };
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  test('a workflow or CI configuration change skips the unit suite and says why', () => {
    const plan = runPlan({ '.github/workflows/main.yml': 'on: push\n', 'config/ci/example.json': '{}',
      'scripts/ci-hosted/selfcheck.cjs': 'module.exports = 1;\n',
      'DELIVERY.md': 'text\n' });
    expect(plan).toEqual({ mode: 'skip', contracts: 'true', tests: [],
      summary: '## Unit tests\n\nSkipped: Only workflow, CI configuration or documentation files changed.\n' });
  });

  test('a changed CI contract test is selected even when its sibling workflow files are CI-only', () => {
    const plan = runPlan({ '.github/workflows/main.yml': 'on: push\n', 'tests/unit/ops/workflow.test.js': 'test();\n' });
    expect(plan).toEqual({ mode: 'selected', contracts: 'true', tests: ['tests/unit/ops/workflow.test.js'],
      summary: '## Unit tests\n\nSelected: 1 changed CI contract test file(s).\n' });
  });

  test('a source change runs its affected tests even beside workflow changes', () => {
    const source = { 'scripts/deploy/tool.cjs': 'module.exports = 2;\n' };
    for (const files of [source, { ...source, '.github/workflows/main.yml': 'on: push\n' }]) {
      expect(runPlan(files)).toMatchObject({ mode: 'selected', tests: ['tests/unit/tool.test.js'],
        contracts: String('.github/workflows/main.yml' in files), summary: '## Unit tests\n\nSelected: 1 affected test files.\n' });
    }
  });

  test.each([
    ['source that no test imports', { 'scripts/deploy/lonely.cjs': 'module.exports = 2;\n' }],
    ['a lockfile', { 'package-lock.json': '{}' }],
    ['runtime configuration', { 'config/edge/functions.json': '{}' }],
  ])('%s runs the full unit suite', (_label, files) => {
    const plan = runPlan(files);
    expect(plan.mode).toBe('full');
    expect(plan.summary).toContain(`Full suite: The import graph cannot bound the effect of: ${Object.keys(files)[0]}.`);
  });

  test('a base without the plan uses the proposed plan with the base selector', () => {
    expect(runPlan({ 'README.md': 'text\n' }, { baseHasPlan: false })).toMatchObject({ mode: 'skip', contracts: 'true' });
  });

  test.each([
    ['full', '', 0, '--maxWorkers=2 --testPathIgnorePatterns=tests/unit/e2e|tests/unit/ops/.*\\.postgres\\.test\\.js'],
    ['selected', 'package.json\n', 0, '--maxWorkers=2 --runTestsByPath package.json'],
    ['selected', '', 1, 'The plan selected no unit tests.'],
    ['selected', 'tests/unit/missing.test.js\n', 1, 'Selected unit test is missing: tests/unit/missing.test.js'],
    ['', '', 1, 'Unknown unit test plan'],
  ])('the unit step runs plan %j with list %j and exits %i', (mode, list, status, output) => {
    const { steps } = readWorkflow('ci-gate.yml').jobs['ci-gate'];
    const step = steps.find(({ name }) => name === 'Run pure in-memory unit tests');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-units-'));
    try {
      fs.writeFileSync(path.join(temp, 'unit-tests.txt'), list);
      const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', 'npm() { printf "%s\\n" "$*"; }\n' + step.run], {
        cwd: path.resolve(__dirname, '../../..'), encoding: 'utf8', env: { ...process.env, UNIT_MODE: mode, RUNNER_TEMP: temp },
      });
      expect(result.stdout).toContain(output);
      expect(result.status).toBe(status);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  test('binds Auth stack proof scripts to the workflow commit', () => {
    const { steps } = readWorkflow('scheduled-security-health.yml').jobs['console-v2-auth-stack'];
    expect(steps.find(step => step.with?.path === 'workflow').with.ref).toBeUndefined();
    expect(steps.find(step => step.id === 'pin').run)
      .toContain('[[ "$(git -C workflow rev-parse HEAD)" == "$GITHUB_WORKFLOW_SHA" ]]');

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

  test('rehearses the dispatched migrations and bundles', () => {
    const rehearsal = readWorkflow('scheduled-security-health.yml');
    const { steps } = rehearsal.jobs['renderer-rehearsal'];
    expect(rehearsal.on.pull_request).toBeUndefined();
    expect(steps.find(step => step.uses?.startsWith('actions/checkout@')).with.ref).toBeUndefined();
    expect(steps.find(step => step.id === 'rehearse')).toMatchObject({
      env: { REHEARSAL_MAIN_SHA: '' },
      run: 'node scripts/ci-hosted/renderer-upgrade-rehearsal.cjs',
    });
  });

  test('runs six independent from-zero shards by default and reuses the build only on opt-in dispatch', () => {
    const coldBuild = workflow.jobs['database-build'];
    const build = workflow.jobs['database-replay-build'];
    const shards = workflow.jobs['database-pgtap'];
    expect(workflow.on.workflow_dispatch.inputs.reuse_database_replay).toMatchObject({ type: 'boolean', default: false });
    for (const job of [coldBuild, build, shards]) expect(job.env.DATABASE_REPLAY_REQUESTED).toBe(replayEvent);
    expect(coldBuild.if).toBe(coldBuildEvent);
    expect(build.if).toBe(replayBuildEvent);
    expect(build.steps).toEqual(coldBuild.steps);
    expect(build.steps[0]).toEqual({
      name: 'Record database job start',
      run: 'echo "JOB_STARTED_AT=$(date +%s)" >> "$GITHUB_ENV"',
    });
    expect(build.steps[1].uses).toMatch(checkout);
    expect(checkoutSource(build.steps[1])).toEqual({
      ref: '${{ inputs.expected_sha || github.sha }}', repository: undefined, path: undefined, if: undefined,
    });
    expect(shards.if.trim()).toBe(shardEvent);
    expect(PGTAP_SHARD_COUNT).toBe(6);
    expect(shards.strategy.matrix.shard).toEqual(Array.from({ length: PGTAP_SHARD_COUNT }, (_, index) => index + 1));
    expect(shards.strategy['fail-fast']).toBe(false);
    expect(shards.env.PGTAP_SHARD).toBe('${{ matrix.shard }}/${{ strategy.job-total }}');
    expect(shards.needs).toEqual(['admit', 'database-replay-build', 'policy-base']);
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

    const signedIn = workflow.jobs['signed-in-browser'];
    expect(signedIn.needs).toEqual(['admit', 'database-replay-build']);
    expect(signedIn.if).toBe(browserEvent);
    const signedInSteps = signedIn.steps;
    const signedInGuard = signedInSteps.find(step => step.name === 'Require the database replay artifact ID');
    const signedInDownload = signedInSteps.find(step => downloadArtifact.test(step.uses ?? ''));
    const signedInBackend = signedInSteps.find(step => step.id === 'backend');
    expect(signedInGuard.if).toBe("github.event_name == 'workflow_dispatch' && inputs.reuse_database_replay");
    expect(signedInDownload.if).toBe("github.event_name == 'workflow_dispatch' && inputs.reuse_database_replay");
    expect(signedInDownload.with).toEqual({
      'artifact-ids': '${{ needs.database-replay-build.outputs.replay-artifact-id }}',
      path: '${{ runner.temp }}/database-replay',
      'digest-mismatch': 'error',
    });
    expect(signedInSteps.indexOf(signedInGuard)).toBe(signedInSteps.indexOf(signedInDownload) - 1);
    expect(signedInSteps.indexOf(signedInDownload)).toBeLessThan(signedInSteps.indexOf(signedInBackend));
    expect(signedInBackend.env).toMatchObject({
      DATABASE_REPLAY_REQUESTED: "${{ github.event_name == 'workflow_dispatch' && inputs.reuse_database_replay == true }}",
      DATABASE_REPLAY_SHA256: '${{ needs.database-replay-build.outputs.replay-sha256 }}',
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
    const { steps } = workflow.jobs['signed-in-browser'];
    const guard = steps.find(step => step.name === 'Require the database replay artifact ID');
    const download = steps.find(step => step.uses?.startsWith('actions/download-artifact@'));
    expect(steps.indexOf(guard)).toBe(steps.indexOf(download) - 1);
    expect(guard.if).toBe(download.if);
    expect(guard['continue-on-error']).toBeUndefined();
    expect(guard.env).toEqual({
      REPLAY_ARTIFACT_ID: download.with['artifact-ids'],
      DATABASE_REPLAY_SHA256: '${{ needs.database-replay-build.outputs.replay-sha256 }}',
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
