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
  ['quoted shell delay', 'scripts/test-bootstrap.sh', 'sleep "$seconds"'],
  ['shell test', 'scripts/deploy/deploy.test.sh', 'sleep 5'],
  ['shell test script', 'scripts/test-service.sh', 'run_check || sleep 2'],
  ['FieldOps fixture', 'tests/e2e/fieldops-e2e-detox/boot.sh', 'while true; do sleep 1; done'],
  ['Python test prefix', 'scripts/test_probe.py', 'time.sleep(2)'],
  ['Python test suffix', 'scripts/probe_test.py', 'await asyncio.sleep(1)'],
  ['Python test suite', 'scripts/ops/probe_tests.py', 'time.sleep(0.1)'],
  ['pgTAP function', 'supabase/tests/pgtap/probe.sql', 'SELECT pg_sleep(1);'],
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
