'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { appendOutcome, outcomeLabel } = require('./nightly-result.cjs');

const checkout = path.resolve(__dirname, '../..');
const slug = /^[a-z][a-z0-9-]*$/;
const impacts = [null, 'minor', 'moderate', 'serious', 'critical'];
const a11yPhases = new Map([
  ['Accessibility readiness', 'readiness'],
  ['Axe scan', 'axe-scan'],
  ['Axe assertion', 'axe-assertion'],
]);
let sourceFiles;

function sourceFile(filename) {
  if (!filename || !path.isAbsolute(filename)) return null;
  const file = path.relative(checkout, filename).split(path.sep).join('/');
  // Stack traces can include message text that resembles a source frame.
  sourceFiles ??= new Set(execFileSync('git', ['ls-files', '-z', '--', '*.ts', '*.tsx', '*.js', '*.jsx',
    '*.cjs', '*.mjs', '*.cts', '*.mts'], { cwd: checkout, encoding: 'utf8' }).split('\0'));
  return file && sourceFiles.has(file) ? file : null;
}

function sourceLocation(location) {
  const file = sourceFile(location?.file);
  if (!file || !Number.isSafeInteger(location.line) || location.line < 1) return null;
  const column = Number.isSafeInteger(location.column) && location.column > 0 ? location.column : null;
  return { file, line: location.line, column };
}

function specFile(test) {
  // Helpers can declare tests for multiple specs. Playwright's file suite owns the spec path.
  for (let suite = test.parent; suite; suite = suite.parent) {
    if (suite.type === 'file') return sourceFile(suite.location?.file);
  }
  return sourceFile(test.location?.file);
}

function errorLocation(error) {
  const location = sourceLocation(error?.location);
  if (location) return location;
  for (const frame of (error?.stack ?? '').split('\n').filter(line => /^\s+at /.test(line))) {
    const match = /(?:\(|\s)((?:\/|[A-Z]:[\\/])[^()]+):(\d+):(\d+)\)?$/i.exec(frame);
    const source = match && sourceLocation({ file: match[1], line: Number(match[2]), column: Number(match[3]) });
    if (source) return source;
  }
  return null;
}

function failedStep(steps, error) {
  for (const step of steps) {
    const nested = failedStep(step.steps, error);
    if (nested) return nested;
    if (error.stack ? step.error?.stack === error.stack : error.message && step.error?.message === error.message) return step;
  }
  return null;
}

function activeStep(steps) {
  const step = steps.findLast(item => item.duration < 0);
  return step && (activeStep(step.steps) ?? step);
}

function failurePhase(step) {
  for (let current = step; current; current = current.parent) {
    if (current.category === 'test.step' && a11yPhases.has(current.title)) return a11yPhases.get(current.title);
    if (current.category === 'hook' && current.title === 'Before Hooks') return 'before-hooks';
    if (current.category === 'hook' && ['After Hooks', 'Worker Cleanup'].includes(current.title)) return 'after-hooks';
  }
  if (step?.category === 'pw:api' && /^(?:Navigate|page\.goto)\b/.test(step.title)) return 'navigation';
  return { expect: 'assertion', 'pw:api': 'browser-action', 'test.step': 'test-step' }[step?.category] ?? 'test';
}

function attachmentValues(result, name) {
  return (result?.attachments ?? []).flatMap(({ name: label, contentType, body }) => {
    if (label !== name || contentType !== 'application/json' || !Buffer.isBuffer(body)) return [];
    try {
      return [JSON.parse(body.toString('utf8'))];
    } catch {
      return [];
    }
  });
}

function accessibility(result) {
  const [states] = attachmentValues(result, 'accessibility-state');
  const scans = attachmentValues(result, 'axe-violations').filter(Array.isArray);
  return {
    ...(states === null && { pageStates: null }),
    ...(Array.isArray(states) && { pageStates: states.filter(state => typeof state === 'string' && slug.test(state)) }),
    ...(scans.length && { axeViolations: scans.flat().filter(rule => typeof rule?.id === 'string'
      && slug.test(rule.id) && impacts.includes(rule.impact)
      && Number.isSafeInteger(rule.nodeCount) && rule.nodeCount >= 0)
      .map(({ id, impact, nodeCount }) => ({ id, impact, nodeCount })) }),
  };
}

module.exports = class NightlyBrowserReporter {
  file = process.env.NIGHTLY_OUTCOMES_FILE;
  suite = process.env.NIGHTLY_BROWSER_SUITE;
  completed = new Set();

  onBegin(_config, root) {
    this.root = root;
  }

  onTestEnd(test, result) {
    this.completed.add(test);
    this.record(test, result);
  }

  onError(error) {
    const location = errorLocation(error);
    appendOutcome(this.file, {
      suite: this.suite, spec: location?.file ?? null, test: null, phase: 'runner', status: 'error', location,
    });
  }

  onEnd() {
    for (const test of this.root?.allTests() ?? []) {
      if (!this.completed.has(test)) this.record(test);
    }
  }

  record(test, result) {
    const status = result?.status ?? (test.expectedStatus === 'skipped' ? 'skipped' : 'not-run');
    const outcome = test.outcome();
    const step = (result?.error && failedStep(result.steps, result.error))
      || (['timedOut', 'interrupted'].includes(status) && activeStep(result.steps));
    const failed = !['passed', 'skipped', 'not-run'].includes(status) || outcome === 'unexpected';
    appendOutcome(this.file, {
      suite: this.suite, spec: specFile(test), declaration: sourceLocation(test.location),
      test: outcomeLabel(test.titlePath().slice(3).join(' › ')),
      project: outcomeLabel(test.parent.project()?.name),
      phase: failed ? failurePhase(step) : null,
      status, outcome,
      location: failed ? errorLocation(result?.error) ?? sourceLocation(step?.location) : null,
      ...accessibility(result),
    });
  }
};
