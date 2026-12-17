'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { default: JestRunner } = require('jest-runner');

module.exports = class UiJestProgressRunner extends JestRunner {
  constructor(...args) {
    super(...args);
    fs.mkdirSync('ci-reports', { recursive: true });

    // These events cover suites that select a different test environment.
    const record = status => ([test]) => {
      // The base guard can run discovery from a temporary directory with progress enabled.
      if (path.basename(test.context.config.testRunner || '') === 'jest-discovery.cjs') return;
      const file = path.relative(test.context.config.rootDir, test.path).split(path.sep).join('/');
      fs.appendFileSync('ci-reports/ui-progress.jsonl', JSON.stringify({ file, status }) + '\n');
    };
    this.on('test-file-start', record('started'));
    this.on('test-file-success', record('finished'));
    this.on('test-file-failure', record('finished'));
  }
};
