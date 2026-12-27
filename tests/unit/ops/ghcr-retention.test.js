'use strict';

const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { parse } = require('yaml');

const {
  DEFAULT_POLICY,
  PACKAGES,
  PROTECTED_TAGS,
  formatSummaryMarkdown,
  parseDryRunEnv,
  runRetention,
  selectVersionsForPruning,
} = require('../../../scripts/ci-hosted/ghcr-retention.cjs');

const repo = resolve(__dirname, '../../..');
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW_MS = Date.parse('2026-12-14T00:00:00.000Z');

function makeVersion({ id, daysAgo, tags = [], updatedDaysAgo = daysAgo }) {
  const createdAt = new Date(NOW_MS - daysAgo * DAY_MS).toISOString();
  const updatedAt = new Date(NOW_MS - updatedDaysAgo * DAY_MS).toISOString();
  return {
    id,
    name: `sha256:${String(id).padStart(64, '0')}`,
    created_at: createdAt,
    updated_at: updatedAt,
    metadata: {
      package_type: 'container',
      container: { tags },
    },
  };
}

describe('GHCR package retention workflow', () => {
  test('workflow uses least privilege, 40-char pinned actions, 5-minute timeout, concurrency and safe dry-run defaults', () => {
    const workflow = parse(
      readFileSync(join(repo, '.github/workflows/scheduled-security-health.yml'), 'utf8'),
    );

    expect(workflow.permissions).toEqual({});
    expect(workflow.concurrency).toEqual({
      group: 'scheduled-security-health-${{ github.ref }}',
      'cancel-in-progress': false,
    });
    expect(workflow.on.schedule).toHaveLength(1);
    expect(workflow.on.workflow_dispatch.inputs.deep_checks).toMatchObject({
      type: 'boolean',
      default: true,
    });
    expect(workflow.on.workflow_dispatch.inputs.dry_run).toMatchObject({
      type: 'boolean',
      default: true,
    });

    expect(Object.keys(workflow.jobs)).toEqual(['codeql', 'ghcr-retention', 'deep-health-security']);
    const { 'ghcr-retention': prune } = workflow.jobs;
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

    const runStep = prune.steps.find(
      (step) => step.run === 'node scripts/ci-hosted/ghcr-retention.cjs',
    );
    expect(runStep).toBeDefined();
    expect(runStep.env.GITHUB_TOKEN).toBe('${{ github.token }}');
    expect(runStep.env.GHCR_ORG).toBe('MasarX');
    expect(runStep.env.DRY_RUN).toContain("github.event_name == 'schedule' && 'false'");
    expect(runStep.env.DRY_RUN).toContain("inputs.dry_run == false && 'false' || 'true'");
  });
});

describe('ghcr-retention selection logic', () => {
  test('exposes exactly the 5 private dev container packages', () => {
    expect(PACKAGES).toEqual([
      'masarx-platform-console',
      'masarx-platform-console-v2',
      'masarx-platform-portal',
      'masarx-platform-landing',
      'masarx-platform-migrate',
    ]);
  });

  test('never deletes protected tags regardless of age or rank', () => {
    const protectedList = [...PROTECTED_TAGS];
    const versions = [
      ...protectedList.map((tag, idx) =>
        makeVersion({ id: 100 + idx, daysAgo: 120 + idx, tags: [tag] }),
      ),
      makeVersion({ id: 200, daysAgo: 90, tags: ['Latest'] }),
      makeVersion({ id: 201, daysAgo: 90, tags: ['sha-old', 'buildcache'] }),
    ];

    const { keep, prune } = selectVersionsForPruning(versions, {
      nowMs: NOW_MS,
      keepTagged: 0,
      minTaggedAgeDays: 0,
      minUntaggedAgeDays: 0,
    });

    expect(prune.length).toBe(0);
    expect(keep.length).toBe(versions.length);
    expect(keep.every((v) => v.reason === 'protected-tag')).toBe(true);
  });

  test('keeps newest N tagged versions plus any tagged version younger than 7 days, pruning older excess', () => {
    const versions = [];
    // 10 recent SHA versions (ranks 1..10, ages 10..19 days — older than 7d, kept by rank)
    for (let i = 0; i < 10; i += 1) {
      versions.push(makeVersion({ id: 1000 - i, daysAgo: 10 + i, tags: [`sha-${i}`] }));
    }
    // 3 older excess SHA versions (ranks 11..13, ages 20..22 days — pruned)
    for (let i = 10; i < 13; i += 1) {
      versions.push(makeVersion({ id: 1000 - i, daysAgo: 10 + i, tags: [`sha-${i}`] }));
    }
    // 2 very recent SHA versions (ages 1..2 days) push ranks 9..10 down to 11..12,
    // so ranks 9..10 (ages 18..19 days) also become prunable while ages 1..2 days are kept.
    versions.push(makeVersion({ id: 2001, daysAgo: 1, tags: ['sha-fresh-1'] }));
    versions.push(makeVersion({ id: 2002, daysAgo: 2, tags: ['sha-fresh-2'] }));

    const { keep, prune } = selectVersionsForPruning(versions, {
      nowMs: NOW_MS,
      ...DEFAULT_POLICY,
    });

    expect(keep.length).toBe(10);
    expect(prune.length).toBe(5);
    expect(prune.map((v) => v.id)).toEqual([992, 991, 990, 989, 988]);
    expect(prune.every((v) => v.reason === 'excess-old-tagged')).toBe(true);
  });

  test('keeps excess tagged versions that are still younger than minTaggedAgeDays', () => {
    const versions = [];
    for (let i = 0; i < 14; i += 1) {
      // All 14 created within the last 6 days.
      versions.push(makeVersion({ id: 500 - i, daysAgo: i * 0.4, tags: [`sha-${i}`] }));
    }
    const { keep, prune } = selectVersionsForPruning(versions, {
      nowMs: NOW_MS,
      ...DEFAULT_POLICY,
    });
    expect(keep.length).toBe(14);
    expect(prune.length).toBe(0);
    expect(keep.filter((v) => v.reason === 'within-tagged-age-window').length).toBe(4);
  });

  test('prunes untagged manifests older than 2 days while keeping newer untagged manifests', () => {
    const versions = [
      makeVersion({ id: 10, daysAgo: 0.5, tags: [] }),
      makeVersion({ id: 11, daysAgo: 1.9, tags: [] }),
      makeVersion({ id: 12, daysAgo: 2.0, tags: [] }),
      makeVersion({ id: 13, daysAgo: 5, tags: [] }),
      makeVersion({ id: 14, daysAgo: 1, tags: ['dev'] }),
    ];

    const { keep, prune } = selectVersionsForPruning(versions, {
      nowMs: NOW_MS,
      ...DEFAULT_POLICY,
    });

    expect(keep.map((v) => v.id)).toEqual([10, 14, 11]);
    expect(prune.map((v) => v.id)).toEqual([12, 13]);
    expect(prune.every((v) => v.reason === 'stale-untagged')).toBe(true);
  });

  test('never deletes the last remaining version when all versions are stale untagged', () => {
    const versions = [
      makeVersion({ id: 30, daysAgo: 10, tags: [] }),
      makeVersion({ id: 31, daysAgo: 20, tags: [] }),
    ];
    const { keep, prune } = selectVersionsForPruning(versions, {
      nowMs: NOW_MS,
      ...DEFAULT_POLICY,
    });
    expect(keep.map((v) => ({ id: v.id, reason: v.reason }))).toEqual([
      { id: 30, reason: 'last-remaining-version' },
    ]);
    expect(prune.map((v) => v.id)).toEqual([31]);
  });

  test('fails closed on malformed timestamps or invalid version ids', () => {
    expect(() =>
      selectVersionsForPruning([{ id: 1, created_at: 'not-a-date' }], { nowMs: NOW_MS }),
    ).toThrow(/no valid timestamp/);
    expect(() =>
      selectVersionsForPruning([{ id: 'bad', created_at: '2026-12-01T00:00:00Z' }], {
        nowMs: NOW_MS,
      }),
    ).toThrow(/Invalid package version id/);
  });
});

describe('ghcr-retention runner & API interactions', () => {
  test('dry-run makes zero DELETE calls and never logs the token', async () => {
    const calls = [];
    const logs = [];
    const syntheticToken = 'synthetic_token_must_not_appear_in_logs';

    const fetchImpl = async (url, init) => {
      calls.push({ method: init.method, url });
      expect(init.headers.Authorization).toBe(`Bearer ${syntheticToken}`);
      if (url.includes('masarx-platform-console/versions')) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            makeVersion({ id: 1, daysAgo: 1, tags: ['buildcache'] }),
            makeVersion({ id: 2, daysAgo: 15, tags: [] }),
          ],
        };
      }
      return { ok: false, status: 404, json: async () => ({ message: 'Not Found' }) };
    };

    const report = await runRetention({
      org: 'MasarX',
      token: syntheticToken,
      dryRun: true,
      nowMs: NOW_MS,
      fetchImpl,
      logger: {
        log: (msg) => logs.push(msg),
        error: (msg) => logs.push(msg),
      },
    });

    expect(calls.filter((c) => c.method === 'DELETE').length).toBe(0);
    expect(calls.filter((c) => c.method === 'GET').length).toBe(5);
    expect(report.errors.length).toBe(0);
    const consoleRow = report.results.find((r) => r.packageName === 'masarx-platform-console');
    expect(consoleRow.pruned).toBe(1);
    expect(consoleRow.deleted).toBe(0);

    const allOutput = `${logs.join('\n')}\n${formatSummaryMarkdown(report)}`;
    expect(allOutput.includes(syntheticToken)).toBe(false);
  });

  test('live mode issues DELETE only for prunable versions and fails closed on API errors', async () => {
    const deletes = [];
    const fetchImpl = async (url, init) => {
      if (init.method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => [
            makeVersion({ id: 10, daysAgo: 1, tags: ['latest'] }),
            makeVersion({ id: 11, daysAgo: 10, tags: [] }),
            makeVersion({ id: 12, daysAgo: 12, tags: [] }),
          ],
        };
      }
      if (init.method === 'DELETE') {
        deletes.push(url);
        if (url.endsWith('/versions/12')) {
          return { ok: false, status: 500 };
        }
        return { ok: true, status: 204 };
      }
      throw new Error(`Unexpected method ${init.method}`);
    };

    const report = await runRetention({
      org: 'MasarX',
      token: 'synthetic_live_token',
      dryRun: false,
      packages: ['masarx-platform-console'],
      nowMs: NOW_MS,
      fetchImpl,
      logger: { log: () => {}, error: () => {} },
    });

    expect(deletes.length).toBe(2);
    expect(report.results[0].deleted).toBe(1);
    expect(report.results[0].errors).toBe(1);
    expect(report.errors.length).toBe(1);
    expect(report.errors[0]).toMatch(/HTTP 500/);
  });

  test('refuses unapproved package names and invalid DRY_RUN values', async () => {
    await expect(
      runRetention({
        org: 'MasarX',
        token: 'synthetic_token',
        dryRun: true,
        packages: ['masarx-platform-unknown'],
      }),
    ).rejects.toThrow(/unapproved package/);

    expect(parseDryRunEnv('true')).toBe(true);
    expect(parseDryRunEnv('false')).toBe(false);
    expect(() => parseDryRunEnv('yes')).toThrow(/DRY_RUN must be explicitly/);
    expect(() => parseDryRunEnv('')).toThrow(/DRY_RUN must be explicitly/);
  });
});
