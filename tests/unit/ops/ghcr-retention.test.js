const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');

const repo = resolve(__dirname, '../../..');

describe('GHCR package retention workflow and script', () => {
  test('workflow uses least privilege, 40-char pinned actions, 5-minute timeout, concurrency and safe dry-run defaults', () => {
    const workflow = parse(
      readFileSync(join(repo, '.github/workflows/ghcr-package-retention.yml'), 'utf8'),
    );

    expect(workflow.permissions).toEqual({});
    expect(workflow.concurrency).toEqual({
      group: 'ghcr-package-retention',
      'cancel-in-progress': false,
    });
    expect(workflow.on.schedule).toHaveLength(1);
    expect(workflow.on.workflow_dispatch.inputs.dry_run).toMatchObject({
      type: 'boolean',
      default: true,
    });

    expect(Object.keys(workflow.jobs)).toEqual(['prune']);
    const { prune } = workflow.jobs;
    expect(prune.if).toContain("github.repository == 'MasarX/masarx-platform'");
    expect(prune.if).toContain("github.ref == 'refs/heads/main'");
    expect(prune.if).toContain('github.ref_protected');
    expect(prune['runs-on']).toBe('ubuntu-24.04');
    expect(prune['timeout-minutes']).toBe(5);
    expect(prune.permissions).toEqual({
      contents: 'read',
      packages: 'write',
    });

    const usesSteps = prune.steps.filter((step) => step.uses);
    expect(usesSteps.length).toBe(2);
    for (const step of usesSteps) {
      expect(step.uses).toMatch(/^actions\/(?:checkout|setup-node)@[0-9a-f]{40}$/);
    }

    const runStep = prune.steps.find((step) => step.run === 'node scripts/ci-hosted/ghcr-retention.cjs');
    expect(runStep).toBeDefined();
    expect(runStep.env.GITHUB_TOKEN).toBe('${{ github.token }}');
    expect(runStep.env.GHCR_ORG).toBe('MasarX');
    expect(runStep.env.DRY_RUN).toContain("github.event_name == 'schedule' && 'false'");
    expect(runStep.env.DRY_RUN).toContain("inputs.dry_run == false && 'false' || 'true'");
  });

  test('node:test retention suite passes', () => {
    execFileSync(
      process.execPath,
      ['--test', join(repo, 'scripts/ci-hosted/ghcr-retention.test.cjs')],
      { cwd: repo, encoding: 'utf8', stdio: 'pipe' },
    );
  });
});
