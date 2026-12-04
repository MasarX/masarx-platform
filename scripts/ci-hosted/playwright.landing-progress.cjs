'use strict';

const path = require('node:path');

module.exports = class LandingProgressReporter {
  printsToStdio() {
    return true;
  }

  onTestBegin(test, result) {
    const { file, line, column } = test.location;
    const location = `${path.relative(process.cwd(), file)}:${line}:${column}`;
    const title = test.titlePath().slice(3).join(' › ');
    console.log(`[landing worker ${result.parallelIndex}] START ${location} › ${title}`);
  }

  onStepBegin(_test, result, step) {
    if (step.category === 'test.step') {
      console.log(`[landing worker ${result.parallelIndex}] STEP ${step.title}`);
    }
  }
};
