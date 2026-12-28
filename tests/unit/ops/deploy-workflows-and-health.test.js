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
  'ci-gate.yml',
  'main.yml',
  'scheduled-security-health.yml',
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
          const timeouts = job['timeout-minutes'] === '${{ matrix.shard.timeout }}'
            ? job.strategy.matrix.shard.map(({ timeout }) => timeout) : extractNumericTimeouts(job['timeout-minutes']);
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

  test('the main train builds once and promotes the attested digest through native environments', () => {
    const { on, jobs } = readWorkflow('main.yml').doc;
    expect(on.push).toEqual({ branches: ['main'], tags: ['v*'] });

    // Build once, after the gate. DEV deploys only what that job attested.
    const attested = steps => steps.filter(step => step.uses?.startsWith('actions/attest-build-provenance@'))
      .map(step => step.with['subject-path'] ?? step.with['subject-checksums']);
    expect(attested(jobs['build-bundle'].steps)).toEqual([
      '${{ runner.temp }}/release/masarx-release.tar.gz',
      '${{ runner.temp }}/release/release-manifest.json',
    ]);
    expect(jobs['build-bundle'].if).toContain("needs.main-gate.result == 'success'");
    expect(jobs['verify-dev-bundle'].needs).toContain('build-bundle');
    expect(jobs.database.needs).toContain('verify-dev-bundle');
    expect(jobs.database.if).toContain("needs.verify-dev-bundle.result == 'success'");
    const bundleVerify = jobs.database.steps.find(step => step.name === 'Verify release digest and immutable surface manifest');
    expect(bundleVerify.run).toContain('test "$digest" = "${RELEASE_DIGEST:?Missing admitted release digest}"');
    for (const job of ['console', 'portal', 'landing']) {
      expect(jobs[job].env.RELEASE_DIGEST).toBe('${{ needs.verify-dev-bundle.outputs.digest }}');
    }

    // Staging and the snapshot rebuild nothing. They verify the bundle that the main run attested.
    const [verifyStg, snapshot] = ['verify-stg-bundle', 'snapshot'].map(id =>
      jobs[id].steps.find(step => step.run?.includes('gh attestation verify')).run);
    expect(verifyStg).toBe(snapshot);
    for (const text of ['sha256sum --check --strict SHA256SUMS', '--signer-workflow "$GITHUB_REPOSITORY/.github/workflows/main.yml"',
      '--source-ref refs/heads/main', '--deny-self-hosted-runners', 'git get-tar-commit-id']) expect(verifyStg).toContain(text);
    expect(jobs['stg-admit'].needs).toContain('verify-stg-bundle');
    expect(attested(jobs['qualify-landing'].steps)).toEqual(['release/SHA256SUMS']);

    // Native environments gate every deploy. Read-only probes set deployment: false.
    expect(jobs.database.environment).toBe('dev');
    expect(jobs['stg-database'].environment).toBe('stg');
    expect(jobs['publish-dev-images'].environment).toBe('dev-container-images');
    expect(jobs['dev-health'].environment).toEqual({ name: 'dev', deployment: false });
    expect(jobs['production-preflight']).toMatchObject({
      needs: ['admit', 'production-verify'], if: "needs.admit.outputs.lane == 'production-preflight'",
      environment: { name: 'prod', deployment: false }, permissions: {},
    });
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
