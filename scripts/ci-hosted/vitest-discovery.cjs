'use strict';
const assert = require('node:assert/strict');
const { checkCollection, checkAssignments } = require('./test-selection-guard.cjs');

// Vitest list --json omits skipped cases, and --filesOnly bypasses its
// sequencer. Collect once and use the resolved sequencer on that inventory.
async function discover(shards) {
  const { createVitest } = require(require.resolve('vitest/node', { paths: [process.cwd()] }));
  const ctx = await createVitest('test', { watch: false, run: true });
  try {
    assert(!ctx.config.testNamePattern && !ctx.config.shard && !ctx.config.allowOnly, 'Filtered Vitest inventory');
    const specs = await ctx.getRelevantTestSpecifications();
    const { testModules, unhandledErrors } = await ctx.collect();
    const cases = [];
    for (const module of testModules) {
      for (const suite of [module, ...module.children.allSuites()]) {
        assert(!suite.errors().length, 'Vitest suite failed to load: ' + module.moduleId);
      }
      for (const test of module.children.allTests()) {
        assert(test.options.mode === 'run' && test.result().state === 'pending', 'Disabled Vitest case: ' + module.moduleId);
        cases.push({ suite: 'vitest', job: 'ui', project: module.project.name || 'default', leg: 'hosted',
          file: module.moduleId, id: test.fullName });
      }
    }
    const files = specs.map(spec => spec.moduleId);
    checkCollection({ cases, errors: unhandledErrors, complete: specs.length === testModules.length }, files);
    const assignments = [];
    const byFile = Map.groupBy(cases, row => row.file);
    for (const index of shards) {
      const sequencer = new ctx.config.sequence.sequencer({ config: { ...ctx.config, shard: { index, count: shards.length } } });
      const selected = await sequencer.shard([...specs]);
      assignments.push(selected.flatMap(spec => byFile.get(spec.moduleId)));
    }
    checkAssignments(cases, assignments);
    return files;
  } finally {
    await ctx.close();
  }
}

if (require.main === module) discover(process.argv.slice(2).map(Number)).then(files => console.log(JSON.stringify(files)));
