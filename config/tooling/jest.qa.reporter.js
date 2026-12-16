const path = require('path');
const { createHash } = require('crypto');
const { Pool } = require('pg');
const { loadEnv } = require('../../scripts/utils/load-env');
const { shouldDisableOnConnectivityError, shouldDisableOnError } = require('../../scripts/qa/qa-log');
const { redactRuntimeOutput } = require('../../scripts/ops/workspace/docker-runtime/redaction');

const relativeTestFile = file => path.relative(process.cwd(), file).split(path.sep).join('/');
const UNIT_SLOW_FILE_MS = 2000;
const SINGLE_FILE_CEILING_MS = 30000;
const TOP_SLOW_FILES_LIMIT = 10;

function resolveSuiteDurationMs(suite) {
  if (!suite || typeof suite !== 'object') return null;
  if (Number.isFinite(suite.perfStats?.runtime) && suite.perfStats.runtime >= 0) {
    return suite.perfStats.runtime;
  }
  const start = suite.perfStats?.start;
  const end = suite.perfStats?.end;
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    return end - start;
  }
  if (Array.isArray(suite.testResults) && suite.testResults.length > 0) {
    let total = 0;
    let hasFinite = false;
    for (const testCase of suite.testResults) {
      if (Number.isFinite(testCase?.duration) && testCase.duration >= 0) {
        total += testCase.duration;
        hasFinite = true;
      }
    }
    if (hasFinite) return total;
  }
  return null;
}

function summarizeSlowTestFiles(testResults, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : TOP_SLOW_FILES_LIMIT;
  const unitSlowMs = Number.isFinite(options.unitSlowMs) ? options.unitSlowMs : UNIT_SLOW_FILE_MS;
  const ceilingMs = Number.isFinite(options.ceilingMs) ? options.ceilingMs : SINGLE_FILE_CEILING_MS;

  const entries = [];
  for (const suite of testResults || []) {
    if (!suite?.testFilePath) continue;
    const durationMs = resolveSuiteDurationMs(suite);
    if (!Number.isFinite(durationMs)) continue;
    const rawFile = relativeTestFile(suite.testFilePath);
    const file = redactRuntimeOutput(rawFile) === rawFile ? rawFile : '[redacted-case-identity]';
    const isUnit = /(?:^|\/)tests\/unit\//.test(file);
    entries.push({
      file,
      durationMs,
      isUnit,
      exceedsUnitBudget: isUnit && durationMs > unitSlowMs,
      exceedsCeiling: durationMs > ceilingMs,
    });
  }

  entries.sort((a, b) => (b.durationMs - a.durationMs) || a.file.localeCompare(b.file));

  return {
    totalFiles: entries.length,
    unitSlowCount: entries.filter((entry) => entry.exceedsUnitBudget).length,
    ceilingExceededCount: entries.filter((entry) => entry.exceedsCeiling).length,
    top: entries.slice(0, limit),
  };
}

function formatSlowTestsSummary(testResults, options = {}) {
  const summary = summarizeSlowTestFiles(testResults, options);
  if (!summary.top.length) return '';

  const lines = [
    `[slow-tests] top ${summary.top.length} slowest test files (unit > 2s: ${summary.unitSlowCount}, > 30s ceiling: ${summary.ceilingExceededCount}):`,
  ];
  summary.top.forEach((entry, index) => {
    const flags = [];
    if (entry.exceedsCeiling) flags.push('>30s ceiling');
    if (entry.exceedsUnitBudget) flags.push('>2s unit');
    const tag = flags.length ? ` [${flags.join(', ')}]` : '';
    lines.push(`  ${index + 1}. ${(entry.durationMs / 1000).toFixed(2)}s ${entry.file}${tag}`);
  });
  return lines.join('\n');
}

class QaReporter {
  constructor() {
    loadEnv();
    this.enabled = Boolean(process.env.QA_RUN_ID && process.env.DATABASE_URL);
    this.runId = process.env.QA_RUN_ID;
    this.suiteKey = process.env.QA_SUITE_KEY || 'jest';
    this.reportIntegrationProgress = process.env.INTEGRATION_JEST_SUITE_PROGRESS === '1';
    this.pool = null;
    this.warned = false;
  }

  getPool() {
    if (!this.pool) {
      this.pool = new Pool({ connectionString: process.env.DATABASE_URL });
      if (typeof this.pool.on === 'function') {
        this.pool.on('error', (error) => {
          this.disable(String(error?.message || error || 'background pool error'));
        });
      }
    }
    return this.pool;
  }

  disable(reason) {
    this.enabled = false;
    if (!this.warned) {
      this.warned = true;
      console.warn(`[jest-qa-reporter] Disabling QA result reporting: ${String(reason || 'unknown error')}`);
    }
  }

  async recordCaseResults(results) {
    if (!this.enabled || !results.length) return;
    const payload = JSON.stringify(results);
    const pool = this.getPool();
    try {
      await pool.query(
        'SELECT qa.qa_record_case_results($1, $2, $3::jsonb)',
        [this.runId, this.suiteKey, payload],
      );
    } catch (error) {
      if (shouldDisableOnError(error) || shouldDisableOnConnectivityError(error)) {
        this.disable(String(error?.message || error));
        return;
      }
      throw error;
    }
  }

  onTestStart(test) {
    if (this.reportIntegrationProgress) process.stdout.write(`START integration suite ${relativeTestFile(test.path)}\n`);
  }

  async onTestResult(_test, testResult) {
    if (this.reportIntegrationProgress) process.stdout.write(`END integration suite ${relativeTestFile(testResult.testFilePath)}\n`);
    if (!this.enabled) return;
    const filePath = path.relative(process.cwd(), testResult.testFilePath);
    const fileStart = testResult.perfStats?.start ? new Date(testResult.perfStats.start) : null;
    const fileEnd = testResult.perfStats?.end ? new Date(testResult.perfStats.end) : null;

    const results = testResult.testResults.map((testCase) => ({
      case_key: `${filePath}::${testCase.fullName}`,
      status: testCase.status === 'passed' ? 'passed' : (testCase.status === 'failed' ? 'failed' : 'skipped'),
      duration_ms: Number.isFinite(testCase.duration) ? Math.round(testCase.duration) : null,
      started_at: fileStart ? fileStart.toISOString() : null,
      ended_at: fileEnd ? fileEnd.toISOString() : null,
      metadata: {
        file: filePath,
        title: testCase.title,
        ancestor_titles: testCase.ancestorTitles || [],
      },
      error_summary: testCase.failureMessages?.[0]
        ? String(testCase.failureMessages[0]).slice(0, 500)
        : null,
    }));

    await this.recordCaseResults(results);
  }

  async onRunComplete(_contexts, results) {
    // Emit only case accounting, never Jest failure bodies or captured console output.
    // Keep one case per line so the existing bounded runtime redactor remains effective.
    if (process.env.MASARX_JEST_CASE_EVIDENCE === '1') {
      for (const suite of results?.testResults || []) {
        const rawFile = relativeTestFile(suite.testFilePath);
        const file = redactRuntimeOutput(rawFile) === rawFile ? rawFile : '[redacted-case-identity]';
        for (const testCase of suite.testResults || []) {
          const rawName = String(testCase.fullName || '');
          const fullName = redactRuntimeOutput(rawName) === rawName ? rawName : '[redacted-case-identity]';
          const caseId = createHash('sha256').update(JSON.stringify([rawFile, rawName])).digest('hex');
          const record = {
            kind: 'jest-case',
            case_id: caseId,
            file,
            fullName,
            status: testCase.status,
            duration_ms: Number.isFinite(testCase.duration) ? testCase.duration : null,
          };
          let line = JSON.stringify(record);
          // An empty secret marker can consume JSON delimiters in the downstream redactor.
          if (redactRuntimeOutput(line) !== line) {
            record.fullName = '[redacted-case-identity]';
            line = JSON.stringify(record);
          }
          process.stdout.write(`${line}\n`);
        }
      }
    }
    const slowSummary = formatSlowTestsSummary(results?.testResults);
    if (slowSummary) {
      process.stderr.write(`${slowSummary}\n`);
    }
    if (this.pool) {
      try {
        await this.pool.end();
      } catch {
        // best-effort reporter cleanup only
      }
    }
  }
}

QaReporter.UNIT_SLOW_FILE_MS = UNIT_SLOW_FILE_MS;
QaReporter.SINGLE_FILE_CEILING_MS = SINGLE_FILE_CEILING_MS;
QaReporter.TOP_SLOW_FILES_LIMIT = TOP_SLOW_FILES_LIMIT;
QaReporter.summarizeSlowTestFiles = summarizeSlowTestFiles;
QaReporter.formatSlowTestsSummary = formatSlowTestsSummary;

module.exports = QaReporter;
