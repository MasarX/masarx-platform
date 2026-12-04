const fs = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');

const workflowPath = path.resolve(__dirname, '../../../.github/workflows/main-fast-guard.yml');
const workflow = yaml.parse(fs.readFileSync(workflowPath, 'utf8'));

describe('main fast guard', () => {
  test('coalesces every main push without joining other workflow triggers', () => {
    expect(workflow.on).toEqual({ push: { branches: ['main'] } });
    expect(workflow.concurrency).toEqual({ group: 'main-fast-guard', 'cancel-in-progress': true });
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  test('runs only the three guard checks and names failed checks in the job summary', () => {
    expect(Object.keys(workflow.jobs)).toEqual(['build', 'typecheck', 'fast-integration']);
    for (const job of Object.values(workflow.jobs)) {
      expect(job.needs).toBeUndefined();
      expect(job.steps.at(-1)).toMatchObject({
        if: 'failure()',
        run: expect.stringContaining('"$GITHUB_STEP_SUMMARY"'),
      });
      expect(job.steps.at(-1).run).toContain('"$GITHUB_JOB"');
    }
  });
});
