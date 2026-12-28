'use strict';

const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');

module.exports = class LandingProgressReporter {
  workers = new Map();
  reportedSuiteTimeout = false;

  printsToStdio() {
    return true;
  }

  onTestBegin(test, result) {
    const { file, line, column } = test.location;
    const location = `${path.relative(process.cwd(), file)}:${line}:${column}`;
    const title = test.titlePath().slice(3).join(' › ');
    const label = `${location} › ${title}`;
    this.workers.set(result.workerIndex, { label, result, active: true });
    console.log(`[landing worker ${result.parallelIndex}] START ${label}`);
  }

  onStepBegin(_test, result, step) {
    if (step.category === 'test.step') {
      const worker = this.workers.get(result.workerIndex);
      if (worker?.result === result) {
        worker.step = step;
        worker.lastStep = step;
      }
      console.log(`[landing worker ${result.parallelIndex}] STEP ${step.title}`);
    }
  }

  onStepEnd(_test, result, step) {
    const worker = this.workers.get(result.workerIndex);
    if (worker?.step === step) delete worker.step;
  }

  onTestEnd(_test, result) {
    const worker = this.workers.get(result.workerIndex);
    if (worker?.result === result) worker.active = false;
  }

  onError(error) {
    const message = stripVTControlCharacters(error.message ?? '');
    // Capture active tests before Playwright starts interrupting workers for the global timeout.
    if (/^Timed out waiting \d+(?:\.\d+)?s for the .+ to run$/.test(message)) {
      this.logSuiteTimeout();
      return;
    }
    // Playwright reports forced worker shutdown by workerIndex, which can differ from parallelIndex.
    const stopped = /^Error: worker-(\d+) process did not exit within \d+ms after stop, force-killed it$/.exec(message);
    if (!stopped) return;
    const worker = this.workers.get(Number(stopped[1]));
    if (worker) this.logWorker('WORKER SHUTDOWN TIMEOUT', worker);
  }

  onEnd({ status }) {
    if (status === 'timedout') this.logSuiteTimeout();
  }

  logSuiteTimeout() {
    if (this.reportedSuiteTimeout) return;
    this.reportedSuiteTimeout = true;
    const workers = [...this.workers.values()];
    const active = workers.filter(worker => worker.active);
    const lastBySlot = new Map(workers.map(worker => [worker.result.parallelIndex, worker]));
    for (const worker of active.length ? active : lastBySlot.values()) this.logWorker('SUITE TIMEOUT', worker);
  }

  logWorker(reason, { label, result, active, step, lastStep }) {
    const state = active ? 'active' : 'last completed';
    // Playwright may close an interrupted step before reporting the global timeout.
    // Keep the most recent step so the diagnostic still identifies where the test stalled.
    const stepLabel = active && (step || lastStep) ? ` › ${(step || lastStep).title}` : '';
    console.error(`[landing worker ${result.parallelIndex}] ${reason} (${state}) ${label}${stepLabel}`);
  }
};
