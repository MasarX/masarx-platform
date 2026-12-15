'use strict';

const fs = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');

const root = path.resolve(__dirname, '../../..');
const timingsPath = path.resolve(root, '.github/ci-timings.json');
const readWorkflow = file => yaml.parse(fs.readFileSync(path.resolve(root, file), 'utf8'));
const r57Cap = p95Minutes => Math.max(3, Math.ceil(p95Minutes * 1.5));

function resolveJobTimeout(jobSpec) {
  const called = jobSpec.uses || '';
  if (!called.startsWith('./')) {
    return jobSpec['timeout-minutes'];
  }
  const calledWorkflow = readWorkflow(called.slice(2));
  const values = Object.values(calledWorkflow.jobs).map(job => job['timeout-minutes']);
  if (values.length === 0 || values.some(value => value === undefined || value === null)) {
    return undefined;
  }
  if (values.some(value => typeof value !== 'number')) {
    return values.find(value => typeof value !== 'number');
  }
  return Math.max(...values);
}

describe('workflow job timeout limits (engineering standard r57)', () => {
  const timings = JSON.parse(fs.readFileSync(timingsPath, 'utf8'));
  const primaryWorkflow = readWorkflow(timings.workflow);

  test('records valid ISO measured_at date and an explicit p95_minutes key for every primary workflow job', () => {
    expect(timings.measured_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Number.isNaN(Date.parse(timings.measured_at))).toBe(false);
    expect(timings.runs).toBeGreaterThanOrEqual(25);
    expect(timings.first_run).toBeGreaterThan(0);
    expect(timings.last_run).toBeGreaterThanOrEqual(timings.first_run);

    expect(Object.keys(timings.jobs).sort()).toEqual(Object.keys(primaryWorkflow.jobs).sort());
    for (const jobId of Object.keys(primaryWorkflow.jobs)) {
      expect(timings.jobs).toHaveProperty(jobId);
      // Timing validators read row["p95_minutes"] directly; keep the key explicit (number or null).
      expect(Object.prototype.hasOwnProperty.call(timings.jobs[jobId], 'p95_minutes')).toBe(true);
    }
  });

  test('bounds every measured primary workflow job timeout to max(3, ceil(p95 * 1.5))', () => {
    for (const [jobId, spec] of Object.entries(primaryWorkflow.jobs)) {
      const row = timings.jobs[jobId];
      const timeout = resolveJobTimeout(spec);
      expect(timeout).toBeDefined();
      if (row.p95_minutes === null) continue;
      expect(typeof row.p95_minutes).toBe('number');
      if (typeof timeout === 'string' && timeout.includes('${{')) {
        // Verify matrix-literal timeouts for signed-in-browser legs directly.
        if (jobId === 'signed-in-browser' && row.legs_p95_minutes) {
          const called = readWorkflow(spec.uses.slice(2));
          const matrixShards = called.jobs.fieldops.strategy.matrix.shard;
          for (const shard of matrixShards) {
            const legP95 = row.legs_p95_minutes[shard.name];
            expect(typeof legP95).toBe('number');
            expect(shard.timeout).toBeGreaterThan(0);
            expect(shard.timeout).toBeLessThanOrEqual(r57Cap(legP95));
          }
        }
        continue;
      }
      const cap = r57Cap(row.p95_minutes);
      expect(typeof timeout).toBe('number');
      expect(timeout).toBeGreaterThan(0);
      expect(timeout).toBeLessThanOrEqual(cap);
    }
  });

  test('bounds called reusable jobs, measured secondary workflows, and step timeouts cleanly', () => {
    // FieldOps Android Detox called jobs: fixture-detox uses r57 cap; detox keeps cold-miss safety margin.
    const detoxWorkflow = readWorkflow('.github/workflows/fieldops-android-detox.yml');
    const detoxSample = timings.jobs['fieldops-android-detox'].called_jobs;
    const fixtureTimeout = detoxWorkflow.jobs['fixture-detox']['timeout-minutes'];
    expect(typeof fixtureTimeout).toBe('number');
    expect(fixtureTimeout).toBeLessThanOrEqual(r57Cap(detoxSample['fixture-detox'].p95_minutes));
    expect(detoxWorkflow.jobs.detox['timeout-minutes']).toBe(20);

    // Dynamically check every secondary CI workflow section in .github/ci-timings.json.
    // Exclude 'deploy' (governed by dev-deploy-health.test.js; database job retains its first-full-apply deadline).
    for (const [key, section] of Object.entries(timings)) {
      if (key === 'jobs' || key === 'deploy' || !section || typeof section !== 'object') continue;
      if (typeof section.workflow !== 'string' || !section.jobs || typeof section.jobs !== 'object') continue;
      const wfPath = section.workflow;
      const workflow = readWorkflow(wfPath);
      for (const [jobId, row] of Object.entries(section.jobs)) {
        if (typeof row.p95_minutes !== 'number') continue;
        const job = workflow.jobs[jobId];
        if (!job) continue;
        const timeout = job['timeout-minutes'];
        expect(typeof timeout).toBe('number');
        expect(timeout).toBeGreaterThan(0);
        expect(timeout).toBeLessThanOrEqual(r57Cap(row.p95_minutes));
        // Ensure no step timeout exceeds or equals its parent job timeout when numeric.
        for (const step of job.steps || []) {
          if (typeof step['timeout-minutes'] === 'number') {
            expect(step['timeout-minutes']).toBeLessThan(timeout);
          }
        }
      }
    }
  });
});
