'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { TestEnvironment } = require('jest-environment-jsdom');

function record(file, status) {
  fs.mkdirSync('ci-reports', { recursive: true });
  fs.appendFileSync('ci-reports/ui-progress.jsonl', JSON.stringify({ file, status }) + '\n');
}

module.exports = class UiJestEnvironment extends TestEnvironment {
  constructor(config, context) {
    const file = path.relative(config.projectConfig.rootDir, context.testPath).split(path.sep).join('/');
    // Record the file before jsdom and test setup so a killed worker leaves evidence.
    record(file, 'started');
    super(config, context);
    this.file = file;
  }

  async teardown() {
    await super.teardown();
    record(this.file, 'finished');
  }
};
