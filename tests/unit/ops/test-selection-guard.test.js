'use strict';
const { checkCommand, checkSource, checkCollection, checkAssignments } = require('../../../scripts/ci-hosted/test-selection-guard.cjs');
const { collectedIds, evaluate } = require('../../../scripts/ci-hosted/jest.cjs');
const { checkPreviewLegs, playwrightCases, inventory } = require('../../../scripts/ci-hosted/suite-coverage.cjs');

const file = 'tests/unit/sample.test.js';
const row = { file, suite: 'jest', job: 'unit', project: 'operator', leg: 'en', id: 'case 1' };
const other = { ...row, id: 'case 2' };
const native = { cases: [row, other], complete: true, errors: [] };

test.each(['test.only', 'it.skip', 'test.describe.only', 'test.concurrent.only.each', 'describe.skip',
  'test.todo', 'it.skipIf', 'test.runIf', 'test.fixme', 'fit', 'fdescribe', 'xit', 'xtest', 'xdescribe',
  'test["only"]', 'testInfo.skip'])('rejects %s', fn => {
  expect(() => checkSource(file, fn + '("case", fn)')).toThrow(/focus or skip/);
});

test.each(['--grep foo', '-gfoo', '"--grep-invert=smoke"', '-t case', '--testNamePattern=x',
  '--test-name-pattern x', '--only', '--onlyFailures', '--allowOnly', '--passWithNoTests'])('rejects %s', option => {
  expect(() => checkCommand('npm run test -- ' + option)).toThrow(/selection/);
});

test('distinguishes test strings, reviewed configuration and real filtering', () => {
  checkCommand('jest --config path --shard=1/2');
  checkSource(file, '// it.skip()\ntest("test.only", fn); React.Children.only(element)');
  const reviewedSource = 'defineConfig({grep: /@live/})';
  checkSource(file, reviewedSource, { config: true, reviewedSource });
  expect(() => checkSource(file, 'defineConfig({grep: /other/})', { config: true, reviewedSource })).toThrow();
  expect(() => checkSource(file, 'defineConfig({testNamePattern: "foo"})', { config: true })).toThrow();
  expect(() => checkSource(file, 'import { it as example } from "vitest"; example.only("hidden", fn)')).toThrow();
});

test('preserves generated IDs and intentional repeated IDs on distinct projects and legs', () => {
  const ar = { ...row, leg: 'ar' };
  const phone = { ...row, project: 'phone' };
  const expected = checkCollection({ ...native, cases: [...native.cases, ar, phone] }, [file]);
  expect(checkAssignments(expected, [[ar, other], [phone, row]]).total).toBe(4);
  for (const actual of [[[other], [row, row]], [[row], [other]], [[row], [other, phone, { ...row, leg: 'fr' }]],
    [[row, phone], [ar, { ...other, job: 'ui' }]]]) {
    expect(() => checkAssignments(expected, actual)).toThrow();
  }
});

test.each([{ cases: [] }, { errors: ['load'] }, { complete: false }, { cases: [row, row] },
  { cases: [{ ...row, id: '' }] }])('rejects invalid discovery %j', changes => {
  expect(() => checkCollection({ ...native, ...changes }, [file])).toThrow();
});

test('rejects missing files, empty shards and a dropped parameter within a file', () => {
  expect(() => checkCollection(native, [file, 'extra.test.js'])).toThrow();
  expect(() => checkAssignments(native.cases, [native.cases, []])).toThrow();
  expect(() => checkAssignments(native.cases, [[row]])).toThrow();
  expect(inventory(['dir/__tests__/new.ts', 'dir/test.js'])).toHaveLength(2);
  expect(() => inventory([file, file])).toThrow();
});

test('Jest discovery binds expanded names to terminal results before selection', () => {
  const suite = { name: '/' + file, status: 'skipped',
    assertionResults: ['value 1', 'value 2'].map(fullName => ({ fullName, status: 'pending' })) };
  const report = { success: true, wasInterrupted: false, numTotalTestSuites: 1, numTotalTests: 2, testResults: [suite] };
  const expectedIds = collectedIds(report, [file], '/');
  expect(new Set(expectedIds).size).toBe(2);
  expect(() => collectedIds({ ...report, numTotalTests: 3 }, [file], '/')).toThrow();
  expect(() => collectedIds({ ...report, numRuntimeErrorTestSuites: 1 }, [file], '/')).toThrow();
  const result = { ...suite, status: 'passed', assertionResults: [{ status: 'passed', fullName: 'value 1' }] };
  expect(evaluate({ wasInterrupted: false, testResults: [result] }, new Set(), 0, '/', { expectedIds }).reasons)
    .toContain('MISSING_TEST_IDS');
});

test('Playwright requires every project and all collected IDs even within nested suites', () => {
  const spec = { id: 'one', file: 'case.spec.ts', tests: [{ projectName: 'web' }, { projectName: 'mobile' }] };
  const report = { config: { rootDir: '/' }, errors: [], stats: { skipped: 2 },
    suites: [{ file: spec.file, specs: [], suites: [{ specs: [spec] }] }] };
  const collect = () => playwrightCases(report, 'ui', 'en', ['web', 'mobile']);
  spec.file = 'utils/registration.ts';
  expect(collect().map(test => test.file)).toEqual(['/case.spec.ts', '/case.spec.ts']);
  report.stats.skipped++;
  expect(collect).toThrow();
  report.stats.skipped--;
  spec.tests[0].projectName = 'unexpected';
  expect(collect).toThrow();
});

test('preview locale plans reject same-count substitution, missing locale and wrong locale', () => {
  const en = { ...row, title: 'operator en light' };
  const ar = { ...row, title: 'operator ar light', leg: 'ar' };
  checkPreviewLegs([[en], [ar]]);
  expect(() => checkPreviewLegs([[en], [{ ...ar, title: 'operator ar dark' }]])).toThrow();
  expect(() => checkPreviewLegs([[en]])).toThrow();
  expect(() => checkPreviewLegs([[en], [{ ...ar, leg: 'fr' }]])).toThrow();
});

test('a browser skip cannot authorize itself', () => {
  const source = 'test.skip(true, "not applicable")';
  expect(() => checkSource(file, source, { conditional: true })).toThrow('Unreviewed skip');
});

test.each(['--retry=1', '--retry.count 2', '"--retries=2"', '--retries "$COUNT"', '--retries',
  '--repeatEach=2', '--repeat-each 0', '--repeat-each=1 --repeat-each=3', '--repeats=-1',
  '--retry=0 --retry=1', '-R2', '-R 1'])('rejects extra or unknown attempts via %s', option => {
  expect(() => checkCommand('npm run test -- ' + option)).toThrow(/attempt/);
});

test('accepts explicit first-attempt defaults, sharding and tracing', () => {
  checkCommand('vitest run --retry=0 --shard=1/2');
  checkCommand('playwright test --retries 0 --repeat-each=1 --trace=on-first-retry');
  checkCommand('detox test -R 0');
});

test('Jest refuses retries through aliases, chains and helpers before a passing test can hide them', () => {
  const alias = jest;
  const { retryTimes: retry } = require('@jest/globals').jest;
  const register = (runner, count) => runner['retry' + 'Times'](count);
  expect(() => alias.retryTimes(0)).not.toThrow();
  expect(() => alias.retryTimes(1)).toThrow(/Jest retry/);
  expect(() => jest.useRealTimers().retryTimes(2)).toThrow(/Jest retry/);
  expect(() => register(alias, 1)).toThrow(/Jest retry/);
  expect(() => retry(2)).toThrow(/Jest retry/);
});

test('Jest rejects a single passing identity with extra invocations', () => {
  const reasons = invocations => evaluate({ wasInterrupted: false, testResults: [{
    name: '/' + file, status: 'passed', assertionResults: [{ fullName: 'one', status: 'passed', invocations }],
  }] }, new Set(), 0, '/').reasons;
  expect(reasons(1)).not.toContain('RETRIED_TEST_IDS');
  for (const count of [2, 0, null, '1']) expect(reasons(count)).toContain('RETRIED_TEST_IDS');
});

test('native Vitest discovery follows global, imported and forwarded registrations', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'vitest-options-'));
  try {
    const config = path.join(dir, 'vitest.config.mjs');
    const helper = path.join(dir, 'register.mjs');
    const discovery = require.resolve('../../../scripts/ci-hosted/vitest-discovery.cjs');
    const collect = () => require('node:child_process').execFileSync(process.execPath, ['-e',
      `require(${JSON.stringify(discovery)}).discover({ shard: { index: 1, count: 1 } })
        .then(rows => console.log(rows.length));`], {
      cwd: dir, encoding: 'utf8', timeout: 5000, stdio: 'pipe',
      env: { ...process.env, NODE_PATH: path.dirname(path.dirname(require.resolve('vitest/package.json'))) },
    });
    fs.writeFileSync(config, 'export default { test: { globals: true, allowOnly: false, retry: 0 } };');
    fs.writeFileSync(path.join(dir, 'one.test.mjs'), `
      import { register } from './register.mjs';
      const { it: alias } = await import('vitest');
      register(globalThis.it, alias, () => {});
    `);
    fs.writeFileSync(helper, 'export const register = (run, alias, fn) => run("one", { retry: 0, repeats: 0 }, fn);');
    expect(collect().trim()).toBe('1');
    for (const body of [
      'run("one", { retry: 1 }, fn)',
      'alias("one", { repeats: 2 }, fn)',
      'const options = { ["re" + "try"]: 1 }; const example = fn ? run : alias; example("one", options, fn)',
      'describe("group", { retry: 1 }, () => alias("one", fn))',
    ]) {
      fs.writeFileSync(helper, 'export function register(run, alias, fn) { ' + body + ' }');
      expect(collect).toThrow(/Vitest attempt/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
