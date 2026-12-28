const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');
const {
  recordPublication,
  runHealth,
} = require('../../../scripts/deploy/dev-health.cjs');

const root = resolve(__dirname, '../../..');
const workflowsDir = join(root, '.github/workflows');

const deployWorkflowFiles = [
  'deploy.yml',
  'deploy-stg.yml',
  'production-preflight.yml',
  'release-on-tag.yml',
  'nightly.yml',
  'nightly-suite.yml',
  'dev-container-images.yml',
];

const SHA_PINNED_ACTION = /^[^@]+@[a-f0-9]{40}$/;

function readWorkflow(file) {
  const raw = readFileSync(join(workflowsDir, file), 'utf8');
  return { raw, doc: parse(raw) };
}

function isReadOnlyPermissions(permissions) {
  if (permissions === 'read-all') return true;
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) return false;
  return Object.values(permissions).every((level) => level === 'read');
}

function extractNumericTimeouts(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? [value] : [];
  }
  if (typeof value === 'string') {
    // Strip single-quoted string literals before extracting numeric branches from ${{ ... }} expressions.
    const withoutStrings = value.replace(/'[^']*'/g, '');
    return [...withoutStrings.matchAll(/\b\d+(?:\.\d+)?\b/g)].map(Number);
  }
  return [];
}

function publicationFixture(surface, publication, key = 'fixture-key') {
  const directory = mkdtempSync(join(tmpdir(), 'deploy-health-'));
  const outputPath = join(directory, 'output');
  const summaryPath = join(directory, 'summary.md');
  const env = {
    GITHUB_RUN_ID: '42',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_OUTPUT: outputPath,
    GITHUB_STEP_SUMMARY: summaryPath,
  };
  recordPublication(surface, publication, key, env);
  const receipt = readFileSync(outputPath, 'utf8').trim().slice('publication='.length);
  return { directory, env, receipt, summaryPath };
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Deploy and nightly workflow security and structure', () => {
  test.each(deployWorkflowFiles)(
    '%s enforces read-only top-level permissions, SHA-pinned external actions/workflows, and positive integer timeout-minutes',
    (file) => {
      const { doc } = readWorkflow(file);
      expect(isReadOnlyPermissions(doc.permissions)).toBe(true);

      const jobs = doc.jobs || {};
      expect(Object.keys(jobs).length).toBeGreaterThan(0);

      for (const [, job] of Object.entries(jobs)) {
        if (job['timeout-minutes'] !== undefined) {
          const timeouts = extractNumericTimeouts(job['timeout-minutes']);
          expect(timeouts.length).toBeGreaterThan(0);
          for (const minutes of timeouts) {
            expect(Number.isInteger(minutes)).toBe(true);
            expect(minutes).toBeGreaterThan(0);
          }
        }
        if (typeof job.uses === 'string' && !job.uses.startsWith('./')) {
          expect(job.uses).toMatch(SHA_PINNED_ACTION);
        }
        for (const step of job.steps || []) {
          if (typeof step.uses === 'string' && !step.uses.startsWith('./')) {
            expect(step.uses).toMatch(SHA_PINNED_ACTION);
          }
        }
      }
    },
  );

  test('the main train owns promotion while diagnostics and release workflows remain independently gated', () => {
    const nightly = readWorkflow('nightly.yml').doc;
    const deploy = readWorkflow('deploy.yml').doc;
    const deployStg = readWorkflow('deploy-stg.yml').doc;
    const releaseOnTag = readWorkflow('release-on-tag.yml').doc;
    const main = readWorkflow('main.yml').doc;

    // Nightly runs diagnostics only. The main train owns DEV and staging promotion.
    expect(nightly.on.schedule).toBeDefined();
    expect(deploy.on.schedule).toBeUndefined();
    expect(deploy.on.workflow_call).toBeDefined();
    expect(nightly.jobs['promote-dev']).toBeUndefined();
    expect(nightly.jobs['publish-dev-images']).toBeUndefined();
    expect(main.jobs['promote-dev'].uses).toBe('./.github/workflows/deploy.yml');
    expect(main.jobs['promote-dev'].with).toMatchObject({ environment: 'dev', mode: 'deploy' });
    expect(main.jobs['promote-stg'].uses).toBe('./.github/workflows/deploy.yml');
    expect(main.jobs.stg_binding).toMatchObject({
      needs: 'promote-dev',
      environment: { name: 'stg', deployment: false },
      permissions: {},
      outputs: { binding: '${{ steps.bind.outputs.binding }}' },
    });
    expect(main.jobs.stg_binding.steps.find(step => step.id === 'bind').run).toContain('sha256sum');
    expect(main.jobs['promote-stg'].uses).toBe('./.github/workflows/deploy.yml');
    expect(main.jobs['promote-stg'].needs).toContain('stg_binding');
    expect(main.jobs['promote-stg'].with).toMatchObject({
      environment: 'stg', mode: 'deploy', stg_database_binding: '${{ needs.stg_binding.outputs.binding }}',
    });
    expect(deploy.on.workflow_call.inputs.artifact_run_id).toMatchObject({ type: 'string' });
    expect(deploy.jobs.database.steps.find(step => step.name === 'Download the release artifact from this run').with)
      .toMatchObject({ 'github-token': '${{ github.token }}', 'run-id': '${{ inputs.artifact_run_id || github.run_id }}' });
    expect(deployStg.jobs.admit.outputs).toMatchObject({
      artifact_run_id: '${{ steps.artifact_run.outputs.run }}',
      artifact_name: '${{ steps.artifact_verify.outputs.name }}',
      artifact_sha256: '${{ steps.artifact_verify.outputs.sha256 }}',
    });
    expect(deployStg.jobs.admit.steps.find(step => step.id === 'artifact_run').run).toContain('workflows/main.yml/runs?head_sha=$RELEASE_SHA');
    expect(deployStg.jobs.admit.steps.find(step => step.id === 'artifact_verify').run).toContain('release-manifest.json');
    expect(deployStg.jobs.deploy.with).toMatchObject({
      artifact_run_id: '${{ needs.admit.outputs.artifact_run_id }}',
      artifact_name: '${{ needs.admit.outputs.artifact_name }}',
      artifact_sha256: '${{ needs.admit.outputs.artifact_sha256 }}',
    });

    const publisher = readWorkflow('dev-container-images.yml').doc;
    expect(main.jobs['publish-dev-images'].uses).toBe('./.github/workflows/dev-container-images.yml');
    expect(publisher.on.workflow_call).toBeDefined();
    expect(publisher.jobs.publish.environment).toBe('dev-container-images');

    // Staging is an explicit, admitted dispatch. Release snapshots remain tag-push triggered.
    expect(deployStg.on.workflow_dispatch).toBeDefined();
    expect(deployStg.on.push).toBeUndefined();
    expect(deployStg.on.schedule).toBeUndefined();
    expect(releaseOnTag.on.push.tags).toBeDefined();

    // Native GitHub Actions environments on deploy jobs; read-only probes set deployment: false
    expect(deploy.jobs.database.environment).toBe("${{ inputs.environment || 'dev' }}");
    expect(deploy.jobs['dev-health'].environment).toEqual({ name: 'dev', deployment: false });

    // Build provenance attestation & gh attestation verify on release promotion
    const stgSteps = deployStg.jobs['qualify-landing'].steps || [];
    expect(stgSteps.some((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/attest-build-provenance@'))).toBe(true);
    const releaseSteps = releaseOnTag.jobs.publish.steps || [];
    expect(releaseSteps.some((s) => typeof s.run === 'string' && s.run.includes('gh attestation verify'))).toBe(true);
  });
});

describe('Post-deploy health check summary and Worker auto-rollback', () => {
  test('healthy deploy writes post-deploy health & rollback summary without triggering rollback', async () => {
    const key = 'fixture-token';
    const origin = `https://${['console-v2-dev', 'fixture', 'invalid'].join('.')}`;
    const fixture = publicationFixture('console-v2', {
      name: 'console-v2-dev',
      previous: '11111111-1111-4111-8111-111111111111',
      candidate: '22222222-2222-4222-8222-222222222222',
      origin,
    }, key);

    try {
      const fetchSpy = jest.spyOn(global, 'fetch')
        .mockResolvedValueOnce(new Response('<html>ok</html>', { status: 200 }));
      const log = { log: jest.fn(), error: jest.fn() };

      const ok = await runHealth({
        ...fixture.env,
        CONSOLE_V2_PUBLICATION: fixture.receipt,
        CLOUDFLARE_CONSOLE_V2_API_TOKEN: key,
        CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID: 'a'.repeat(32),
      }, log);

      expect(ok).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(log.log.mock.calls).toEqual([['console-v2 health=passed']]);
      expect(log.error.mock.calls).toEqual([]);

      const summary = readFileSync(fixture.summaryPath, 'utf8');
      expect(summary).toContain('### Post-deploy health & rollback');
      expect(summary).toContain('| console-v2 | passed | not-needed |');
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  test('health failure auto-rolls back Worker to previous version and records outcome in step summary', async () => {
    const previous = '11111111-1111-4111-8111-111111111111';
    const candidate = '22222222-2222-4222-8222-222222222222';
    const rollbackId = '33333333-3333-4333-8333-333333333333';
    const key = 'fixture-token';
    const account = 'a'.repeat(32);
    const origin = `https://${['console-v2-dev', 'fixture', 'invalid'].join('.')}`;

    const fixture = publicationFixture('console-v2', {
      name: 'console-v2-dev',
      previous,
      candidate,
      origin,
    }, key);

    try {
      const response = (result) => Response.json({ success: true, result });
      const activeCandidate = { deployments: [{ versions: [{ version_id: candidate, percentage: 100 }] }] };
      const restoredPrevious = { id: rollbackId, versions: [{ version_id: previous, percentage: 100 }] };

      const fetchSpy = jest.spyOn(global, 'fetch')
        .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
        .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
        .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
        .mockResolvedValueOnce(response(activeCandidate))
        .mockResolvedValueOnce(response({ id: rollbackId }))
        .mockResolvedValueOnce(response(restoredPrevious))
        .mockResolvedValueOnce(new Response('<html>previous</html>'));

      const log = { log: jest.fn(), error: jest.fn() };
      jest.useFakeTimers();
      const pending = runHealth({
        ...fixture.env,
        CONSOLE_V2_PUBLICATION: fixture.receipt,
        CLOUDFLARE_CONSOLE_V2_API_TOKEN: key,
        CLOUDFLARE_CONSOLE_V2_ACCOUNT_ID: account,
      }, log);
      await jest.advanceTimersByTimeAsync(20_000);
      jest.useRealTimers();

      await expect(pending).resolves.toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(7);
      expect(log.error.mock.calls).toEqual([['console-v2 health=failed reason=http-503']]);
      expect(log.log.mock.calls).toEqual([['console-v2 rollback=restored']]);

      const summary = readFileSync(fixture.summaryPath, 'utf8');
      expect(summary).toContain('### Post-deploy health & rollback');
      expect(summary).toContain('| console-v2 | failed (http-503) | restored |');
      expect(summary).not.toContain('Needs an operator');
    } finally {
      jest.useRealTimers();
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });
});
