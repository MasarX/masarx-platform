'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { git, targetBase } = require('./target-policy.cjs');
const { bounded } = require('./process.cjs');
const { checkCommand, checkSource } = require('./test-selection-guard.cjs');

function measuredLimit(sample, today) {
  const { cap, checkSample } = require('./workflow-timeout-limits.cjs');
  assert(Number.isSafeInteger(sample?.runs) && sample.runs > 0, 'Missing runner timing sample');
  return cap(checkSample(sample, undefined, today)) * 60000;
}

function runnerDeadline(job, history = require('../../.github/ci-timings.json'), today = new Date().toISOString().slice(0, 10)) {
  const cohort = job === 'extended-tests' ? history.nightly : history;
  const sample = cohort.jobs[job];
  return measuredLimit({ measured_at: cohort.measured_at, ...sample }, today);
}

function checkOverrides(file, source, ceiling, previous = '') {
  if (!/\b(?:setTimeout|setConfig)\b/.test(source)) return;
  const ts = require('typescript');
  function overrides(text) {
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const values = [];
    function visit(node) {
      if (ts.isCallExpression(node)) {
        const method = node.expression.getText(tree).replace(/\s/g, '');
        if (/^(?:test|testInfo|jest)\.setTimeout$/.test(method)) values.push(node.arguments[0]);
        if (method === 'vi.setConfig') {
          const config = node.arguments[0];
          assert(config && ts.isObjectLiteralExpression(config), 'Unknown Vitest overrides: ' + file);
          for (const prop of config.properties) {
            assert(!ts.isSpreadAssignment(prop), 'Unknown Vitest overrides: ' + file);
            if (['testTimeout', 'hookTimeout', 'teardownTimeout'].includes(prop.name?.text)) values.push(prop.initializer);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    return values.map(value => value?.getText(tree).replaceAll('_', '') || '');
  }
  const prior = overrides(previous);
  for (const expression of overrides(source)) {
    const value = Number(expression);
    if (Number.isSafeInteger(value) && value > 0 && value <= ceiling) continue;
    // Existing longer limits require an exact occurrence on the reviewed target.
    // A second copy, a change, or a disabled timer is never justified by the test.
    const index = prior.indexOf(expression);
    assert(index >= 0 && expression && !/^(?:0|Infinity|NaN|null|undefined|-)/.test(expression),
      'Unreviewed timeout override in ' + file);
    prior.splice(index, 1);
    if (!Number.isNaN(value)) bounded(value, 2 ** 31 - 1, file);
  }
}

function checkDetoxAttempts(config, command) {
  for (const { testRunner } of [config, ...Object.values(config.configurations)]) {
    assert(testRunner?.retries === undefined || testRunner.retries === 0, 'Invalid Detox attempt count');
  }
  checkCommand(command);
}

function rationaleText(sample) {
  if (typeof sample?.reason === 'string' && sample.reason.trim()) return sample.reason.trim();
  return typeof sample?.basis === 'string' ? sample.basis.trim() : '';
}

function checkRunnerDeadline(job, current, history, today, mainWorkflow) {
  const currentLimit = runnerDeadline(job, current, today);
  const priorLimit = runnerDeadline(job, history, today);
  if (currentLimit <= priorLimit) return bounded(currentLimit, priorLimit, job);
  const { checkSample, limits } = require('./workflow-timeout-limits.cjs');
  const currentCohort = job === 'extended-tests' ? current.nightly : current;
  const priorCohort = job === 'extended-tests' ? history.nightly : history;
  const currentSample = currentCohort?.jobs?.[job];
  const priorSample = priorCohort?.jobs?.[job];
  const currentDate = currentSample?.measured_at ?? currentCohort?.measured_at;
  const priorDate = priorSample?.measured_at ?? priorCohort?.measured_at;
  assert(currentDate > priorDate, 'Deadline increase requires a newer measured_at date: ' + job);
  assert(currentSample.runs >= priorSample.runs, 'Deadline increase cannot shrink sample size: ' + job);
  assert(!['unsampled', 'projected'].includes(currentSample.status),
    'Deadline increase requires a sampled measurement: ' + job);
  const currentP95 = checkSample({ measured_at: currentCohort.measured_at, ...currentSample }, undefined, today);
  assert(Number.isFinite(currentSample.max_minutes) && currentSample.max_minutes >= currentP95,
    'Deadline increase requires max_minutes >= p95_minutes: ' + job);
  const rationale = rationaleText(currentSample);
  assert(rationale && rationale !== rationaleText(priorSample),
    'Deadline increase requires an updated measurement basis: ' + job);
  const workflow = typeof mainWorkflow === 'function' ? mainWorkflow()
    : mainWorkflow ?? require('yaml').parse(fs.readFileSync('.github/workflows/main.yml', 'utf8'));
  const workflowJob = workflow?.jobs?.[job];
  assert(workflowJob, 'Missing workflow job for deadline increase: ' + job);
  const workflowMaxMinutes = Math.max(...limits(workflowJob).map(branch => branch.minutes));
  assert(Number.isSafeInteger(workflowMaxMinutes) && workflowMaxMinutes > 0,
    'Invalid workflow job timeout for ' + job);
  return bounded(currentLimit, Math.min(priorLimit * 2, workflowMaxMinutes * 60000), job);
}

function checkDeadlines(files) {
  const base = targetBase();
  const today = new Date().toISOString().slice(0, 10);
  const current = require('../../.github/ci-timings.json');
  const history = JSON.parse(git(['show', base + ':.github/ci-timings.json']));
  let mainWorkflow;
  const getMainWorkflow = () => mainWorkflow ??= require('yaml').parse(fs.readFileSync('.github/workflows/main.yml', 'utf8'));
  for (const job of ['unit', 'ui', 'e2e', 'signed-in-browser', 'database-pgtap', 'extended-tests']) {
    checkRunnerDeadline(job, current, history, today, getMainWorkflow);
  }
  const limits = require('../../config/ci/hosted-database-command-limits.json');
  assert(limits.basis?.trim(), 'Missing database command timing basis');
  const prior = JSON.parse(git(['show', base + ':config/ci/hosted-database-command-limits.json']));
  bounded(limits.templateCopyMs, prior.templateCopyMs, 'database template copy');
  const jest = { 'jest.config.unit.js': 10000, 'jest.config.ui.js': 15000, 'jest.config.ui.fieldops.js': 15000, 'jest.config.js': 60000 };
  for (const [name, ceiling] of Object.entries(jest)) {
    const file = 'config/tooling/' + name;
    bounded(require(path.resolve(file)).testTimeout, ceiling, file);
    checkSource(file, fs.readFileSync(file, 'utf8'), { config: true });
  }
  const tracked = new Set(git(['ls-tree', '-r', '--name-only', '-z', base]).split('\0'));
  for (const file of files) {
    const browser = /(?:^|\/)(?:playwright[^/]*|preview-sweep|dev-journeys)\.config\.[cm]?[tj]s$/.test(file);
    const vitest = file.endsWith('/vitest.config.ts');
    if (!browser && !vitest && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    let priorSource;
    const previous = () => priorSource ??= tracked.has(file) ? git(['show', base + ':' + file]) : '';
    if (browser || vitest) {
      checkSource(file, text, { config: true, reviewedSource: browser ? previous() : '' });
      checkConfig(file, text, vitest);
    } else {
      const integration = file.startsWith('tests/integration/');
      const spec = file.includes('.spec.');
      checkSource(file, text, { conditional: spec || integration,
        reviewedSource: (spec || integration) && /\bskip\b/.test(text) ? previous() : '' });
      if (/\b(?:jest|vi|test|testInfo)\s*\.\s*(?:setConfig|setTimeout)\b/.test(text)) {
        checkOverrides(file, text, spec || integration ? 60000 : file.startsWith('tests/ui/') ? 15000 : 10000, previous());
      }
    }
  }
}

function checkGlobalTimeout(ts, tree, value) {
  const file = tree.fileName;
  // Hosted Landing has a fixed suite budget inside its 165s process deadline.
  if (file === 'scripts/ci-hosted/playwright.landing.config.cjs' && value.getText(tree) === '150000') return;
  const invalid = 'Invalid globalTimeout in ' + file;
  assert(ts.isCallExpression(value) && !value.questionDotToken && value.arguments.length === 1
    && ts.isStringLiteral(value.arguments[0]) && /^[-\w]+$/.test(value.arguments[0].text), invalid);
  const isHelper = specifier => ts.isStringLiteral(specifier) && specifier.text.startsWith('.')
    && path.resolve(path.dirname(file), specifier.text) === __filename;
  const format = ts.getImpliedNodeFormatForFile(path.resolve(file), undefined, ts.sys,
    { moduleResolution: ts.ModuleResolutionKind.NodeNext });
  const callee = value.expression;
  if (format === ts.ModuleKind.ESNext) {
    assert(ts.isIdentifier(callee) && callee.text === 'runnerDeadline', invalid);
    assert(tree.statements.some(statement => {
      if (!ts.isImportDeclaration(statement) || !isHelper(statement.moduleSpecifier)) return false;
      const clause = statement.importClause;
      const bindings = clause?.namedBindings;
      return bindings && !clause.isTypeOnly && ts.isNamedImports(bindings) && bindings.elements.some(
        binding => !binding.isTypeOnly && !binding.propertyName && binding.name.text === callee.text);
    }), invalid);
  } else {
    assert(ts.isPropertyAccessExpression(callee) && !callee.questionDotToken && callee.name.text === 'runnerDeadline', invalid);
    const loader = callee.expression;
    assert(ts.isCallExpression(loader) && !loader.questionDotToken && loader.expression.getText(tree) === 'require'
      && loader.arguments.length === 1 && isHelper(loader.arguments[0]), invalid);
  }
}

function checkConfig(file, text, vitest) {
  const ts = require('typescript');
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  let count = 0;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === 'defineConfig') {
      const props = object => Object.fromEntries(object.properties.map(prop => [prop.name?.text, prop.initializer]));
      const config = props(node.arguments[0]);
      count++;
      if (vitest) {
        const test = props(config.test);
        for (const field of ['testTimeout', 'hookTimeout', 'teardownTimeout']) {
          bounded(Number(test[field]?.getText(tree).replaceAll('_', '')), 10000, file + ' ' + field);
        }
      } else if (file !== 'playwright.dev-report.config.ts') {
        // Dynamic limits are also checked on the resolved --list report.
        assert(config.globalTimeout, 'Missing globalTimeout in ' + file);
        checkGlobalTimeout(ts, tree, config.globalTimeout);
        const timeout = config.timeout?.getText(tree);
        assert(timeout, 'Missing timeout in ' + file);
        if (timeout !== 'testTimeoutMs' && !timeout.startsWith('positiveTimeout(')) {
          bounded(Number(timeout.replaceAll('_', '')), 120000, file + ' timeout');
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert(count, 'Missing runner configuration in ' + file);
}

module.exports = { checkDetoxAttempts, bounded, measuredLimit, runnerDeadline, checkRunnerDeadline, checkConfig, checkOverrides, checkDeadlines };
