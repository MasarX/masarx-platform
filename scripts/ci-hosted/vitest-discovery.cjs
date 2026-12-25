'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { evidence } = require('./shard-completeness.cjs');
const { checkCollection, checkAssignments, caseKey } = require('./test-selection-guard.cjs');

// Runner workspaces can have different absolute roots.
function partitionCases(cases) {
  const rows = cases.map(row => ({ ...row, file: path.relative(process.cwd(), row.file).split(path.sep).join('/') }));
  return { files: [...new Set(rows.map(row => row.file))], ids: rows.map(caseKey) };
}

function checkAttempts(options, context) {
  const { retry, repeats } = options;
  const count = typeof retry === 'object' ? retry?.count : retry;
  assert((retry === undefined || count === 0) && (repeats === undefined || repeats === 0),
    'Invalid Vitest attempt settings in ' + context);
}

function checkVitestConfig(ctx) {
  for (const { config } of [ctx, ...ctx.projects]) {
    const name = config.name || 'default project';
    checkAttempts(config, name);
    for (const tag of config.tags || []) checkAttempts(tag, name + ' tag ' + tag.name);
  }
}

function nativeCases(testModules, collecting) {
  const cases = [];
  for (const testModule of testModules) {
    for (const suite of [testModule, ...testModule.children.allSuites()]) {
      if (suite.options) checkAttempts(suite.options, testModule.moduleId);
      assert(!suite.errors().length, 'Vitest suite failed to load: ' + testModule.moduleId);
    }
    for (const test of testModule.children.allTests()) {
      checkAttempts(test.options, testModule.moduleId);
      if (!collecting) {
        const { retryCount, repeatCount } = test.diagnostic?.() || {};
        checkAttempts({ retry: retryCount, repeats: repeatCount }, testModule.moduleId);
      }
      const status = test.result().state;
      if (collecting) assert(test.options.mode === 'run' && status === 'pending', 'Disabled Vitest case: ' + testModule.moduleId);
      cases.push({ suite: 'vitest', job: 'ui', project: testModule.project.name || 'default', leg: 'hosted',
        file: testModule.moduleId, id: test.fullName, status });
    }
  }
  return cases;
}

// Vitest list --json omits skipped cases, and --filesOnly bypasses its
// sequencer. The inventory collects everything before checking the partition.
// Each execution leg collects just its native assignment, without a name filter.
async function discover({ shards, shard }) {
  const { createVitest } = require(require.resolve('vitest/node', { paths: [process.cwd()] }));
  // Collection only reads case names, so files can share loaded modules. Isolating
  // each file reloads the app for every test file. Execution keeps the configured isolation.
  const ctx = await createVitest('test', { watch: false, run: true, isolate: false });
  try {
    assert(!ctx.config.testNamePattern && !ctx.config.shard && !ctx.config.allowOnly, 'Filtered Vitest inventory');
    checkVitestConfig(ctx);
    const specs = await ctx.getRelevantTestSpecifications();
    const select = shard => {
      const sequencer = new ctx.config.sequence.sequencer({ config: { ...ctx.config, shard } });
      return sequencer.shard([...specs]);
    };
    const planned = shard ? await select(shard) : specs;
    const { testModules, unhandledErrors } = await ctx.collectTests(planned);
    const cases = nativeCases(testModules, true);
    const files = planned.map(spec => spec.moduleId);
    checkCollection({ cases, errors: unhandledErrors, complete: planned.length === testModules.length }, files);
    if (shard) return cases;
    const assignments = [];
    const byFile = Map.groupBy(cases, row => row.file);
    for (const index of shards) {
      const selected = await select({ index, count: shards.length });
      assignments.push(selected.flatMap(spec => byFile.get(spec.moduleId)));
    }
    checkAssignments(cases, assignments);
    return { files, assignments: assignments.map(rows => {
      const partition = partitionCases(rows);
      return { files: evidence(partition.files), ids: evidence(partition.ids) };
    }) };
  } finally {
    await ctx.close();
  }
}

if (require.main === module) discover({ shards: process.argv.slice(2).map(Number) }).then(files => console.log(JSON.stringify(files)));
module.exports = { checkVitestConfig, discover, nativeCases, partitionCases };
