const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { browserBypasses, nativeViolations, timingFile } = require('../../../config/lint/test-timing.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const TARGET_DIRS = [
  'tests/e2e',
  'tests/fieldops-e2e',
  'tests/landing-e2e',
  'apps/console-v2/tests',
  'apps/console-v2/scripts',
  'supabase/tests/pgtap',
  'supabase/rollback/tests',
];

test('E2E suites and console-v2 Playwright scripts contain zero waitForTimeout calls or bypasses', () => {
  // Use the same parser, alias resolution and suppression rules as lint:frontend.
  const script = `
    import { collectTimingFiles } from './config/lint/test-timing.cjs';
    import { lintTimingFiles } from './config/lint/eslint-test-timing.mjs';
    const { files, candidates, violations } = collectTimingFiles(process.cwd(), { browserOnly: true });
    const diagnostics = await lintTimingFiles(process.cwd(), candidates);
    console.log(JSON.stringify({ files, diagnostics, violations }));
  `;
  const { files, diagnostics, violations } = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 10000,
  }));
  const missing = TARGET_DIRS.filter((dir) => !files.some((file) => file.startsWith(`${dir}/`)));
  expect(missing).toEqual([]);
  expect(diagnostics).toBe('');
  expect(violations).toEqual([]);
});

test('rejects a timing directive next to a Playwright alias declaration', () => {
  const code = '// eslint-disable-next-line no-restricted-syntax -- Wait for capture.\nconst nap = page.waitForTimeout.bind(page);';
  expect(browserBypasses('probe.ts', code)).toEqual(['probe.ts:1: timing suppression around waitForTimeout']);
});

test.each([
  ['inline eslint no-restricted-syntax off', '/* eslint no-restricted-syntax: off */\nawait page.waitForTimeout(1000);', 'inline eslint rule configuration'],
  ['inline eslint timing/no-indirect-wait 0', '/* eslint timing/no-indirect-wait: 0 */\nawait delay(1000);', 'inline eslint rule configuration'],
  ['multiline inline eslint config', '/* eslint\n  no-restricted-syntax: "off"\n*/\nawait page.waitForTimeout(1000);', 'inline eslint rule configuration'],
  ['file-level eslint-disable around waitForTimeout', '/* eslint-disable no-restricted-syntax */\nconst x = 1;\nconst y = 2;\nawait page.waitForTimeout(1000);', 'timing suppression around waitForTimeout'],
])('rejects inline ESLint timing bypass (%s)', (_label, code, expected) => {
  expect(browserBypasses('probe.spec.ts', code)).toEqual(
    expect.arrayContaining([expect.stringContaining(expected)]),
  );
});

test.each([
  ['quoted shell delay', 'scripts/test-bootstrap.sh', 'sleep "$seconds"'],
  ['shell test', 'scripts/deploy/deploy.test.sh', 'sleep 5'],
  ['shell test script', 'scripts/test-service.sh', 'run_check || sleep 2'],
  ['FieldOps fixture', 'tests/e2e/fieldops-e2e-detox/boot.sh', 'while true; do sleep 1; done'],
  ['shell while sleep', 'scripts/test-while.sh', 'while sleep 1; do break; done'],
  ['shell elif sleep', 'scripts/test-elif.sh', 'if false; then :; elif sleep 1; then :; fi'],
  ['shell timeout sleep', 'scripts/test-timeout.sh', 'timeout 5 sleep 1'],
  ['shell exec sleep', 'scripts/test-exec.sh', 'exec sleep 1'],
  ['Python test prefix', 'scripts/test_probe.py', 'time.sleep(2)'],
  ['Python test suffix', 'scripts/probe_test.py', 'await asyncio.sleep(1)'],
  ['Python test suite', 'scripts/ops/probe_tests.py', 'time.sleep(0.1)'],
  ['Python from time import sleep', 'scripts/test_from_sleep.py', 'from time import sleep\nsleep(1)'],
  ['Python import time alias', 'scripts/test_alias_sleep.py', 'import time as t\nt.sleep(1)'],
  ['pgTAP function', 'supabase/tests/pgtap/probe.sql', 'SELECT pg_sleep(1);'],
  ['pgTAP pg_sleep_for', 'supabase/tests/pgtap/probe_for.sql', "SELECT pg_sleep_for('1 second');"],
  ['pgTAP pg_sleep_until', 'supabase/tests/pgtap/probe_until.sql', "SELECT pg_sleep_until(now() + interval '1 second');"],
  ['rollback fixture', 'supabase/rollback/tests/probe.sql', 'SELECT pg_catalog.PG_SLEEP (1);'],
  ['SQL inline comment', 'supabase/tests/pgtap/probe.sql', 'SELECT pg_sleep /* fixture */ (1);'],
  ['empty annotation', 'tests/fixtures/probe.sh', '# observable-polling --\nsleep 5'],
  ['unrelated reason', 'tests/fixtures/probe.py', '# wait for a bit\ntime.sleep(2)'],
  ['distant annotation', 'tests/fixtures/probe.sql', '-- diagnostic-deadline -- fail on timeout\nSELECT 1;\nSELECT pg_sleep(1);'],
])('rejects a fixed sleep in %s', (_label, file, source) => {
  expect(timingFile(file)).toBe(true);
  expect(nativeViolations(file, source)).toEqual([expect.stringContaining(`${file}:${source.split('\n').length}:`)]);
});

test.each([
  ['emulator readiness', 'boot.sh', '# observable-polling -- Check adb boot state within the job timeout.\nsleep 5'],
  ['Python diagnostic deadline', 'test_probe.py', '# diagnostic-deadline -- Cancel the trace when capture times out.\nawait asyncio.sleep(1)'],
  ['database lock polling', 'probe.sql', '-- observable-polling -- Read pg_locks until the lock deadline.\nSELECT pg_sleep(0.1);'],
  ['shell mock', 'deploy.test.sh', 'sleep() { record "$@"; }\nexport -f sleep'],
  ['Python comment and string', 'test_mock.py', 'sample = "time.sleep(2)" # asyncio.sleep(1)'],
  ['SQL assertion text', 'probe.sql', "SELECT position('pg_sleep(' in body); -- SELECT pg_sleep(1);"],
  ['SQL block comment', 'probe.sql', '/*\nSELECT pg_sleep(1);\n*/'],
])('allows %s without treating it as an arbitrary sleep', (_label, file, source) => {
  expect(nativeViolations(file, source)).toEqual([]);
});
