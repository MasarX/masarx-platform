'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkAssignments } = require('./test-selection-guard.cjs');
const { terminalPartition, takeProofOutput } = require('./shard-completeness.cjs');
const { checkVitestConfig, discover, nativeCases, partitionCases } = require('./vitest-discovery.cjs');

// Vitest's built-in JSON report flattens names and omits the end reason and
// unhandled errors. Keep the same native identities as discovery instead.
class TerminalReporter {
  onInit(ctx) {
    assert(!ctx.config.testNamePattern && !ctx.config.allowOnly, 'Filtered Vitest execution');
    checkVitestConfig(ctx);
    const { index, count } = ctx.config.shard;
    this.shard = index + '/' + count;
  }

  onTestRunEnd(modules, errors, reason) {
    const report = { shard: this.shard, reason, unhandledErrors: errors.length, cases: nativeCases(modules, false) };
    fs.writeFileSync(process.env.VITEST_TERMINAL_REPORT, JSON.stringify(report), { flag: 'wx' });
  }
}

function reconcile(planned, report, shard, exitCode) {
  assert.equal(report.shard, shard, 'Wrong Vitest shard');
  assert.equal(report.unhandledErrors, 0, 'Unhandled Vitest errors');
  for (const row of report.cases) {
    assert(['passed', 'failed'].includes(row.status), 'Unexecuted Vitest case in ' + row.file);
  }
  const proof = checkAssignments(planned, [report.cases]);
  assert.equal(report.reason, 'passed', 'Interrupted or failed Vitest run');
  assert(!report.cases.some(row => row.status === 'failed'), 'Failed Vitest case');
  assert.equal(exitCode, 0, 'Vitest process failed');
  return proof;
}

async function main() {
  const [shard, ...extra] = process.argv.slice(2);
  assert(!extra.length && /^[1-9]\d*\/[1-9]\d*$/.test(shard), 'Expected Vitest shard index/count');
  const [index, count] = shard.split('/').map(Number);
  assert(Number.isSafeInteger(count) && index <= count, 'Invalid Vitest shard');
  const provenance = process.env.PR_PARTITION_PROOF === 'true' ? JSON.parse(process.env.GATE_PROVENANCE) : null;
  const proofOutput = provenance && takeProofOutput();
  const root = process.cwd();
  process.chdir('apps/console-v2');
  const workspace = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  assert.equal(workspace.scripts.test, 'vitest run', 'Unexpected Vitest command');
  const planned = await discover({ shard: { index, count } });
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-vitest-'));
  try {
    const output = path.join(temp, 'results.json');
    const result = spawnSync('npm', ['run', 'test', '--workspace', workspace.name, '--',
      '--shard=' + shard, '--reporter=default', '--reporter=' + __filename], {
      cwd: root,
      env: { ...process.env, VITEST_TERMINAL_REPORT: output }, stdio: 'inherit', timeout: 480000,
    });
    if (result.error) throw result.error;
    assert(fs.existsSync(output), 'Missing Vitest terminal report');
    const report = JSON.parse(fs.readFileSync(output, 'utf8'));
    const proof = reconcile(planned, report, shard, result.status);
    if (provenance) {
      const { files, ids } = partitionCases(report.cases);
      const row = terminalPartition(provenance, 'vitest', shard, files, ids);
      fs.appendFileSync(proofOutput, 'reports=' + JSON.stringify([row]) + '\n');
    }
    console.log('Vitest shard ' + shard + ' executed all ' + proof.total + ' planned IDs exactly once');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = TerminalReporter;
module.exports.reconcile = reconcile;
