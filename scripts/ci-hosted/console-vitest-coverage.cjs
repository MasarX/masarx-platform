'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { assertRunContext } = require('./ui-jest-coverage.cjs');
const timing = require('../../.github/ci-timings.json').console_v2_vitest_sharding;

function shardCount(sample = timing) {
  const { pull_request: pr, merge_group: group, job_budget_seconds: budget, non_test_budget_seconds: overhead } = sample;
  assert([pr.step_max_seconds, group.step_max_seconds, budget, overhead].every(value => Number.isSafeInteger(value) && value > 0)
    && overhead < budget, 'Invalid Console V2 Vitest timing sample');
  const count = Math.ceil(Math.max(pr.step_max_seconds, group.step_max_seconds) / (budget - overhead));
  assert(count <= sample.available_shards,
    `Console V2 Vitest needs ${count} shards but CI provides ${sample.available_shards}`);
  return count;
}

function shardReport(report, { run, sha, shard }) {
  assertRunContext(run, sha, 'Console V2 Vitest');
  assert(/^[1-9]\d*\/[1-9]\d*$/.test(shard), 'Invalid Console V2 Vitest shard identifier');
  assert(report.success === true && Number.isSafeInteger(report.numTotalTests) && report.numTotalTests > 0
    && Array.isArray(report.testResults) && report.testResults.length, `Invalid Console V2 Vitest report for shard ${shard}`);
  const files = report.testResults.map(({ name, status }) => {
    assert(status === 'passed' && typeof name === 'string' && path.isAbsolute(name), `Invalid Console V2 Vitest result for shard ${shard}`);
    const file = path.relative(process.cwd(), name).split(path.sep).join('/');
    assert(file.startsWith('apps/console-v2/'), `Unexpected Console V2 Vitest path for shard ${shard}`);
    return file;
  });
  return { run, sha, shard, files, tests: report.numTotalTests };
}

if (require.main === module) {
  const { GITHUB_OUTPUT: output, GITHUB_RUN_ID: run, GITHUB_SHA: sha, VITEST_SHARD: shard } = process.env;
  const [action, reportPath] = process.argv.slice(2);
  if (action === 'plan') {
    fs.appendFileSync(output, `count=${shardCount()}\n`);
  } else if (action === 'report') {
    const result = shardReport(JSON.parse(fs.readFileSync(reportPath, 'utf8')), { run, sha, shard });
    fs.appendFileSync(output, `report=${JSON.stringify(result)}\n`);
  } else {
    throw new Error('Expected Console V2 Vitest plan or report');
  }
}

module.exports = { shardCount };
