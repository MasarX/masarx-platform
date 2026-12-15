const fs = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');

const workflowPath = path.resolve(__dirname, '../../../.github/workflows/main-fast-guard.yml');
const workflow = yaml.parse(fs.readFileSync(workflowPath, 'utf8'));

describe('main fast guard', () => {
  test('coalesces every main push without joining other workflow triggers', () => {
    expect(workflow.on).toEqual({ push: { branches: ['main'] } });
    expect(workflow.concurrency).toEqual({ group: 'main-fast-guard-${{ github.ref }}', 'cancel-in-progress': true });
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  test('runs only the three independent guard checks', () => {
    expect(Object.keys(workflow.jobs)).toEqual(['build', 'typecheck', 'fast-integration']);
    for (const job of Object.values(workflow.jobs)) {
      expect(job.needs).toBeUndefined();
      expect(job.steps.find(step => step.id === 'install')).toMatchObject({
        uses: './.github/actions/ci-workspace-dependencies',
      });
      expect(job.steps.find(step => step.id === 'install').with).toBeUndefined();
    }
  });

  test('names failed or cancelled checks and caps work steps below the job deadline', () => {
    const { main_fast_guard: sample } = require('../../../.github/ci-timings.json');
    for (const [jobId, job] of Object.entries(workflow.jobs)) {
      const cap = Math.max(3, Math.ceil(sample.jobs[jobId].p95_minutes * 1.5));
      expect(job['timeout-minutes']).toBeGreaterThan(0);
      expect(job['timeout-minutes']).toBeLessThanOrEqual(cap);
      const summary = job.steps.at(-1);
      expect(summary).toMatchObject({
        if: '${{ failure() || cancelled() }}',
        env: { STATUS: '${{ job.status }}' },
        run: expect.stringContaining('"$GITHUB_STEP_SUMMARY"'),
      });
      expect(summary.run).toContain('"$STATUS" "$GITHUB_JOB"');
      for (const step of job.steps.slice(0, -1).filter(step => step.id === 'install' || step.run)) {
        expect(step['timeout-minutes']).toBeGreaterThan(0);
        expect(step['timeout-minutes']).toBeLessThan(job['timeout-minutes']);
      }
    }
  });
});
