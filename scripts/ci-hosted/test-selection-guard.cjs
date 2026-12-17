'use strict';
const assert = require('node:assert/strict');
const { verifyShardPartition } = require('./shard-completeness.cjs');

function checkCommand(command) {
  // Include npm-forwarded, shell-quoted, kebab-case and attached short options.
  const args = command.replace(/['"\\]/g, '').split(/[\s;|&]+/);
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
  const focused = new Set(['fit', 'fdescribe']);
  function visit(node) {
    if (ts.isImportSpecifier(node) && focused.has(node.propertyName?.text)) focused.add(node.name.text);
    if (ts.isImportSpecifier(node) && names.has(node.propertyName?.text)) names.add(node.name.text);
    // Check the reference itself, including a saved alias or tagged template.
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const method = node.name?.text ?? node.argumentExpression?.text;
      const receiver = node.expression;
      const parentMethod = receiver.name?.text ?? receiver.argumentExpression?.text;
      if (method === 'only' && (ts.isIdentifier(receiver) ||
        ts.isCallExpression(receiver) || names.has(parentMethod) ||
        ['concurrent', 'parallel', 'serial'].includes(parentMethod))) {
        throw new Error('Unauthorized focus or skip in ' + file);
      }
    }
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
      if (focused.has(fn.text) || focused.has(methods.at(-1)) ||
        /^(xit|xtest|xdescribe)$/.test(fn.text) || (names.has(fn.text) && forbidden)) {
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

function checkResults(report, skipped) {
  return skipped || report.numPendingTests || report.numTodoTests || report.numPendingTestSuites
    ? ['UNAUTHORIZED_SKIPS'] : [];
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

module.exports = { checkCommand, checkSource, checkResults, checkCollection, checkAssignments };
