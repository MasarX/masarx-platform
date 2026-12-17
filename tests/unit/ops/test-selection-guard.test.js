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
  expect(() => checkSource(file, 'import { describe as group } from "vitest"; group.only("red", fn)'))
    .toThrow(/focus or skip/);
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
