'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { appSpeedConfig } = require('./tasks.cjs');
const { browserSuites } = require('./browser-servers.cjs');
const { listPlaywrightReport, playwrightCases } = require('./playwright-terminal.cjs');
const { shardFiles } = require('./pgtap.cjs');
const { integrationInventory, integrationShardFiles, exceptionFile, hostedQaShard, hostedQaScripts } = require('./integration.cjs');
const { verifyShardPartition, prLayout, evidence, partitionPlan, takeProofOutput } = require('./shard-completeness.cjs');
const { checkAssignments, checkCommand } = require('./test-selection-guard.cjs');
const { discoverJest, collectedIds, weightedJestShard } = require('./jest.cjs');
const { checkDetoxAttempts, checkDeadlines, bounded, runnerDeadline } = require('./test-deadlines.cjs');
const { rollbackFiles } = require('./rollback.cjs');
const { assertRunContext, fileEvidence } = require('./ui-jest-coverage.cjs');
const { matrixAxisValues } = require('./hosted-workflow-budget.cjs');

const policyPath = 'config/ci/test-suite-quarantine.json';
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const tracked = () => execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  .split('\0').filter(Boolean);
const testFile = /(?:(?:^|\/)(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)__tests__\/(?!.*\.fixtures\.).*\.[cm]?[jt]sx?$|\.(?:test|spec|e2e)\.[cm]?[jt]sx?$|\.test\.sh$|(?:^|\/)test_[^/]+\.py$|_test\.(?:dart|go|py)$|(?:^|\/)(?:jest|vitest|playwright)[^/]*\.config(?:\.[^.\/]+)*\.[cm]?[jt]s$|(?:^|\/)\.detoxrc\.[cm]?js$|^supabase\/(?:rollback\/)?tests\/.*\.sql$|^tests\/load\/[^/]+\.[cm]?js$)/i;
const owners = new Set(['MasarX Delivery', 'MasarX QA', 'MasarX Design']);

function inventory(files) {
  assert.equal(new Set(files).size, files.length, 'Duplicate tracked entry');
  const discovered = files.filter(file => testFile.test(file));
  for (const manifest of files.filter(file => /(?:^|\/)package\.json$/.test(file))) {
    for (const name of Object.keys(readJson(manifest).scripts || {})) {
      if (/^test(?::|$)/.test(name) && !name.startsWith('test:bootstrap:')) discovered.push(manifest + '#' + name);
    }
  }
  return [...new Set(discovered)].sort();
}

function coverageErrors(discovered, covered, quarantine, today) {
  const discoveredSet = new Set(discovered);
  const unused = new Map();
  const errors = [];
  for (const row of quarantine) {
    const { owner, reason, expires, match } = row;
    if (!Array.isArray(match) || !match.length || match.some(glob => typeof glob !== 'string' || !glob.trim())
      || !owners.has(owner) || typeof reason !== 'string' || !reason.trim()
      || !/^\d{4}-\d{2}-\d{2}$/.test(expires) || !Number.isFinite(Date.parse(expires))
      || new Date(expires).toISOString().slice(0, 10) !== expires) {
      throw new Error('Invalid suite quarantine row: ' + JSON.stringify(row));
    }
    if (expires < today) errors.push('Expired quarantine (' + expires + '): ' + match.join(', '));
    for (const glob of match) {
      if (unused.has(glob)) throw new Error('Duplicate quarantine selector: ' + glob);
      unused.set(glob, true);
    }
  }
  for (const entry of covered) {
    if (!discoveredSet.has(entry)) errors.push('CI coverage entry has no tracked suite: ' + entry);
  }
  for (const entry of discovered) {
    if (covered.has(entry)) continue;
    const matches = [...unused.keys()].filter(glob => path.posix.matchesGlob(entry, glob));
    if (!matches.length) errors.push('No CI job or quarantine: ' + entry);
    if (matches.length > 1) errors.push('Overlapping quarantine selectors: ' + entry);
    for (const glob of matches) unused.set(glob, false);
  }
  for (const [glob, isUnused] of unused) {
    if (isUnused) errors.push('Quarantine selector no longer covers a suite: ' + glob);
  }
  return errors;
}

function checkUiShards(inventory, shards) {
  verifyShardPartition(inventory, shards, {
    label: 'Ui Jest',
    minShards: 2,
    format: file => path.relative(process.cwd(), file),
  });
  return shards;
}

function selfCheck() {
  assertMainWorkflowContract();
  checkUiShards(['a', 'b'], [['a'], ['b']]);
  assert.throws(() => checkUiShards(['a', 'b'], [['a'], ['a']]), /overlapping/);
  assert.throws(() => checkUiShards(['a', 'b', 'c'], [['a'], ['b']]), /missing/);
  assert.throws(() => checkUiShards(['a', 'b'], [['a'], []]), /Empty/);
  const row = { owner: 'MasarX QA', reason: 'Example', expires: '2000-01-02', match: ['tests/example/*.test.js'] };
  const file = 'tests/example/new.test.js';
  assert.deepEqual(coverageErrors([file], new Set(), [], '2000-01-02'), ['No CI job or quarantine: ' + file]);
  assert.deepEqual(coverageErrors([file], new Set(), [row], '2000-01-02'), []);
  assert.deepEqual(coverageErrors([file], new Set(), [row], '2000-01-03'), ['Expired quarantine (2000-01-02): ' + row.match[0]]);
  assert.deepEqual(coverageErrors([file], new Set([file]), [row], '2000-01-02'), ['Quarantine selector no longer covers a suite: ' + row.match[0]]);
  assert.deepEqual(coverageErrors([file], new Set(), [row, { ...row, match: [file] }], '2000-01-02'), ['Overlapping quarantine selectors: ' + file]);
  assert.deepEqual(coverageErrors([], new Set([file]), [], '2000-01-02'), ['CI coverage entry has no tracked suite: ' + file]);
  assert.throws(() => addFiles(new Set(), []), /CI suite has no test files/);

  const plan = nightlyPlan();
  verifyNightlyPlan(plan);
  const extended = plan.main.jobs['extended-tests'];
  extended['continue-on-error'] = true;
  assert.throws(() => verifyNightlyPlan(plan), /continues on error/);
  delete extended['continue-on-error'];
  const gate = plan.main.jobs['main-gate'];
  gate.needs = gate.needs.filter(job => job !== 'extended-tests');
  assert.throws(() => verifyNightlyPlan(plan), /Missing CI producer/);
  gate.needs.push('extended-tests');
  extended.steps = [];
  assert.throws(() => verifyNightlyPlan(plan), /Missing CI producer/);
  for (const spec of ['tests/e2e/orphan.spec.ts', 'apps/console-v2/tests/visual/orphan.spec.ts']) {
    assert.throws(() => verifyBrowserInventory([spec], new Set()), /did not list/);
  }

  const producer = { run: 'npm test', 'continue-on-error': true };
  const ci = { jobs: { test: { steps: [producer] }, gate: { needs: ['test'] }, unrelatedGate: { needs: ['other'] } } };
  assert.throws(() => ciStep(ci, 'test', 'npm run missing', 'gate'), /Missing CI producer/);
  assert.throws(() => ciStep(ci, 'test', 'npm test', 'unrelatedGate'), /Missing CI producer/);
  assert.throws(() => ciStep(ci, 'test', 'npm test', 'gate'), /continues on error/);
}

function workflow(name) {
  const { parse } = require('yaml');
  return parse(fs.readFileSync('.github/workflows/' + name + '.yml', 'utf8'));
}

function assertMainWorkflowContract(main = workflow('main')) {
  assert.equal(main.on?.pull_request, undefined, 'main.yml must not define a pull_request trigger');
  assert.equal(main.jobs?.['ci-gate']?.env?.FULL_CI_REQUESTED, 'true',
    'ci-gate must require FULL_CI_REQUESTED to be true');
}

function ciStep(workflow, job, command, gate) {
  const steps = workflow.jobs[job]?.steps?.filter(step => step.run?.split('\n').some(line => line.trim() === command));
  if (steps?.length !== 1 || (gate && ![workflow.jobs[gate]?.needs].flat().includes(job))) {
    throw new Error('Missing CI producer ' + job + ' for ' + command);
  }
  const [step] = steps;
  if (step['continue-on-error'] !== undefined && step['continue-on-error'] !== false) {
    throw new Error('CI producer ' + job + ' continues on error for ' + command);
  }
  return step;
}

function listJson(command, args, options) {
  return JSON.parse(execFileSync(command, args, {
    encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...options,
  }));
}

// Every browser run in hosted CI goes through the terminal-ID runner, directly
// or through a tasks.cjs or browser-servers.cjs command that calls runPlaywright.
const rawPlaywright = /(?:@playwright\/test|\bplaywright)(?:@[^\s/]+)?(?:\/cli(?:\.js)?)?(?:\s+--)*\s+test\b|\btest:(?:e2e|a11y|visual)\b/;
const allowedTaskBrowserInstall = /return run\(process\.execPath,\s*\[require\.resolve\(['"`]@playwright\/test\/cli['"`]\),\s*['"`]install['"`],\s*['"`]--with-deps['"`],\s*['"`]chromium['"`]\]\);/;
// Console V2 visual comparison runs its workspace script inside the digest-pinned Playwright image
// (#683), outside the terminal runner. Only that image pin and that one call are exempt.
const allowedTaskVisual = [
  /const visualImage = 'mcr\.microsoft\.com\/playwright:v[\d.]+-noble@sha256:[0-9a-f]{64}';/,
  /await visualRun\(update \? 'test:visual:update' : 'test:visual', process\.argv\.slice\(3\)\);/,
];
// runPlaywright and listPlaywrightReport are the only sanctioned entry points, so any other
// playwright token (bin path, version pin, npx or shell string) is a raw run. Only the
// terminal runner module and playwright.<name>.config files may be named.
const rawTask = /@playwright\/test|\bplaywright\b(?!-terminal\.cjs\b|\.[\w-]+\.config\.(?:c?js|ts)\b)|\btest:(?:e2e|a11y|visual)\b/;
function checkTerminalLegs(ci, tasksSource, browserServersSource = '') {
  const raw = [];
  // Hosted CI legs only. The signed-in journeys and the jobs outside ci-gate keep their own evidence steps.
  const legs = ci.jobs['ci-gate'].needs.filter(job => job !== 'signed-in-browser' && ci.jobs[job]);
  for (const job of legs) {
    const { steps = [] } = ci.jobs[job];
    for (const { run } of steps) {
      for (const line of logicalLines(run || '').split('\n')) {
        const clean = line.replace(/['"`]/g, '');
        if (rawPlaywright.test(clean)) raw.push(job);
      }
    }
  }
  assert.deepEqual(raw, [], 'Playwright leg without terminal-ID reconciliation in ' + raw.join(', '));
  const strippedTasks = [allowedTaskBrowserInstall, ...allowedTaskVisual]
    .reduce((source, allowed) => source.replace(allowed, ''), tasksSource);
  assert(!rawTask.test(strippedTasks), 'tasks.cjs runs Playwright without terminal-ID reconciliation');
  assert(!rawTask.test(browserServersSource), 'browser-servers.cjs runs Playwright without terminal-ID reconciliation');
}

function checkPreviewLegs(legs) {
  const planned = ['en', 'ar'].flatMap(leg => legs[0].map(row => ({
    ...row, leg, id: row.title.replace(/\ben\b/g, leg),
  })));
  checkAssignments(planned, legs.map(rows => rows.map(row => ({ ...row, id: row.title }))));
}

function playwrightFiles(config, env, projects = [], leg = config) {
  const report = listPlaywrightReport(config, { env, filters: ['--forbid-only', ...projects.map(project => '--project=' + project)] });
  const cases = playwrightCases(report, config, leg, projects);
  for (const project of report.config.projects) bounded(project.timeout, 120000, config + ' test timeout');
  bounded(report.config.globalTimeout, runnerDeadline('extended-tests'), config + ' runner deadline');
  return [...new Set(cases.map(row => row.file))];
}

function addFiles(covered, paths) {
  if (!paths.length) throw new Error('CI suite has no test files');
  const files = paths.map(file => path.relative(process.cwd(), file).split(path.sep).join('/'));
  for (const file of files) covered.add(file);
  return files;
}

function hostedQaCoverage(ci, scripts) {
  const job = 'database-pgtap';
  ciStep(ci, job, 'node scripts/ci-hosted/backend.cjs', 'ci-gate');
  assert(ci.jobs[job].strategy?.matrix?.shard?.includes(hostedQaShard), 'CI matrix omits the Edge smoke and QA cases shard');
  return Object.entries(hostedQaScripts).map(([name, file]) => {
    assert.equal(scripts[name], `node ${file}`, 'Incorrect hosted Edge smoke or QA cases entry point: ' + name);
    return 'package.json#' + name;
  });
}

const nightlyProjects = { console: ['console'], 'portal-fieldops-v2': ['portal', 'a11y', 'shared'] };
const mobileConfig = 'tests/e2e/fieldops-mobile/playwright.config.ts';
const fieldopsConfig = 'playwright.fieldops.config.ts';
const visualConfig = 'apps/console-v2/playwright.visual.config.ts';
const visualSpec = /^apps\/console-v2\/tests\/visual\/.*\.(?:spec|test)\.[^/]+$/i;
const browserSpec = /^(?:tests\/e2e|tests\/fieldops-e2e)\/.*\.spec\.ts$/;

function nightlyPlan() {
  return {
    main: workflow('main'),
    full: fs.readFileSync('scripts/ci/nightly-full.sh', 'utf8'),
    runner: fs.readFileSync('scripts/ci/nightly-suites.sh', 'utf8'),
    scripts: readJson('package.json').scripts,
    visual: readJson('apps/console-v2/package.json').scripts,
  };
}

function logicalLines(script) {
  return script.replace(/\\\r?\n[ \t]*/g, '').replace(/\r\n/g, '\n');
}

function verifyNightlyPlan({ main, full, runner, scripts, visual }) {
  for (const line of logicalLines(runner).split('\n')) {
    if (/\b(?:npm run test|run_browser|playwright test|vitest run|jest\b)/.test(line) && !line.trim().startsWith('#')) checkCommand(line);
  }
  assert(main.on?.schedule?.some(row => row.cron?.trim()), 'Missing nightly schedule');
  const lanes = job => [...job.if.matchAll(/needs\.admit\.outputs\.lane == '([\w-]+)'/g)].map(([, lane]) => lane);
  const { admit, 'ci-gate': hosted, 'extended-tests': extended, 'main-gate': gate } = main.jobs;
  assert.equal(admit.if, undefined);
  assert.equal(admit.outputs.lane, '${{ steps.classify.outputs.lane }}');
  assert.deepEqual(lanes(extended), ['train', 'nightly', 'extended-tests']);
  assert.deepEqual(extended.strategy.matrix, { shard: Object.keys(nightlyProjects) });
  assert.deepEqual(lanes(gate), ['train', 'nightly'], 'The main gate must run on every main suite');
  assert.match(gate.if, /&& always\(\) \}\}$/, 'The main gate must fail, not skip, after a failed suite');
  for (const lane of lanes(gate)) assert(lanes(hosted).includes(lane), 'Missing hosted CI lane ' + lane);
  assert(gate.needs?.includes('ci-gate'), 'Missing hosted CI dependency');
  assert.deepEqual(gate.steps[0].env, { HOSTED: '${{ needs.ci-gate.result }}', EXTENDED: '${{ needs.extended-tests.result }}' });
  assert.match(gate.steps[0].run, /^\[\[ "\$HOSTED" == success && "\$EXTENDED" == success \]\]$/m);
  const command = 'bash scripts/ci/nightly-full.sh --hosted-extended=${{ matrix.shard }}';
  const step = ciStep(main, 'extended-tests', command, 'main-gate');
  assert.equal(step.run.trim(), command);
  assert.equal(step.if, undefined, 'Conditional extended test step');
  for (const job of [admit, extended, gate, hosted]) {
    assert([undefined, false].includes(job['continue-on-error']), 'Nightly job continues on error');
  }
  assert.match(full, /^    extended_shard=\$\{1#--hosted-extended=\}$/m);
  assert.match(runner, /^extended_shard=\$\{NIGHTLY_EXTENDED_SHARD:-all\}$/m);
  assert.match(logicalLines(full), /^exec env -i .*NIGHTLY_EXTENDED_SHARD="\$extended_shard" .* bash --noprofile --norc scripts\/ci\/nightly-suites\.sh$/m);
  assert.match(runner, /^  if \[\[ \$status != green \]\]; then result=1; fi$/m);
  assert(runner.trimEnd().endsWith('exit "$result"'), 'Nightly runner must propagate failures');
  assert.equal(scripts['test:e2e'], 'playwright test');
  assert.equal(scripts['test:e2e:fieldops'], 'playwright test -c ' + fieldopsConfig);
  assert.equal(scripts['test:e2e:fieldops-mobile'], 'playwright test -c ' + mobileConfig);

  // Match complete, uncommented run_browser calls in the corresponding shard, including filters.
  const lines = logicalLines(runner).split('\n').map(line => line.trim());
  assert(lines.includes('if "$@" > "$step_output" 2>&1; then'));
  assert(lines.includes('local reporters=list,json'));
  assert(lines.includes('if [[ $hosted == 1 ]]; then reporters+=",$PWD/scripts/ci/nightly-browser-reporter.cjs"; fi'));
  assert(lines.includes('NIGHTLY_BROWSER_SUITE="$name" PLAYWRIGHT_JSON_OUTPUT_NAME="$PWD/$report" run_suite "$name" red "$report" "$@" --forbid-only --retries=0 --reporter="$reporters"'));
  function requireBrowser(shard, args) {
    const matches = lines.filter(line => /^run_browser '[^']+' [\w-]+ /.test(line)
      && line.replace(/^run_browser '[^']+' [\w-]+ /, '') === args + ' || :');
    assert.equal(matches.length, 1, 'Missing or duplicate nightly browser command: ' + args);
    const before = lines.slice(0, lines.indexOf(matches[0]));
    assert.equal(before.findLast(line => /^(?:if|elif) shard_includes /.test(line))?.split(' ')[2], shard + ';');
    return before.at(-1);
  }
  assert(lines.includes('if ! run_suite \'Seed browser roles\' error \'\' node scripts/ci/nightly-local.cjs browser-accounts "$browser_accounts" ||'));
  for (const [shard, projects] of Object.entries(nightlyProjects)) {
    requireBrowser(shard, 'env -u CI DEMO_ACCOUNTS_PATH="$browser_accounts" NIGHTLY_LOCAL_E2E=1 RUN_EDGE_E2E=true ' +
      'E2E_VISUAL=1 E2E_ALLOW_MUTATIONS=1 E2E_MUTATION_ENV=dedicated E2E_PROJECTS=' + projects.join(',') +
      ' npm run test:e2e -- ' + projects.map(project => '--project=' + project).join(' '));
  }
  const portal = 'portal-fieldops-v2';
  requireBrowser(portal, 'env RUN_FIELDOPS_E2E=1 npm run test:e2e:fieldops-mobile --');
  for (const mode of ['', 'FIELDOPS_PWA_SMOKE=1 ']) {
    requireBrowser(portal, 'env ' + mode + 'FIELDOPS_WEB_EXPORT_DIR="$stack/fieldops-web" npm run test:e2e:fieldops --');
  }
  assert.match(runner, /^  first=\$\(find apps\/console-v2\/tests\/visual -type f .* -iname '\*\.spec\.\*' -o -iname '\*\.test\.\*' .* -print -quit\) \|\| exit 1$/m);
  assert.equal(requireBrowser(portal, 'node scripts/ci-hosted/tasks.cjs visual-compare'), 'if has_console_v2_visual_specs; then');
  assert(lines.includes('npm run "$script" --workspace @masarx/console-v2 "$@"'));
  const consoleScript = 'playwright test --config=playwright.e2e.config.ts';
  assert.equal(visual['test:e2e:console:seed'], consoleScript + ' --grep-invert @live-readiness');
  assert.equal(visual['test:e2e:console:live'], consoleScript + ' --grep @live-readiness');
  assert.equal(visual['test:e2e:console'], visual['test:e2e:console:seed']);
  checkCommand(visual['test:a11y']);
  checkCommand(visual.test);
  assert.equal(visual['test:visual'], 'playwright test --config=' + path.basename(visualConfig));
  // Snapshot maintenance uses the identical config: the visual-baselines job in main.yml runs this update script.
  assert.equal(visual['test:visual:update'], visual['test:visual'] + ' --update-snapshots');
  assert(require('../ci/nightly-result.cjs').configuredExclusions().some(row => row.suites?.includes('test:visual:update')));
}

function verifyBrowserInventory(files, listed) {
  for (const file of files) {
    if ((browserSpec.test(file) || visualSpec.test(file)) && !listed.has(file)) {
      throw new Error('Playwright did not list tracked spec: ' + file);
    }
  }
}

function nightlyCoverage(files, covered) {
  verifyNightlyPlan(nightlyPlan());
  const env = { PATH: process.env.PATH, ENV_FILE: os.devNull, ENV_FILE_APPEND: '0', CI: 'true' };
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-list-'));
  try {
    const manifest = path.join(directory, 'accounts.json');
    fs.writeFileSync(manifest, JSON.stringify(require('../ci/nightly-local.cjs').browserAccounts()), { mode: 0o600 });
    for (const projects of Object.values(nightlyProjects)) {
      addFiles(covered, playwrightFiles('playwright.config.ts', {
        ...env, CI: undefined, DEMO_ACCOUNTS_PATH: manifest, NIGHTLY_LOCAL_E2E: '1', RUN_EDGE_E2E: 'true',
        E2E_VISUAL: '1', E2E_ALLOW_MUTATIONS: '1', E2E_MUTATION_ENV: 'dedicated', E2E_PROJECTS: projects.join(','),
      }, projects));
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  for (const mode of ['0', '1']) {
    addFiles(covered, playwrightFiles(fieldopsConfig, {
      ...env, FIELDOPS_WEB_EXPORT_DIR: path.join(os.tmpdir(), 'fieldops-web'), FIELDOPS_PWA_SMOKE: mode,
    }));
  }
  addFiles(covered, playwrightFiles(mobileConfig, { ...env, RUN_FIELDOPS_E2E: '1' }));
  if (files.some(file => visualSpec.test(file))) {
    const visualFiles = new Set();
    addFiles(visualFiles, playwrightFiles(visualConfig, { ...env, VITE_USE_SEED: 'true' }));
    verifyBrowserInventory(files.filter(file => visualSpec.test(file)), visualFiles);
    for (const file of visualFiles) covered.add(file);
  }
  // Includes the independently listed hosted-only journeys, before adding any post-DEV reports.
  verifyBrowserInventory(files, covered);
  for (const entry of ['playwright.config.ts', fieldopsConfig, mobileConfig, visualConfig,
    'package.json#test:e2e', 'package.json#test:e2e:fieldops', 'package.json#test:e2e:fieldops-mobile',
    'apps/console-v2/package.json#test:visual', 'apps/console-v2/package.json#test:visual:update']) covered.add(entry);
}

function jestInventory(lane, files, shards, listJest, base) {
  const assignments = shards.map(index => {
    const shard = index + '/' + shards.length;
    return weightedJestShard(files, shard, lane, base) ?? listJest('--shard=' + shard)
      .map(file => path.relative(process.cwd(), file).split(path.sep).join('/'));
  });
  if (lane === 'ui') return checkUiShards(files, assignments).map(fileEvidence);
  verifyShardPartition(files, assignments, { label: 'Unit Jest', minShards: 2 });
  return assignments.map(evidence);
}

function ciCoverage(files, quarantine) {
  const main = workflow('main');
  assertMainWorkflowContract(main);
  // Hosted CI is the producer set its gate requires. The other lanes run their own browser commands.
  const ci = { jobs: Object.fromEntries(['ci-gate', ...main.jobs['ci-gate'].needs].map(id => [id, main.jobs[id]])) };
  const covered = new Set();
  let uiFiles;
  let uiShards;
  const partitions = {};
  const logicalShards = suite => {
    const { job, legs } = prLayout[suite];
    const prMatrix = matrixAxisValues(ci.jobs[job].strategy.matrix.shard, 'pull_request');
    const fullMatrix = matrixAxisValues(ci.jobs[job].strategy.matrix.shard, 'schedule');
    assert.deepEqual(prMatrix.map(String), [...new Set(legs)], 'Wrong runner matrix for ' + suite);
    assert.deepEqual(fullMatrix.map(String), legs.map((_, index) => String(index + 1)), 'Wrong full-suite runner matrix for ' + suite);
    return legs.map((_, index) => index + 1);
  };
  const browserFiles = new Set();
  const step = (job, command) => ciStep(ci, job, command, 'ci-gate');
  const addScripts = (manifest, scripts) => scripts.forEach(name => covered.add(manifest + '#' + name));

  for (const [job, kind, config, command] of [
    ['unit', 'unit', 'jest.config.unit.js', 'node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" jest.cjs unit'],
    ['ui', 'ui', 'jest.config.ui.js', 'node "$RUNNER_TEMP/guards/scripts/ci-hosted/base-guard.cjs" jest.cjs ui'],
    ['ui', 'ui:fieldops', 'jest.config.ui.fieldops.js', 'node "$RUNNER_TEMP/guards/scripts/ci-hosted/jest.cjs" ui:fieldops'],
  ]) {
    step(job, command);
    checkCommand(readJson('package.json').scripts['test:' + kind]);
    // Invoke Jest directly for inventory. Running through npm also runs the test
    // pre-hook, which emits sync diagnostics before Jest's JSON and breaks the
    // machine-readable inventory contract.
    const listJest = (...args) => listJson(process.execPath, [require.resolve('jest/bin/jest'),
      '--config', path.resolve('config/tooling', config), '--listTests', '--json', '--runInBand', ...args]);
    const inventory = listJest();
    const coveredFiles = addFiles(covered, inventory);
    if (kind === 'ui:fieldops') {
      const ids = collectedIds(discoverJest('test:' + kind, kind, process.env), coveredFiles, process.cwd());
      partitions[kind] = [{ files: evidence(coveredFiles), ids: evidence(ids) }];
    } else {
      partitions[kind] = jestInventory(kind, coveredFiles, logicalShards(kind), listJest);
      if (kind === 'ui') {
        uiShards = partitions.ui;
        uiFiles = coveredFiles.sort();
      }
    }
    covered.add('config/tooling/' + config);
    addScripts('package.json', ['test:' + kind]);
  }

  ciStep(workflow('scheduled-security-health'), 'load-performance', 'node scripts/ci-hosted/backend.cjs performance');
  step('database-build', 'node scripts/ci-hosted/backend.cjs');
  const { scenarios } = readJson('config/ci/load-performance.json');
  addFiles(covered, Object.values(scenarios).map(row => row.file));
  const loadScripts = ['test:load', 'test:load:cloud'];
  for (const name of loadScripts) {
    assert.equal(readJson('package.json').scripts[name], 'node scripts/qa/run-load-test.js', 'Incorrect load entry point: ' + name);
  }
  addScripts('package.json', loadScripts);

  const workspace = 'apps/console-v2';
  const vitest = step('ui', 'node "$RUNNER_TEMP/guards/scripts/ci-hosted/vitest.cjs" ${{ matrix.shard }}/${{ strategy.job-total }}');
  checkCommand(readJson(workspace + '/package.json').scripts.test);
  const discovery = listJson(process.execPath,
    [path.resolve(__dirname, 'vitest-discovery.cjs'), ...logicalShards('vitest').map(String)], {
      cwd: workspace, env: { ...process.env, ...vitest.env }, timeout: 480000,
    });
  const consoleV2Files = addFiles(covered, discovery.files);
  partitions.vitest = discovery.assignments;
  covered.add(workspace + '/vitest.config.ts');
  addScripts(workspace + '/package.json', ['test', 'test:watch', 'test:coverage']);

  checkTerminalLegs(
    ci,
    fs.readFileSync(path.join(__dirname, 'tasks.cjs'), 'utf8'),
    fs.readFileSync(path.join(__dirname, 'browser-servers.cjs'), 'utf8'),
  );
  const terminalRunner = 'node scripts/ci-hosted/playwright-terminal.cjs -c scripts/ci-hosted/preview-sweep.config.cjs 2>&1 |';
  const preview = step('ui', 'SWEEP_LOCALE="$locale" ' + terminalRunner);
  const localeLoop = [...preview.run.matchAll(/^for locale in (.+); do$/gm)];
  assert.equal(localeLoop.length, 1, 'Missing or duplicate preview locale loop');
  const locales = localeLoop[0][1].split(' ');
  assert.deepEqual(locales, ['en', 'ar'], 'Unexpected preview locales');
  const sweepEnv = {
    ...process.env, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'schedule', RUNNER_ENVIRONMENT: 'github-hosted',
    RUNNER_TEMP: os.tmpdir(), SWEEP_LOCALE: 'en',
  };
  const sweep = 'scripts/ci-hosted/preview-sweep.config.cjs';
  const legs = locales.map(locale => playwrightCases(listPlaywrightReport(sweep, {
    env: { ...sweepEnv, SWEEP_LOCALE: locale }, filters: ['--forbid-only'],
  }), sweep, locale));
  // Only the locale token varies in generated preview titles. Compare case
  // identities across locales so a substitution at equal counts still fails.
  checkPreviewLegs(legs);
  addFiles(browserFiles, legs.flat().map(row => row.file));
  const journeyStep = step('ui', terminalRunner);
  addFiles(browserFiles, playwrightFiles('scripts/ci-hosted/preview-sweep.config.cjs', { ...sweepEnv, ...journeyStep.env }));

  for (const [suite, config] of Object.entries(browserSuites)) {
    const browser = step('e2e', 'exec node scripts/ci-hosted/browser-servers.cjs ' + suite);
    addFiles(browserFiles, playwrightFiles(config, { ...process.env, ...browser.env }));
    covered.add(config);
  }
  const signedIn = 'signed-in-browser';
  const inviteConfig = 'playwright.tenant-invite.config.ts';
  const inviteScript = 'test:e2e:tenant-invite';
  const invite = ciStep(ci, signedIn, `npm run ${inviteScript} 2>&1 |`);
  assert.equal(readJson('package.json').scripts[inviteScript], `playwright test -c ${inviteConfig} --project console`);
  addFiles(browserFiles, playwrightFiles(inviteConfig, {
    ...sweepEnv, ...ci.jobs[signedIn].env, ...invite.env,
  }));
  covered.add(inviteConfig);
  addScripts('package.json', [inviteScript]);

  const portalConfig = 'scripts/ci-hosted/preview-sweep.config.cjs';
  const portalJourney = ciStep(ci, signedIn,
    'node node_modules/@playwright/test/cli.js test -c ' + portalConfig + ' 2>&1 |');
  addFiles(browserFiles, playwrightFiles(portalConfig, {
    ...sweepEnv, ...portalJourney.env,
    SUPABASE_URL: 'http://' + [127, 0, 0, 1].join('.') + ':54321',
    SUPABASE_ANON_KEY: 'listing-only',
  }));
  const journeyConfig = fieldopsConfig;
  const journeyCommand = `node node_modules/@playwright/test/cli.js test -c ${journeyConfig}`;
  // The hosted mode covers these specs. The default mode still has its own inventory.
  for (const [command, mode] of [
    [`${journeyCommand} 2>&1 |`, 'FIELDOPS_HOSTED_JOURNEY'],
    [journeyCommand, 'SHIPMENT_HOSTED_JOURNEY'],
  ]) {
    const journey = ciStep(ci, signedIn, command);
    if (journey.env?.[mode] !== '1') throw new Error('Signed-in browser step must select ' + mode);
    addFiles(browserFiles, playwrightFiles(journeyConfig, {
      ...process.env, ...journey.env, RUNNER_TEMP: os.tmpdir(), ENV_FILE: os.devNull, ENV_FILE_APPEND: '0',
    }));
  }
  const { origin, ports } = require('./preview-sweep-fixture.cjs');
  for (const [output, mode] of [
    ['portal-shipment-detail-results', 'SWEEP_PORTAL_DETAIL'],
    ['console-label-print-results', 'SWEEP_CONSOLE_LABEL_PRINT'],
  ]) {
    const journey = ciStep(ci, signedIn,
      `node node_modules/@playwright/test/cli.js test -c ${portalConfig} --output="$RUNNER_TEMP/${output}" 2>&1 |`);
    if (journey.env?.[mode] !== '1') throw new Error('Signed-in browser step must select ' + mode);
    addFiles(browserFiles, playwrightFiles(portalConfig, {
      ...sweepEnv, ...journey.env, SUPABASE_URL: origin(ports.fixture), SUPABASE_ANON_KEY: 'fixture',
    }));
  }
  const consoleLive = 'scripts/ci-hosted/playwright.console-live.config.cjs';
  const consoleReadiness = ciStep(ci, signedIn,
    'node node_modules/@playwright/test/cli.js test -c ' + consoleLive);
  addFiles(browserFiles, playwrightFiles(consoleLive, {
    ...process.env, ...consoleReadiness.env, RUNNER_TEMP: os.tmpdir(), ENV_FILE: os.devNull, ENV_FILE_APPEND: '0',
  }));
  covered.add(consoleLive);
  const deliveryJourney = 'playwright.journey.config.ts';
  const deliverySteps = ci.jobs[signedIn].steps.filter(row => row.run?.split('\n')
    .some(line => line.trim() === 'node node_modules/@playwright/test/cli.js test -c ' + deliveryJourney));
  assert.deepEqual(deliverySteps.map(row => row.env?.JOURNEY_LOCALE).sort(), ['ar', 'en'],
    'The delivery journey must run once in each language');
  for (const row of deliverySteps) {
    assert([undefined, false].includes(row['continue-on-error']), 'The delivery journey continues on error');
    addFiles(browserFiles, playwrightFiles(deliveryJourney, {
      ...process.env, ...row.env, JOURNEY_FIELDOPS_DIR: os.tmpdir(), JOURNEY_LANDING_DIR: os.tmpdir(),
      SUPABASE_URL: origin(ports.fixture),
    }));
  }
  covered.add(deliveryJourney);
  // The local entry point provisions its own inputs and selects the same tagged cases.
  addScripts(workspace + '/package.json', ['test:e2e:console:live', 'test:e2e:console:live:local']);
  step('build-console', 'node scripts/ci-hosted/tasks.cjs console-v2-speed');
  const portalSpeed = step('build-portal-landing', 'node scripts/ci-hosted/tasks.cjs build apps/portal');
  if (portalSpeed.env?.CI_PORTAL_SPEED !== '1') throw new Error('Portal build does not run the speed suite');
  for (const app of ['console-v2', 'portal']) {
    addFiles(browserFiles, playwrightFiles(appSpeedConfig, { ...process.env, SPEED_APP: app }));
  }
  covered.add(appSpeedConfig);

  covered.add('playwright.landing.config.ts');
  covered.add(workspace + '/playwright.a11y.config.ts');
  addScripts('package.json', ['test:e2e:landing']);
  covered.add(workspace + '/playwright.e2e.config.ts');
  addScripts(workspace + '/package.json', ['test:a11y', 'test:e2e:console', 'test:e2e:console:seed']);

  step('visual-baselines', 'node scripts/ci-hosted/tasks.cjs visual-preflight');
  step('visual-baselines', 'node scripts/ci-hosted/tasks.cjs visual');
  // Ready PRs touching Console V2 inputs and every full run compare the committed baselines.
  step('console-v2-visual', 'node scripts/ci-hosted/tasks.cjs visual-compare');
  addFiles(browserFiles, playwrightFiles(visualConfig, process.env));
  assert(ci.jobs['ci-gate'].needs.includes('signed-in-browser'));
  nightlyCoverage(files, browserFiles);
  for (const entry of browserFiles) covered.add(entry);

  const devConfig = 'playwright.dev-report.config.ts';
  ciStep(main, 'e2e-report', 'node node_modules/@playwright/test/cli.js test --config ' + devConfig + ' > /dev/null 2>&1');
  addFiles(covered, playwrightFiles(devConfig, {
    ...process.env, CONSOLE_BASE_URL: 'https://console.example.invalid', PORTAL_BASE_URL: 'https://portal.example.invalid',
    E2E_REQUIRE_BASE_URLS: 'true', ENV_FILE: os.devNull, ENV_FILE_APPEND: '0',
    RUNNER_TEMP: os.tmpdir(), GITHUB_STEP_SUMMARY: path.join(os.tmpdir(), 'suite-coverage-summary.md'),
  }));
  covered.add(devConfig);

  step('database-build', 'node scripts/ci-hosted/backend.cjs');
  addFiles(covered, rollbackFiles);
  step('database-pgtap', 'node scripts/ci-hosted/backend.cjs');
  const tapDir = 'supabase/tests/pgtap';
  const tapEntries = fs.readdirSync(tapDir);
  const tapInventory = tapEntries.filter(file => file.toLowerCase().endsWith('.sql')).sort();
  const shards = ci.jobs['database-pgtap'].strategy.matrix.shard;
  const defaultTapShards = shards.map(shard => shardFiles(tapEntries, `${shard}/${shards.length}`, { hosted: false }));
  const hostedTapShards = shards.map(shard => shardFiles(tapEntries, `${shard}/${shards.length}`, { hosted: true }));
  verifyShardPartition(tapInventory, defaultTapShards, { label: 'pgTAP (default)', minShards: shards.length });
  verifyShardPartition(tapInventory, hostedTapShards, { label: 'pgTAP (hosted)', minShards: shards.length });
  for (const files of hostedTapShards) addFiles(covered, files.map(file => path.join(tapDir, file)));
  addScripts('package.json', ['test:pgtap', 'test:pgtap:local']);
  for (const entry of hostedQaCoverage(ci, readJson('package.json').scripts)) covered.add(entry);

  const databaseResult = ciStep(ci, 'ci-gate', 'node scripts/ci-hosted/database-result.cjs');
  const fullCiExpression = 'true';
  if (ci.jobs['ci-gate']?.env?.FULL_CI_REQUESTED !== fullCiExpression ||
      databaseResult.env?.HOSTED_INTEGRATION_REQUIRED !== '${{ env.FULL_CI_REQUESTED }}') {
    throw new Error('CI gate does not require hosted integration coverage');
  }
  // Exact-file quarantines can still record separate runners for named shard exceptions.
  const quarantinedFiles = new Set(quarantine.flatMap(row => row.match));
  const integrationExceptions = new Set(readJson(exceptionFile).map(row => row.file));
  const discoveredIntegration = integrationInventory();
  const integrationPartitions = [
    ...shards.map(shard => integrationShardFiles(`${shard}/${shards.length}`, discoveredIntegration)),
    integrationShardFiles('build', discoveredIntegration),
  ];
  verifyShardPartition(discoveredIntegration, integrationPartitions, { label: 'integration', minShards: shards.length + 1 });
  addFiles(covered, discoveredIntegration.filter(file => !integrationExceptions.has(file) || !quarantinedFiles.has(file)));
  covered.add('config/tooling/jest.config.js');
  addScripts('package.json', ['test:integration', 'test:integration:cloud']);

  const detox = 'tests/e2e/fieldops-e2e-detox';
  // Load the same conditional device configuration as the hosted runner.
  const detoxConfig = listJson(process.execPath, ['-p', 'JSON.stringify(require(process.argv[1]))', path.resolve(detox, '.detoxrc.js')],
    { env: { ...process.env, FIELDOPS_DETOX_APK_DIR: path.resolve(detox) } });
  checkDetoxAttempts(detoxConfig, logicalLines(fs.readFileSync(detox + '/run-hosted-detox.sh', 'utf8')));
  const detoxJest = `${detox}/jest.detox.config.js`;
  const { rootDir, testMatch } = require(path.resolve(detoxJest));
  for (const [job, mode] of [['detox', 'smoke'], ['fixture-detox', 'fixture']]) {
    step(job, `bash ${detox}/run-hosted-detox.sh ${mode}`);
    addFiles(covered, listJson(process.execPath, [require.resolve('jest/bin/jest'),
      '--config', JSON.stringify({ rootDir, testMatch }), '--listTests', '--json', '--runInBand',
      '--runTestsByPath', `${detox}/${mode}.e2e.js`]));
  }
  covered.add(detoxJest);
  covered.add(`${detox}/.detoxrc.js`);

  for (const { run } of ci.jobs['append-only'].steps) {
    for (const line of (run || '').split('\n')) {
      const trimmed = line.trim();
      const npmTestMatch = trimmed.match(/^npm run (test:[\w:-]+)(?:\s+--\s+.*)?$/);
      if (npmTestMatch) {
        step('append-only', trimmed);
        addScripts('package.json', [npmTestMatch[1]]);
        continue;
      }
      const match = trimmed.match(/^(?:node --test |bash )(.+)$/);
      if (!match) continue;
      const testFiles = match[1].split(/\s+/).filter(file => files.includes(file) && testFile.test(file));
      if (!testFiles.length) continue;
      step('append-only', trimmed);
      for (const file of testFiles) covered.add(file);
    }
  }
  return { covered, consoleV2Files, uiFiles, uiShards, partitions };
}

function main() {
  const publishUiInventory = process.env.UI_REQUESTED === 'true';
  const { GITHUB_RUN_ID: run, GITHUB_SHA: sha } = process.env;
  const publishPartitions = process.env.PR_PARTITION_PROOF === 'true';
  if (publishUiInventory || publishPartitions) assertRunContext(run, sha);
  const output = publishPartitions ? takeProofOutput() : process.env.GITHUB_OUTPUT;
  selfCheck();
  if (process.argv[2] === '--self-check') return;
  const flakes = require('../ops/ci/ui-flake-quarantine.js').loadUiFlakeQuarantine();
  if (!flakes.valid) throw new Error(flakes.errors.join('\n'));
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z', '--',
    'tests/e2e', 'tests/fieldops-e2e', 'apps/console-v2/tests/visual'], { encoding: 'utf8' })
    .split('\0').filter(file => browserSpec.test(file) || visualSpec.test(file));
  assert.equal(untracked.length, 0, 'Untracked Playwright specs: ' + untracked.join(', '));
  const files = tracked();
  const discovered = inventory(files);
  checkDeadlines(files);
  const quarantine = readJson(policyPath);
  const { covered, consoleV2Files, uiFiles, uiShards, partitions } = ciCoverage(files, quarantine);
  const errors = coverageErrors(discovered, covered, quarantine, new Date().toISOString().slice(0, 10));
  if (errors.length) throw new Error(errors.join('\n'));
  if (publishUiInventory || publishPartitions) {
    const checkout = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    if (checkout !== sha) throw new Error('Invalid Ui Jest inventory checkout');
  }
  if (publishPartitions) {
    const provenance = JSON.parse(process.env.GATE_PROVENANCE);
    for (const suite of ['ui:fieldops', 'vitest']) {
      partitions[suite] = partitionPlan(provenance, suite, partitions[suite]);
    }
    fs.appendFileSync(output, 'partition_inventory=' + JSON.stringify({ provenance, ...partitions }) + '\n');
  }
  if (publishUiInventory) {
    fs.mkdirSync('ci-reports', { recursive: true });
    fs.writeFileSync('ci-reports/ui-inventory.json', JSON.stringify({ sha, files: uiFiles }));
    if (output) fs.appendFileSync(output, `ui_inventory=${JSON.stringify({ provenance: JSON.parse(process.env.GATE_PROVENANCE), run, sha, shards: uiShards })}\n`);
  }
  console.log('::group::Console V2 Vitest files covered by the ui job');
  console.log(consoleV2Files.join('\n'));
  console.log('::endgroup::');
  console.log(discovered.length + ' test files and entry points accounted for (' + covered.size + ' covered by CI).');
}

if (require.main === module) {
  try { main(); } catch (error) {
    // Runner subprocess output can include internal paths or configuration. Report the command and exit code only.
    console.error(error.cmd ? 'Test collection failed (exit ' + error.status + '): ' + path.basename(error.cmd.split(' ')[0]) : error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  jestInventory, checkPreviewLegs, checkTerminalLegs, playwrightCases, inventory, hostedQaCoverage,
  coverageErrors, nightlyPlan, verifyNightlyPlan, verifyBrowserInventory, assertMainWorkflowContract,
};
