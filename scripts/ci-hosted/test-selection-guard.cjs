'use strict';
const assert = require('node:assert/strict');
const { prLayout, verifyShardPartition, verifyPartitions, provenanceMatches } = require('./shard-completeness.cjs');

function parseRequiredJson(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing ${label}`);
  try {
    return JSON.parse(value);
  } catch (error) {
    throw new Error(`Invalid ${label}: ${error.message}`);
  }
}

function checkCommand(command) {
  // Include npm-forwarded, shell-quoted, kebab-case and attached short options.
  const args = command.replace(/['"\\]/g, '').split(/[\s;|&]+/);
  for (const [index, arg] of args.entries()) {
    const option = /^--(retry(?:\.count)?|retries|repeats?|repeat-?each)(?:=(.*))?$/i.exec(arg);
    const short = /^-R(?:=?(.+))?$/.exec(arg); // Detox runner retries
    if (!option && !short) continue;
    const expected = /^repeat-?each$/i.test(option?.[1]) ? '1' : '0';
    const value = option?.[2] ?? short?.[1] ?? args[index + 1];
    if (value !== expected) throw new Error('Unauthorized test attempt option');
  }
  if (args.some(arg => /^(?:-[tg]|--(?:grep(?:-?invert)?|test-?name-?pattern|only|allow-?only|pass-?with-?no-?tests|only-?failures|last-failed|only-?changed|changed-?since|find-?related-?tests|test-?path-?patterns?|filter|no-forbid-only|(?:test-?|hook-?|global-?|teardown-?)?timeout)(?:=|$))/i.test(arg))) {
    throw new Error('Unauthorized test selection option');
  }
}

function checkSource(file, source, { conditional = false, config = false, reviewedSource = '', collectFilters = false } = {}) {
  if (!/\b(?:only|fit|fdescribe|xit|xtest|xdescribe|skip|todo|skipIf|runIf|fixme|grep|grepInvert|testNamePattern|allowOnly|passWithNoTests)\b/.test(source)) return [];
  const ts = require('typescript');
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const filters = [];
  const skips = [];
  const names = new Set(['test', 'it', 'describe', 'suite', 'testInfo']);
  function visit(node) {
    if (ts.isImportSpecifier(node) && names.has(node.propertyName?.text)) names.add(node.name.text);
    if (ts.isCallExpression(node)) {
      let fn = node.expression;
      const methods = [];
      while (ts.isPropertyAccessExpression(fn) || ts.isElementAccessExpression(fn)) {
        methods.unshift(fn.name?.text ?? fn.argumentExpression?.text);
        fn = fn.expression;
      }
      const forbidden = methods.some(method => ['only', 'skipIf', 'runIf', 'fixme', 'todo'].includes(method)
        || (method === 'skip' && !conditional));
      if (names.has(fn.text) && methods.includes('skip')) skips.push(node.getText(tree));
      if (/^(fit|fdescribe|xit|xtest|xdescribe)$/.test(fn.text) || (names.has(fn.text) && forbidden)) {
        throw new Error('Unauthorized focus or skip in ' + file);
      }
    }
    if (config && ts.isPropertyAssignment(node)) {
      const key = node.name.text;
      if (['grep', 'grepInvert', 'testNamePattern'].includes(key)) filters.push(node.getText(tree));
      if (['allowOnly', 'passWithNoTests'].includes(key) && node.initializer.kind !== ts.SyntaxKind.FalseKeyword) {
        throw new Error('Unsafe runner option in ' + file);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  if (collectFilters) return { filters, skips };
  const reviewed = reviewedSource && checkSource(file, reviewedSource, { conditional, config, collectFilters: true });
  assert.deepEqual(filters, reviewed?.filters || [], 'Unreviewed name filter in ' + file);
  // A new conditional declaration needs review. Existing declarations still
  // have to execute unless the result checker confirms an inapplicable leg.
  const previous = reviewed?.skips || [];
  for (const skip of skips) {
    const index = previous.indexOf(skip);
    assert(index >= 0, 'Unreviewed skip in ' + file);
    previous.splice(index, 1);
  }
}

// Jest 29 shares this slot across every jest object in an environment. Guard
// writes at registration and in hooks, including imported or chained calls.
function guardJestRetries(target) {
  const key = Symbol.for('RETRY_TIMES');
  const check = count => assert(count === 0, 'Jest retry count must be zero');
  if (key in target) check(target[key]);
  Object.defineProperty(target, key, { get: () => 0, set: check });
}

function retriedJestCases(report) {
  return report.testResults?.some(suite => suite.assertionResults?.some(test =>
    ['passed', 'failed'].includes(test.status) && test.invocations !== undefined && test.invocations !== 1));
}

function checkResults(report, skipped) {
  const reasons = [];
  if (skipped || report.numPendingTests || report.numTodoTests || report.numPendingTestSuites) reasons.push('UNAUTHORIZED_SKIPS');
  if (retriedJestCases(report)) reasons.push('RETRIED_TEST_IDS');
  return reasons;
}

// A shard is a partition, never part of the identity. A repeated ID on a different
// project or locale is a distinct obligation, even when file names coincide.
function caseKey({ suite, job, project, leg, file, id }) {
  const fields = [suite, job, project, leg, file, id];
  assert(fields.every(value => typeof value === 'string' && value.trim()), 'Invalid native test identity');
  return JSON.stringify(fields);
}

function checkCollection({ cases, errors, complete }, files) {
  assert(complete === true && Array.isArray(errors) && !errors.length, 'Incomplete native collection or load error');
  assert(Array.isArray(cases) && cases.length, 'Empty native collection');
  const ids = cases.map(caseKey);
  assert.equal(new Set(ids).size, ids.length, 'Duplicate native test ID');
  assert(files.length && new Set(files).size === files.length, 'Empty or duplicate file inventory');
  assert.deepEqual(new Set(cases.map(row => row.file)), new Set(files), 'Incomplete native file inventory');
  return cases;
}

function checkAssignments(expected, shards) {
  return verifyShardPartition(expected.map(caseKey), shards.map(rows => rows.map(caseKey)), {
    label: 'native tests', format: key => JSON.parse(key).slice(0, 5).join('/'),
  });
}

function verifyPrPartitions(context, selector, unit, ui) {
  assert(['true', 'false'].includes(selector.unit) && ['true', 'false'].includes(selector.ui), 'Missing PR selection');
  const selection = parseRequiredJson(selector.partition_selection, 'partition selector');
  assert(provenanceMatches(selection.provenance, { ...context, producer_job: 'append-only', leg: '' }), 'Invalid partition selector');
  assert(provenanceMatches(context, context), 'Invalid gate provenance');
  assert.equal(typeof selection.vitest, 'boolean', 'Missing Vitest selection');
  const selected = { unit: selector.unit === 'true', ui: selector.ui === 'true',
    'ui:fieldops': selector.ui === 'true', vitest: selector.ui === 'true' && selection.vitest };
  let inventory;
  const requireInventory = () => {
    if (!inventory) {
      inventory = parseRequiredJson(unit.partition_inventory, 'Unit partition inventory');
      assert(provenanceMatches(inventory.provenance, { ...context, producer_job: 'unit', leg: '1' }), 'Invalid partition inventory');
    }
    return inventory;
  };
  for (const [suite, { job, output: key, legs }] of Object.entries(prLayout)) {
    const outputs = job === 'unit' ? unit : ui;
    const slots = Object.keys(outputs).filter(name => name.startsWith(key + '_') && name !== key + '_plan' && outputs[name]);
    if (!selected[suite]) {
      assert(!slots.length && !outputs[key + '_plan'], 'Unexpected logical partition for ' + suite);
      continue;
    }
    const reports = {};
    for (const slot of slots) {
      reports[job + '/' + slot.slice(key.length + 1)] = parseRequiredJson(
        outputs[slot], `${job} ${slot} partition report`,
      );
    }
    // Jest's protected native discovery supplies IDs. The separate suite
    // inventory supplies files, except for a nonempty base-selected TIA list.
    const plan = key === 'jest'
      ? parseRequiredJson(outputs.jest_plan, `${job} ${key} partition plan`)
      : requireInventory()[suite];
    verifyPartitions(context, suite, legs, plan, reports);
    if (key !== 'jest') continue;
    let files = requireInventory()[suite];
    if (suite === 'unit' && selection.unitFiles !== null) {
      files = selection.unitFiles;
      assert(Array.isArray(files) && files.some(row => row.count > 0), 'Missing Unit TIA selection');
    } else {
      assert(plan.every(row => row.files.count), 'Unexpected empty full-suite partition');
    }
    assert.deepEqual(plan.map(row => row.files), files, 'Incorrect selected files for ' + suite);
  }
}

module.exports = { guardJestRetries, retriedJestCases, checkCommand, checkSource, checkResults, checkCollection, checkAssignments, caseKey, parseRequiredJson, verifyPrPartitions };

if (require.main === module) {
  assert.deepEqual(process.argv.slice(2), ['--verify-pr']);
  verifyPrPartitions(...['GATE_PROVENANCE', 'SELECTOR', 'UNIT_SHARDS', 'UI_SHARDS']
    .map(key => parseRequiredJson(process.env[key], key + ' input')));
  console.log('Verified all selected PR partitions and terminal test IDs');
}
