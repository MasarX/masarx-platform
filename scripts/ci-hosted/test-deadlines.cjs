'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { git, targetBase } = require('./target-policy.cjs');
const { checkSource } = require('./test-selection-guard.cjs');

function bounded(value, ceiling, label) {
  assert(Number.isSafeInteger(value) && value > 0 && value <= ceiling && value <= 2 ** 31 - 1,
    'Invalid or inflated deadline: ' + label);
  return value;
}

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

function checkDeadlines(files) {
  const base = targetBase();
  const today = new Date().toISOString().slice(0, 10);
  const history = JSON.parse(git(['show', base + ':.github/ci-timings.json']));
  for (const job of ['unit', 'ui', 'e2e', 'signed-in-browser', 'database-pgtap', 'extended-tests']) {
    bounded(runnerDeadline(job), runnerDeadline(job, history, today), job);
  }
  const limits = require('../../config/ci/hosted-database-command-limits.json');
  assert(limits.basis?.trim(), 'Missing database command timing basis');
  const prior = JSON.parse(git(['show', base + ':config/ci/hosted-database-command-limits.json']));
  bounded(limits.templateCopyMs, prior.templateCopyMs, 'database template copy');
  const jest = { 'jest.config.unit.js': 10000, 'jest.config.ui.js': 15000, 'jest.config.ui.fieldops.js': 15000, 'jest.config.js': 90000 };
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
        checkOverrides(file, text, spec ? 60000 : integration ? 90000 : file.startsWith('tests/ui/') ? 15000 : 10000, previous());
      }
    }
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
        for (const key of ['timeout', 'globalTimeout']) {
          const value = config[key]?.getText(tree);
          assert(value, 'Missing ' + key + ' in ' + file);
          if (key === 'globalTimeout' && /^require\(['"][./]*[\w./-]*test-deadlines\.cjs['"]\)\.runnerDeadline\(['"][-\w]+['"]\)$/.test(value)) continue;
          if (key === 'timeout' && (value === 'testTimeoutMs' || value.startsWith('positiveTimeout('))) continue;
          bounded(Number(value.replaceAll('_', '')), key === 'timeout' ? 120000 : 150000, file + ' ' + key);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert(count, 'Missing runner configuration in ' + file);
}

module.exports = { bounded, measuredLimit, runnerDeadline, checkConfig, checkOverrides, checkDeadlines };
