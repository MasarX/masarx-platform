'use strict';

const { appendFileSync, writeFileSync } = require('node:fs');
const { basename } = require('node:path');

module.exports = class DevE2EReporter {
  constructor({
    specs, reportPath, summaryPath, rejectSkipped = false, describeCase, casePrefix,
    environment = 'DEV', title = `${environment} browser report`,
  }) {
    this.specs = new Map(specs.map(spec => [spec, { spec, passed: 0, failed: 0, skipped: 0, incomplete: 0 }]));
    this.reportPath = reportPath;
    this.summaryPath = summaryPath;
    this.rejectSkipped = rejectSkipped;
    this.describeCase = describeCase;
    this.casePrefix = casePrefix;
    this.title = title;
  }

  onBegin(_config, suite) {
    this.files = suite.suites.flatMap(project =>
      project.suites.map(file => ({ file, variant: project.title })));
  }

  onEnd(result) {
    const cases = [];
    for (const { file, variant } of this.files ?? []) {
      const spec = basename(file.location.file);
      const counts = this.specs.get(spec);
      if (!counts) continue;
      // A shared helper can declare tests for more than one spec file.
      for (const test of file.allTests()) {
        const lastResult = test.results.at(-1);
        let outcome = lastResult?.status;
        switch (outcome) {
          case 'passed': counts.passed++; break;
          case 'failed':
          case 'timedOut': counts.failed++; break;
          case 'skipped': counts.skipped++; break;
          default: counts.incomplete++; outcome = 'incomplete';
        }
        if (this.describeCase) {
          const detail = this.describeCase({
            spec, title: test.title, line: test.location?.line, variant, outcome,
            error: lastResult?.errors?.[0], attachments: lastResult?.attachments,
          });
          cases.push(detail);
          if (this.casePrefix) {
            const location = `${spec}:${detail.failureLine ?? test.location?.line ?? '?'}`;
            console.log(`${this.casePrefix} ${outcome.toUpperCase()} ${location} ${JSON.stringify(detail)}`);
          }
        }
      }
    }

    const specs = [...this.specs.values()];
    const missingSpecs = specs.filter(row => row.passed + row.failed + row.skipped + row.incomplete === 0);
    const incomplete = this.rejectSkipped && specs.some(row => row.skipped || row.incomplete);
    const status = result.status === 'passed' && (missingSpecs.length || incomplete) ? 'failed' : result.status;
    const failedSpecs = specs.filter(row => row.failed > 0).map(row => row.spec);
    const summary = [
      '## ' + this.title,
      '',
      `Playwright run: **${status}**`,
      '',
      '| Spec | Passed | Failed | Skipped | Incomplete |',
      '| --- | ---: | ---: | ---: | ---: |',
      ...specs.map(({ spec, passed, failed, skipped, incomplete }) =>
        `| \`${spec}\` | ${passed} | ${failed} | ${skipped} | ${incomplete} |`),
      '',
      `Failed specs: ${failedSpecs.map(spec => `\`${spec}\``).join(', ') || 'none'}`,
      `Specs without collected tests: ${missingSpecs.map(row => `\`${row.spec}\``).join(', ') || 'none'}`,
      '',
    ];
    appendFileSync(this.summaryPath, summary.join('\n'));
    const report = { status, specs, failedSpecs, ...(this.describeCase && { cases }) };
    writeFileSync(this.reportPath, `${JSON.stringify(report, null, 2)}\n`);
    return { status };
  }
};
