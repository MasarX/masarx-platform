'use strict';

jest.mock('pg', () => ({
  Pool: jest.fn(() => ({ query: jest.fn(), end: jest.fn(), on: jest.fn() })),
}));

jest.mock('../../../scripts/utils/load-env', () => ({
  loadEnv: jest.fn(),
}));

const path = require('node:path');
const QaReporter = require('../../../config/tooling/jest.qa.reporter');

function makeSuite(relPath, durationMs) {
  const start = 1_700_000_000_000;
  return {
    testFilePath: path.join(process.cwd(), ...relPath.split('/')),
    perfStats: { start, end: start + durationMs, runtime: durationMs },
    testResults: [],
  };
}

describe('jest.qa.reporter slow-test summary', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.QA_RUN_ID;
    delete process.env.DATABASE_URL;
    delete process.env.MASARX_JEST_CASE_EVIDENCE;
  });

  test('ranks top 10 slowest files and flags unit > 2s and > 30s ceiling', () => {
    const suites = [
      makeSuite('tests/integration/heavy.test.js', 31_250),
      makeSuite('tests/unit/slow-unit.test.js', 2_450),
      makeSuite('tests/unit/over-ceiling-unit.test.js', 35_000),
      ...Array.from({ length: 10 }, (_, idx) =>
        makeSuite(`tests/unit/fast-${String(idx).padStart(2, '0')}.test.js`, 100 + idx * 10),
      ),
    ];

    const summary = QaReporter.summarizeSlowTestFiles(suites);
    expect(summary.totalFiles).toBe(13);
    expect(summary.top).toHaveLength(10);
    expect(summary.unitSlowCount).toBe(2);
    expect(summary.ceilingExceededCount).toBe(2);
    expect(summary.top[0]).toMatchObject({
      file: 'tests/unit/over-ceiling-unit.test.js',
      durationMs: 35_000,
      exceedsUnitBudget: true,
      exceedsCeiling: true,
    });
    expect(summary.top[1]).toMatchObject({
      file: 'tests/integration/heavy.test.js',
      durationMs: 31_250,
      exceedsUnitBudget: false,
      exceedsCeiling: true,
    });
    expect(summary.top[2]).toMatchObject({
      file: 'tests/unit/slow-unit.test.js',
      durationMs: 2_450,
      exceedsUnitBudget: true,
      exceedsCeiling: false,
    });

    const formatted = QaReporter.formatSlowTestsSummary(suites);
    expect(formatted).toContain('[slow-tests] top 10 slowest test files (unit > 2s: 2, > 30s ceiling: 2):');
    expect(formatted).toContain('35.00s tests/unit/over-ceiling-unit.test.js [>30s ceiling, >2s unit]');
    expect(formatted).toContain('31.25s tests/integration/heavy.test.js [>30s ceiling]');
    expect(formatted).toContain('2.45s tests/unit/slow-unit.test.js [>2s unit]');
  });

  test('returns empty string when no measurable suites are provided', () => {
    expect(QaReporter.formatSlowTestsSummary([])).toBe('');
    expect(QaReporter.formatSlowTestsSummary(undefined)).toBe('');
  });

  test('prints [slow-tests] summary to stderr on onRunComplete without polluting stdout', async () => {
    const stderrWrite = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdoutWrite = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const reporter = new QaReporter();

    await reporter.onRunComplete(null, {
      testResults: [
        makeSuite('tests/unit/sample.test.js', 2_500),
        makeSuite('tests/integration/db.test.js', 500),
      ],
    });

    expect(stdoutWrite).not.toHaveBeenCalled();
    expect(stderrWrite).toHaveBeenCalledTimes(1);
    const written = stderrWrite.mock.calls[0][0];
    expect(written).toContain('[slow-tests] top 2 slowest test files (unit > 2s: 1, > 30s ceiling: 0):');
    expect(written).toContain('2.50s tests/unit/sample.test.js [>2s unit]');
  });
});
