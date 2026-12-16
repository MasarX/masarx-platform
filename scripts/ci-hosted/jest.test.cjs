'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Exercise the actual lane entry point without installing Jest in the helper job.
test('FieldOps inventories, discovers and executes the entire lane in band on UI leg one', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldops-guard-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'config/tooling'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'config/tooling/jest.config.ui.fieldops.js'), '');
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { 'test:ui:fieldops': 'jest' } }));
  const stub = path.join(cwd, 'runner.cjs');
  fs.writeFileSync(stub, `
    const assert = require('node:assert/strict');
    const file = require('node:path').resolve('tests/ui/components/sample.test.tsx');
    require('node:child_process').spawnSync = (command, args) => {
      if (command === 'git') return { status: 0, stdout: args.includes('rev-parse') ? 'a'.repeat(40) : '' };
      assert.equal(command, 'npm');
      assert(args.includes('test:ui:fieldops') && args.includes('--runInBand') && args.includes('--json'));
      assert(!args.some(arg => arg.startsWith('--shard') || arg === '--runTestsByPath'));
      if (args.includes('--listTests')) return { status: 0, stdout: JSON.stringify([file]) };
      const collecting = args.some(arg => arg.startsWith('--testRunner='));
      const names = collecting ? ['A', 'B'] : JSON.parse(process.env.ACTUAL);
      const assertionResults = names.map(fullName => ({ fullName, status: collecting ? 'pending' : 'passed' }));
      const report = JSON.stringify({ success: true, wasInterrupted: false, numTotalTestSuites: 1, numTotalTests: names.length,
        fileWalls: { [file]: { source: 'file-wall', start: 1, end: 4, durationMs: 3 } },
        testResults: [{ name: file, status: collecting ? 'skipped' : 'passed', assertionResults }] });
      if (collecting) return { status: 0, stdout: report };
      assert(args.some(arg => arg.endsWith('jest-file-wall.cjs')));
      require('node:fs').writeFileSync(args.find(arg => arg.startsWith('--outputFile=')).split('=')[1], report);
      return { status: 0 };
    };
  `);
  for (const [actual, reason] of [[['B', 'A'], null], [['A'], 'MISSING_TEST_IDS'],
    [['A', 'C'], 'UNEXPECTED_TEST_IDS'], [['A', 'A'], 'DUPLICATE_TEST_IDENTITIES']]) {
    const run = spawnSync(process.execPath, ['--require', stub, require.resolve('./jest.cjs'), 'ui:fieldops'], {
      cwd, encoding: 'utf8', timeout: 5000, env: { ...process.env, ACTUAL: JSON.stringify(actual),
        JEST_SHARD: '1/2', JEST_DIAGNOSTIC_PROPOSAL: '', TIA_MODE: 'tia', TIA_TEST_FILES: 'tests/ui/other.test.ts' },
    });
    assert.equal(run.status, reason ? 1 : 0, run.stderr);
    const summary = JSON.parse(run.stdout);
    assert.equal(summary.plannedAssertions, 2);
    assert.equal(summary.shard, null);
    assert.equal(summary.ok, !reason);
    if (reason) assert(summary.reasons.includes(reason));
  }
});
